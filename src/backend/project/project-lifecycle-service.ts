import { resolve_app_locale } from "../../domain/app-language";
import { GameDirectoryOperations } from "../file/shared/game/game-directory-operations";
import { project_knowledge_template, record_source_paths } from "./project-knowledge";
import { read_godot_pack_orders } from "../file/godot/source";
import type { GamePrepareExecution } from "../file/shared/game/prepare-worker";
import { normalize_batch_translation_progress } from "../../domain/batch-translation";
import type { ProjectDatabaseAccess } from "../database/database-operations";
import type { ProjectPreviewResponse } from "../../shared/project-preview";
import type { PDFExecution } from "../file/pdf/pdf-worker";
import path from "node:path";

import type { AppPathService } from "../app/app-path-service";
import type { AppSettingService } from "../app/app-setting-service";
import type { ProjectDatabase } from "../database/database-operations";
import { FileFormatService } from "../file/file-format-service";
import {
  log_source_file_diagnostics,
  source_operation_error,
} from "../file/source-file-parse-failure-reporter";
import {
  SourceFileParsePipeline,
  type SourceFileProjectDraft,
} from "../file/source-file-parse-pipeline";
import type { LogManager } from "../log/log-manager";
import { build_project_open_writes } from "../migration/project-migrations";
import {
  build_project_item_persistent_records,
  collect_project_item_missing_public_fields,
  normalize_project_item_public_record,
  type ProjectItemPublicRecord,
} from "../../domain/item";
import {
  read_json_record,
  type JsonRecord,
  type JsonValue,
  type MutableJsonRecord,
} from "../../domain/json";
import {
  APP_PREFILTER_SETTING_KEYS,
  DEFAULT_PROJECT_LANGUAGE_SETTINGS,
  parse_project_language_patch,
  read_app_prefilter_settings,
  read_project_prefilter_settings,
  type AppPrefilterSettingKey,
  type AppPrefilterSettings,
  type ProjectLanguageSettings,
  type ProjectSettingsSnapshot,
} from "../../domain/project-settings";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import * as AppErrors from "../../shared/error";
import { PROJECT_FILE_EXTENSION } from "../../shared/project/project-file";
import type { ProjectSourceFileSummary } from "../../shared/project-source-formats";
import type { ProjectWriteResult } from "../../shared/project-event";
import type { SettingsSnapshotResponse } from "../../shared/settings";
import { validate_file_name } from "../../shared/utils/file-name";
import { random_id } from "../../shared/utils/identifier";
import type { AppInstanceSnapshot } from "../app/instance-registry-service";
import type { ProjectFileLock } from "./project-file-lock";
import type { RemoteSnapshotStore } from "../remote/remote-snapshot-store";
import {
  apply_remote_translations,
  compute_project_prefilter_write,
  type ProjectPrefilterWriteInput,
  type ProjectPrefilterWriteOutput,
} from "./project-write-state";
import {
  ProjectDataReader,
  type ProjectDataSnapshot,
  build_section_revisions_from_meta,
} from "./project-data-reader";
import type { CacheManager } from "../cache/cache-manager";
import {
  ProjectDefaultPresetReader,
  type ProjectDefaultPresetInput,
} from "./project-default-preset-reader";
import type { RuntimeOperationGate } from "../runtime-operation-gate";
import type { RemoteNovelImport, RemoteNovelImportPort } from "../remote/novel-source-service";
import { REMOTE_EPUB_MAP_META_KEY, REMOTE_SOURCE_META_KEY } from "../remote/remote-source";
import { ProjectSessionState } from "./project-session-state";
import type { ProjectWriteStore } from "./project-write-store";
import {
  resolve_project_prompt_storage,
  resolve_project_quality_rule_storage,
  type ProjectTaskInput,
} from "./project-task-input";

const INITIAL_PRESET_REVISION = 1;
const TEMPORARY_PROJECT_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;

/** 打开时应用级预过滤开关的对齐摘要，前端据此展示既有对齐提示。 */
type ProjectSettingsAlignment = {
  settings: AppPrefilterSettings;
  changed: Record<AppPrefilterSettingKey, boolean>;
};

type ProjectLifecycleCache = Pick<
  CacheManager,
  "installProject" | "clearProject" | "languages" | "pauseProjectReads"
>;

type ProjectCloseParticipant = {
  suspend: (options?: { remove_workspace?: boolean }) => Promise<void>;
  resume: (project_path: string) => Promise<void>;
};

export interface ProjectLifecycleCoordinationPorts {
  project_lock?: Pick<ProjectFileLock, "run">;
  remote_snapshots?: Pick<RemoteSnapshotStore, "move">;
  find_project_owner?: (project_path: string) => Promise<AppInstanceSnapshot | null>;
  instance_temp_dir?: string; // 当前进程独占的临时工程子目录，隔离多窗口生命周期
}

/**
 * 承载 项目轻生命周期公开接口，公开 loaded/path 与 .lg 写入边界都在这里收口
 */
export class ProjectLifecycleService {
  private readonly database: ProjectDatabase; // .lg 物理事实唯一写入口，项目域只拼受限 operation

  private readonly runtime_gate: RuntimeOperationGate; // 工程生命周期与模型运行共享同一互斥事实

  private readonly session_state: ProjectSessionState; // 渲染进程可见 loaded/path 的唯一权威

  private readonly app_setting_service: AppSettingService; // 提供当前应用设置，用于打开预演与默认预设选择

  private readonly log_manager: LogManager; // 记录生命周期解析失败和诊断，响应体不扩大公开协议

  private readonly cache: ProjectLifecycleCache; // 安装已提交事实，失败会阻断 loaded。

  private close_participant: ProjectCloseParticipant | null = null; // GUI Agent 会话收尾可能需要最后一次写入。

  private readonly write_store: ProjectWriteStore; // loaded 工程任务输入统一交给运行期唯一写入口

  private readonly native_fs: NativeFs; // 项目域读取外部文件和校验 .lg 路径的唯一文件系统门面

  private readonly default_preset_reader: ProjectDefaultPresetReader; // 隔离默认预设文件读取和非阻断日志

  private readonly remote_import: RemoteNovelImportPort | null; // 小说地址新建时提供下载与暂存；本地工程为 null

  private readonly release_project_resources: (project_path: string) => Promise<void>;

  private readonly project_lock: Pick<ProjectFileLock, "run"> | null; // 改名与搬迁复用跨进程 .lg 文件锁

  private readonly remote_snapshots: Pick<RemoteSnapshotStore, "move"> | null; // 路径变化后迁移远端差异基线

  private readonly find_project_owner:
    | ((project_path: string) => Promise<AppInstanceSnapshot | null>)
    | null; // 跨窗口占用校验，避免改名已被其他实例打开的工程

  private readonly instance_temp_dir: string; // 当前进程独占的临时工程落盘目录

