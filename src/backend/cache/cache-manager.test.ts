import { ProjectDataReader, create_empty_quality_rule_block } from "../project/project-data-reader";
import { describe, expect, it, vi } from "vitest";

import { normalize_item_name_field } from "../../domain/item";
import type { ProjectDatabase, ProjectDatabaseAccess } from "../database/database-operations";
import type { LogManager } from "../log/log-manager";
import { ComputeWorkerClient } from "../worker/compute-worker-client";
import { build_project_committed_change } from "../project/project-committed-change";
import type { ProjectItemTextReaderPort } from "./cache-types";
import { CacheManager } from "./cache-manager";
import { NativeFs } from "../../native/native-fs";
import { NativePathPolicy } from "../../native/native-path";
import { build_proofreading_page_row_id } from "../../shared/proofreading/proofreading-types";
import type { ProofreadingItemText } from "../../shared/proofreading/proofreading-types";

type MutableRecord = Record<string, unknown>;

/** 提供数据库行，字段覆盖由各用例声明。 */
function create_item(overrides: MutableRecord = {}): MutableRecord {
  return {
    id: 1,
    src: "こんにちは",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row: 0,
    file_type: "TXT",
    file_path: "script.txt",
    status: "NONE",
    skip_internal_filter: false,
    ...overrides,
  };
}

/** 隔离数据库访问，并记录全量与局部读取成本。 */
function create_database(
  options: {
    meta?: MutableRecord;
    items?: MutableRecord[];
    rules?: Record<string, MutableRecord[]>;
    throw_on_get_all_items?: boolean;
  } = {},
): ProjectDatabaseAccess & {
  get_all_items: ReturnType<typeof vi.fn>;
  get_items_by_ids: ReturnType<typeof vi.fn>;
  read_items_window: ReturnType<typeof vi.fn>;
  get_rules: ReturnType<typeof vi.fn>;
  get_rule_text: ReturnType<typeof vi.fn>;
} {
  const get_all_items = vi.fn(() => {
    if (options.throw_on_get_all_items) {
      throw new Error("items 读取失败");
    }
    return options.items ?? [];
  });
  const get_items_by_ids = vi.fn((_project_path: string, item_ids: number[]) => {
    const ids = new Set(item_ids);
    return (options.items ?? []).filter((item) =>
      ids.has(Number(item["id"] ?? item["item_id"] ?? 0)),
    );
  });
  const get_item_count = vi.fn(() => (options.items ?? []).length);
  const read_items_window = vi.fn(
    (_project_path: string, after_item_id: number, budget: { max_items: number }) => {
      const items = (options.items ?? [])
        .filter((item) => Number(item["id"] ?? item["item_id"] ?? 0) > after_item_id)
        .slice(0, budget.max_items);
      return {
        items,
        next_item_id:
          items.length === 0
            ? after_item_id
            : Number(items.at(-1)?.["id"] ?? items.at(-1)?.["item_id"] ?? after_item_id),
      };
    },
  );
  const get_rules = vi.fn((_project_path: string, rule_type: string) => {
    return options.rules?.[rule_type] ?? [];
  });
  const get_rule_text = vi.fn(() => null);
  const access = {
    read_pdf_summaries: () => ({}),
    read_pdf_documents: vi.fn(() => []),
    get_all_meta: vi.fn(() => options.meta ?? {}),
    get_all_items,
    get_item_count,
    get_items_by_ids,
    read_items_window,
    get_all_asset_records: vi.fn(() => [{ path: "script.txt", sort_order: 0, file_type: "TXT" }]),
    get_rules,
    get_rule_text,
  } as unknown as ProjectDatabaseAccess & {
    get_all_items: ReturnType<typeof vi.fn>;
    get_items_by_ids: ReturnType<typeof vi.fn>;
    read_items_window: ReturnType<typeof vi.fn>;
    get_rules: ReturnType<typeof vi.fn>;
    get_rule_text: ReturnType<typeof vi.fn>;
  };
  return Object.assign(access, {
    read: async <T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T) =>
      callback(access),
  });
}

/** 使用真实评估函数，记录重算次数。 */
function create_worker(): ComputeWorkerClient {
  const client = new ComputeWorkerClient({ execution: { kind: "in_process" } });
  vi.spyOn(client, "runProofreading");
  return client;
}

