import { FileFormatService } from "../file/file-format-service";
import { GameDirectoryOperations } from "../file/shared/game/game-directory-operations";
import { evb_fixture } from "../../test/evb-fixture";
import { wolf_files } from "../../test/wolf-fixture";
import { wolf_archive_fixture } from "../../test/wolf-archive-fixture";
import { create_godot_fixture, godot_pack_fixture } from "../../test/godot-fixture";
import { ProjectDatabaseAccess } from "../database/database-operations";
import { create_pdf_execution } from "../file/pdf/test-support";
import { read_zip_fixture, zip_text } from "../../test/zip-fixture";
import { create_epub_fixture } from "../../test/epub-fixture";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectSessionState } from "./project-session-state";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  build_section_revisions_from_meta,
  ProjectDataReader,
  type ProjectDataSnapshot,
} from "./project-data-reader";
type CacheLifecycleCall = { projectPath: string; snapshot?: ProjectDataSnapshot };
type CacheLifecycleHandler = (call: CacheLifecycleCall) => void;
import { DatabaseSync } from "node:sqlite";
import { ProjectDatabase } from "../database/database-operations";
import { CacheManager } from "../cache/cache-manager";
import { ComputeWorkerClient } from "../worker/compute-worker-client";
import {
  ITEM_DUPLICATE_SCOPE_HASH_INDEX,
  ITEM_DUPLICATE_SCOPE_TABLE,
} from "../database/item-duplicate-scope";
import { PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY } from "../migration/database-migrations";
import { ITEM_DUPLICATE_SCOPE_MIGRATION_ID } from "../migration/database/project-item-duplicate-scope-migration";
import type { MutableJsonRecord } from "../../domain/json";
import type { LogManager } from "../log/log-manager";
import type { AppSettingService } from "../app/app-setting-service";
import { AppPathService } from "../app/app-path-service";
import { InstanceRegistryService } from "../app/instance-registry-service";
import { TRANSLATION_PROMPT } from "../../domain/prompt";
import {
  read_item_status_counts_with_db,
  read_project_status_counts_snapshot,
} from "../database/project-status-counts";
import { ProjectLifecycleService } from "./project-lifecycle-service";
import { ProjectSummaryService } from "./project-summary-service";
import { ITEM_DUPLICATE_COORDINATION_ITEMS_REVISION_META_KEY } from "./project-open-coordination";
import { ProjectContentService } from "./project-content-service";
import { adapt_project_change } from "./project-write-event-adapter";
import { RuntimeOperationGate } from "../runtime-operation-gate";
import { ProjectWriteStore } from "./project-write-store";
import { create_item } from "../../domain/item";
import { JsonTool } from "../../shared/utils/json-tool";
import {
  DEFAULT_PROJECT_LANGUAGE_SETTINGS,
  type ProjectLanguageSettings,
} from "../../domain/project-settings";
import type { RemoteNovelImportPort } from "../remote/novel-source-service";
import {
  build_remote_epub_map,
  REMOTE_EPUB_MAP_META_KEY,
  type RemoteSourceBinding,
} from "../remote/remote-source";

type TestProjectDatabase = ProjectDatabase & {
  upsert_meta_entries: ReturnType<typeof vi.fn>;
  patch_item_translation_fields: ReturnType<typeof vi.fn>;
  read_project_preview: ReturnType<typeof vi.fn>;
  close_project: ReturnType<typeof vi.fn>;
  create_project: ReturnType<typeof vi.fn>;
  transaction: ReturnType<typeof vi.fn>;
};