  /**
   * 初始化项目生命周期依赖，保持公开路由层只负责装配
   */
  public constructor(
    private readonly game_directory_operations: GameDirectoryOperations,
    database: ProjectDatabase,
    runtime_gate: RuntimeOperationGate,
    session_state: ProjectSessionState,
    app_setting_service: AppSettingService,
    paths: AppPathService,
    log_manager: LogManager,
    cache: ProjectLifecycleCache,
    write_store: ProjectWriteStore,
    private readonly pdf_execution: PDFExecution,
    native_fs: NativeFs = default_native_fs,
    private readonly game_prepare_execution?: GamePrepareExecution,
    remote_import?: RemoteNovelImportPort,
    release_project_resources?: (project_path: string) => Promise<void>,
    coordination?: ProjectLifecycleCoordinationPorts,
  ) {
    this.database = database;
    this.runtime_gate = runtime_gate;
    this.session_state = session_state;
    this.app_setting_service = app_setting_service;
    this.log_manager = log_manager;
    this.cache = cache;
    this.write_store = write_store;
    this.native_fs = native_fs;
    this.remote_import = remote_import ?? null;
    this.release_project_resources = release_project_resources ?? (async () => undefined);
    this.project_lock = coordination?.project_lock ?? null;
    this.remote_snapshots = coordination?.remote_snapshots ?? null;
    this.find_project_owner = coordination?.find_project_owner ?? null;
    this.instance_temp_dir = coordination?.instance_temp_dir ?? paths.get_temp_dir();
    this.default_preset_reader = new ProjectDefaultPresetReader(
      app_setting_service,
      paths,
      log_manager,
      native_fs,
    );
  }

  /** GUI 装配后，先结算 Agent 对旧工程的写入，再确认主文件完整。 */
  public bind_project_close_participant(participant: ProjectCloseParticipant): void {
    this.close_participant = participant;
  }

  /**
   * 读取当前工程快照。公开 loaded/path 只来自 会话权威
   */
  public async get_project_snapshot(): Promise<JsonRecord> {
    const state = this.session_state.snapshot();
    return {
      project: {
        path: state.projectPath,
        loaded: state.loaded,
        temporary: state.temporary,
        languages: state.loaded ? this.cache.languages.readBlock() : null,
      },
    };
  }

  /**
   * 加载既有 .lg，并在标记会话 loaded 前完成打开期 operation 迁移
   */
  public async load_project(body: JsonRecord): Promise<JsonRecord> {
    return await this.runtime_gate.run_project_write(
      async () => await this.load_project_under_lease(body),
    );
  }

  /**
   * 在生命周期租约内准备旧工程事实，事务成功后激活会话。
   */
  private async load_project_under_lease(body: JsonRecord): Promise<JsonRecord> {
    const project_path = this.require_body_string(body, "path");
    let committed = false; // 包含连接释放在内的提交后步骤都只能要求恢复。
    try {
      await this.database.prepare(project_path, body["confirmed_target_app_version"]);
      // 打开期迁移只生成 operation，和 updated_at 一起提交后才暴露 loaded 状态
      const migration_writes = await build_project_open_writes({
        project_path,
        database: this.database,
        app_setting_service: this.app_setting_service,
      });

      const opened = await this.database.transaction(project_path, (writer) => {
        writer.set_meta(project_path, "updated_at", this.build_timestamp());
        for (const write of migration_writes) {
          write(writer);
        }
        const reader = new ProjectDataReader(writer);
        const snapshot = reader.read_snapshot(project_path);
        const alignment = this.plan_open_project_settings_alignment(snapshot.meta);
        if (alignment === null) {
          return { snapshot, alignment: null };
        }
        const items = reader.read_items(project_path);
        return this.apply_open_project_settings(writer, project_path, snapshot, items, alignment);
      });
      committed = true;
      const response = await this.activate_project(project_path, opened.snapshot);
      return opened.alignment === null
        ? response
        : { ...response, settings_alignment: opened.alignment as unknown as JsonValue };
    } catch (cause) {
      if (AppErrors.is_app_error(cause) && cause.code === "data.committed_sync_failed") throw cause;
      if (!committed) throw cause;
      throw new AppErrors.AppError("data.committed_sync_failed", {
        cause,
        public_details: { committed: true, action: "reload_project" },
        diagnostic_context: { operation: "load_project_after_commit" },
      });
    }
  }

  /**
   * 打开前只读取项目镜像与应用设置，决定是否需要全量条目参与预过滤对齐。
   */
  private plan_open_project_settings_alignment(meta: JsonRecord): ProjectSettingsAlignment | null {
    const app_settings = read_app_prefilter_settings(this.app_setting_service.read_setting());
    const stored_settings = read_project_prefilter_settings(meta);
    const changed = Object.fromEntries(
      APP_PREFILTER_SETTING_KEYS.map((key) => [
        key,
        this.is_setting_mirror_missing(meta, key) || stored_settings[key] !== app_settings[key],
      ]),
    ) as Record<AppPrefilterSettingKey, boolean>;
    return Object.values(changed).some(Boolean) ? { settings: app_settings, changed } : null;
  }

  /**
   * 打开事务内对齐应用级预过滤开关，只回写状态变化的条目。
   */
  private apply_open_project_settings(
    writer: ProjectDatabaseAccess,
    project_path: string,
    snapshot: ProjectDataSnapshot,
    items: readonly ProjectItemPublicRecord[],
    alignment: ProjectSettingsAlignment,
  ): { snapshot: ProjectDataSnapshot; alignment: ProjectSettingsAlignment } {
    const { meta } = snapshot;
    const output = compute_project_prefilter_write({
      state: {
        files: { ...snapshot.files },
        items: Object.fromEntries(items.map((item) => [String(item.item_id), item])),
      },
      progress: normalize_batch_translation_progress(meta["translation_extras"]),
      ...this.build_prefilter_input({ ...snapshot.languages, ...alignment.settings }),
    });
    const next_items = items.map((item) => output.items[String(item.item_id)] ?? item);
    writer.patch_item_translation_fields(
      project_path,
      next_items
        .filter((item, index) => item.status !== items[index]!.status)
        .map((item) => ({ item_id: item.item_id, next: item })),
    );
    const meta_entries: MutableJsonRecord = {
      mtool_optimizer_enable: alignment.settings.mtool_optimizer_enable,
      prefilter_config: output.prefilter_config as unknown as JsonValue,
      translation_extras: output.translation_extras as unknown as JsonValue,
    };
    writer.upsert_meta_entries(project_path, meta_entries);
    return {
      snapshot: { ...snapshot, meta: { ...meta, ...meta_entries } },
      alignment,
    };
  }

