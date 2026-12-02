import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compare_app_version, parse_app_version } from "../../shared/app-version";
import type { ProjectPreview } from "../../shared/project-preview";
import type { JsonRecord } from "../../domain/json";
import { read_project_file_version } from "./project-file-version";
import { read_project_preview } from "./project-preview";
import { DatabaseSync } from "node:sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import * as AppErrors from "../../shared/error";
import { database_error, database_cleanup_error } from "./database-error";
import { run_project_database_migrations } from "../migration/database-migrations";
import { ZstdTool } from "./zstd-tool";
import { AgentChatStorage } from "./agent-chat-storage";
import { ProjectDatabaseAccess } from "./project-database-access";
import { AgentDatabaseAccess } from "./agent-database-access";
export { ProjectDatabaseAccess } from "./project-database-access";
export type {
  ProjectDatabaseWrite,
  ProjectAssetRecord,
  ProjectItemTranslationWrite,
  ProjectItemWindow,
  ProjectItemWindowBudget,
} from "./project-database-access";
const SQLITE_AUTO_VACUUM_FULL = 1; // SQLite 的 FULL 物理回收模式。
const SQLITE_BUSY_TIMEOUT_MS = 5000; // 版本查询与 WAL 配置均受等待上限约束。
const SQLITE_WAL_SUFFIX = "-wal";
const SQLITE_SIDECAR_SUFFIXES = [SQLITE_WAL_SUFFIX, "-shm"] as const; // WAL 与 SQLite 共享内存索引。
const PROJECT_FILE_SUFFIXES = ["", ...SQLITE_SIDECAR_SUFFIXES] as const; // 替换和删除同时处理主文件、WAL 与共享索引。
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:$/;
const WINDOWS_EXTENDED_UNC_PREFIX = /^\\\\\?\\UNC\\/i;

function encode_windows_uri_segments(rest: string, preserve_drive_prefix: boolean): string {
  return rest
    .split(/[\\/]/)
    .map((segment, index) =>
      preserve_drive_prefix && index === 0 && WINDOWS_DRIVE_PREFIX.test(segment)
        ? segment
        : encodeURIComponent(segment),
    )
    .join("/");
}

/**
 * 为 SQLite 构造跨平台 `file:` URI，保留 Windows 命名空间长路径并将 UNC 折叠到空 authority 路径中。
 * 直接按段编码而非经由 `pathToFileURL` 改写 hostname，避免 Node 在 `localhost` 或非 ASCII UNC 主机名下偏离 SQLite URI 规则。
 */
export function build_sqlite_file_uri(
  native_path: string,
  params: Readonly<Record<string, string>>,
  is_windows: boolean,
): URL {
  let uri: URL;
  if (!is_windows) {
    uri = pathToFileURL(native_path);
  } else if (WINDOWS_EXTENDED_UNC_PREFIX.test(native_path)) {
    uri = new URL(`file:////%3F/UNC/${encode_windows_uri_segments(native_path.slice(8), false)}`);
  } else if (native_path.startsWith("\\\\?\\")) {
    uri = new URL(`file:////%3F/${encode_windows_uri_segments(native_path.slice(4), true)}`);
  } else if (native_path.startsWith("\\\\")) {
    uri = new URL(`file:////${encode_windows_uri_segments(native_path.slice(2), false)}`);
  } else {
    uri = new URL(`file:///${encode_windows_uri_segments(native_path, true)}`);
  }
  for (const [key, value] of Object.entries(params)) {
    uri.searchParams.set(key, value);
  }
  return uri;
}
/**
 * `write` 启用写入。`query` 在调用方确认前禁止写入。
 * `read_only` 关闭时不会合并 WAL，也不会清理自己创建的副文件。
 */