describe("ProjectLifecycleService", () => {
  const cleanup_paths: string[] = []; // 生命周期测试会创建真实临时文件，统一登记清理避免污染用户工作区

  it.each([false, true])("正式创建只发现一次，游戏通知先于本批全部准备：%s", async (games) => {
    const root = create_temp_dir();
    const paths = games
      ? ["first", "second"].map((name) => {
          const game = path.join(root, name);
          fs.mkdirSync(game);
          fs.writeFileSync(path.join(game, "game.pck"), godot_pack_fixture(create_godot_fixture()));
          return game;
        })
      : [write_file(path.join(root, "text.txt"), "原文")];
    const database = new ProjectDatabase("1.0.0");
    const service = create_service({ database });
    const discover = vi.spyOn(FileFormatService.prototype, "collect_source_file_entries");
    const notify = vi.fn(() => {
      for (const game of paths) {
        expect(fs.readdirSync(game)).toEqual(["game.pck"]);
      }
    });
    try {
      const project = path.join(root, "new.lg");
      await service.create_project_commit({ path: project, source_paths: paths }, notify);
      expect(discover).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledTimes(games ? 1 : 0);
      expect(await database.get_all_asset_records(project)).toHaveLength(paths.length);
      if (games)
        for (const game of paths) expect(fs.existsSync(path.join(game, "game.pck"))).toBe(false);
    } finally {
      discover.mockRestore();
      await database.close();
    }
  });

  it("新建来源摘要只读，确认顺序传到准备，错误顺序不创建工程", async () => {
    const root = create_temp_dir(),
      game = path.join(root, "ordered"),
      project = path.join(root, "ordered.lg");
    fs.mkdirSync(game);
    for (const [name, text] of [
      ["game.pck", "base"],
      ["patch2.pck", "two"],
      ["patch10.pck", "ten"],
    ])
      fs.writeFileSync(
        path.join(game, name!),
        godot_pack_fixture(new Map([...create_godot_fixture(), ["main.gd", Buffer.from(text!)]])),
      );
    const database = new ProjectDatabase("1.0.0"),
      service = create_service({ database });
    try {
      expect((await service.summarize_source_files({ source_paths: [game] })).godot_packs).toEqual([
        {
          game_root: game,
          game_name: "ordered",
          external_pcks: ["game.pck", "patch2.pck", "patch10.pck"],
        },
      ]);
      expect(fs.readdirSync(game).sort()).toEqual(["game.pck", "patch10.pck", "patch2.pck"]);
      await expect(
        service.create_project_commit({
          path: project,
          source_paths: [game],
          godot_pack_orders: [{ game_root: game, ordered_pcks: ["game.pck"] }],
        }),
      ).rejects.toMatchObject({ code: "request.validation_failed" });
      expect(fs.existsSync(project)).toBe(false);
      expect(fs.existsSync(path.join(game, "backup_lg"))).toBe(false);
      await service.create_project_commit({
        path: project,
        source_paths: [game],
        godot_pack_orders: [
          { game_root: game, ordered_pcks: ["game.pck", "patch10.pck", "patch2.pck"] },
        ],
      });
      expect(fs.readFileSync(path.join(game, "main.gd"), "utf8")).toBe("two");
      expect(await database.get_all_asset_records(project)).toHaveLength(1);
    } finally {
      await database.close();
    }
  });

  it("小说地址新建在简体中文目标下沿用站点译文，其他目标语言只导入源文", async () => {
    const root = create_temp_dir();
    const source = write_file(path.join(root, "remote.txt"), "# 第一章\nこんにちは\nさようなら");
    const binding: RemoteSourceBinding = {
      origin: "https://n.novelia.cc",
      host: "n.novelia.cc",
      kind: "web",
      provider_id: "kakuyomu",
      novel_id: "123456",
      url: "https://n.novelia.cc/novel/kakuyomu/123456",
      title: "测试小说",
      asset_path: "remote.txt",
      remote_hash: "a".repeat(64),
      chapter_count: 1,
      synced_at: "2026-10-21T00:00:00.000Z",
    };
    const prepare_import = vi.fn(async () => ({
      source_path: source,
      binding,
      content_hash: "hash",
      text: "# 第一章\nこんにちは\nさようなら",
      translations: new Map([
        [1, "你好"],
        [2, "再见"],
      ]),
      epub_map: null,
      commit_snapshot: async () => {},
      dispose: async () => {},
    }));
    const database = new ProjectDatabase("1.0.0");
    const service = create_service({ database, remote_import: { prepare_import } });
    try {
      const zh_project = path.join(root, "zh.lg");
      await service.create_project_commit({
        path: zh_project,
        remote_novel_url: binding.url,
        languages: { source_language: "JA", target_language: "ZH" },
      });
      expect(prepare_import).toHaveBeenLastCalledWith(binding.url, expect.anything(), {
        translations: true,
      });
      const zh_items = (await database.get_all_items(zh_project))
        .map((item) => ({
          row: Number(item["row"]),
          dst: item["dst"],
          status: item["status"],
        }))
        .sort((left, right) => left.row - right.row);
      expect(zh_items).toEqual([
        { row: 0, dst: "", status: "NONE" },
        { row: 1, dst: "你好", status: "PROCESSED" },
        { row: 2, dst: "再见", status: "PROCESSED" },
      ]);

      const en_project = path.join(root, "en.lg");
      await service.create_project_commit({
        path: en_project,
        remote_novel_url: binding.url,
        languages: { source_language: "JA", target_language: "EN" },
      });
      expect(prepare_import).toHaveBeenLastCalledWith(binding.url, expect.anything(), {
        translations: false,
      });
      const en_items = (await database.get_all_items(en_project))
        .map((item) => ({
          row: Number(item["row"]),
          dst: item["dst"],
          status: item["status"],
        }))
        .sort((left, right) => left.row - right.row);
      expect(en_items).toEqual([
        { row: 0, dst: "", status: "NONE" },
        { row: 1, dst: "", status: "NONE" },
        { row: 2, dst: "", status: "NONE" },
      ]);
    } finally {
      await database.close();
    }
  });

  it("文库整本 EPUB 新建时把章节映射与资产一起写入", async () => {
    const root = create_temp_dir();
    const source = path.join(root, "remote.epub");
    fs.writeFileSync(source, await create_epub_fixture("こんにちは"));
    const binding: RemoteSourceBinding = {
      origin: "https://n.novelia.cc",
      host: "n.novelia.cc",
      kind: "wenku",
      provider_id: "",
      novel_id: "12345",
      url: "https://n.novelia.cc/wenku/12345",
      title: "测试小说",
      asset_path: "remote.epub",
      remote_hash: "a".repeat(64),
      chapter_count: 1,
      synced_at: "2026-10-21T00:00:00.000Z",
    };
    const epub_map = build_remote_epub_map({
      volumes: [{ volume_id: "1.epub", volume_title: "第一卷", prefix: "vol-1.epub" }],
      documents: [
        {
          chapter_id: "OPS.chapter.xhtml",
          volume_id: "1.epub",
          source_doc_path: "OPS/chapter.xhtml",
          doc_path: "OEBPS/vol-1.epub/OPS/chapter.xhtml",
          title: "第一章",
          linear: true,
          state: "active",
        },
      ],
    });
    const prepare_import = vi.fn(async () => ({
      source_path: source,
      binding,
      content_hash: "hash",
      text: "# 第一章\nこんにちは",
      translations: new Map([[1, "你好"]]),
      epub_map,
      commit_snapshot: async () => {},
      dispose: async () => {},
    }));
    const database = new ProjectDatabase("1.0.0");
    const service = create_service({ database, remote_import: { prepare_import } });
    try {
      const project_path = path.join(root, "wenku.lg");
      await service.create_project_commit({
        path: project_path,
        remote_novel_url: binding.url,
        languages: { source_language: "JA", target_language: "ZH" },
      });

      const meta = await database.get_all_meta(project_path);
      expect(meta[REMOTE_EPUB_MAP_META_KEY]).toEqual(epub_map);
      expect(await database.get_all_asset_records(project_path)).toMatchObject([
        { path: "remote.epub", file_type: "EPUB" },
      ]);
      // 远端下载的临时路径不写入工程知识，仅保留模板结构。
      const knowledge = await database.read_knowledge(project_path);
      expect(knowledge).not.toBeNull();
      expect(knowledge).not.toContain(source);
    } finally {
      await database.close();
    }
  });

  it("新建本机来源工程时将用户选择的路径写入工程知识并去重", async () => {
    const root = create_temp_dir();
    const first = write_file(path.join(root, "ch1.txt"), "原文一");
    const second = write_file(path.join(root, "ch2.txt"), "原文二");
    const database = new ProjectDatabase("1.0.0");
    const service = create_service({ database });
    try {
      const project_path = path.join(root, "local.lg");
      await service.create_project_commit({
        path: project_path,
        source_paths: [first, second, first],
      });
      const knowledge = await database.read_knowledge(project_path);
      expect(knowledge).toContain(`- ${first}\n`);
      expect(knowledge).toContain(`- ${second}\n`);
      expect(
        knowledge?.match(new RegExp(first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")),
      ).toHaveLength(1);
    } finally {
      await database.close();
    }
  });

  it("新建时忽略直接包文件，游戏原件保持完整", async () => {
    const root = create_temp_dir();
    const game = path.join(root, "game");
    const pack = godot_pack_fixture(create_godot_fixture());
    fs.mkdirSync(game);
    const carrier = path.join(game, "game.pck");
    fs.writeFileSync(carrier, pack);
    const database = new ProjectDatabase("1.0.0");
    const service = create_service({ database });
    try {
      const empty = path.join(root, "empty.lg");
      await service.create_project_commit({ path: empty, source_paths: [carrier] });
      expect(await database.get_all_asset_records(empty)).toEqual([]);
      expect(fs.readdirSync(game)).toEqual(["game.pck"]);
      expect(fs.readFileSync(carrier).equals(pack)).toBe(true);
    } finally {
      await database.close();
    }
  });

  it("新建复用预过滤条目，重开不读条目并安装一致快照", async () => {
    const root = create_temp_dir();
    const project_path = path.join(root, "current.lg");
    const source = write_file(path.join(root, "source.txt"), "こんにちは\nこんにちは");
    const trans = write_file(
      path.join(root, "game.trans"),
      JSON.stringify({
        project: { gameEngine: "kag", files: { chapter: { data: [["こんにちは", ""]] } } },
      }),
    );
    const game = path.join(root, "game");
    const exe = write_file(path.join(game, "GamePro.exe"));
    fs.writeFileSync(path.join(game, "dialogue.json"), "{");
    fs.writeFileSync(
      path.join(game, "Data.wolf"),
      await wolf_archive_fixture(
        new Map([...wolf_files()].map(([name, bytes]) => [name.slice(5), bytes])),
        0,
      ),
    );
    const database = new ProjectDatabase("1.0.0");
    const snapshots: ProjectDataSnapshot[] = [];
    const service = create_service({
      database,
      project_event_handler: ({ snapshot }) => {
        if (snapshot) snapshots.push(snapshot);
      },
    });
    try {
      const reads = vi.spyOn(ProjectDatabaseAccess.prototype, "get_all_items");
      const coordination_reads = vi.spyOn(
        ProjectDatabaseAccess.prototype,
        "get_duplicate_coordination_items",
      );
      await service.create_project_commit({
        path: project_path,
        source_paths: [source, trans, exe],
      });
      expect(reads).not.toHaveBeenCalled();
      expect(snapshots[0]?.meta).toMatchObject({
        glossary_enable: true,
        additional_files: { "game.wolfrpg": ["dialogue.json"] },
        translation_prompt_legacy_migrated: true,
        "migration.asset_file_type_complete": true,
      });
      expect(snapshots[0]?.files["game.trans"]).toMatchObject({ game_engine: "kag" });
      expect(snapshots[0]?.files["game.wolfrpg"]).toMatchObject({ file_type: "WOLFRPG" });
      expect(snapshots[0]!.item_count).toBe(await database.get_item_count(project_path));
      expect(snapshots[0]!.item_count).toBeGreaterThan(0);
      reads.mockClear();
      coordination_reads.mockClear();
      await service.load_project({ path: project_path });
      // 设置已一致且无内容迁移时，重开既不需要全量条目，也不需要协调成员。
      expect(reads).not.toHaveBeenCalled();
      expect(coordination_reads).not.toHaveBeenCalled();
      expect(snapshots).toHaveLength(2);
      const { meta: first_meta, ...created } = snapshots[0]!;
      const { meta: second_meta, ...loaded } = snapshots[1]!;
      expect(loaded).toEqual(created);
      expect(second_meta.translation_extras).toEqual(first_meta.translation_extras);
      expect(second_meta.additional_files).toEqual(first_meta.additional_files);
    } finally {
      await database.close();
    }
  });

  it.each(["create", "load"] as const)("%s 快照准备失败回滚且不发布", async (operation) => {
    const project_path = path.join(create_temp_dir(), "rollback.lg");
    const database = new ProjectDatabase("1.0.0");
    const session_state = create_session_state();
    const publish = vi.fn();
    try {
      if (operation === "load") {
        await database.create_project(project_path, "old");
        await database.transaction(project_path, (writer) =>
          writer.set_meta(project_path, "updated_at", "before"),
        );
      }
      vi.spyOn(ProjectDatabaseAccess.prototype, "get_rules").mockImplementationOnce(() => {
        throw new Error("snapshot failed");
      });
      const service = create_service({ database, session_state, project_event_handler: publish });
      await expect(
        operation === "create"
          ? service.create_project_commit({ path: project_path, source_paths: [] })
          : service.load_project({ path: project_path }),
      ).rejects.toThrow("snapshot failed");
      expect(publish).not.toHaveBeenCalled();
      expect(session_state.snapshot().loaded).toBe(false);
      if (operation === "create") expect(fs.existsSync(project_path)).toBe(false);
      else
        expect(await database.get_all_meta(project_path)).toMatchObject({ updated_at: "before" });
    } finally {
      await database.close();
    }
  });

  it("新建提交后缓存失败保留工程，重开能恢复当前事实", async () => {
    const project_path = path.join(create_temp_dir(), "committed.lg");
    const database = new ProjectDatabase("1.0.0");
    const session_state = create_session_state();
    const publish = vi.fn().mockImplementationOnce(() => {
      throw new Error("install failed");
    });
    const service = create_service({ database, session_state, project_event_handler: publish });
    try {
      await expect(
        service.create_project_commit({ path: project_path, source_paths: [] }),
      ).rejects.toMatchObject({
        code: "data.committed_sync_failed",
        public_details: { committed: true, action: "reload_project" },
      });
      expect(fs.existsSync(project_path)).toBe(true);
      expect(session_state.snapshot().loaded).toBe(false);
      await service.load_project({ path: project_path });
      expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: project_path });
    } finally {
      await database.close();
    }
  });

  afterEach(() => {
    while (cleanup_paths.length > 0) {
      fs.rmSync(cleanup_paths.pop() ?? "", { force: true, recursive: true });
    }
  });

  it.each(["close", "cache"])("加载提交后 %s 失败保留事实与恢复信息", async (phase) => {
    const project_path = path.join(create_temp_dir(), "scope.lg");
    const database = new ProjectDatabase("1.0.0");
    await database.create_project(project_path, "scope");
    await database.transaction(project_path, (writer) =>
      writer.set_meta(project_path, "updated_at", "before"),
    );
    const failure = new Error(phase + " failed");
    const service = create_service({
      database,
      project_event_handler: () => {
        if (phase === "cache") throw failure;
      },
    });
    const transaction = database.transaction.bind(database);
    if (phase === "close")
      vi.spyOn(database, "transaction").mockImplementation((project, callback) =>
        transaction(project, (writer) => {
          const result = callback(writer);
          vi.spyOn(DatabaseSync.prototype, "close").mockImplementationOnce(() => {
            throw failure;
          });
          return result;
        }),
      );
    try {
      await expect(service.load_project({ path: project_path })).rejects.toMatchObject({
        code: "data.committed_sync_failed",
        public_details: { committed: true, action: "reload_project" },
      });
      await database.close_project(project_path);
      expect((await database.get_all_meta(project_path)).updated_at).not.toBe("before");
    } finally {
      vi.restoreAllMocks();
      await database.close();
    }
  });

  it("snapshot 只暴露 会话权威的加载态字段", async () => {
    const service = create_service({
      database: create_database(),
      session_state: create_session_state({
        loaded: true,
        projectPath: "E:/Project/demo.lg",
      }),
    });

    await expect(service.get_project_snapshot()).resolves.toEqual({
      project: {
        path: "E:/Project/demo.lg",
        loaded: true,
        languages: DEFAULT_PROJECT_LANGUAGE_SETTINGS,
      },
    });
  });

  it("任务 busy 时拒绝全部生命周期写且不改变会话或数据库", async () => {
    const temp_dir = create_temp_dir();
    const current_project_path = write_file(path.join(temp_dir, "current.lg"));
    const next_project_path = write_file(path.join(temp_dir, "next.lg"));
    const database = create_database();
    const session_state = create_session_state({
      loaded: true,
      projectPath: current_project_path,
    });
    const service = create_service({
      database,
      session_state,
      task_busy: true,
    });

    await expect(service.load_project({ path: next_project_path })).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    await expect(
      service.create_project_commit({
        path: path.join(temp_dir, "created.lg"),
        source_paths: [],
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "runtime.busy" }));
    await expect(
      service.apply_task_input({
        quality_rules: [],
        translation_prompt: null,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "runtime.busy" }));
    await expect(service.unload_project()).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );

    expect(session_state.snapshot()).toEqual({
      loaded: true,
      projectPath: current_project_path,
    });
    expect(database.transaction).not.toHaveBeenCalled();
    expect(database.create_project).not.toHaveBeenCalled();
    expect(database.close_project).not.toHaveBeenCalled();
  });

  it("load 发布缓存热机事件并标记会话", async () => {
    const project_path = write_file(path.join(create_temp_dir(), "demo.lg"));
    const project_events: Array<Parameters<CacheLifecycleHandler>[0]> = [];
    const session_state = create_session_state();
    const service = create_service({
      database: create_database({
        meta: { mtool_optimizer_enable: true, skip_duplicate_source_text_enable: true },
      }),
      session_state,
      project_event_handler: (event) => {
        project_events.push(event);
      },
    });

    await expect(service.load_project({ path: project_path })).resolves.toEqual({
      project: { path: project_path, loaded: true, languages: DEFAULT_PROJECT_LANGUAGE_SETTINGS },
    });

    expect(session_state.snapshot()).toEqual({
      loaded: true,
      projectPath: project_path,
    });
    expect(project_events).toMatchObject([
      {
        projectPath: project_path,
      },
    ]);
  });

  it.each([true, false])("打开项目在缓存热机前协调同文件重复状态，开关为 %s", async (enabled) => {
    const project_path = path.join(create_temp_dir(), "duplicates.lg");
    const database = new ProjectDatabase("1.0.0");
    try {
      await database.create_project(project_path, "duplicates", (database) => {
        database.set_meta(project_path, "skip_duplicate_source_text_enable", enabled);
        database.set_meta(project_path, "mtool_optimizer_enable", true);
        database.set_items(project_path, [
          create_item({ id: 1, src: "同文", file_path: "a.txt", row: 99, status: "DUPLICATED" }),
          create_item({ id: 2, src: "同文", file_path: "a.txt", row: 0, status: "NONE" }),
          create_item({
            id: 3,
            src: "已译",
            file_path: "a.txt",
            dst: "保留甲",
            status: "PROCESSED",
          }),
          create_item({
            id: 4,
            src: "已译",
            file_path: "a.txt",
            dst: "保留乙",
            status: "PROCESSED",
          }),
          create_item({ id: 5, src: "同文", file_path: "a.txt", status: "EXCLUDED" }),
        ]);
      });
      const service = create_service({
        database,
        config: { mtool_optimizer_enable: true, skip_duplicate_source_text_enable: enabled },
        project_event_handler: async () => {
          expect((await database.get_all_items(project_path)).map((item) => item.status)).toEqual([
            "NONE",
            enabled ? "DUPLICATED" : "NONE",
            "PROCESSED",
            "PROCESSED",
            "EXCLUDED",
          ]);
          expect((await database.get_all_meta(project_path)).translation_extras).toMatchObject({
            total_line: enabled ? 3 : 4,
            processed_line: 2,
            error_line: 0,
            line: 2,
          });
        },
      });
      await service.load_project({ path: project_path });
      const items = await database.get_all_items(project_path);
      expect(items.slice(2, 4).map((item) => item.dst)).toEqual(["保留甲", "保留乙"]);
      await service.load_project({ path: project_path });
      expect(await database.get_all_items(project_path)).toEqual(items);
    } finally {
      await database.close();
    }
  });

  it("打开协调按项目解析器读取 BOM、重复键与深嵌套锚点", async () => {
    const project_path = path.join(create_temp_dir(), "parser-anchors.lg");
    const database = new ProjectDatabase("1.0.0");
    let deep_extra: unknown = "deep";
    for (let depth = 0; depth < 1_024; depth += 1) deep_extra = [deep_extra];
    try {
      await database.create_project(project_path, "parser-anchors", (writer) => {
        writer.set_meta(project_path, "skip_duplicate_source_text_enable", true);
        writer.set_meta(project_path, "mtool_optimizer_enable", true);
        writer.set_items(project_path, [
          create_item({ id: 1, src: "同文", file_path: "a.txt", status: "NONE" }),
          create_item({ id: 2, src: "同文", file_path: "a.txt", status: "PROCESSED" }),
          create_item({ id: 3, src: "另文", file_path: "a.txt", status: "PROCESSED" }),
          create_item({ id: 4, src: "另文", file_path: "a.txt", status: "NONE" }),
          create_item({ id: 5, src: "再文", file_path: "a.txt", status: "NONE" }),
          create_item({ id: 6, src: "再文", file_path: "a.txt", status: "PROCESSED" }),
        ]);
      });
      await database.close_project(project_path);
      {
        using raw = new DatabaseSync(project_path);
        const read_data = (id: number): Record<string, unknown> =>
          JSON.parse(
            String(raw.prepare("SELECT data FROM items WHERE id = ?").get(id)!["data"]),
          ) as Record<string, unknown>;
        const write_data = (id: number, data: string): void => {
          raw.prepare("UPDATE items SET data = ? WHERE id = ?").run(data, id);
        };
        // SQLite JSON 不认 BOM、按首键取值且拒绝深嵌套；三种锚点都必须按项目解析器参与协调。
        write_data(2, JsonTool.stringifyStrict({ ...read_data(2), extra_field: deep_extra }));
        write_data(3, `\uFEFF${JSON.stringify(read_data(3))}`);
        write_data(
          6,
          JSON.stringify({ ...read_data(6), status: "EXCLUDED" }).replace(
            '"status":"EXCLUDED"',
            '"status":"EXCLUDED","status":"PROCESSED"',
          ),
        );
      }

      const service = create_service({
        database,
        config: { mtool_optimizer_enable: true, skip_duplicate_source_text_enable: true },
      });
      await service.load_project({ path: project_path });

      expect((await database.get_all_items(project_path)).map((item) => item.status)).toEqual([
        "DUPLICATED",
        "PROCESSED",
        "PROCESSED",
        "DUPLICATED",
        "DUPLICATED",
        "PROCESSED",
      ]);
      expect(read_scope_item_ids(project_path)).toEqual([
        { item_id: 1 },
        { item_id: 2 },
        { item_id: 3 },
        { item_id: 4 },
        { item_id: 5 },
        { item_id: 6 },
      ]);
      expect(
        (
          await database.read(project_path, (reader) =>
            reader.read_item_write_scope(project_path, [1]),
          )
        ).map((item) => item["id"]),
      ).toEqual([1, 2]);
      expect(await database.get_all_meta(project_path)).toMatchObject({
        [ITEM_DUPLICATE_COORDINATION_ITEMS_REVISION_META_KEY]: 0,
      });
    } finally {
      await database.close();
    }
  });

  it("打开旧工程在事务内补建重复范围表并补记完成标记", async () => {
    const project_path = path.join(create_temp_dir(), "legacy-scope.lg");
    const database = new ProjectDatabase("1.0.0");
    try {
      await database.create_project(project_path, "legacy-scope", (writer) => {
        writer.set_meta(project_path, "skip_duplicate_source_text_enable", true);
        writer.set_meta(project_path, "mtool_optimizer_enable", true);
        writer.set_items(project_path, [
          create_item({ id: 1, src: "甲", file_path: "a.txt", status: "PROCESSED" }),
          create_item({ id: 2, src: "乙", file_path: "a.txt", status: "NONE" }),
          create_item({ id: 3, src: "丙", file_path: "a.txt", status: "EXCLUDED" }),
        ]);
      });
      await database.close_project(project_path);

      const service = create_service({
        database,
        config: { mtool_optimizer_enable: true, skip_duplicate_source_text_enable: true },
      });
      // 第一次打开收口打开期内容迁移，后续打开不再读取协调条目。
      await service.load_project({ path: project_path });
      await database.close_project(project_path);

      // 模拟旧工程：范围表为空且没有迁移完成标记。
      const legacy = new DatabaseSync(project_path);
      try {
        legacy.prepare(`DELETE FROM ${ITEM_DUPLICATE_SCOPE_TABLE}`).run();
        const applied = JSON.parse(
          String(
            legacy
              .prepare("SELECT value FROM meta WHERE key = ?")
              .get(PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)?.["value"],
          ),
        ) as string[];
        legacy
          .prepare("UPDATE meta SET value = ? WHERE key = ?")
          .run(
            JSON.stringify(applied.filter((id) => id !== ITEM_DUPLICATE_SCOPE_MIGRATION_ID)),
            PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
          );
      } finally {
        legacy.close();
      }

      const eager_scope_reads = vi.spyOn(
        ProjectDatabaseAccess.prototype,
        "get_item_duplicate_scope_entries",
      );
      const coordination_reads = vi.spyOn(
        ProjectDatabaseAccess.prototype,
        "get_duplicate_coordination_items",
      );
      await service.load_project({ path: project_path });
      expect(eager_scope_reads).not.toHaveBeenCalled();
      expect(coordination_reads).not.toHaveBeenCalled();
      await database.close_project(project_path);

      const reopened = new DatabaseSync(project_path, { readOnly: true });
      try {
        expect(
          reopened
            .prepare(`SELECT item_id FROM ${ITEM_DUPLICATE_SCOPE_TABLE} ORDER BY item_id`)
            .all(),
        ).toEqual([{ item_id: 1 }, { item_id: 2 }]);
        expect(
          reopened
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
            .get(ITEM_DUPLICATE_SCOPE_HASH_INDEX),
        ).toBeDefined();
        expect(
          JSON.parse(
            String(
              reopened
                .prepare("SELECT value FROM meta WHERE key = ?")
                .get(PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)?.["value"],
            ),
          ),
        ).toContain(ITEM_DUPLICATE_SCOPE_MIGRATION_ID);
      } finally {
        reopened.close();
      }
    } finally {
      await database.close();
    }
  });

  it("旧版跨文件重复状态在 loaded 前按同文件规则恢复", async () => {
    const project_path = path.join(create_temp_dir(), "legacy-cross-file.lg");
    const database = new ProjectDatabase("1.0.0");
    try {
      await create_legacy_cross_file_project(database, project_path);
      const coordination_reads = vi.spyOn(
        ProjectDatabaseAccess.prototype,
        "get_duplicate_coordination_items",
      );
      const service = create_service({ database });

      await service.load_project({ path: project_path });

      expect(coordination_reads).toHaveBeenCalledTimes(1);
      expect((await database.get_all_items(project_path)).map((item) => item.status)).toEqual([
        "PROCESSED",
        "NONE",
      ]);
      expect(await database.get_all_meta(project_path)).toMatchObject({
        translation_extras: { total_line: 2, processed_line: 1, line: 1 },
        [ITEM_DUPLICATE_COORDINATION_ITEMS_REVISION_META_KEY]: 0,
      });
      expect(await read_scope_item_ids(project_path)).toEqual([{ item_id: 1 }, { item_id: 2 }]);

      coordination_reads.mockClear();
      await database.close_project(project_path);
      await service.load_project({ path: project_path });
      expect(coordination_reads).not.toHaveBeenCalled();
      expect((await database.get_all_items(project_path)).map((item) => item.status)).toEqual([
        "PROCESSED",
        "NONE",
      ]);
    } finally {
      await database.close();
    }
  });

  it("打开协调遇坏载荷失败时不提交标记或状态", async () => {
    const project_path = path.join(create_temp_dir(), "legacy-corrupt.lg");
    const database = new ProjectDatabase("1.0.0");
    const session_state = create_session_state();
    try {
      await create_legacy_cross_file_project(database, project_path);
      const raw = new DatabaseSync(project_path);
      try {
        raw.prepare("INSERT INTO items (id, data) VALUES (?, ?)").run(3, "{broken");
      } finally {
        raw.close();
      }
      const service = create_service({ database, session_state });

      await expect(service.load_project({ path: project_path })).rejects.toMatchObject({
        code: "file.invalid_structure",
      });
      expect(session_state.snapshot()).toEqual({ loaded: false, projectPath: "" });
      // 坏行保留原文；只核对未损坏条目没有被协调改写。
      const persisted = new DatabaseSync(project_path, { readOnly: true });
      try {
        const rows = persisted
          .prepare("SELECT id, data FROM items WHERE id IN (1, 2) ORDER BY id")
          .all()
          .map((row) => JSON.parse(String(row["data"])) as { status?: string });
        expect(rows.map((row) => row.status)).toEqual(["PROCESSED", "DUPLICATED"]);
      } finally {
        persisted.close();
      }
      expect(await database.get_all_meta(project_path)).not.toHaveProperty(
        ITEM_DUPLICATE_COORDINATION_ITEMS_REVISION_META_KEY,
      );
      // 失败事务没有改写既有范围表，也没有把损坏行纳入成员。
      expect(await read_scope_item_ids(project_path)).toEqual([{ item_id: 1 }, { item_id: 2 }]);
    } finally {
      await database.close();
    }
  });

  it("旧版跨文件协调写入失败时回滚标记与状态", async () => {
    const project_path = path.join(create_temp_dir(), "legacy-cross-file-rollback.lg");
    const database = new ProjectDatabase("1.0.0");
    const session_state = create_session_state();
    try {
      await create_legacy_cross_file_project(database, project_path);
      const write = vi
        .spyOn(ProjectDatabaseAccess.prototype, "patch_item_translation_fields")
        .mockImplementationOnce(() => {
          throw new Error("coordination failed");
        });
      const service = create_service({ database, session_state });

      await expect(service.load_project({ path: project_path })).rejects.toThrow(
        "coordination failed",
      );
      expect(session_state.snapshot()).toEqual({ loaded: false, projectPath: "" });
      expect((await database.get_all_items(project_path)).map((item) => item.status)).toEqual([
        "PROCESSED",
        "DUPLICATED",
      ]);
      expect(await database.get_all_meta(project_path)).not.toHaveProperty(
        ITEM_DUPLICATE_COORDINATION_ITEMS_REVISION_META_KEY,
      );
      write.mockRestore();

      await service.load_project({ path: project_path });
      expect((await database.get_all_items(project_path)).map((item) => item.status)).toEqual([
        "PROCESSED",
        "NONE",
      ]);
    } finally {
      await database.close();
    }
  });

  it("load 在内部缓存热机失败时阻断 loaded", async () => {
    const project_path = write_file(path.join(create_temp_dir(), "broken-cache.lg"));
    const session_state = create_session_state();
    const service = create_service({
      database: create_database(),
      session_state,
      project_event_handler: () => {
        throw new Error("热机失败");
      },
    });

    await expect(service.load_project({ path: project_path })).rejects.toThrow("热机失败");

    expect(session_state.snapshot()).toEqual({
      loaded: false,
      projectPath: "",
    });
  });

  it("打开工程保留项目语言，只在打开事务内对齐应用预过滤开关", async () => {
    const project_path = write_file(path.join(create_temp_dir(), "aligned.lg"));
    const database = create_database({
      meta: {
        source_language: "EN",
        target_language: "DE",
        mtool_optimizer_enable: true,
        skip_duplicate_source_text_enable: true,
      },
      asset_records: [{ path: "script.txt", sort_order: 0, file_type: "TXT" }],
      items: [
        create_item({ id: 1, file_path: "script.txt", file_type: "TXT", src: "こんにちは" }),
      ] as unknown as MutableJsonRecord[],
    });
    const service = create_service({ database, config: { mtool_optimizer_enable: false } });

    await expect(service.load_project({ path: project_path })).resolves.toEqual({
      project: {
        path: project_path,
        loaded: true,
        languages: { source_language: "EN", target_language: "DE" },
      },
      settings_alignment: {
        settings: { mtool_optimizer_enable: false, skip_duplicate_source_text_enable: true },
        changed: { mtool_optimizer_enable: true, skip_duplicate_source_text_enable: false },
      },
    });
    const meta_writes = vi.mocked(database.upsert_meta_entries).mock.calls.at(-1)?.[1];
    expect(meta_writes).toMatchObject({
      mtool_optimizer_enable: false,
      prefilter_config: { source_language: "EN", mtool_optimizer_enable: false },
    });
    expect(meta_writes).not.toHaveProperty("source_language");
    expect(meta_writes).not.toHaveProperty("target_language");
    // 英文源语言下日文原文被预过滤，打开事务只回写状态变化的条目。
    expect(database.patch_item_translation_fields).toHaveBeenCalledWith(project_path, [
      expect.objectContaining({
        item_id: 1,
        next: expect.objectContaining({ status: "LANGUAGE_SKIPPED" }),
      }),
    ]);
  });

  it("预过滤开关一致时打开工程不对齐也不改写设置", async () => {
    const project_path = write_file(path.join(create_temp_dir(), "same.lg"));
    const database = create_database({
      meta: {
        target_language: "KO",
        prefilter_config: {
          source_language: "EN",
          mtool_optimizer_enable: true,
          skip_duplicate_source_text_enable: true,
        },
      },
    });
    const service = create_service({ database });

    await expect(service.load_project({ path: project_path })).resolves.toEqual({
      project: {
        path: project_path,
        loaded: true,
        languages: { source_language: "EN", target_language: "KO" },
      },
    });
    expect(database.upsert_meta_entries).not.toHaveBeenCalled();
  });

  it("连续打开语言不同的工程时各自保留项目语言", async () => {
    const app_root = create_temp_dir();
    const source_path = write_file(path.join(app_root, "source", "script.txt"), "こんにちは");
    const database = new ProjectDatabase("1.0.0");
    const service = create_service({ app_root, database });
    const project_a = path.join(app_root, "a.lg");
    const project_b = path.join(app_root, "b.lg");
    try {
      await service.create_project_commit({
        source_paths: [source_path],
        path: project_a,
        languages: { source_language: "JA", target_language: "EN" },
      });
      await service.create_project_commit({
        source_paths: [source_path],
        path: project_b,
        languages: { source_language: "ALL", target_language: "KO" },
      });
      for (const [project_path, languages] of [
        [project_a, { source_language: "JA", target_language: "EN" }],
        [project_b, { source_language: "ALL", target_language: "KO" }],
        [project_a, { source_language: "JA", target_language: "EN" }],
      ] as const) {
        await expect(service.load_project({ path: project_path })).resolves.toMatchObject({
          project: { languages },
        });
        await expect(service.get_project_snapshot()).resolves.toMatchObject({
          project: { path: project_path, languages },
        });
      }
    } finally {
      await database.close();
    }
  });

  it("create-commit 拒绝非法初始语言且不创建工程", async () => {
    const database = create_database();
    const service = create_service({ database });
    await expect(
      service.create_project_commit({
        source_paths: [],
        path: path.join(create_temp_dir(), "invalid.lg"),
        languages: { source_language: "JA", target_language: "ALL" },
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    expect(database.create_project).not.toHaveBeenCalled();
  });

  it("create-commit 按源路径、目标路径和所选语言生成新工程事实", async () => {
    const app_root = create_temp_dir();
    const project_path = path.join(app_root, "created.lg");
    const source_path = write_file(path.join(app_root, "source", "script.txt"), "こんにちは");
    const database = new ProjectDatabase("1.0.0");
    const service = create_service({
      app_root,
      database,
      config: {
        source_language: "JA",
        target_language: "ZH",
        mtool_optimizer_enable: true,
        skip_duplicate_source_text_enable: true,
      },
    });

    try {
      await expect(
        service.create_project_commit({
          source_paths: [path.dirname(source_path)],
          path: project_path,
          languages: { source_language: "JA", target_language: "ZH" },
        }),
      ).resolves.toMatchObject({
        project: { path: project_path, loaded: true, languages: DEFAULT_PROJECT_LANGUAGE_SETTINGS },
      });

      expect(await database.get_all_asset_records(project_path)).toEqual([
        { path: path.join("source", "script.txt"), sort_order: 0, file_type: "TXT" },
      ]);
      expect(await database.get_all_items(project_path)).toMatchObject([
        {
          id: 1,
          file_path: path.join("source", "script.txt"),
          src: "こんにちは",
          status: "NONE",
        },
      ]);
      expect(await database.get_all_meta(project_path)).toMatchObject({
        source_language: "JA",
        target_language: "ZH",
        prefilter_config: {
          source_language: "JA",
          mtool_optimizer_enable: true,
          skip_duplicate_source_text_enable: true,
        },
      });
    } finally {
      await database.close();
    }
  });

  it("create-commit 目标工程已存在时追加时间戳写入新路径", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 2, 3, 4, 5));
    const database = new ProjectDatabase("1.0.0");
    try {
      const app_root = create_temp_dir();
      const project_path = write_file(path.join(app_root, "created.lg"), "old-project");
      const resolved_project_path = path.join(app_root, "created_20260602_030405.lg");
      const source_path = write_file(path.join(app_root, "source", "script.txt"), "こんにちは");
      const service = create_service({
        app_root,
        database,
      });

      await expect(
        service.create_project_commit({
          source_paths: [path.dirname(source_path)],
          path: project_path,
        }),
      ).resolves.toMatchObject({
        project: {
          path: resolved_project_path,
          loaded: true,
          languages: DEFAULT_PROJECT_LANGUAGE_SETTINGS,
        },
      });

      expect(fs.readFileSync(project_path, "utf-8")).toBe("old-project");
      expect(fs.existsSync(resolved_project_path)).toBe(true);
    } finally {
      await database.close();
      vi.useRealTimers();
    }
  });

  it("create-commit 时间戳路径也存在时追加递增序号", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 2, 3, 4, 5));
    const database = new ProjectDatabase("1.0.0");
    try {
      const app_root = create_temp_dir();
      const project_path = write_file(path.join(app_root, "created.lg"), "old-project");
      const timestamped_project_path = write_file(
        path.join(app_root, "created_20260602_030405.lg"),
        "old-timestamp",
      );
      const resolved_project_path = path.join(app_root, "created_20260602_030405_2.lg");
      const source_path = write_file(path.join(app_root, "source", "script.txt"), "こんにちは");
      const service = create_service({
        app_root,
        database,
      });

      await expect(
        service.create_project_commit({
          source_paths: [path.dirname(source_path)],
          path: project_path,
        }),
      ).resolves.toMatchObject({
        project: {
          path: resolved_project_path,
          loaded: true,
          languages: DEFAULT_PROJECT_LANGUAGE_SETTINGS,
        },
      });

      expect(fs.readFileSync(project_path, "utf-8")).toBe("old-project");
      expect(fs.readFileSync(timestamped_project_path, "utf-8")).toBe("old-timestamp");
      expect(fs.existsSync(resolved_project_path)).toBe(true);
    } finally {
      await database.close();
      vi.useRealTimers();
    }
  });

  it("create-commit 将默认预设内容、启用态和 revision 写入新工程", async () => {
    const app_root = create_temp_dir();
    const project_path = path.join(app_root, "created-with-presets.lg");
    write_file(
      path.join(app_root, "builtin", "glossary", "preset", "base.json"),
      '[{"src":"魔力","dst":"Mana"}]',
    );
    write_file(
      path.join(app_root, "builtin", "text_preserve", "preset", "base.json"),
      '[{"src":"\\\\[[^\\\\]]+\\\\]"}]',
    );
    write_file(
      path.join(app_root, "builtin", "translation_prompt", "preset", "base.txt"),
      "翻译提示词",
    );
    const database = new ProjectDatabase("1.0.0");
    const service = create_service({
      app_root,
      database,
      config: {
        glossary_default_preset: "builtin:base.json",
        text_preserve_default_preset: "builtin:base.json",
        translation_custom_prompt_default_preset: "builtin:base.txt",
      },
    });

    try {
      await expect(
        service.create_project_commit({
          source_paths: [],
          path: project_path,
        }),
      ).resolves.toMatchObject({
        project: { path: project_path, loaded: true, languages: DEFAULT_PROJECT_LANGUAGE_SETTINGS },
      });

      expect(await database.get_rules(project_path, "glossary")).toEqual([
        {
          entry_id: expect.any(String),
          src: "魔力",
          dst: "Mana",
          info: "",
          evidence: "",
          case_sensitive: false,
        },
      ]);
      expect(await database.get_rules(project_path, "text_preserve")).toEqual([
        {
          entry_id: expect.any(String),
          src: "\\[[^\\]]+\\]",
          info: "",
        },
      ]);
      expect(await database.get_rule_text(project_path, "translation_prompt")).toBe("翻译提示词");
      expect(await database.get_all_meta(project_path)).toMatchObject({
        glossary_enable: true,
        text_preserve_mode: "custom",
        translation_prompt_enable: true,
        "quality_rule_revision.glossary": 1,
        "quality_rule_revision.text_preserve": 1,
        "quality_prompt_revision.translation": 1,
      });
    } finally {
      await database.close();
    }
  });

  it("create-commit 在单个默认预设读取失败时继续创建可用工程", async () => {
    const app_root = create_temp_dir();
    const project_path = path.join(app_root, "created-with-missing-preset.lg");
    const database = new ProjectDatabase("1.0.0");
    const log_manager = create_log_manager();
    const service = create_service({
      app_root,
      database,
      log_manager,
      config: {
        glossary_default_preset: "builtin:missing.json",
      },
    });

    try {
      await expect(
        service.create_project_commit({
          source_paths: [],
          path: project_path,
        }),
      ).resolves.toMatchObject({
        project: { path: project_path, loaded: true, languages: DEFAULT_PROJECT_LANGUAGE_SETTINGS },
      });

      expect(await database.get_all_meta(project_path)).toMatchObject({
        text_preserve_mode: "smart",
      });
      expect(await database.get_all_meta(project_path)).not.toHaveProperty(
        "quality_rule_revision.glossary",
      );
      expect(log_manager.warning).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          context: expect.objectContaining({
            preset_directory: "glossary",
            virtual_id: "builtin:missing.json",
          }),
          source: "project-lifecycle",
        }),
      );
    } finally {
      await database.close();
    }
  });

  it("create-commit 拒绝旧前端最终事实字段", async () => {
    const app_root = create_temp_dir();
    const service = create_service({
      app_root,
      database: create_database(),
    });

    await expect(
      service.create_project_commit({
        source_paths: [],
        path: path.join(app_root, "legacy-payload.lg"),
        draft: { files: [], items: [] },
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "request.validation_failed" }));
  });

  it.each(["json", "evb"])("create-commit 跳过 %s 失败来源并继续创建可用文件", async (kind) => {
    const app_root = create_temp_dir();
    const project_path = path.join(app_root, "partial-created.lg");
    const source_dir = path.join(app_root, "source");
    write_file(path.join(source_dir, "script.txt"), "こんにちは");
    const broken_json = write_file(
      path.join(source_dir, kind === "json" ? "broken.json" : "broken.exe"),
      "{",
    );
    if (kind === "evb") fs.writeFileSync(broken_json, evb_fixture(new Map()).subarray(0, -1));
    const database = new ProjectDatabase("1.0.0");
    const log_manager = create_log_manager();
    const service = create_service({
      app_root,
      database,
      log_manager,
    });

    try {
      await expect(
        service.create_project_commit({
          source_paths: [source_dir],
          path: project_path,
        }),
      ).resolves.toMatchObject({
        project: { path: project_path, loaded: true, languages: DEFAULT_PROJECT_LANGUAGE_SETTINGS },
        source_operation: { saved_assets: kind === "json" ? 2 : 1, directory_changes: [] },
      });

      expect(await database.get_all_asset_records(project_path)).toEqual([
        ...(kind === "json"
          ? [{ path: path.join("source", "broken.json"), sort_order: 0, file_type: "NONE" }]
          : []),
        {
          path: path.join("source", "script.txt"),
          sort_order: kind === "json" ? 1 : 0,
          file_type: "TXT",
        },
      ]);
      expect(log_manager.warning).toHaveBeenCalledWith(
        expect.stringContaining(path.basename(broken_json)),
        expect.objectContaining({
          source: "project-lifecycle",
          error: expect.anything(),
          context: expect.objectContaining({ source_path: broken_json }),
        }),
      );
    } finally {
      await database.close();
    }
  });

  it("create-commit 保存零条目错误脚本并记录诊断日志", async () => {
    const app_root = create_temp_dir();
    const project_path = path.join(app_root, "scripts.lg");
    const game = path.join(app_root, "game");
    write_file(path.join(game, "data/System.json"), "{}");
    write_file(path.join(game, "js/rmmz_core.js"), "");
    const source = write_file(path.join(game, "js/plugins/bad.js"), "<test>");
    const database = new ProjectDatabase("1.0.0");
    const log_manager = create_log_manager();
    const service = create_service({ app_root, database, log_manager });
    try {
      const result = await service.create_project_commit({
        source_paths: [game],
        path: project_path,
      });
      expect(result["source_operation"]).toEqual({ saved_assets: 1, directory_changes: [] });
      const archive = await read_zip_fixture(
        (await database.read_asset_content(project_path, "game.rpgmaker"))!,
      );
      expect(zip_text(archive, "js/plugins/bad.js")).toEqual(fs.readFileSync(source, "utf8"));
      expect(await database.get_all_asset_records(project_path)).toMatchObject([
        { path: "game.rpgmaker", file_type: "RPGMAKER_MV_MZ" },
      ]);
      expect(await database.get_all_items(project_path)).toEqual([]);
      expect(log_manager.warning).toHaveBeenCalledWith(
        expect.stringContaining("bad.js"),
        expect.objectContaining({
          context: {
            warning: expect.objectContaining({
              code: "script_syntax_error",
              rel_path: "game.rpgmaker",
              internal_file_path: "js/plugins/bad.js",
            }),
          },
        }),
      );
    } finally {
      await database.close();
    }
  });

  it("新建、追加、替换与两种重置对同组异常原稿保持相同条目和默认资格", async () => {
    const root = create_temp_dir();
    const game = path.join(root, "game");
    const script = "CBR 顔画像 勇者\nCBR 表示 左";
    write_file(path.join(game, "data/System.json"), "{}");
    write_file(path.join(game, "js/rmmz_core.js"), "");
    write_file(path.join(game, "js/plugins.js"), 'const broken = "');
    write_file(
      path.join(game, "data/CommonEvents.json"),
      JSON.stringify([
        null,
        {
          list: [
            { code: 101, indent: 0, parameters: ["", 0, 0, 2] },
            { code: 401, indent: 0, parameters: ["こんにちは"] },
            { code: 355, indent: 0, parameters: [script.split("\n")[0]] },
            { code: 655, indent: 0, parameters: [script.split("\n")[1]] },
            { code: 355, indent: 0, parameters: ['say("こんにちは");'] },
            { code: 0, indent: 0, parameters: [] },
          ],
        },
      ]),
    );
    const broken = write_file(path.join(root, "broken.json"), "{");
    const database = new ProjectDatabase("1.0.0");
    const session_state = new ProjectSessionState();
    const lifecycle = create_service({ database, session_state });
    const content = new ProjectContentService(
      new GameDirectoryOperations(),
      database,
      new RuntimeOperationGate(),
      session_state,
      new ProjectWriteStore(
        database,
        () => undefined,
        (change) => adapt_project_change(session_state, change),
      ),
      create_pdf_execution(),
      undefined,
      create_log_manager(),
    );
    const created = path.join(root, "created.lg");
    const imported = path.join(root, "imported.lg");
    // 身份由各次写入分配。其余持久化字段必须与新建结果一致。
    const read_items = async (project: string) =>
      (await database.get_all_items(project)).map(({ id: _id, ...item }) => item);
    try {
      await lifecycle.create_project_commit({ path: created, source_paths: [game, broken] });
      const expected = await read_items(created);
      expect(expected.map((item) => [item.src, item.status])).toEqual([
        ["こんにちは", "NONE"],
        [script, "RULE_SKIPPED"],
        ['say("こんにちは");', "RULE_SKIPPED"], // 事件脚本整块保留，不再拆出字符串字面量。
      ]);
      const records = await database.get_all_asset_records(created);
      expect(records).toHaveLength(2);
      const files = records.map((record) => ({
        source_path: record.file_type === "RPGMAKER_MV_MZ" ? game : broken,
        target_rel_path: record.path,
      }));
      const broken_path = files.find((file) => file.source_path === broken)!.target_rel_path;
      await lifecycle.create_project_commit({ path: imported, source_paths: [] });
      const request = { files, conflict_action: "replace" };
      await content.import_files({
        ...request,
        expected_section_revisions: { files: 0, items: 0 },
      });
      expect(await read_items(imported)).toEqual(expected);
      for (const operation of ["replace", "files", "all"]) {
        await database.transaction(imported, (writer) => {
          const items = writer.get_all_items(imported);
          writer.set_items(imported, [
            ...items.map((item) => ({ ...item, dst: "旧译文", status: "PROCESSED" })),
            create_item({
              id: Math.max(...items.map((item) => Number(item.id))) + 1,
              file_path: broken_path,
              src: "已无法提取的旧条目",
              dst: "旧译文",
              status: "PROCESSED",
            }),
          ]);
        });
        if (operation === "replace")
          await content.import_files({
            ...request,
            expected_section_revisions: { files: 1, items: 1 },
          });
        else if (operation === "files")
          await content.reset_files({
            rel_paths: records.map((record) => record.path),
            expected_section_revisions: { files: 2, items: 2 },
          });
        else await content.reset_translation({ mode: "all" });
        expect(await read_items(imported), operation).toEqual(expected);
        expect(await database.get_all_asset_records(imported), operation).toEqual(records);
        expect((await database.read_asset_content(imported, broken_path))?.toString()).toBe("{");
      }
    } finally {
      await database.close();
    }
  });

  it("create-commit 全部源文件解析失败时保存可靠原稿并记录日志", async () => {
    const app_root = create_temp_dir();
    const project_path = path.join(app_root, "all-failed.lg");
    const broken_json = write_file(path.join(app_root, "source", "broken.json"), "{");
    const database = new ProjectDatabase("1.0.0");
    const log_manager = create_log_manager();
    const service = create_service({
      app_root,
      database,
      log_manager,
    });

    try {
      await expect(
        service.create_project_commit({
          source_paths: [path.dirname(broken_json)],
          path: project_path,
        }),
      ).resolves.toMatchObject({ source_operation: { saved_assets: 1, directory_changes: [] } });

      expect(
        (
          await database.read_asset_content(project_path, path.join("source", "broken.json"))
        )?.toString(),
      ).toBe("{");
      expect(log_manager.warning).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ source: "project-lifecycle" }),
      );
    } finally {
      await database.close();
    }
  });

  it("create-commit 没有来源实际保存时失败并记录日志", async () => {
    const app_root = create_temp_dir();
    const broken = write_file(path.join(app_root, "source", "broken.exe"), "");
    fs.writeFileSync(broken, evb_fixture(new Map()).subarray(0, -1));
    const database = new ProjectDatabase("1.0.0");
    const log_manager = create_log_manager();
    const service = create_service({ app_root, database, log_manager });
    try {
      await expect(
        service.create_project_commit({
          source_paths: [path.dirname(broken)],
          path: path.join(app_root, "none.lg"),
        }),
      ).rejects.toMatchObject({
        code: "file.parse_failed",
        public_details: { source_operation: { saved_assets: 0, directory_changes: [] } },
      });
      expect(log_manager.warning).toHaveBeenCalledWith(
        expect.stringContaining("broken.exe"),
        expect.objectContaining({ source: "project-lifecycle" }),
      );
    } finally {
      await database.close();
    }
  });

  it("高版本打开在业务写入前释放占用并保留当前会话，确认后可重试", async () => {
    const project_path = path.join(create_temp_dir(), "newer.lg");
    const current_path = path.join(path.dirname(project_path), "current.lg");
    const database = new ProjectDatabase("1.0.0");
    const session_state = create_session_state({ loaded: true, projectPath: current_path });
    const project_event_handler = vi.fn();
    const service = create_service({ database, session_state, project_event_handler });
    try {
      await database.create_project(current_path, "current");
      await database.create_project(project_path, "newer");
      await database.transaction(project_path, (writer) =>
        writer.set_meta(project_path, "target_app_version", "2.0.0"),
      );
      const before = fs.readFileSync(project_path);
      await expect(service.load_project({ path: project_path })).rejects.toMatchObject({
        code: "project.newer_app_version",
        public_details: { target_app_version: "2.0.0", current_app_version: "1.0.0" },
      });
      expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: current_path });
      expect(project_event_handler).not.toHaveBeenCalled();
      expect(fs.readFileSync(project_path)).toEqual(before);
      await service.load_project({ path: project_path, confirmed_target_app_version: "2.0.0" });
      expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: project_path });
      expect((await database.get_all_meta(project_path)).target_app_version).toBe("2.0.0");
    } finally {
      await database.close();
    }
  });

  it("preview 在任务运行时读取另一工程的磁盘概览并保留当前会话", async () => {
    const project_path = path.join(create_temp_dir(), "preview.lg");
    const database = new ProjectDatabase("1.0.0");
    await database.create_project(project_path, "preview");
    const session_state = create_session_state({ loaded: true, projectPath: "current.lg" });
    const project_event_handler = vi.fn();
    const service = create_service({
      database,
      session_state,
      project_event_handler,
      task_busy: true,
    });
    try {
      expect(await service.get_project_preview({ path: project_path })).toMatchObject({
        preview: { file_paths: [], translation_stats: { total_items: 0 } },
      });
      expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: "current.lg" });
      expect(project_event_handler).not.toHaveBeenCalled();
    } finally {
      await database.close();
    }
  });

  it("unload 在数据库收尾后才清理缓存和公开会话", async () => {
    const calls: string[] = [];
    const project_path = "E:/Project/demo.lg";
    const database = create_database({ calls });
    const service = create_service({
      database,
      project_event_handler: () => {
        calls.push("cache");
      },
      session_state: create_session_state({
        loaded: true,
        projectPath: project_path,
      }),
    });

    await expect(service.unload_project()).resolves.toEqual({
      project: {
        path: "",
        loaded: false,
      },
    });

    expect(calls).toEqual(["closeProject", "cache"]);
    expect(database.close_project).toHaveBeenCalledWith(project_path);
  });

  it("unload 未加载时不释放 database 缓存", async () => {
    const database = create_database();
    const service = create_service({
      database,
      session_state: create_session_state({ loaded: false, projectPath: "" }),
    });

    await service.unload_project();

    expect(database.close_project).not.toHaveBeenCalled();
  });

  it.each(["unload", "load", "create"] as const)(
    "%s 遇到 A 的 WAL 读事务时不发布新状态，重试后只复制主文件也有最新译文和修订",
    async (operation) => {
      const root = create_temp_dir();
      const a = path.join(root, "a.lg");
      const b = path.join(root, "b.lg");
      const copy = path.join(root, "a-copy.lg");
      const source = write_file(path.join(root, "source.txt"), "source");
      const database = new ProjectDatabase("1.0.0");
      const worker = new ComputeWorkerClient({ execution: { kind: "in_process" } });
      const cache = new CacheManager({ database, logManager: null, workerClient: worker });
      const session_state = create_session_state();
      const service = create_service({ database, session_state, cache });
      try {
        await service.create_project_commit({ path: a, source_paths: [source] });
        const [item] = await cache.readTranslationItems();
        const item_id = item!.item_id;
        const expired_cursor = cache.items.readBatches(
          { max_items: 1, max_bytes: 4096 },
          (row) => row,
        );
        if (operation === "load") {
          await database.create_project(b, "B", (writer) =>
            writer.set_meta(b, "updated_at", "before"),
          );
        }
        const checkpoint = database.close_project.bind(database);
        const close_project = vi
          .spyOn(database, "close_project")
          .mockImplementation(async (target) => {
            expect(target).toBe(a);
            expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: a });
            await expect(cache.items.readItem(item_id)).rejects.toMatchObject({
              code: "runtime.cancelled",
            });
            await checkpoint(target);
          });
        let revision = 0;
        {
          using reader = new DatabaseSync(a, { readOnly: true });
          reader.exec("BEGIN");
          reader.prepare("SELECT count(*) FROM items").get();
          revision = await database.transaction(a, (writer) => {
            writer.patch_item_translation_fields(a, [
              { item_id, next: { dst: "最新译文", name_dst: null, status: "PROCESSED" } },
            ]);
            return Number(writer.bump_section_revisions(a, ["items"]).items);
          });
          const transaction = vi.spyOn(database, "transaction");
          const create = vi.spyOn(database, "create_project");
          const publish = vi.fn();
          session_state.subscribe_change(publish);
          if (operation === "unload") {
            await expect(service.unload_project()).rejects.toMatchObject({ code: "database.busy" });
          } else {
            const switching =
              operation === "load"
                ? service.load_project({ path: b })
                : service.create_project_commit({ path: b, source_paths: [source] });
            await expect(switching).rejects.toMatchObject({
              code: "data.committed_sync_failed",
              public_details: { committed: true, action: "reload_project" },
            });
            if (operation === "load") {
              expect(transaction.mock.calls.filter(([target]) => target === b)).toHaveLength(1);
              expect((await database.get_all_meta(b)).updated_at).not.toBe("before");
            } else {
              expect(create).toHaveBeenCalledOnce();
              const items = await database.read(b, (db) => db.get_all_items(b));
              expect(items).toEqual([expect.objectContaining({ src: "source" })]);
            }
          }
          expect(publish).not.toHaveBeenCalled();
          expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: a });
          expect(cache.snapshot().projectPath).toBe(a);
          await expect(cache.items.readItem(item_id)).resolves.toMatchObject({ dst: "最新译文" });
        }
        if (operation === "unload") {
          await service.unload_project();
          expect(session_state.snapshot()).toEqual({ loaded: false, projectPath: "" });
        } else {
          let fail_b_publish = true;
          let restored_item_dst: string | null | undefined;
          const unsubscribe_restore_probe = session_state.subscribe_change(async (change) => {
            if (change.projectPath === b && fail_b_publish) {
              fail_b_publish = false;
              throw new Error("publish b failed");
            }
            if (change.projectPath === a) {
              restored_item_dst = (await cache.items.readItem(item_id))?.dst;
            }
          });
          try {
            await expect(service.load_project({ path: b })).rejects.toMatchObject({
              code: "data.committed_sync_failed",
              public_details: { committed: true, action: "reload_project" },
            });
            expect(restored_item_dst).toBe("最新译文");
            expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: a });
          } finally {
            unsubscribe_restore_probe();
          }
          await service.load_project({ path: b }); // 恢复已提交事实，不重新创建 B。
          expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: b });
        }
        expect(close_project).toHaveBeenCalledTimes(operation === "unload" ? 2 : 3);
        await expect(expired_cursor.next()).rejects.toMatchObject({ code: "runtime.cancelled" });
        fs.copyFileSync(a, copy);
        const snapshot = await database.read(copy, (db) => ({
          item: db.get_all_items(copy)[0],
          revision: new ProjectDataReader(db).read_snapshot(copy).section_revisions.items,
        }));
        expect(snapshot).toMatchObject({ item: { dst: "最新译文" }, revision });
        using copied = new DatabaseSync(copy, { readOnly: true });
        expect(copied.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        await cache.dispose();
        await worker.dispose();
        await database.close();
      }
    },
  );

  it.each(["unload", "switch"] as const)(
    "%s 等统计释放和 WAL 收尾后才撤下工程，届时仅复制主文件也能重开",
    async (operation) => {
      const { database, session_state, a, b, root, registry, observer } =
        await create_release_fixture();
      const scan_started = Promise.withResolvers<void>();
      const finish_scan = Promise.withResolvers<void>();
      const release_started = Promise.withResolvers<void>();
      const checkpoint_started = Promise.withResolvers<void>();
      const finish_checkpoint = Promise.withResolvers<void>();
      const close_project = database.close_project.bind(database);
      vi.spyOn(database, "close_project").mockImplementation(async (project) => {
        checkpoint_started.resolve();
        await finish_checkpoint.promise;
        await close_project(project);
      });
      const scans: string[] = [];
      const summary = new ProjectSummaryService(session_state, database, {
        async read(project) {
          scans.push(project);
          if (scans.length !== 1) return read_project_status_counts_snapshot(project);
          // 用生产聚合 SQL 和真实只读事务持住保存前的 WAL 快照；只控制结算时点。
          using reader = new DatabaseSync(project, { readOnly: true });
          reader.exec("BEGIN");
          const access = new ProjectDatabaseAccess(project, reader);
          const revision = build_section_revisions_from_meta(access.get_all_meta(project)).items;
          const counts = [...read_item_status_counts_with_db(reader)];
          scan_started.resolve();
          await finish_scan.promise;
          reader.exec("COMMIT");
          return { revision, counts };
        },
      });
      const lifecycle = create_service({
        database,
        session_state,
        async release_project_resources() {
          release_started.resolve();
          await summary.release_project_resources();
        },
      });
      let scan: Promise<unknown> | undefined;
      let release: Promise<unknown> | undefined;
      try {
        await lifecycle.load_project({ path: a });
        scan = summary.read();
        void scan.catch(() => undefined);
        await Promise.race([scan_started.promise, scan]);
        await save_release_prompt(database, a);
        expect(fs.statSync(`${a}-wal`).size).toBeGreaterThan(0);
        expect(read_main_file_copy(a, path.join(root, "before.lg"))).toEqual({
          text: null,
          prompts: undefined,
          integrity: "ok",
        });

        release =
          operation === "unload" ? lifecycle.unload_project() : lifecycle.load_project({ path: b });
        void release.catch(() => undefined);
        await Promise.race([release_started.promise, release]);
        expect(await observer.find_project_owner(a)).toMatchObject({ pid: 12345 });
        expect(database.close_project).not.toHaveBeenCalled();
        const late = summary.read_translation_stats().then(
          () => "unexpected success",
          (error: unknown) => error,
        );
        finish_scan.resolve();
        await Promise.race([checkpoint_started.promise, release]);
        expect(await observer.find_project_owner(a)).toMatchObject({ pid: 12345 });
        expect(await observer.find_project_owner(b)).toBeNull();
        expect(await late).toMatchObject({ code: "runtime.cancelled" });
        expect(scans).toEqual([a]);

        // 订阅者通过真实注册文件看到撤下，然后只复制主文件；不必等卸载调用返回。
        let copy: ReturnType<typeof read_main_file_copy> | undefined;
        session_state.subscribe_change(async (change) => {
          if (change.projectPath !== a && copy === undefined) {
            expect(await observer.find_project_owner(a)).toBeNull();
            expect(fs.existsSync(`${a}-wal`)).toBe(false);
            expect(fs.existsSync(`${a}-shm`)).toBe(false);
            copy = read_main_file_copy(a, path.join(root, "released.lg"));
          }
        });
        finish_checkpoint.resolve();
        await release;
        await expect(scan).rejects.toMatchObject({ code: "runtime.cancelled" });
        expect(copy).toEqual({ text: "已保存提示词", prompts: 1, integrity: "ok" });
        if (operation === "switch") {
          expect(await observer.find_project_owner(b)).toMatchObject({ pid: 12345 });
          expect(await summary.read()).toMatchObject({
            projectPath: b,
            snapshot: { entries: [{ rel_path: "b.txt" }] },
          });
        }
      } finally {
        finish_scan.resolve();
        finish_checkpoint.resolve();
        await Promise.allSettled([scan, release]);
        vi.mocked(database.close_project).mockRestore();
        await summary.dispose();
        await registry.stop();
        await database.close();
      }
    },
  );

  it.each(["unload", "switch"] as const)(
    "%s 的真实 WAL busy 不撤下 A，B 已提交时保留恢复错误",
    async (operation) => {
      const { database, session_state, a, b, root, registry, observer } =
        await create_release_fixture();
      const summary = new ProjectSummaryService(session_state, database, {
        read: async (project) => read_project_status_counts_snapshot(project),
      });
      const lifecycle = create_service({
        database,
        session_state,
        release_project_resources: () => summary.release_project_resources(),
      });
      try {
        await lifecycle.load_project({ path: a });
        {
          using holder = new DatabaseSync(a, { readOnly: true });
          holder.exec("BEGIN");
          read_item_status_counts_with_db(holder);
          await save_release_prompt(database, a);
          const busy = { code: "database.busy" };
          if (operation === "unload") {
            await expect(lifecycle.unload_project()).rejects.toMatchObject(busy);
          } else {
            await expect(lifecycle.load_project({ path: b })).rejects.toMatchObject({
              code: "data.committed_sync_failed",
              cause: busy,
              public_details: { committed: true, action: "reload_project" },
            });
            expect((await database.get_all_meta(b)).updated_at).not.toBe("before");
          }
          expect(await observer.find_project_owner(a)).toMatchObject({ pid: 12345 });
          expect(await observer.find_project_owner(b)).toBeNull();
          holder.exec("COMMIT");
        }
        expect((await summary.read()).projectPath).toBe(a);
        await lifecycle.unload_project();
        expect(read_main_file_copy(a, path.join(root, "retry.lg"))).toEqual({
          text: "已保存提示词",
          prompts: 1,
          integrity: "ok",
        });
      } finally {
        await summary.dispose();
        await registry.stop();
        await database.close();
      }
    },
    15_000,
  );

  it("关闭后发布窗口内阻断并发数据库读取，不残留 WAL 副文件", async () => {
    const { a, database, session_state, registry } = await create_release_fixture();
    const publish_entered = Promise.withResolvers<void>();
    const release_publish = Promise.withResolvers<void>();
    const unsubscribe = session_state.subscribe_change(async (change) => {
      if (change.loaded) return; // 只在卸载清空会话的发布处暂停。
      publish_entered.resolve();
      await release_publish.promise;
    });
    const lifecycle = create_service({ database, session_state });
    let unloading: Promise<unknown> | null = null;
    try {
      await lifecycle.load_project({ path: a });
      await save_release_prompt(database, a);
      unloading = lifecycle.unload_project();
      await publish_entered.promise;

      await expect(database.get_all_meta(a)).rejects.toMatchObject({
        code: "runtime.cancelled",
        diagnostic_context: expect.objectContaining({ reason: "project_checkpoint_in_progress" }),
      });
      for (const suffix of ["-wal", "-shm"]) {
        expect(fs.existsSync(a + suffix)).toBe(false);
      }

      release_publish.resolve();
      await unloading;
      for (const suffix of ["-wal", "-shm"]) {
        expect(fs.existsSync(a + suffix)).toBe(false);
      }
    } finally {
      release_publish.resolve();
      await unloading?.catch(() => undefined);
      unsubscribe();
      await registry.stop();
      await database.close();
    }
  });

  it("切换工程发布失败时先解除存储层屏障再恢复旧工程快照", async () => {
    const { a, b, database, session_state, registry } = await create_release_fixture();
    let fail_b_publish = true;
    const unsubscribe = session_state.subscribe_change((change) => {
      if (change.projectPath === b && fail_b_publish) {
        fail_b_publish = false;
        throw new Error("publish_b_failed");
      }
    });
    const lifecycle = create_service({ database, session_state });
    try {
      await lifecycle.load_project({ path: a });
      await expect(lifecycle.load_project({ path: b })).rejects.toMatchObject({
        code: "data.committed_sync_failed",
        public_details: { committed: true, action: "reload_project" },
      });
      expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: a });
      // 恢复读取能完成，说明发布失败时已解除存储层屏障。
      expect((await database.get_all_meta(a)).name).toBe("a.txt");

      await lifecycle.load_project({ path: b });
      expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: b });

      await lifecycle.unload_project();
      expect(session_state.snapshot()).toEqual({ loaded: false, projectPath: "" });
    } finally {
      unsubscribe();
      await registry.stop();
      await database.close();
    }
  });

  it("入口路径含首尾空白时与会话及缓存身份一致，卸载后缓存清空", async () => {
    const { a, database, session_state, registry } = await create_release_fixture();
    const cache = new CacheManager({
      database,
      logManager: null,
      workerClient: new ComputeWorkerClient({ execution: { kind: "in_process" } }),
    });
    const lifecycle = create_service({ database, session_state, cache });
    try {
      const loaded = await lifecycle.load_project({ path: `  ${a}  ` });
      expect(loaded.project).toMatchObject({ path: a, loaded: true });
      expect(session_state.snapshot()).toEqual({ loaded: true, projectPath: a });
      expect(cache.snapshot()).toMatchObject({ projectPath: a, freshness: "fresh" });

      await lifecycle.unload_project();
      expect(cache.snapshot()).toMatchObject({ projectPath: "", freshness: "empty" });
      expect(session_state.snapshot()).toEqual({ loaded: false, projectPath: "" });
      for (const suffix of ["-wal", "-shm"]) expect(fs.existsSync(a + suffix)).toBe(false);
    } finally {
      await cache.dispose();
      await registry.stop();
      await database.close();
    }
  });

  async function create_release_fixture() {
    const root = create_temp_dir();
    const a = path.join(root, "a.lg");
    const b = path.join(root, "b.lg");
    const database = new ProjectDatabase("1.0.0");
    for (const [project, asset] of [
      [a, "a.txt"],
      [b, "b.txt"],
    ] as const) {
      await database.create_project(project, asset, (writer) => {
        writer.add_asset(project, asset, Buffer.from(asset), "TXT", null);
        writer.set_meta(project, "updated_at", "before");
      });
    }
    const session_state = new ProjectSessionState();
    const options = {
      paths: { get_user_data_path: (name: string) => path.join(root, name) },
      session_state,
      app_version: "1.0.0",
    };
    const registry = new InstanceRegistryService({ ...options, pid: 12345 });
    const observer = new InstanceRegistryService({ ...options, pid: 12346 });
    await registry.start("http://127.0.0.1:12345");
    return { root, a, b, database, session_state, registry, observer };
  }

  function save_release_prompt(database: ProjectDatabase, project: string) {
    return new ProjectWriteStore(database, () => undefined, null).save_prompt({
      projectPath: project,
      expectedSectionRevisions: { prompts: 0 },
      promptRuleType: TRANSLATION_PROMPT.database_type,
      text: "已保存提示词",
      revisionKey: TRANSLATION_PROMPT.revision_meta_key,
    });
  }

  function read_main_file_copy(source: string, copy: string) {
    fs.copyFileSync(source, copy);
    for (const suffix of ["-wal", "-shm"]) expect(fs.existsSync(copy + suffix)).toBe(false);
    // 只读打开 WAL 模式的单文件可能创建空副文件；使用 immutable 并禁止加载源库的 WAL。
    const url = pathToFileURL(copy);
    url.searchParams.set("immutable", "1");
    using reader = new DatabaseSync(url, { readOnly: true });
    const access = new ProjectDatabaseAccess(copy, reader);
    return {
      text: access.get_rule_text(copy, TRANSLATION_PROMPT.database_type),
      prompts: access.get_all_meta(copy)[TRANSLATION_PROMPT.revision_meta_key],
      integrity: reader.prepare("PRAGMA integrity_check").get()?.integrity_check,
    };
  }

  // 每个用例独占临时目录，隔离工程和来源文件。
  function create_temp_dir(): string {
    const temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-project-lifecycle-"));
    cleanup_paths.push(temp_dir);
    return temp_dir;
  }

  // 文件内容同时供来源解析和真实数据库场景使用。
  function write_file(file_path: string, content = "demo"): string {
    fs.mkdirSync(path.dirname(file_path), { recursive: true });
    fs.writeFileSync(file_path, content, "utf-8");
    return file_path;
  }

  // 服务工厂保留真实 AppPathService，只替换数据库、设置、日志与事件边界。
  /** 构造旧版跨文件去重工程：设置已对齐、无内容迁移，只缺协调结果。 */
  async function create_legacy_cross_file_project(
    database: ProjectDatabase,
    project_path: string,
  ): Promise<void> {
    await database.create_project(project_path, "legacy-cross-file", (writer) => {
      writer.upsert_meta_entries(project_path, {
        mtool_optimizer_enable: true,
        skip_duplicate_source_text_enable: true,
        text_preserve_mode: "smart",
        glossary_enable: true,
        translation_prompt_legacy_migrated: true,
        "migration.asset_file_type_complete": true,
      });
      writer.set_items(project_path, [
        create_item({ id: 1, src: "同文", file_path: "a.txt", status: "PROCESSED" }),
        create_item({ id: 2, src: "同文", file_path: "b.txt", status: "DUPLICATED" }),
      ]);
    });
    await database.close_project(project_path);
  }

  function read_scope_item_ids(project_path: string): Array<{ item_id: number }> {
    const database = new DatabaseSync(project_path, { readOnly: true });
    try {
      return database
        .prepare(`SELECT item_id FROM ${ITEM_DUPLICATE_SCOPE_TABLE} ORDER BY item_id`)
        .all() as Array<{ item_id: number }>;
    } finally {
      database.close();
    }
  }

  function create_service(options: {
    app_root?: string;
    database: ProjectDatabase;
    session_state?: ProjectSessionState;
    config?: MutableJsonRecord;
    log_manager?: LogManager & {
      info: ReturnType<typeof vi.fn>;
      error: ReturnType<typeof vi.fn>;
    };
    project_event_handler?: CacheLifecycleHandler;
    cache?: ConstructorParameters<typeof ProjectLifecycleService>[7];
    task_busy?: boolean;
    remote_import?: RemoteNovelImportPort;
    release_project_resources?: (project_path: string) => Promise<void>;
  }): ProjectLifecycleService {
    const app_root = options.app_root ?? create_temp_dir();
    const project_event_handler = options.project_event_handler ?? vi.fn();
    let languages: ProjectLanguageSettings = DEFAULT_PROJECT_LANGUAGE_SETTINGS;
    return new ProjectLifecycleService(
      new GameDirectoryOperations(),
      options.database,
      create_runtime_gate(options.task_busy ?? false),
      options.session_state ?? create_session_state(),
      create_setting_service(options.config ?? {}),
      new AppPathService({
        appRoot: app_root,
        builtinRoot: path.join(app_root, "builtin"),
      }),
      options.log_manager ?? create_log_manager(),
      options.cache ?? {
        installProject: (projectPath, snapshot) => {
          languages = snapshot.languages;
          return project_event_handler({ projectPath, snapshot });
        },
        clearProject: (projectPath) => project_event_handler({ projectPath: projectPath ?? "" }),
        pauseProjectReads: async () => () => {},
        languages: { readBlock: () => languages } as never,
      },
      new ProjectWriteStore(options.database, () => undefined, null),
      create_pdf_execution(),
      undefined,
      undefined,
      options.remote_import,
      options.release_project_resources,
    );
  }

  /** 用真实占用门禁验证生命周期命令的忙碌边界。 */
  function create_runtime_gate(busy: boolean): RuntimeOperationGate {
    const gate = new RuntimeOperationGate();
    if (busy) gate.begin_runtime("batch_translation");
    return gate;
  }

  // 数据库 fake 只提供无需真实持久化的生命周期场景所需读取面。
  function create_database(
    options: {
      meta?: MutableJsonRecord;
      items?: MutableJsonRecord[];
      asset_records?: Array<{ path: string; sort_order: number; file_type?: string }>;
      rule_text_by_type?: Record<string, string>;
      calls?: string[];
    } = {},
  ): TestProjectDatabase {
    const read_project_preview = vi.fn();
    const close_project = vi.fn(() => {
      options.calls?.push("closeProject");
    });
    return {
      read_project_preview,
      prepare: async () => ({ duplicate_scope_migration_pending: false }),
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        return callback(this as unknown as ProjectDatabaseAccess);
      },
      get_all_meta: vi.fn(() => options.meta ?? {}),
      get_all_items: vi.fn(() => options.items ?? []),
      get_duplicate_coordination_items: vi.fn(() => options.items ?? []),
      get_item_count: vi.fn(() => (options.items ?? []).length),
      get_rules: vi.fn(() => []),
      read_pdf_summaries: vi.fn(() => ({})),
      get_all_asset_records: vi.fn(() => options.asset_records ?? []),
      get_rule_text: vi.fn(
        (_project_path: string, rule_type: string) => options.rule_text_by_type?.[rule_type] ?? "",
      ),
      transaction: vi.fn(function (
        this: ProjectDatabaseAccess,
        _project_path: string,
        callback: (writer: ProjectDatabaseAccess) => unknown,
      ) {
        return callback(this);
      }),
      create_project: vi.fn((_project_path: string, _name: string, initialize?: () => void) =>
        initialize?.(),
      ),
      set_meta: vi.fn(),
      set_knowledge: vi.fn(),
      bump_section_revisions: vi.fn(),
      set_rules: vi.fn(),
      set_rule_text: vi.fn(),
      add_asset: vi.fn(),
      set_items: vi.fn(() => []),
      upsert_meta_entries: vi.fn(),
      patch_item_translation_fields: vi.fn(),
      suspend_project_access: vi.fn(() => () => {}),
      close_project,
    } as unknown as TestProjectDatabase;
  }

  // 会话状态 helper 通过公开方法预置 loaded 快照，避免手写内部字段。
  function create_session_state(
    state: { loaded: boolean; projectPath: string } = {
      loaded: false,
      projectPath: "",
    },
  ): ProjectSessionState {
    const session_state = new ProjectSessionState();
    if (state.loaded) {
      session_state.mark_loaded(state.projectPath);
    }
    return session_state;
  }

  // 设置服务 fake 合并项目默认值，确保 create-commit 用例只声明场景差异。
  function create_setting_service(config: MutableJsonRecord) {
    return {
      read_app_language: vi.fn(() => config["app_language"] ?? "ZH"),
      read_setting: vi.fn(() => ({
        app_language: "ZH",
        mtool_optimizer_enable: true,
        skip_duplicate_source_text_enable: true,
        ...config,
      })),
    } as unknown as AppSettingService;
  }

  // 日志 fake 用于断言生命周期诊断，不参与业务状态计算。
  function create_log_manager() {
    return {
      info: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
    } as unknown as LogManager & {
      info: ReturnType<typeof vi.fn>;
      error: ReturnType<typeof vi.fn>;
      warning: ReturnType<typeof vi.fn>;
    };
  }
});