  /** 新建与加载共用提交后激活和恢复错误协议。 */
  private async activate_project(
    project_path: string,
    snapshot: ProjectDataSnapshot,
    options: { temporary?: boolean } = {},
  ): Promise<JsonRecord> {
    const temporary = options.temporary === true;
    try {
      const publish = async () => {
        this.cache.installProject(project_path, snapshot);
        await this.session_state.mark_loaded(project_path, { temporary });
        return this.build_loaded_project_response(project_path, snapshot.languages, temporary);
      };
      const previous = this.session_state.snapshot();
      if (
        previous.loaded &&
        this.native_fs.to_identity_path(previous.projectPath) !==
          this.native_fs.to_identity_path(project_path)
      ) {
        return await this.finish_project_close(
          previous.projectPath,
          async () => {
            const response = await publish();
            if (previous.temporary) {
              await this.try_remove_temporary_project_file(previous.projectPath);
            }
            return response;
          },
          () => this.restore_after_publish_failure(previous.projectPath, previous.temporary),
          { remove_workspace: previous.temporary },
        );
      }
      return await publish();
    } catch (cause) {
      if (AppErrors.is_app_error(cause) && cause.code === "data.committed_sync_failed") throw cause;
      throw new AppErrors.AppError("data.committed_sync_failed", {
        cause,
        public_details: { committed: true, action: "reload_project" },
        diagnostic_context: { operation: "activate_project_after_commit" },
      });
    }
  }

  /**
   * 在当前进程独占临时目录内创建空白临时工程，不写入最近列表或跨窗口登记。
   */
  public async create_temporary_project(body: JsonRecord = {}): Promise<JsonRecord> {
    return await this.runtime_gate.run_project_write(async () => {
      const project_path = path.join(
        this.instance_temp_dir,
        `${random_id()}${PROJECT_FILE_EXTENSION}`,
      );
      const project_settings = this.read_create_project_settings(body["languages"]);
      const prefilter_output = compute_project_prefilter_write({
        state: { files: {}, items: {} },
        progress: normalize_batch_translation_progress(null),
        ...this.build_prefilter_input(project_settings),
      });
      const default_preset_input = this.default_preset_reader.read();
      let snapshot!: ProjectDataSnapshot;

      await this.database.create_project(project_path, path.parse(project_path).name, (writer) => {
        this.write_default_presets(writer, project_path, default_preset_input);
        writer.set_items(project_path, []);
        writer.upsert_meta_entries(
          project_path,
          this.build_project_settings_meta({
            project_settings,
            prefilter_output,
          }) as unknown as JsonRecord,
        );
        writer.upsert_meta_entries(project_path, {
          additional_files: {},
          translation_prompt_legacy_migrated: true,
          "migration.asset_file_type_complete": true,
        });
        const locale = resolve_app_locale(this.app_setting_service.read_app_language());
        writer.set_knowledge(project_path, project_knowledge_template(locale));
        writer.bump_section_revisions(project_path, ["knowledge"]);
        snapshot = new ProjectDataReader(writer).read_snapshot(project_path);
      });

      try {
        const response = await this.activate_project(project_path, snapshot, { temporary: true });
        this.default_preset_reader.log_loaded_names(default_preset_input.loaded_names);
        return response;
      } catch (error) {
        const active = this.session_state.snapshot();
        if (
          !active.loaded ||
          this.native_fs.to_identity_path(active.projectPath) !==
            this.native_fs.to_identity_path(project_path)
        ) {
          await this.try_remove_temporary_project_file(project_path);
        }
        throw error;
      }
    });
  }