type ProjectConnectionMode = "write" | "query" | "read_only" | "checkpoint";
/** 关闭失败的连接仍由数据库层持有，以便再次回收。 */
interface ProjectDatabaseConnectionRecord {
  readonly identity_key: string;
  readonly normalized_path: string;
  readonly db: DatabaseSync;
  readonly access: NodeSqliteDatabase;
}
/** 工程队列独立于物理连接，等待中的工作不会提前打开 SQLite。 */
export class ProjectDatabase {
  private readonly connection_records = new Map<string, ProjectDatabaseConnectionRecord>(); // 保存在途及关闭失败的连接。
  private readonly queues = new Map<string, Promise<void>>(); // 完成屏障独立于连接寿命。
  private readonly storage_maintenance_deferred_paths = new Set<string>(); // 整理失败在当前实例内暂缓。
  private readonly suspended_access_paths = new Map<string, number>(); // 关闭与发布窗口内按路径身份拒绝非 checkpoint 访问。
  /** 提前核对资产压缩能力，使工程入口及时报告运行环境缺失。 */
  public constructor(
    private readonly current_app_version: string,
    private readonly native_fs: NativeFs = default_native_fs,
  ) {
    if (!ZstdTool.isRuntimeAvailable()) throw new AppErrors.AppError("runtime.capability_missing");
  }
  /** 统一按平台路径身份建键，避免 Windows 大小写差异拆散同工程队列与屏障。 */
  private path_key(project_path: string): string {
    return this.native_fs.to_identity_path(project_path);
  }
  /** 关闭与发布窗口内拒绝非 checkpoint 访问，避免并发读取重开句柄并拉起 WAL 副文件。 */
  public suspend_project_access(project_path: string): () => void {
    const key = this.path_key(project_path);
    this.suspended_access_paths.set(key, (this.suspended_access_paths.get(key) ?? 0) + 1);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const remaining = (this.suspended_access_paths.get(key) ?? 0) - 1;
      if (remaining > 0) this.suspended_access_paths.set(key, remaining);
      else this.suspended_access_paths.delete(key);
    };
  }
  /** 失败交给调用者，队列保留完成屏障，让后续批次仍可执行。 */
  private async schedule<T>(project_path: string, operation: () => Promise<T>): Promise<T> {
    const key = this.path_key(project_path);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.queues.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    }
  }
  /** 等待已受理批次后，重试回收关闭失败留下的连接。 */
  public async close(): Promise<void> {
    await Promise.all(this.queues.values());
    const errors: unknown[] = [];
    for (const record of this.connection_records.values()) {
      try {
        this.close_connection_record(record);
      } catch (error) {
        errors.push(error);
      }
    }
    this.storage_maintenance_deferred_paths.clear();
    if (errors.length)
      throw new AggregateError(errors, "Failed to close project database connections.");
  }
  /** 工程可能没有缓存连接，但已提交 WAL 仍可能没有回写。独立排队并显式确认结果。 */
  public async close_project(project_path: string): Promise<void> {
    await this.use_connection(
      project_path,
      async ({ db, normalized_path }) => {
        const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        const busy = checkpoint?.["busy"];
        const log = checkpoint?.["log"];
        const checkpointed = checkpoint?.["checkpointed"];
        if (
          busy === 0 &&
          ((log === 0 && checkpointed === 0) || (log === -1 && checkpointed === -1))
        ) {
          return; // WAL 已截空；非 WAL 工程则没有待回写帧。
        }
        throw new AppErrors.AppError(busy === 1 ? "database.busy" : "runtime.internal_invariant", {
          diagnostic_context: {
            operation: "checkpoint_on_close",
            project: AppErrors.summarize_log_error_path(normalized_path),
            ...(typeof busy === "number" ? { busy } : {}),
            ...(typeof log === "number" ? { log } : {}),
            ...(typeof checkpointed === "number" ? { checkpointed } : {}),
          },
        });
      },
      false,
      "checkpoint",
    );
  }
  /** 同一工程批次先查询版本，确认满足后才启用写入和迁移。 */
  public async prepare(
    project_path: string,
    confirmed_target_app_version?: unknown,
  ): Promise<void> {
    await this.use_connection(
      project_path,
      async (record) => {
        const target = read_project_file_version(record.db);
        const current = parse_app_version(this.current_app_version)!;
        if (
          target &&
          compare_app_version(target, current) > 0 &&
          confirmed_target_app_version !== target.value
        ) {
          throw new AppErrors.AppError("project.newer_app_version", {
            public_details: {
              target_app_version: target.value,
              current_app_version: current.value,
            },
          });
        }
        this.enable_project_writes(record);
        try {
          run_project_database_migrations(record.db, this.current_app_version);
        } catch (error) {
          throw database_error(error, project_path, "migration");
        }
        this.apply_project_storage_mode(record.identity_key, record.db);
      },
      true,
      "query",
    );
  }
  /** 概览查询共享工程队列，读取事务使多条 SQL 消费同一快照。 */
  public read_project_preview(project_path: string): Promise<ProjectPreview> {
    return this.use_connection(
      project_path,
      async (record) => {
        record.db.exec("BEGIN");
        try {
          const preview = read_project_preview(record.db);
          record.db.exec("COMMIT");
          return preview;
        } catch (error) {
          try {
            record.db.exec("ROLLBACK");
          } catch (cleanup) {
            throw database_cleanup_error(error, cleanup);
          }
          throw error;
        }
      },
      false,
      "query",
    );
  }
  /** 导出包含 WAL 已提交数据的一致快照。调用方负责清理目标文件。 */
  public export_snapshot(project_path: string, output_path: string): Promise<void> {
    return this.schedule(project_path, () => {
      // 遗留 WAL 用只读连接保留原工程字节。无 WAL 时用可写连接清理本次打开创建的副文件。
      const mode = this.native_fs.exists(project_path + SQLITE_WAL_SUFFIX) ? "read_only" : "query";
      return this.execute_connection(
        project_path,
        async (record) => {
          if (mode === "query") record.db.exec("PRAGMA query_only=OFF"); // `query_only` 同样阻止写出目标文件。
          record.db.prepare("VACUUM INTO ?").run(this.native_fs.to_native_path(output_path));
        },
        false,
        mode,
      );
    });
  }
  /** 已关闭的工程也可能留有 WAL；搬迁在收尾后兼容跨文件系统。 */
  public move_project_file(source_path: string, target_path: string): Promise<void> {
    return this.schedule(source_path, async () => {
      const record = this.connection_records.get(this.path_key(source_path));
      if (record) this.close_connection_record(record);
      if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => this.native_fs.exists(source_path + suffix))) {
        await this.execute_connection(
          source_path,
          async ({ db }) => {
            db.prepare("PRAGMA schema_version").get();
          },
          false,
          "checkpoint",
        );
        if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => this.native_fs.exists(source_path + suffix))) {
          throw new AppErrors.AppError("database.busy");
        }
      }
      this.move_project_file_entry(source_path, target_path);
    });
  }

  /** 关闭前和实际改名共用预检。同一目录项的 WAL 归源工程，由关闭流程收尾。 */
  public check_rename_project_target(
    source_path: string,
    target_path: string,
  ): "same_file" | "vacant" {
    const read_entry = (file_path: string) => {
      try {
        return this.native_fs.lstat(file_path);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
        throw new AppErrors.AppError("file.io_failed", { cause: error });
      }
    };
    const target = read_entry(target_path);
    if (target !== undefined) {
      if (
        !target.isSymbolicLink() &&
        this.native_fs.real_path(target_path) === this.native_fs.real_path(source_path)
      ) {
        return "same_file";
      }
      throw new AppErrors.AppError("project.already_exists");
    }
    if (SQLITE_SIDECAR_SUFFIXES.some((suffix) => read_entry(target_path + suffix) !== undefined)) {
      throw new AppErrors.AppError("project.already_exists");
    }
    return "vacant";
  }

  /** 大小写变更可指向同一目录项；跨卷时完整复制目标后再删除源文件。 */
  private move_project_file_entry(source_path: string, target_path: string): void {
    let reserved = false;
    try {
      if (this.check_rename_project_target(source_path, target_path) === "vacant") {
        this.native_fs.create_file_exclusive(target_path);
        reserved = true;
      }
      this.native_fs.rename(source_path, target_path);
    } catch (cause) {
      let failure = cause;
      if (cause instanceof Error && "code" in cause && cause.code === "EXDEV") {
        try {
          if (reserved) {
            this.native_fs.unlink(target_path);
            reserved = false;
          }
          this.native_fs.copy_file_atomic(source_path, target_path);
          try {
            this.native_fs.unlink(source_path, { force: true });
          } catch (error) {
            // 源文件仍在原位时删除目标副本，让调用方继续按失败前路径恢复。
            try {
              this.native_fs.unlink(target_path, { force: true });
            } catch (cleanup) {
              throw database_cleanup_error(error, cleanup);
            }
            throw error;
          }
          return;
        } catch (copy_error) {
          failure = copy_error;
        }
      }
      if (reserved) {
        try {
          this.native_fs.unlink(target_path);
        } catch (cleanup) {
          throw database_cleanup_error(failure, cleanup);
        }
      }
      if (AppErrors.is_app_error(failure)) throw failure;
      if (failure instanceof Error && "code" in failure && failure.code === "EEXIST") {
        throw new AppErrors.AppError("project.already_exists", { cause: failure });
      }
      throw new AppErrors.AppError("file.io_failed", { cause: failure });
    }
  }

  /** 替换失败时恢复旧工程及其 WAL。备份清理失败按已提交错误报告。 */
  public replace_project_file(source_path: string, target_path: string): Promise<void> {
    return this.schedule(target_path, async () => {
      const backup_path = path.join(path.dirname(target_path), `.${randomUUID()}.tmp`);
      const moved: string[] = []; // 只恢复已经移开的文件，保留失败前仍在原位的文件。
      try {
        for (const suffix of PROJECT_FILE_SUFFIXES) {
          if (!this.native_fs.exists(target_path + suffix)) continue;
          this.native_fs.rename(target_path + suffix, backup_path + suffix);
          moved.push(suffix);
        }
        this.native_fs.rename(source_path, target_path);
      } catch (error) {
        const failure = database_error(error, target_path, "replace_file");
        try {
          for (const suffix of moved)
            this.native_fs.rename(backup_path + suffix, target_path + suffix);
        } catch (cleanup) {
          throw database_cleanup_error(
            failure,
            database_error(cleanup, target_path, "restore_file"),
          );
        }
        throw failure;
      }
      try {
        for (const suffix of moved) this.native_fs.unlink(backup_path + suffix, { force: true });
      } catch (cleanup) {
        throw this.committed_error(cleanup, target_path);
      }
    });
  }
  /** 删除工程主文件及其副文件，缺失的文件视为已删除。 */
  public remove_project_file(project_path: string): Promise<void> {
    return this.schedule(project_path, async () => {
      for (const suffix of PROJECT_FILE_SUFFIXES)
        this.native_fs.unlink(project_path + suffix, { force: true });
    });
  }
  /** 排他创建文件，失败时按提交状态决定是否删除本次新文件。 */
  public async create_project(
    project_path: string,
    name: string,
    initialize?: (writer: ProjectDatabaseAccess) => void,
  ): Promise<void> {
    await this.schedule(project_path, async () => {
      const normalized = path.resolve(project_path);
      try {
        this.native_fs.create_file_exclusive(normalized);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST")
          throw new AppErrors.AppError("project.already_exists", { cause: error });
        throw database_error(error, normalized, "create_file");
      }
      this.storage_maintenance_deferred_paths.delete(this.path_key(normalized));
      try {
        await this.execute_connection(
          normalized,
          async (record) => {
            // 结构迁移已建立版本事实，项目初始化沿用该版本。
            run_project_database_migrations(record.db, this.current_app_version);
            this.apply_project_storage_mode(record.identity_key, record.db);
            return this.execute_transaction(record, (writer) => {
              const now = new Date().toISOString();
              writer.upsert_meta_entries(normalized, { name, created_at: now, updated_at: now });
              initialize?.(writer);
            });
          },
          true,
        );
      } catch (error) {
        if (AppErrors.is_app_error(error) && error.code === "data.committed_sync_failed")
          throw error;
        try {
          const record = this.connection_records.get(this.path_key(normalized));
          if (record) this.close_connection_record(record);
          this.native_fs.unlink(normalized, { force: true });
        } catch (cleanup) {
          throw database_cleanup_error(
            error,
            database_error(cleanup, normalized, "remove_created_file"),
          );
        }
        throw error;
      }
    });
  }
  /** 批次结束撤销句柄，阻止异步延续跨批次访问。 */
  public read<T>(project_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
    return this.use_connection(
      project_path,
      async (record) => {
        const reader = new ProjectDatabaseAccess(record.normalized_path, record.db);
        try {
          return await callback(reader);
        } finally {
          reader.active = false;
        }
      },
      false,
      "query",
      false,
    );
  }
  /** 工程写入与 SDK 共用调度，事务内显式传递写入句柄。 */
  public transaction<T>(
    project_path: string,
    callback: (writer: ProjectDatabaseAccess) => T,
  ): Promise<T> {
    return this.use_connection(
      project_path,
      (record) => this.execute_transaction(record, callback),
      true,
    );
  }
  /** 复用 SDK 的提交与回滚协议，领域 SQL 保持同步。 */
  private async execute_transaction<T>(
    record: ProjectDatabaseConnectionRecord,
    callback: (writer: ProjectDatabaseAccess) => T,
  ): Promise<T> {
    const writer = new ProjectDatabaseAccess(record.normalized_path, record.db);
    try {
      return await record.access.transaction(async () => callback(writer));
    } catch (error) {
      throw database_error(error, record.normalized_path, "transaction");
    } finally {
      writer.active = false;
    }
  }
  public get_all_meta(
    ...args: Parameters<ProjectDatabaseAccess["get_all_meta"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_all_meta"]>> {
    return this.read(args[0], (reader) => reader.get_all_meta(...args));
  }
  public read_knowledge(
    ...args: Parameters<ProjectDatabaseAccess["read_knowledge"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_knowledge"]>> {
    return this.read(args[0], (reader) => reader.read_knowledge(...args));
  }
  public read_pdf_document(
    ...args: Parameters<ProjectDatabaseAccess["read_pdf_document"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_pdf_document"]>> {
    return this.read(args[0], (reader) => reader.read_pdf_document(...args));
  }
  public read_pdf_documents(
    ...args: Parameters<ProjectDatabaseAccess["read_pdf_documents"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_pdf_documents"]>> {
    return this.read(args[0], (reader) => reader.read_pdf_documents(...args));
  }
  public read_file_counts(
    ...args: Parameters<ProjectDatabaseAccess["read_file_counts"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_file_counts"]>> {
    return this.read(args[0], (reader) => reader.read_file_counts(...args));
  }
  public read_item_status_counts(
    ...args: Parameters<ProjectDatabaseAccess["read_item_status_counts"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_item_status_counts"]>> {
    return this.read(args[0], (reader) => reader.read_item_status_counts(...args));
  }
  public read_pdf_summaries(
    ...args: Parameters<ProjectDatabaseAccess["read_pdf_summaries"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_pdf_summaries"]>> {
    return this.read(args[0], (reader) => reader.read_pdf_summaries(...args));
  }
  public get_all_asset_records(
    ...args: Parameters<ProjectDatabaseAccess["get_all_asset_records"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_all_asset_records"]>> {
    return this.read(args[0], (reader) => reader.get_all_asset_records(...args));
  }
  public get_asset_count(
    ...args: Parameters<ProjectDatabaseAccess["get_asset_count"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_asset_count"]>> {
    return this.read(args[0], (reader) => reader.get_asset_count(...args));
  }
  public get_all_items(
    ...args: Parameters<ProjectDatabaseAccess["get_all_items"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_all_items"]>> {
    return this.read(args[0], (reader) => reader.get_all_items(...args));
  }
  public get_item_count(
    ...args: Parameters<ProjectDatabaseAccess["get_item_count"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_item_count"]>> {
    return this.read(args[0], (reader) => reader.get_item_count(...args));
  }
  public get_items_by_ids(
    ...args: Parameters<ProjectDatabaseAccess["get_items_by_ids"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_items_by_ids"]>> {
    return this.read(args[0], (reader) => reader.get_items_by_ids(...args));
  }
  public get_items_by_file_path(
    ...args: Parameters<ProjectDatabaseAccess["get_items_by_file_path"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_items_by_file_path"]>> {
    return this.read(args[0], (reader) => reader.get_items_by_file_path(...args));
  }
  public read_items_window(
    ...args: Parameters<ProjectDatabaseAccess["read_items_window"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_items_window"]>> {
    return this.read(args[0], (reader) => reader.read_items_window(...args));
  }
  /**
   * 连接作用域内按资产顺序流式消费条目，回调结束后连接关闭。
   * 顺序完全由权威 SQL 决定，交付前不会向调用方放出尚未证明次序的前缀。
   */
  public async read_items_in_asset_order<T>(
    project_path: string,
    consume: (items: IterableIterator<JsonRecord>) => T | Promise<T>,
  ): Promise<T> {
    return await this.read(project_path, async (reader) =>
      consume(reader.iterate_items_in_asset_order()),
    );
  }
  public get_rules(
    ...args: Parameters<ProjectDatabaseAccess["get_rules"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_rules"]>> {
    return this.read(args[0], (reader) => reader.get_rules(...args));
  }
  public get_rule_text(
    ...args: Parameters<ProjectDatabaseAccess["get_rule_text"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["get_rule_text"]>> {
    return this.read(args[0], (reader) => reader.get_rule_text(...args));
  }
  public read_asset_content(
    ...args: Parameters<ProjectDatabaseAccess["read_asset_content"]>
  ): Promise<ReturnType<ProjectDatabaseAccess["read_asset_content"]>> {
    return this.read(args[0], (reader) => reader.read_asset_content(...args));
  }
  /** 会话只持有访问入口，实际连接由工程队列按批次取得。 */
  public open_agent_store(project_path: string): AgentChatStorage {
    const access = new AgentDatabaseAccess((callback, write) =>
      this.use_connection(project_path, (record) => callback(record.access), write),
    );
    return new AgentChatStorage(access);
  }
  /** 调度到当前批次时才打开连接，等待本身不持有文件。 */
  private use_connection<T>(
    project_path: string,
    callback: (record: ProjectDatabaseConnectionRecord) => Promise<T>,
    write: boolean | (() => boolean) = false,
    mode: ProjectConnectionMode = "write",
    wrap_callback_error: boolean = mode !== "write",
  ): Promise<T> {
    return this.schedule(project_path, () =>
      this.execute_connection(project_path, callback, write, mode, wrap_callback_error),
    );
  }
  /** 先完成操作，再关闭连接。已提交的收尾失败不能被当作可重试写入。 */
  private async execute_connection<T>(
    project_path: string,
    callback: (record: ProjectDatabaseConnectionRecord) => Promise<T>,
    write: boolean | (() => boolean) = false,
    mode: ProjectConnectionMode = "write",
    wrap_callback_error: boolean = mode !== "write",
  ): Promise<T> {
    const identity_key = this.path_key(project_path);
    if (mode !== "checkpoint" && this.suspended_access_paths.has(identity_key)) {
      throw new AppErrors.AppError("runtime.cancelled", {
        diagnostic_context: {
          reason: "project_checkpoint_in_progress",
          project: AppErrors.summarize_log_error_path(project_path),
        },
      });
    }
    // 取得队列后检查，防止等待期间文件被移走后 SQLite 静默创建空库。
    if (mode !== "write" && !this.native_fs.exists(project_path)) {
      throw new AppErrors.AppError("project.not_found", {
        public_details: { filename: path.basename(project_path) },
      });
    }
    const record = this.open_project_record(path.resolve(project_path), identity_key, mode);
    let result: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      if (mode === "query") {
        try {
          record.db.exec("PRAGMA query_only=ON");
        } catch (error) {
          throw database_error(error, project_path, "query_only");
        }
      } else if (mode === "write") {
        this.enable_project_writes(record);
      }
      try {
        result = { ok: true, value: await callback(record) };
      } catch (error) {
        result = {
          ok: false,
          error: wrap_callback_error ? database_error(error, project_path, mode) : error,
        };
      }
    } catch (error) {
      result = { ok: false, error };
    }
    try {
      this.close_connection_record(record);
    } catch (cleanup) {
      if (!result.ok) throw database_cleanup_error(result.error, cleanup);
      if (typeof write === "function" ? write() : write)
        throw this.committed_error(cleanup, project_path);
      throw cleanup;
    }
    if (!result.ok) throw result.error;
    return result.value;
  }
  /** 提交后关闭失败沿用已提交错误协议，调用者只能重载，不能重放写入。 */
  private committed_error(cause: unknown, project_path: string): AppErrors.AppError {
    if (AppErrors.is_app_error(cause) && cause.code === "data.committed_sync_failed") return cause;
    return new AppErrors.AppError("data.committed_sync_failed", {
      cause,
      public_details: { committed: true, action: "reload_project" },
      diagnostic_context: {
        operation: "close_after_commit",
        project: AppErrors.summarize_log_error_path(project_path),
      },
    });
  }

  /**
   * 取得可用连接，失败连接先关闭再重新初始化
   */
  private open_project_record(
    normalized_path: string,
    identity_key: string,
    mode: ProjectConnectionMode,
  ): ProjectDatabaseConnectionRecord {
    const cached = this.connection_records.get(identity_key);
    if (cached !== undefined) this.close_connection_record(cached);
    let record: ProjectDatabaseConnectionRecord | undefined;
    try {
      const native_path = this.native_fs.to_native_path(normalized_path);
      let filename: string | URL = native_path;
      if (mode === "checkpoint" || mode === "query") {
        // 可写但禁止创建，即使排队检查后文件又被移走，也不静默新建空库。
        filename = build_sqlite_file_uri(native_path, { mode: "rw" }, this.native_fs.is_windows());
      } else if (mode === "write") {
        this.native_fs.make_dir(path.dirname(normalized_path));
      }
      const db = new DatabaseSync(filename, {
        timeout: mode === "checkpoint" ? 0 : SQLITE_BUSY_TIMEOUT_MS, // 关闭遇到外部竞争立即交给用户重试。
        readOnly: mode === "read_only",
      });
      record = {
        identity_key,
        normalized_path,
        db,
        access: new NodeSqliteDatabase(db),
      };
      // 登记后再初始化，关闭失败仍由本实例持有并回收。
      this.connection_records.set(identity_key, record);
      return record;
    } catch (error) {
      const failure =
        (mode === "checkpoint" || mode === "query") && !this.native_fs.exists(normalized_path)
          ? new AppErrors.AppError("project.not_found", {
              cause: error,
              public_details: { filename: path.basename(normalized_path) },
            })
          : database_error(error, normalized_path, "open");
      if (record !== undefined) {
        try {
          this.close_connection_record(record);
        } catch (cleanup) {
          throw database_cleanup_error(failure, cleanup);
        }
      }
      throw failure;
    }
  }

  /** 查询阶段结束后再启用写入配置，SDK 批次仍沿用现有写入能力。 */
  private enable_project_writes(record: ProjectDatabaseConnectionRecord): void {
    let operation = "query_only";
    try {
      record.db.exec("PRAGMA query_only=OFF");
      operation = "journal_mode";
      record.db.exec("PRAGMA journal_mode=WAL");
      operation = "synchronous";
      record.db.exec("PRAGMA synchronous=NORMAL");
    } catch (error) {
      throw database_error(error, record.normalized_path, operation);
    }
  }

  /**
   * 将 .lg 物理回收模式统一为 FULL。整理暂缓不影响数据库事实读取，由后续实例重新尝试。
   */
  private apply_project_storage_mode(identity_key: string, db: DatabaseSync): void {
    if (this.storage_maintenance_deferred_paths.has(identity_key)) {
      return;
    }
    try {
      const row = db.prepare("PRAGMA auto_vacuum").get();
      if (Number(row?.["auto_vacuum"]) === SQLITE_AUTO_VACUUM_FULL) {
        return;
      }
      db.exec("PRAGMA auto_vacuum=FULL");
      db.exec("VACUUM");
    } catch {
      // 物理回收不改变业务数据语义。当前实例暂缓后续整理，已提交的迁移事实继续有效。
      this.storage_maintenance_deferred_paths.add(identity_key);
    }
  }

  /** 最后一个连接的 checkpoint 与副文件清理由 SQLite 正常关闭完成。 */
  private close_connection_record(record: ProjectDatabaseConnectionRecord): void {
    if (!record.db.isOpen) return;
    try {
      record.db.close();
    } catch (error) {
      throw database_error(error, record.normalized_path, "close");
    } finally {
      if (!record.db.isOpen) {
        this.connection_records.delete(record.identity_key);
      }
    }
  }
}