/** 测试正文源复用数据库替身的当前条目，避免打开真实 `.lg` 文件。 */
function create_text_reader(database: ProjectDatabaseAccess): ProjectItemTextReaderPort {
  const to_text = (row: Record<string, unknown>): ProofreadingItemText => ({
    src: String(row["src"] ?? ""),
    dst: String(row["dst"] ?? ""),
    name_src: normalize_item_name_field(row["name_src"]),
    name_dst: normalize_item_name_field(row["name_dst"]),
  });
  return {
    readItemText: (item_id) => {
      const row = database.get_items_by_ids("", [item_id])[0];
      return row === undefined ? null : to_text(row);
    },
    readItemTexts: (item_ids) => {
      const rows = database.get_items_by_ids("", [...item_ids]);
      return new Map(rows.map((row) => [Number(row["id"]), to_text(row)]));
    },
    invalidate: () => undefined,
    close: () => undefined,
  };
}

/** 用真实缓存组合根串联数据库替身与评估器。 */
function create_cache(options: {
  database: ProjectDatabaseAccess;
  logManager?: Pick<LogManager, "warning" | "error"> | null;
  worker?: ComputeWorkerClient;
  nativeFs?: NativeFs;
  createTextReader?: (projectPath: string) => ProjectItemTextReaderPort;
}): CacheManager {
  return new CacheManager({
    database: options.database as unknown as ProjectDatabase,
    logManager: options.logManager ?? null,
    workerClient: options.worker ?? create_worker(),
    ...(options.nativeFs === undefined ? {} : { nativeFs: options.nativeFs }),
    createTextReader: options.createTextReader ?? (() => create_text_reader(options.database)),
  });
}