  /**
   * 将当前空白临时工程搬迁至正式目标路径并转正，保留同一 Agent 对话身份与工作区文件。
   */
  public async save_temporary_project(
    body: JsonRecord,
  ): Promise<SettingsSnapshotResponse & { project: JsonRecord }> {
    return await this.runtime_gate.run_project_write(async () => {
      const raw_path = body["path"];
      if (typeof raw_path !== "string" || raw_path.trim() === "") {
        throw new AppErrors.AppError("request.validation_failed", {
          public_details: { field: "path" },
        });
      }
      const raw_conflict_mode = body["conflict_mode"];
      const conflict_mode = raw_conflict_mode === undefined ? "suffix" : raw_conflict_mode;
      if (conflict_mode !== "suffix" && conflict_mode !== "fail") {
        throw new AppErrors.AppError("request.validation_failed", {
          public_details: { field: "conflict_mode" },
        });
      }

      const session = this.session_state.snapshot();
      if (!session.loaded || !session.temporary || session.projectPath === "") {
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { reason: "not_temporary_project" },
        });
      }
      if (!this.native_fs.exists(session.projectPath)) {
        throw new AppErrors.AppError("project.not_found");
      }

      const source_path = this.native_fs.real_path(session.projectPath);
      const requested_target = this.normalize_temporary_save_target_path(raw_path.trim());
      const target_path =
        conflict_mode === "fail"
          ? await this.validate_exact_save_target(source_path, requested_target)
          : await this.resolve_available_save_target(requested_target);

      return await this.run_with_project_lock(source_path, async () => {
        let file_committed = false;
        return await this.finish_project_close(
          session.projectPath,
          async (release_barriers) => {
            await this.database.move_project_file(source_path, target_path);
            const next_path = this.native_fs.real_path(target_path);

            let recent_changed = false;
            try {
              recent_changed = this.app_setting_service.record_recent_project_path(next_path);
            } catch (error) {
              try {
                await this.database.move_project_file(next_path, source_path);
              } catch (cleanup) {
                file_committed = true;
                release_barriers();
                await this.clear_session_after_committed_rename(session.projectPath);
                throw new AppErrors.AppError("data.committed_sync_failed", {
                  message: `The project was saved, but its recent entry could not be updated. Project file: ${next_path}`,
                  cause: new AggregateError(
                    [error, cleanup],
                    "Temporary project save rollback failed.",
                  ),
                  public_details: { committed: true, path: next_path, action: "reload_project" },
                });
              }
              if (AppErrors.is_app_error(error)) throw error;
              throw new AppErrors.AppError("file.io_failed", { cause: error });
            }

            file_committed = true;
            release_barriers();
            try {
              const snapshot = await this.database.transaction(next_path, (writer) => {
                writer.upsert_meta_entries(next_path, {
                  name: path.parse(next_path).name,
                  updated_at: this.build_timestamp(),
                });
                return new ProjectDataReader(writer).read_snapshot(next_path);
              });
              this.cache.clearProject(session.projectPath);
              this.cache.installProject(next_path, snapshot);
              await this.session_state.mark_loaded(next_path, { temporary: false });
              return {
                ...this.app_setting_service.read_settings_snapshot(),
                ...this.build_loaded_project_response(next_path, snapshot.languages, false),
              } as SettingsSnapshotResponse & { project: JsonRecord };
            } catch (cause) {
              await this.clear_session_after_committed_rename(session.projectPath);
              throw new AppErrors.AppError("data.committed_sync_failed", {
                cause,
                public_details: { committed: true, path: next_path, action: "reload_project" },
              });
            } finally {
              if (recent_changed) {
                this.app_setting_service.publish_settings_changed(["recent_projects"]);
              }
            }
          },
          async () => {
            if (!file_committed) {
              await this.restore_after_publish_failure(session.projectPath, true);
            }
          },
          { remove_workspace: false },
        );
      });
    });
  }

  /**
   * 后端按用户源路径生成当前格式工程事实，提交后直接激活。
   */
  public async create_project_commit(
    body: JsonRecord,
    on_game_sources_detected?: () => void,
  ): Promise<JsonRecord> {
    return await this.runtime_gate.run_project_write(
      async (signal) =>
        await this.create_project_commit_under_lease(body, signal, on_game_sources_detected),
    );
  }

  /**
   * 新建工程的慢解析、数据库提交与 loaded 切换必须处于同一生命周期租约。
   * 小说地址新建先下载到暂存再复用同一解析与提交路径。
   */
  private async create_project_commit_under_lease(
    body: JsonRecord,
    signal: AbortSignal,
    on_game_sources_detected?: () => void,
  ): Promise<JsonRecord> {
    const requested_project_path = this.require_body_string(body, "path");
    const project_path = this.resolve_create_project_path(requested_project_path);
    this.assert_no_legacy_create_commit_fields(body);
    const local_source_paths = this.normalize_source_paths(body["source_paths"]);
    const remote_novel_url = this.read_optional_body_string(body, "remote_novel_url");
    if (remote_novel_url !== null && local_source_paths.length > 0) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "mixed_project_source" },
      });
    }
    const project_settings = this.read_create_project_settings(body["languages"]);
    let remote_import: RemoteNovelImport | null = null;
    try {
      let source_paths = local_source_paths;
      if (remote_novel_url !== null) {
        remote_import = await this.prepare_remote_import(remote_novel_url, signal, {
          translations: project_settings.target_language === "ZH",
        });
        source_paths = [remote_import.source_path];
      }
      // 后端重新解析源文件得到的唯一可信新建草稿。
      const format_service = this.create_format_service(project_settings);
      const parsed_draft = await format_service.with_source_directories(
        source_paths,
        async (signal) => {
          const entries = format_service.assign_source_file_paths(
            await format_service.collect_source_file_entries(
              source_paths,
              signal,
              read_godot_pack_orders(body["godot_pack_orders"]),
            ),
          );
          // CLI 备份提示必须先于本批全部准备操作，通知失败时也不能开始改写来源。
          if (entries.some((entry) => entry.source.kind === "game")) on_game_sources_detected?.();
          return new SourceFileParsePipeline(format_service).build_project_draft(entries, signal);
        },
        signal,
      );
      this.log_create_commit_parse_diagnostics(parsed_draft);
      let saved_assets = 0;
      try {
        signal.throwIfAborted();
        this.assert_create_commit_has_importable_files(parsed_draft);
        // 将可信草稿转成持久项目事实的唯一计算结果。
        const prefilter_output = this.apply_remote_import_translations(
          this.compute_create_project_prefilter_output({
            draft: parsed_draft,
            settings: project_settings,
          }),
          remote_import,
          project_settings,
        );
        const default_preset_input = this.default_preset_reader.read();
        let snapshot!: ProjectDataSnapshot; // 初始化事务同步产出，失败时数据库入口抛错并清理新文件。

        await this.database.create_project(
          project_path,
          this.build_project_name(source_paths, project_path),
          (writer) => {
            this.write_default_presets(writer, project_path, default_preset_input);
            for (const file of parsed_draft.files) {
              writer.add_asset(
                project_path,
                file.rel_path,
                file.content,
                file.file_type,
                file.pdf_document,
                file.sort_index,
              );
            }
            writer.set_items(
              project_path,
              build_project_item_persistent_records(
                prefilter_output.items,
              ) as unknown as JsonValue[],
            );
            writer.upsert_meta_entries(
              project_path,
              this.build_project_settings_meta({
                project_settings,
                prefilter_output,
              }) as unknown as JsonRecord,
            );
            writer.upsert_meta_entries(project_path, {
              additional_files: Object.fromEntries(
                parsed_draft.files
                  .filter((file) => file.additional_files.length > 0)
                  .map((file) => [file.rel_path, [...file.additional_files]]),
              ),
              translation_prompt_legacy_migrated: true,
              "migration.asset_file_type_complete": true,
            });
            if (remote_import !== null) {
              writer.set_meta(
                project_path,
                REMOTE_SOURCE_META_KEY,
                remote_import.binding as unknown as JsonValue,
              );
              // 文库整本 EPUB 的章节身份无法从包内路径反推，与资产同一次事务落库。
              if (remote_import.epub_map !== null) {
                writer.set_meta(
                  project_path,
                  REMOTE_EPUB_MAP_META_KEY,
                  remote_import.epub_map as unknown as JsonValue,
                );
              }
            }
            const locale = resolve_app_locale(this.app_setting_service.read_app_language());
            // 仅记录用户选择的本机来源路径，远端下载临时路径不写入工程知识。
            writer.set_knowledge(
              project_path,
              record_source_paths(null, { paths: local_source_paths, locale }) ??
                project_knowledge_template(locale),
            );
            writer.bump_section_revisions(project_path, ["knowledge"]);
            // 预过滤条目已分配身份并通过校验，写库只转换持久字段，提交后缓存可复用同一事实。
            snapshot = new ProjectDataReader(writer).read_snapshot(project_path);
          },
        );

        saved_assets = parsed_draft.files.length; // 激活失败仍由外层回执保留已经提交的资产数量。
        const response = await this.activate_project(project_path, snapshot);
        this.default_preset_reader.log_loaded_names(default_preset_input.loaded_names);
        if (remote_import !== null) await this.commit_remote_snapshot(remote_import, project_path);
        return {
          ...response,
          source_operation: {
            saved_assets: parsed_draft.files.length,
            directory_changes: parsed_draft.directory_changes,
          },
        };
      } catch (error) {
        if (signal.aborted) throw error;
        throw source_operation_error(error, parsed_draft.directory_changes, saved_assets);
      }
    } finally {
      await remote_import?.dispose();
    }
  }

  /** 小说地址导入依赖唯一的远端端口；未装配说明组合根缺失。 */
  private async prepare_remote_import(
    url: string,
    signal: AbortSignal,
    options: { translations?: boolean },
  ): Promise<RemoteNovelImport> {
    if (this.remote_import === null) {
      throw new AppErrors.AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "remote_import_port_missing" },
      });
    }
    return await this.remote_import.prepare_import(url, signal, options);
  }

  /**
   * 工程事实已经提交，快照失败只影响下一次同步精度；返回已提交错误让界面重试。
   */
  private async commit_remote_snapshot(
    remote_import: RemoteNovelImport,
    project_path: string,
  ): Promise<void> {
    try {
      await remote_import.commit_snapshot(project_path);
    } catch (cause) {
      throw new AppErrors.AppError("data.committed_sync_failed", {
        cause,
        public_details: { committed: true, action: "write_remote_snapshot" },
        diagnostic_context: { operation: "write_remote_snapshot_after_commit" },
      });
    }
  }

  /**
   * 为当前 loaded 工程一次性应用领域任务输入，CLI 无需理解 Store 或物理 meta。
   */
  public async apply_task_input(input: ProjectTaskInput): Promise<ProjectWriteResult> {
    return await this.runtime_gate.run_project_write(async () => {
      const project_path = this.session_state.require_loaded_project_path();
      const section_revisions = build_section_revisions_from_meta(
        await this.database.get_all_meta(project_path),
      );
      return await this.write_store.apply_task_input({
        projectPath: project_path,
        expectedSectionRevisions: {
          quality: section_revisions.quality ?? 0,
          prompts: section_revisions.prompts ?? 0,
        },
        input,
      });
    });
  }

  /**
   * 默认预设显式输入在新建事务内落库，不把数据库写闭包泄漏给读取器。
   */
  private write_default_presets(
    writer: ProjectDatabaseAccess,
    project_path: string,
    input: ProjectDefaultPresetInput,
  ): void {
    writer.set_meta(project_path, "glossary_enable", true);
    writer.set_meta(project_path, "text_preserve_mode", input.text_preserve_mode);
    for (const rule of input.quality_rules) {
      const storage = resolve_project_quality_rule_storage(rule.kind);
      writer.set_rules(project_path, storage.database_type, rule.entries as unknown as JsonValue[]);
      if (storage.enabled_meta_key !== null && rule.enabled !== null) {
        writer.set_meta(project_path, storage.enabled_meta_key, rule.enabled);
      }
      if (storage.mode_meta_key !== null && rule.mode !== null) {
        writer.set_meta(project_path, storage.mode_meta_key, rule.mode);
      }
      writer.set_meta(project_path, storage.revision_meta_key, INITIAL_PRESET_REVISION);
    }
    if (input.translation_prompt !== null) {
      const prompt = input.translation_prompt;
      const storage = resolve_project_prompt_storage();
      writer.set_rule_text(project_path, storage.database_type, prompt.text);
      writer.set_meta(project_path, storage.enabled_meta_key, prompt.enabled);
      writer.set_meta(project_path, storage.revision_meta_key, INITIAL_PRESET_REVISION);
    }
  }

  /**
   * 新建工程提交不接受旧前端事实字段，避免恢复渲染进程写库能力
   */
  private assert_no_legacy_create_commit_fields(body: JsonRecord): void {
    for (const field of [
      "draft",
      "files",
      "items",
      "translation_extras",
      "prefilter_config",
      "parsed_items",
      "file_record",
      "project_settings",
    ]) {
      if (Object.hasOwn(body, field)) {
        throw new AppErrors.AppError("request.validation_failed", {
          diagnostic_context: { reason: "legacy_create_commit_field", field },
        });
      }
    }
  }

  /**
   * 新建项目使用请求中的初始语言，预过滤开关读取当前应用设置。
   */
  private read_create_project_settings(value: JsonValue | undefined): ProjectSettingsSnapshot {
    return {
      ...DEFAULT_PROJECT_LANGUAGE_SETTINGS,
      ...parse_project_language_patch(value ?? {}),
      ...read_app_prefilter_settings(this.app_setting_service.read_setting()),
    };
  }

  /**
   * 候选来源均未取得可靠原稿时阻断。没有候选来源的显式空工程仍允许创建。
   */
  private assert_create_commit_has_importable_files(draft: SourceFileProjectDraft): void {
    if (draft.files.length > 0 || draft.failures.length === 0) {
      return;
    }
    throw new AppErrors.AppError("file.parse_failed", {
      diagnostic_context: { reason: "all_source_files_parse_failed" },
    });
  }

  /** 新建工程诊断逐条记录来源失败与未提取脚本的位置。 */
  private log_create_commit_parse_diagnostics(draft: SourceFileProjectDraft): void {
    log_source_file_diagnostics({
      failures: draft.failures,
      warnings: draft.warnings,
      log_manager: this.log_manager,
      source: "project-lifecycle",
    });
  }

  /**
   * 新建预过滤直接消费解析草稿，在此校验并转换条目字段。
   */
  private compute_create_project_prefilter_output(args: {
    draft: SourceFileProjectDraft;
    settings: ProjectSettingsSnapshot;
  }): ProjectPrefilterWriteOutput {
    return compute_project_prefilter_write({
      state: {
        files: Object.fromEntries(args.draft.files.map((file) => [file.rel_path, file])),
        items: Object.fromEntries(
          args.draft.items.map((item) => {
            const record = this.normalize_public_item(item);
            return [String(record.item_id), record];
          }),
        ),
      },
      ...this.build_prefilter_input(args.settings),
    });
  }

  /** 站点 GPT 译文是简体中文，只在项目目标语言为简体中文时沿用。 */
  private apply_remote_import_translations(
    output: ProjectPrefilterWriteOutput,
    remote_import: RemoteNovelImport | null,
    settings: ProjectSettingsSnapshot,
  ): ProjectPrefilterWriteOutput {
    if (remote_import === null || settings.target_language !== "ZH") return output;
    return apply_remote_translations(
      output,
      remote_import.translations,
      remote_import.binding.asset_path,
    );
  }

  /** 预过滤计算只消费源语言与 MTool 开关。 */
  private build_prefilter_input(
    settings: ProjectSettingsSnapshot,
  ): Pick<ProjectPrefilterWriteInput, "source_language" | "mtool_optimizer_enable"> {
    return {
      source_language: settings.source_language,
      mtool_optimizer_enable: settings.mtool_optimizer_enable,
    };
  }

  /**
   * 新建工程解析使用本次选择的项目语言
   */
  private create_format_service(languages: ProjectLanguageSettings): FileFormatService {
    return new FileFormatService(
      this.game_directory_operations,
      {
        target_language: languages.target_language,
      },
      this.pdf_execution,
      this.native_fs,
      this.game_prepare_execution,
    );
  }

  /**
   * 解析和持久化条目先通过公开 DTO 校验，再参与状态计算。
   */
  private normalize_public_item(value: unknown): ProjectItemPublicRecord {
    const public_item = normalize_project_item_public_record(value);
    if (public_item === null) {
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: {
          reason: "parsed_item_incomplete",
          missing_fields: collect_project_item_missing_public_fields(value),
        },
      });
    }
    return public_item;
  }

  /**
   * 卸载公开工程会话，并释放 database 缓存句柄
   */
  public async unload_project(): Promise<JsonRecord> {
    return await this.runtime_gate.run_project_write(async () => {
      const state = this.session_state.snapshot();
      if (state.loaded && state.projectPath !== "") {
        await this.finish_project_close(
          state.projectPath,
          async () => {
            this.cache.clearProject(state.projectPath);
            await this.session_state.clear();
            if (state.temporary) {
              await this.try_remove_temporary_project_file(state.projectPath);
            }
          },
          undefined,
          { remove_workspace: state.temporary },
        );
      } else {
        await this.session_state.clear();
      }
      return {
        project: {
          path: "",
          loaded: false,
          temporary: false,
        },
      };
    });
  }

  /**
   * 重命名已关闭最近工程或当前空闲工程的 `.lg` 文件，并同步最近列表、远端快照与会话登记。
   */
  public async rename_project(
    body: JsonRecord,
  ): Promise<SettingsSnapshotResponse & { project?: JsonRecord }> {
    return await this.runtime_gate.run_project_write(async () => {
      const requested_path = body["path"];
      const new_name = body["new_name"];
      if (typeof requested_path !== "string" || requested_path === "") {
        throw new AppErrors.AppError("request.validation_failed", {
          public_details: { field: "path" },
        });
      }
      if (typeof new_name !== "string") {
        throw new AppErrors.AppError("request.validation_failed", {
          public_details: { field: "new_name" },
        });
      }
      validate_file_name(new_name, { field: "new_name" });

      const session = this.session_state.snapshot();
      const loaded_identity =
        session.loaded && session.projectPath !== ""
          ? this.build_path_identity_key(session.projectPath)
          : null;
      const requested_exists = this.native_fs.exists(requested_path);
      const is_current_project =
        loaded_identity !== null &&
        (this.build_path_identity_key(requested_path) === loaded_identity ||
          (requested_exists &&
            this.build_path_identity_key(this.native_fs.real_path(requested_path)) ===
              loaded_identity));

      if (is_current_project) {
        if (session.temporary) {
          throw new AppErrors.AppError("request.validation_failed", {
            public_details: { field: "path" },
            diagnostic_context: { reason: "temporary_project_must_save" },
          });
        }
        return await this.rename_current_project(session.projectPath, requested_path, new_name);
      }

      if (!this.app_setting_service.has_recent_project(requested_path) || !requested_exists) {
        throw new AppErrors.AppError("project.not_found");
      }
      const project_path = this.native_fs.real_path(requested_path);
      if (
        path.extname(project_path).toLowerCase() !== PROJECT_FILE_EXTENSION ||
        !this.native_fs.stat(project_path).isFile()
      ) {
        throw new AppErrors.AppError("request.validation_failed", {
          public_details: { field: "path" },
        });
      }

      if (this.find_project_owner !== null) {
        const source_owner = await this.find_project_owner(project_path);
        if (source_owner !== null && !source_owner.current) {
          throw new AppErrors.AppError("project.already_open", {
            public_details: { pid: source_owner.pid },
          });
        }
      }

      const target_path = path.join(path.dirname(project_path), new_name + PROJECT_FILE_EXTENSION);
      if (target_path === project_path) {
        return this.app_setting_service.read_settings_snapshot();
      }

      const source_identity = this.build_path_identity_key(project_path);
      if (
        this.find_project_owner !== null &&
        this.build_path_identity_key(target_path) !== source_identity
      ) {
        const target_owner = await this.find_project_owner(target_path);
        if (target_owner !== null) {
          throw new AppErrors.AppError("project.already_exists");
        }
      }

      return await this.run_with_project_lock(project_path, async () => {
        await this.database.move_project_file(project_path, target_path);
        const snapshot_moved = this.try_move_remote_snapshot(project_path, target_path);

        let recent_changed = false;
        try {
          // 数据库队列等待期间，最近记录可能被移除。设置服务按提交时的列表更新。
          recent_changed = this.app_setting_service.replace_recent_project_path(
            requested_path,
            target_path,
            { require_existing: true },
          );
        } catch (error) {
          try {
            await this.database.move_project_file(target_path, project_path);
            if (snapshot_moved) this.try_rollback_remote_snapshot(target_path, project_path);
          } catch (cleanup) {
            throw new AppErrors.AppError("data.committed_sync_failed", {
              message: `The project was renamed, but its recent entry could not be updated. Project file: ${target_path}`,
              cause: new AggregateError([error, cleanup], "Project rename rollback failed."),
              public_details: { committed: true, path: target_path },
            });
          }
          if (AppErrors.is_app_error(error)) throw error;
          throw new AppErrors.AppError("file.io_failed", { cause: error });
        }
        if (recent_changed) this.app_setting_service.publish_settings_changed(["recent_projects"]);
        return this.app_setting_service.read_settings_snapshot();
      });
    });
  }

  /**
   * 当前已打开且空闲的工程改名：先预检目标，再经由标准关闭链路收尾 WAL、搬迁文件并重挂会话。
   */
  private async rename_current_project(
    loaded_path: string,
    requested_path: string,
    new_name: string,
  ): Promise<SettingsSnapshotResponse & { project?: JsonRecord }> {
    if (!this.native_fs.exists(loaded_path)) {
      throw new AppErrors.AppError("project.not_found");
    }
    const project_path = this.native_fs.real_path(loaded_path);
    if (
      path.extname(project_path).toLowerCase() !== PROJECT_FILE_EXTENSION ||
      !this.native_fs.stat(project_path).isFile()
    ) {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: "path" },
      });
    }

    const target_path = path.join(path.dirname(project_path), new_name + PROJECT_FILE_EXTENSION);
    if (target_path === project_path) {
      return {
        ...this.app_setting_service.read_settings_snapshot(),
        ...this.build_loaded_project_response(project_path, this.cache.languages.readBlock()),
      };
    }

    const source_identity = this.build_path_identity_key(project_path);
    if (
      this.find_project_owner !== null &&
      this.build_path_identity_key(target_path) !== source_identity
    ) {
      const target_owner = await this.find_project_owner(target_path);
      if (target_owner !== null) {
        throw new AppErrors.AppError("project.already_exists");
      }
    }
    // 关闭活会话前先预检目标和副文件，常见撞名不触发停服重开。
    this.database.check_rename_project_target(project_path, target_path);

    const recent_path = this.app_setting_service.has_recent_project(requested_path)
      ? requested_path
      : this.app_setting_service.has_recent_project(loaded_path)
        ? loaded_path
        : project_path;

    return await this.run_with_project_lock(project_path, async () => {
      let file_committed = false;
      return await this.finish_project_close(
        loaded_path,
        async (release_barriers) => {
          await this.database.move_project_file(project_path, target_path);
          const snapshot_moved = this.try_move_remote_snapshot(project_path, target_path);
          const next_path = this.native_fs.real_path(target_path);

          let recent_changed = false;
          try {
            // 已打开工程的身份由活跃会话提供，不强求它仍在最近工程列表中。
            recent_changed = this.app_setting_service.replace_recent_project_path(
              recent_path,
              next_path,
              { require_existing: false },
            );
          } catch (error) {
            try {
              await this.database.move_project_file(next_path, project_path);
              if (snapshot_moved) this.try_rollback_remote_snapshot(next_path, project_path);
            } catch (cleanup) {
              file_committed = true;
              release_barriers();
              await this.clear_session_after_committed_rename(loaded_path);
              throw new AppErrors.AppError("data.committed_sync_failed", {
                message: `The project was renamed, but its recent entry could not be updated. Project file: ${next_path}`,
                cause: new AggregateError([error, cleanup], "Project rename rollback failed."),
                public_details: { committed: true, path: next_path, action: "reload_project" },
              });
            }
            if (AppErrors.is_app_error(error)) throw error;
            throw new AppErrors.AppError("file.io_failed", { cause: error });
          }

          file_committed = true;
          // 大小写改名在 Windows 上共享同一路径键，重读新路径前必须先解除旧路径屏障。
          release_barriers();
          try {
            const snapshot = await this.database.read(next_path, (reader) =>
              new ProjectDataReader(reader).read_snapshot(next_path),
            );
            this.cache.clearProject(loaded_path);
            this.cache.installProject(next_path, snapshot);
            await this.session_state.mark_loaded(next_path);
            return {
              ...this.app_setting_service.read_settings_snapshot(),
              ...this.build_loaded_project_response(next_path, snapshot.languages),
            };
          } catch (cause) {
            await this.clear_session_after_committed_rename(loaded_path);
            throw new AppErrors.AppError("data.committed_sync_failed", {
              cause,
              public_details: { committed: true, path: next_path, action: "reload_project" },
            });
          } finally {
            if (recent_changed) {
              this.app_setting_service.publish_settings_changed(["recent_projects"]);
            }
          }
        },
        async () => {
          if (!file_committed) {
            await this.restore_after_publish_failure(loaded_path);
          }
        },
      );
    });
  }

  /** 文件已落盘到新路径但重挂失败时卸载旧会话，避免缓存和实例登记继续指向已移走路径。 */
  private async clear_session_after_committed_rename(previous_path: string): Promise<void> {
    try {
      this.cache.clearProject(previous_path);
    } catch {
      // 卸载清理不覆盖主错误。
    }
    try {
      await this.session_state.clear();
    } catch {
      // 卸载清理不覆盖主错误。
    }
  }

  /** 快照迁移失败不阻断改名，下次远端同步按缺失基线安全回退。 */
  private try_move_remote_snapshot(source_path: string, target_path: string): boolean {
    try {
      return this.remote_snapshots?.move(source_path, target_path) ?? false;
    } catch (error) {
      this.log_manager.warning("工程改名后迁移远端快照失败。", {
        source: "project",
        error,
      });
      return false;
    }
  }

  /** 远端快照回滚失败不覆盖主回滚结果。 */
  private try_rollback_remote_snapshot(source_path: string, target_path: string): void {
    try {
      this.remote_snapshots?.move(source_path, target_path);
    } catch {
      // 回滚阶段仅做尽力恢复，不覆盖主失败原因。
    }
  }

  /** 有跨进程文件锁时在锁内执行磁盘搬迁，避免与远端同步等跨进程写入冲突。 */
  private async run_with_project_lock<T>(
    project_path: string,
    action: () => Promise<T>,
  ): Promise<T> {
    if (this.project_lock === null) return await action();
    return await this.project_lock.run(project_path, action);
  }

  /** B 已提交但发布未完成：用 A 的已提交事实恢复缓存、Agent 和登记，不重放 B。 */
  private async restore_after_publish_failure(
    project_path: string,
    temporary = false,
  ): Promise<void> {
    try {
      const snapshot = await this.database.read(project_path, (reader) =>
        new ProjectDataReader(reader).read_snapshot(project_path),
      );
      this.cache.installProject(project_path, snapshot);
      await this.session_state.mark_loaded(project_path, { temporary });
    } catch (error) {
      // 无法恢复时宁可卸载，也不留下指向不同工程的缓存与会话。
      const failures = [error];
      try {
        this.cache.clearProject();
      } catch (cleanup) {
        failures.push(cleanup);
      }
      try {
        await this.session_state.clear();
      } catch (cleanup) {
        failures.push(cleanup);
      }
      this.log_manager.error("切换工程失败后无法恢复原会话。", {
        source: "project",
        error: new AggregateError(failures, "Project session recovery failed."),
      });
    }
  }

  /** Gateway、Agent 与缓存均已停止，不再有写入或正文读取可重开句柄。 */
  public async checkpoint_project_on_shutdown(): Promise<void> {
    const { loaded, projectPath, temporary } = this.session_state.snapshot();
    if (!loaded) return;
    await this.database.close_project(projectPath);
    if (temporary) {
      await this.try_remove_temporary_project_file(projectPath);
    }
  }

  /** 未转正的临时工程文件由本进程静默清理；删除失败只记录告警，后续仍由实例目录回收兜底。 */
  private async try_remove_temporary_project_file(project_path: string): Promise<void> {
    try {
      await this.database.remove_project_file(project_path);
    } catch (error) {
      this.log_manager.warning("清理未转正临时工程文件失败。", {
        source: "project",
        error,
        context: { project_path },
      });
    }
  }

  /** 规范化临时工程转正目标路径，校验目标文件名合法并保证以 `.lg` 结尾。 */
  private normalize_temporary_save_target_path(raw_path: string): string {
    const resolved = path.resolve(raw_path);
    const parsed = path.parse(resolved);
    const has_lg_ext = parsed.ext.toLowerCase() === PROJECT_FILE_EXTENSION;
    const stem = has_lg_ext ? parsed.name : parsed.base;
    validate_file_name(stem, { field: "path" });
    return has_lg_ext ? resolved : path.join(parsed.dir, `${stem}${PROJECT_FILE_EXTENSION}`);
  }

  /** 严格模式检查目标路径是否已被文件、副文件或其他运行中窗口占用。 */
  private async validate_exact_save_target(
    source_path: string,
    target_path: string,
  ): Promise<string> {
    this.database.check_rename_project_target(source_path, target_path);
    if (this.find_project_owner !== null) {
      const owner = await this.find_project_owner(target_path);
      if (owner !== null) {
        throw new AppErrors.AppError("project.already_exists");
      }
    }
    return target_path;
  }

  /** 自动转正模式遇撞名时从 `_2` 起顺序寻找首个空闲且未被其他窗口占用的目标路径。 */
  private async resolve_available_save_target(target_path: string): Promise<string> {
    const parsed = path.parse(target_path);
    const extension = parsed.ext === "" ? PROJECT_FILE_EXTENSION : parsed.ext;
    let candidate = target_path;
    let sequence = 1;
    while (await this.is_save_target_occupied(candidate)) {
      sequence += 1;
      candidate = path.join(parsed.dir, `${parsed.name}_${sequence.toString()}${extension}`);
    }
    return candidate;
  }

  private async is_save_target_occupied(candidate: string): Promise<boolean> {
    if (this.native_fs.exists(candidate)) return true;
    if (
      TEMPORARY_PROJECT_SIDECAR_SUFFIXES.some((suffix) => this.native_fs.exists(candidate + suffix))
    ) {
      return true;
    }
    if (this.find_project_owner !== null) {
      const owner = await this.find_project_owner(candidate);
      if (owner !== null) return true;
    }
    return false;
  }

  /** 到 checkpoint 成功之前，不撤下 A 的缓存事实、公开状态或登记。 */
  private async finish_project_close<T>(
    project_path: string,
    publish: (release_barriers: () => void) => Promise<T>,
    on_publish_failure?: () => Promise<void>,
    options: { remove_workspace?: boolean } = {},
  ): Promise<T> {
    const resume_session_reads = this.session_state.suspend_session_reads(project_path);
    let resume_reads = (): void => undefined;
    let resume_database_access = (): void => undefined;
    let barriers_released = false;
    const release_barriers = (): void => {
      if (barriers_released) return;
      barriers_released = true;
      resume_database_access();
      resume_reads();
      resume_session_reads();
    };
    const participant = this.close_participant;
    let participant_suspended = false;
    try {
      resume_reads = await this.cache.pauseProjectReads(project_path);
      if (participant !== null) {
        participant_suspended = true;
        await participant.suspend(options);
      }
      await this.release_project_resources(project_path);
      // 须在 Agent 收尾写盘和摘要资源释放后再开启存储层屏障，阻止并发读取重开旧库。
      resume_database_access = this.database.suspend_project_access(project_path);
      await this.database.close_project(project_path);
    } catch (error) {
      release_barriers();
      if (participant_suspended && participant !== null) {
        try {
          await participant.resume(project_path);
        } catch (recovery) {
          this.log_manager.error("工程关闭失败后无法恢复 Agent 会话。", {
            source: "project",
            error: recovery,
          });
        }
      }
      throw error;
    }
    try {
      return await publish(release_barriers);
    } catch (error) {
      // 发布失败恢复原工程快照前先解除屏障，避免恢复读取被自身拦截。
      release_barriers();
      await on_publish_failure?.();
      throw error;
    } finally {
      release_barriers();
    }
  }

  /**
   * 读取 .lg 摘要预览，不加载工程会话
   */
  public async get_project_preview(body: JsonRecord): Promise<ProjectPreviewResponse> {
    const project_path = this.require_body_string(body, "path");
    return { preview: await this.database.read_project_preview(project_path) };
  }

  /**
   * 汇总可导入源文件总数和互斥格式命中数，不向 renderer 暴露本地文件路径
   */
  public async summarize_source_files(body: JsonRecord): Promise<ProjectSourceFileSummary> {
    const source_paths = this.normalize_source_paths(body["source_paths"]);
    // 来源摘要只统计格式命中，项目语言尚未选择时使用默认值。
    return this.create_format_service(DEFAULT_PROJECT_LANGUAGE_SETTINGS).summarize_source_files(
      source_paths,
    );
  }

  /**
   * 构建项目语言、预过滤处理记录与进度 meta
   */
  private build_project_settings_meta(args: {
    project_settings: ProjectSettingsSnapshot;
    prefilter_output: ProjectPrefilterWriteOutput;
  }): MutableJsonRecord {
    return {
      source_language: args.project_settings.source_language,
      target_language: args.project_settings.target_language,
      mtool_optimizer_enable: args.project_settings.mtool_optimizer_enable,
      prefilter_config: args.prefilter_output.prefilter_config as unknown as JsonValue,
      translation_extras: args.prefilter_output.translation_extras as unknown as JsonValue,
    };
  }

  /**
   * 判断项目是否缺少开关处理记录，缺字段时必须触发预过滤对齐
   */
  private is_setting_mirror_missing(meta: JsonRecord, key: AppPrefilterSettingKey): boolean {
    return !(key in meta) && !(key in read_json_record(meta["prefilter_config"]));
  }

  /**
   * 新建工程名优先使用第一个源路径名称，否则使用输出文件名
   */
  private build_project_name(source_paths: string[], project_path: string): string {
    const seed_path = source_paths[0] ?? project_path;
    return path.basename(seed_path);
  }

  /**
   * 新建工程默认路径若已存在，则追加时间戳生成旁路文件，避免覆盖已有 .lg。
   */
  private resolve_create_project_path(project_path: string): string {
    if (!this.native_fs.exists(project_path)) {
      return project_path;
    }
    const parsed_path = path.parse(project_path);
    const extension = parsed_path.ext === "" ? ".lg" : parsed_path.ext;
    const timestamp_suffix = this.build_file_timestamp_suffix();
    const timestamped_path = path.join(
      parsed_path.dir,
      `${parsed_path.name}_${timestamp_suffix}${extension}`,
    );
    if (!this.native_fs.exists(timestamped_path)) {
      return timestamped_path;
    }
    let sequence = 2;
    let sequence_path = this.build_project_sequence_path(
      parsed_path,
      timestamp_suffix,
      extension,
      sequence,
    );
    while (this.native_fs.exists(sequence_path)) {
      sequence += 1;
      sequence_path = this.build_project_sequence_path(
        parsed_path,
        timestamp_suffix,
        extension,
        sequence,
      );
    }
    return sequence_path;
  }

  /**
   * 项目文件撞名后缀使用和前端展示一致的本地时间格式。
   */
  private build_file_timestamp_suffix(): string {
    const now = new Date();
    const pad = (value: number): string => value.toString().padStart(2, "0");
    return `${now.getFullYear().toString()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
      now.getHours(),
    )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  }

  /**
   * 同秒撞名时追加递增序号，保证自动路径不会覆盖已有工程。
   */
  private build_project_sequence_path(
    parsed_path: path.ParsedPath,
    timestamp_suffix: string,
    extension: string,
    sequence: number,
  ): string {
    return path.join(
      parsed_path.dir,
      `${parsed_path.name}_${timestamp_suffix}_${sequence.toString()}${extension}`,
    );
  }

  /**
   * 构建包含已提交项目语言的 loaded 响应
   */
  private build_loaded_project_response(
    project_path: string,
    languages: ProjectLanguageSettings,
    temporary = false,
  ): JsonRecord {
    return {
      project: {
        path: project_path,
        loaded: true,
        temporary,
        languages,
      },
    };
  }

  /**
   * 归一 source_paths，保持用户选择顺序和去重语义一致
   */
  private normalize_source_paths(value: JsonValue | undefined): string[] {
    const normalized_paths: string[] = [];
    const seen_keys = new Set<string>();
    for (const raw_path of this.normalize_string_list(value)) {
      const path_key = this.build_path_identity_key(raw_path);
      if (seen_keys.has(path_key)) {
        continue;
      }
      seen_keys.add(path_key);
      normalized_paths.push(raw_path);
    }
    return normalized_paths;
  }

  /**
   * 归一字符串列表，路径类 API 只接受非空字符串
   */
  private normalize_string_list(value: JsonValue | undefined): string[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .filter((item): item is string => typeof item === "string")
      .filter((item) => item.trim() !== "");
  }

  /**
   * 构造跨平台路径身份 key，Windows 下按文件系统大小写不敏感处理
   */
  private build_path_identity_key(source_path: string): string {
    return this.native_fs.to_identity_path(source_path);
  }

  /**
   * 校验请求体字符串字段并裁剪首尾空白，避免空 path 建库或与会话路径失配。
   */
  private require_body_string(body: JsonRecord, key: string): string {
    const value = body[key];
    if (typeof value !== "string" || value.trim() === "") {
      throw new AppErrors.AppError("request.validation_failed");
    }
    return value.trim();
  }

  /**
   * 读取可选字符串；字段存在但不是非空字符串时按请求错误处理。
   */
  private read_optional_body_string(body: JsonRecord, key: string): string | null {
    if (!Object.hasOwn(body, key)) return null;
    const value = body[key];
    if (typeof value !== "string" || value.trim() === "") {
      throw new AppErrors.AppError("request.validation_failed", {
        public_details: { field: key },
      });
    }
    return value.trim();
  }

  /**
   * 生成更新时间戳，复用 ISO 字符串让 服务层与 database 摘要可排序
   */
  private build_timestamp(): string {
    return new Date().toISOString();
  }
}