describe("CacheManager", () => {
  it("项目语言随提交更新，缓存同步失败后从已提交事实恢复，卸载后回到默认值", async () => {
    const project = "E:/Project/languages.lg";
    const meta = {
      source_language: "EN",
      target_language: "KO",
      "project_runtime_revision.project": 0,
    };
    const database = create_database({ meta });
    const cache = create_cache({ database });
    await cache.warmProject(project);
    expect(cache.languages.readBlock()).toEqual({ source_language: "EN", target_language: "KO" });

    meta.target_language = "DE";
    meta["project_runtime_revision.project"] = 1;
    const committed = build_project_committed_change(
      database,
      {
        projectPath: project,
        source: "project_settings_update",
        updatedSections: ["project"],
        qualityStatisticsScope: "none",
      },
      meta,
    );
    vi.spyOn(cache.languages, "replace").mockImplementationOnce(() => {
      throw new Error("language sync failed");
    });
    await expect(cache.applyCommittedChange(committed)).rejects.toThrow("language sync failed");
    expect(cache.snapshot().freshness).toBe("fresh");
    expect(cache.languages.readBlock()).toEqual({ source_language: "EN", target_language: "DE" });
    expect(cache.readSectionRevisions().project).toBe(1);
    cache.clearProject();
    expect(cache.languages.readBlock()).toEqual({ source_language: "JA", target_language: "ZH" });
  });

  it("已提交快照安装失败后阻止读取，重新热机恢复完整事实", async () => {
    const project = "E:/Project/demo.lg";
    const database = create_database({ items: [create_item()] });
    const cache = create_cache({ database });
    const snapshot = new ProjectDataReader(database).read_snapshot(project);
    vi.spyOn(cache.files, "replace").mockImplementationOnce(() => {
      throw new Error("install failed");
    });
    expect(() => cache.installProject(project, snapshot)).toThrow("install failed");
    expect(cache.snapshot().freshness).toBe("recoverable_error");
    await expect(cache.items.readItem(1)).rejects.toMatchObject({
      code: "data.committed_sync_failed",
    });
    await cache.warmProject(project);
    expect(await cache.items.readItem(1)).toMatchObject({ item_id: 1, src: "こんにちは" });
    expect(cache.snapshot().itemCount).toBe(snapshot.item_count);
    expect(cache.files.readFileEntries()).toEqual(Object.values(snapshot.files));
    expect(cache.snapshot()).toMatchObject({
      freshness: "fresh",
      sectionRevisions: snapshot.section_revisions,
    });
  });

  it("热机后缓存当前工程 items、质量块、提示词块和 section revision", async () => {
    const cache = create_cache({
      database: create_database({
        meta: {
          "project_runtime_revision.items": 2,
          "quality_rule_revision.glossary": 3,
          "quality_prompt_revision.translation": 4,
        },
        items: [create_item()],
      }),
    });

    await cache.warmProject("E:/Project/demo.lg");

    expect(cache.snapshot()).toMatchObject({
      projectPath: "E:/Project/demo.lg",
      freshness: "fresh",
      itemCount: 1,
      sectionRevisions: {
        items: 2,
        quality: 3,
        prompts: 4,
      },
    });
    expect(await cache.items.readItem(1)).toMatchObject({
      item_id: 1,
      src: "こんにちは",
      file_path: "script.txt",
    });
    expect(cache.prompts.readBlock().translation.text).toBeNull();
    expect(cache.quality.readBlock()).toHaveProperty("glossary");
    const quality_snapshot = cache.quality.readBlock();
    quality_snapshot.glossary = {
      ...quality_snapshot.glossary,
      enabled: !quality_snapshot.glossary.enabled,
    };
    expect(cache.quality.readBlock().glossary.enabled).not.toBe(quality_snapshot.glossary.enabled);
    expect(cache.files.readFileEntries()).toEqual([
      {
        rel_path: "script.txt",
        file_type: "TXT",
        sort_index: 0,
      },
    ]);
  });

  it("任务条目快照从已提交事实按窗口读取，不复用热缓存", async () => {
    const items = [create_item({ id: 1 }), create_item({ id: 2, src: "第二行" })];
    const database = create_database({ items });
    const cache = create_cache({ database });
    await cache.warmProject("E:/Project/demo.lg");

    items[0]!["src"] = "热机后的提交";
    const snapshot = await cache.readTranslationItems();

    expect(snapshot.map((item) => item.item_id)).toEqual([1, 2]);
    expect(snapshot[0]?.src).toBe("热机后的提交");
    expect(database.get_all_items).not.toHaveBeenCalled(); // 热机与任务快照都走窗口读取。
    expect(database.read_items_window).toHaveBeenCalled();
  });

  it("文件重排只更新文件索引，复用文本评估和页面内容并使旧排序窗口失效", async () => {
    const database = create_database({
      items: [
        create_item({ id: 1, file_path: "b.txt", status: "PROCESSED", dst: "かな" }),
        create_item({ id: 2, file_path: "a.txt" }),
      ],
    });
    const assets = vi.spyOn(database, "get_all_asset_records").mockReturnValue([
      { path: "b.txt", sort_order: 0, file_type: "TXT" },
      { path: "a.txt", sort_order: 1, file_type: "TXT" },
      { path: "book.pdf", sort_order: 2, file_type: "PDF" },
    ]);
    vi.spyOn(database, "read_pdf_summaries").mockReturnValue({
      "book.pdf": { pages: 1, translated_pages: 0, kept_pages: 0, omitted_pages: 0 },
    });
    const pages = vi.spyOn(database, "read_pdf_documents").mockReturnValue([
      {
        file_path: "book.pdf",
        document: {
          digest: "test",
          pages: [
            {
              page: 1,
              width: 100,
              height: 100,
              rotation: 0,
              label: null,
              translation: null,
              reviewed: false,
              notes: "",
            },
          ],
        },
      },
    ]);
    const worker = create_worker();
    const cache = create_cache({ database, worker });
    await cache.warmProject("E:/Project/demo.lg");
    const read_item_window = database.read_items_window;
    expect(read_item_window).not.toHaveBeenCalled();
    const initial = await cache.proofreading.sync();
    const query = {
      filters: initial.data.defaultFilters,
      keyword: "",
      scope: "all" as const,
      is_regex: false,
      sort_state: null,
    };
    const old_view = await cache.proofreading.list(query);
    const warnings = await cache.proofreading.warningSummary();
    const epoch = cache.snapshot().epoch;
    expect(old_view.data.window_rows.map((row) => row.row_id)).toEqual([
      "1",
      "2",
      build_proofreading_page_row_id("book.pdf", 1),
    ]);
    database.get_rules.mockClear();
    database.get_rule_text.mockClear();
    database.read_items_window.mockClear();
    assets.mockReturnValue([
      { path: "book.pdf", sort_order: 0, file_type: "PDF" },
      { path: "a.txt", sort_order: 1, file_type: "TXT" },
      { path: "b.txt", sort_order: 2, file_type: "TXT" },
    ]);
    await cache.applyCommittedChange({
      ...build_project_committed_change(
        database,
        {
          projectPath: "E:/Project/demo.lg",
          source: "project_reorder_files",
          qualityStatisticsScope: "none",
          updatedSections: ["files"],
        },
        await database.get_all_meta("E:/Project/demo.lg"),
      ),
      sectionRevisions: { files: 1 },
    });
    const updated = await cache.proofreading.sync();
    expect(updated.data.files.map((file) => file.file_path)).toEqual([
      "book.pdf",
      "a.txt",
      "b.txt",
    ]);
    expect(
      (await cache.proofreading.window({ view_id: old_view.data.view_id, start: 0, count: 10 }))
        .data.rows,
    ).toEqual([]);
    const next_view = await cache.proofreading.list({
      ...query,
      window_anchor: { row_id: "1", offset: 0 },
    });
    expect(next_view.data.window_start).toBe(2);
    expect(next_view.data.window_rows[0]?.row_id).toBe("1");
    expect((await cache.proofreading.warningSummary()).data).toEqual(warnings.data);
    expect(cache.snapshot().epoch).toBe(epoch);
    expect(read_item_window).not.toHaveBeenCalled();
    expect(database.get_rules).not.toHaveBeenCalled();
    expect(database.get_rule_text).not.toHaveBeenCalled();
    expect(pages).toHaveBeenCalledTimes(1);
    expect(worker.runProofreading).toHaveBeenCalledTimes(1);
  });

  it("卸载清理当前工程缓存", async () => {
    const cache = create_cache({ database: create_database({ items: [create_item()] }) });
    await cache.warmProject("E:/Project/demo.lg");

    cache.clearProject("E:/Project/demo.lg");

    expect(cache.snapshot()).toMatchObject({
      projectPath: "",
      freshness: "empty",
      itemCount: 0,
    });
    expect(cache.quality.readBlock()).toEqual(create_empty_quality_rule_block());
  });

  it("正文读取器随工程安装创建，提交失效并在卸载和关闭时释放", async () => {
    const database = create_database({ items: [create_item()] });
    const readers: Array<{
      readItemText: ReturnType<typeof vi.fn>;
      readItemTexts: ReturnType<typeof vi.fn>;
      invalidate: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const createTextReader = vi.fn((_project_path: string) => {
      const reader = {
        readItemText: vi.fn(() => null),
        readItemTexts: vi.fn(() => new Map()),
        invalidate: vi.fn(),
        close: vi.fn(),
      };
      readers.push(reader);
      return reader;
    });
    const cache = create_cache({ database, createTextReader });
    await cache.warmProject("E:/Project/demo.lg");
    expect(createTextReader).toHaveBeenCalledTimes(1);
    expect(createTextReader).toHaveBeenCalledWith("E:/Project/demo.lg");

    await cache.applyCommittedChange({
      projectPath: "E:/Project/demo.lg",
      source: "project_write",
      updatedSections: ["items"],
      sectionRevisions: { items: 1 },
      qualityStatisticsScope: "none",
      items: { mode: "full", itemCount: 1 },
    });
    expect(readers[0]?.invalidate).toHaveBeenCalledOnce();

    cache.clearProject();
    expect(readers[0]?.close).toHaveBeenCalledOnce();

    await cache.warmProject("E:/Project/demo.lg");
    expect(createTextReader).toHaveBeenCalledTimes(2);
    await cache.dispose();
    expect(readers[1]?.close).toHaveBeenCalledOnce();
  });

  it("文件收尾暂停正文句柄，恢复后可重读同一评估代", async () => {
    const project = "E:/Project/demo.lg";
    const database = create_database({ items: [create_item()] });
    const createTextReader = vi.fn(() => create_text_reader(database));
    const cache = create_cache({ database, createTextReader });
    try {
      await cache.warmProject(project);
      const read = () => cache.proofreading.itemsByRowIds({ row_ids: ["1"] });
      const before = await read();
      expect(before.data).toMatchObject([{ row_id: "1", src: "こんにちは" }]);
      const snapshot = cache.snapshot();
      const resume = await cache.pauseProjectReads(project);
      try {
        await expect(read()).rejects.toMatchObject({ code: "runtime.cancelled" });
        expect(createTextReader).toHaveBeenCalledTimes(1);
      } finally {
        resume();
      }
      expect(await read()).toEqual(before);
      expect(cache.snapshot()).toEqual(snapshot);
      expect(createTextReader).toHaveBeenCalledTimes(2);
    } finally {
      await cache.dispose();
    }
  });

  it("首尾空白与 Windows 大小写变体仍正确命中暂停、提交更新与清理", async () => {
    const win_fs = new NativeFs(new NativePathPolicy("win32"));
    const items = [create_item({ id: 1, src: "原文" })];
    const database = create_database({ items });
    const closed = vi.fn();
    const cache = create_cache({
      database,
      nativeFs: win_fs,
      createTextReader: () => ({ ...create_text_reader(database), close: closed }),
    });
    try {
      await cache.warmProject("  E:\\Project\\Demo.lg  ");
      expect(cache.snapshot().projectPath).toBe("E:\\Project\\Demo.lg");

      const resume = await cache.pauseProjectReads("e:\\project\\demo.lg");
      try {
        expect(closed).toHaveBeenCalledTimes(1);
        await expect(
          cache.proofreading.itemsByRowIds({ row_ids: ["1"] }),
        ).rejects.toMatchObject({ code: "runtime.cancelled" });
      } finally {
        resume();
      }

      const meta = { "project_runtime_revision.items": 2 };
      vi.spyOn(database, "get_all_meta").mockReturnValue(meta);
      await cache.applyCommittedChange({
        ...build_project_committed_change(
          database,
          {
            projectPath: "e:\\project\\demo.lg",
            source: "project_write",
            qualityStatisticsScope: "none",
            updatedSections: ["items"],
          },
          meta,
        ),
        sectionRevisions: { items: 2 },
      });
      expect(cache.readSectionRevisions().items).toBe(2);

      cache.clearProject("  e:\\project\\demo.lg  ");
      expect(cache.snapshot()).toMatchObject({ projectPath: "", freshness: "empty" });
    } finally {
      await cache.dispose();
    }
  });

  it("已提交 write 后缓存维护失败会等待重新热机再报告原始错误", async () => {
    const items = [create_item()];
    const database = create_database({ items });
    const log_manager = { warning: vi.fn(), error: vi.fn() };
    const cache = create_cache({ database, logManager: log_manager });
    await cache.warmProject("E:/Project/demo.lg");
    const meta = {
      "project_runtime_revision.items": 2,
      "quality_rule_revision.glossary": 3,
      "quality_prompt_revision.translation": 4,
    };
    vi.spyOn(database, "get_all_meta").mockReturnValue(meta);
    database.get_rule_text.mockReturnValue("新提示词");
    vi.spyOn(cache.proofreading, "applyChange").mockImplementationOnce(() => {
      expect(cache.readSectionRevisions()).toMatchObject({ items: 2, quality: 3, prompts: 4 });
      expect(cache.prompts.readBlock().translation.text).toBe("新提示词");
      expect(cache.quality.readBlock().glossary.revision).toBe(3);
      throw new Error("view failed");
    });

    items.splice(0, 1, create_item({ id: 2, src: "こんばんは" }));
    await expect(
      cache.applyCommittedChange({
        ...build_project_committed_change(
          database,
          {
            projectPath: "E:/Project/demo.lg",
            source: "project_write",
            qualityStatisticsScope: "all",
            updatedSections: ["items", "quality", "prompts"],
          },
          meta,
        ),
        sectionRevisions: { items: 2, quality: 3, prompts: 4 },
      }),
    ).rejects.toThrow("view failed");

    expect(cache.snapshot().freshness).toBe("fresh");
    expect(log_manager.warning).toHaveBeenCalled();

    expect(await cache.items.readItem(2)).toEqual(expect.objectContaining({ src: "こんばんは" }));
    expect(cache.snapshot()).toMatchObject({
      freshness: "fresh",
      itemCount: 1,
      sectionRevisions: { items: 2, quality: 3, prompts: 4 },
    });
    expect(cache.prompts.readBlock().translation.text).toBe("新提示词");
  });

  it("提交快照只读取变化条目并更新基础缓存", async () => {
    const items = [
      create_item({ id: 1, src: "こんにちは", dst: "" }),
      create_item({ id: 2, src: "こんばんは", dst: "" }),
    ];
    const database = create_database({
      meta: { "project_runtime_revision.items": 1 },
      items,
    });
    const cache = create_cache({ database });
    await cache.warmProject("E:/Project/demo.lg");
    database.get_all_items.mockClear();
    database.get_items_by_ids.mockClear();
    database.get_rules.mockClear();
    database.get_rule_text.mockClear();
    items[0] = create_item({ id: 1, src: "こんにちは", dst: "你好" });

    await cache.applyCommittedChange({
      ...build_project_committed_change(
        database,
        {
          projectPath: "E:/Project/demo.lg",
          source: "translation_commit",
          updatedSections: ["items"],
          changedItemIds: [1],
          qualityStatisticsScope: "post_replacement",
        },
        await database.get_all_meta("E:/Project/demo.lg"),
      ),
      sectionRevisions: { items: 2 },
    });

    expect(cache.snapshot()).toMatchObject({
      freshness: "fresh",
      itemCount: 2,
    });
    expect(await cache.items.readItem(1)).toEqual(expect.objectContaining({ dst: "你好" }));
    expect(await cache.items.readItem(2)).toEqual(expect.objectContaining({ src: "こんばんは" }));
    expect(database.get_items_by_ids).toHaveBeenCalledWith("E:/Project/demo.lg", [1]);
    expect(database.get_all_items).not.toHaveBeenCalled();
    expect(database.get_rules).not.toHaveBeenCalled();
    expect(database.get_rule_text).not.toHaveBeenCalled();
  });
});
