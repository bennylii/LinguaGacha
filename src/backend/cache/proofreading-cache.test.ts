import { create_empty_project_prompts } from "../../domain/prompt";
import { create_empty_quality_rule_block } from "../project/project-data-reader";
import { describe, expect, it, vi } from "vitest";

import { normalize_item_name_field, type ProjectItemPublicRecord } from "../../domain/item";
import { ComputeWorkerClient } from "../worker/compute-worker-client";
import {
  createProofreadingReader,
  type ProofreadingSyncHeader,
} from "../../shared/proofreading/proofreading-reader";
import { AppError } from "../../shared/error";
import type { CacheReadPort, ItemBatchBudget, ItemBatchProjection } from "./cache-types";

import { ProofreadingCache } from "./proofreading-cache";
import {
  PROOFREADING_OUTCOME_GROUPS,
  PROOFREADING_WARNING_CODES,
  type ProofreadingFilterOptions,
} from "../../shared/proofreading/proofreading-types";
import { ProofreadingQuerySession } from "../database/proofreading-query-session";
import { default_native_fs } from "../../native/native-fs";

/** 提供缓存读取器所需的完整条目，各用例覆盖关注字段。 */
function create_cache_item(
  overrides: Partial<ProjectItemPublicRecord> = {},
): ProjectItemPublicRecord {
  return {
    item_id: 1,
    src: "HP",
    dst: "HP",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: 1,
    file_type: "TXT",
    file_path: "script.txt",
    status: "PROCESSED",
    skip_internal_filter: false,
    ...overrides,
  };
}

// 提供 ProofreadingCache 所需的最小缓存读口，并允许覆盖 revisions 与 items。
type TestCacheReadPort = CacheReadPort & {
  /** 同步回调内的测试正文来源，与异步条目读取共享同一数组事实。 */
  read_item_sync(item_id: number): ProjectItemPublicRecord | null;
};

function create_cache_read_port(options: {
  epoch?: number;
  revisions?: Record<string, number>;
  items?: ProjectItemPublicRecord[];
  languages?: { source_language: "JA" | "EN"; target_language: "ZH" | "EN" };
}): TestCacheReadPort {
  const revisions = options.revisions ?? { files: 1, items: 1, quality: 1, proofreading: 0 };
  const items = options.items ?? [create_cache_item()];
  const read_item = (item_id: number): ProjectItemPublicRecord | null => {
    const item = items.find((entry) => entry.item_id === item_id);
    return item === undefined ? null : structuredClone(item);
  };
  return {
    snapshot: () => ({
      projectPath: "E:/Project/demo.lg",
      epoch: options.epoch ?? 1,
      freshness: "fresh",
      sectionRevisions: { ...revisions },
      itemCount: items.length,
    }),
    readSectionRevisions: () => revisions,
    items: {
      readItem: async (item_id: number) => read_item(item_id),
      readBatches: async function* <T>(
        budget: ItemBatchBudget,
        project: ItemBatchProjection<T>,
      ): AsyncIterableIterator<T[]> {
        let batch: T[] = [];
        let bytes = 0;
        for (const item of items) {
          const item_bytes = JSON.stringify(item).length * 2;
          if (
            batch.length > 0 &&
            (batch.length >= budget.max_items || bytes + item_bytes > budget.max_bytes)
          ) {
            yield batch;
            batch = [];
            bytes = 0;
          }
          batch.push(structuredClone(project(item)));
          bytes += item_bytes;
        }
        if (batch.length > 0) yield batch;
      },
    },
    read_item_sync: read_item,
    files: {
      readFileEntries: () => [{ rel_path: "script.txt", file_type: "TXT", sort_index: 0 }],
    },
    pdf: { readBlock: () => ({}) },
    quality: {
      readBlock: () => ({
        ...create_empty_quality_rule_block(),
        glossary: {
          enabled: true,
          mode: "custom",
          revision: 1,
          entries: [
            {
              entry_id: "hp",
              src: "HP",
              dst: "生命值",
              info: "",
              evidence: "",
              case_sensitive: false,
            },
          ],
        },
      }),
    },
    prompts: {
      readBlock: create_empty_project_prompts,
    },
    languages: {
      readBlock: () => ({
        ...(options.languages ?? { source_language: "JA", target_language: "ZH" }),
      }),
    },
  };
}

/** reader 从测试缓存按评估修订读取正文，源前进时拒绝混读。 */
function create_test_reader(cache: TestCacheReadPort) {
  return createProofreadingReader({
    text_source: {
      readItemText: (item_id, identity) => {
        const revisions = cache.readSectionRevisions();
        if (Number(revisions.items ?? 0) !== identity.revisions.items) {
          throw new AppError("request.validation_failed", {
            diagnostic_context: { reason: "stale_proofreading_text", item_id },
          });
        }
        const item = cache.read_item_sync(item_id);
        if (item === null) return null;
        return {
          src: item.src,
          dst: item.dst,
          name_src: normalize_item_name_field(item.name_src),
          name_dst: normalize_item_name_field(item.name_dst),
        };
      },
    },
  });
}

// 仅记录轻量作业头；批次状态机、评估与收尾走真实 in_process 执行器。
function create_worker(before_sync?: () => Promise<void>): ComputeWorkerClient & {
  sync_inputs: ProofreadingSyncHeader[];
} {
  const sync_inputs: ProofreadingSyncHeader[] = [];
  const client = new ComputeWorkerClient({ execution: { kind: "in_process" } });
  const run = client.runProofreading.bind(client);
  vi.spyOn(client, "runProofreading").mockImplementation(async (job) => {
    await before_sync?.();
    sync_inputs.push(job.header);
    await run(job);
  });
  return Object.assign(client, { sync_inputs });
}

// 生成规范行增量，用例只覆盖需要验证的字段。
function create_delta_change(
  overrides: Partial<Parameters<ProofreadingCache["applyChange"]>[0]> = {},
): Parameters<ProofreadingCache["applyChange"]>[0] {
  const updatedSections = overrides.updatedSections ?? ["items"];
  return {
    projectPath: "E:/Project/demo.lg",
    updatedSections,
    sectionRevisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
    ...(updatedSections.includes("items")
      ? { items: { mode: "delta" as const, records: [create_cache_item()] } }
      : {}),
    ...overrides,
  };
}

describe("ProofreadingCache", () => {
  it("生产 SQLite 面板随条目和质量修订失效，清理后由新会话重建", async () => {
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const filters: ProofreadingFilterOptions = {
      outcomes: PROOFREADING_OUTCOME_GROUPS.flatMap((group) => [...group.outcome_codes]),
      files: { mode: "default" },
      glossary_entry_ids: [],
      include_without_glossary_miss: true,
    };
    const items = [create_cache_item()];
    const cache = create_cache_read_port({ revisions, items });
    const worker = create_worker();
    const create_query_port = vi.fn(() =>
      ProofreadingQuerySession.create({
        root_dir: null,
        native_fs: default_native_fs,
        read_files: () => cache.files.readFileEntries(),
        text_source: {
          readItemText: (item_id) => {
            const item = cache.read_item_sync(item_id);
            return item === null
              ? null
              : {
                  src: item.src,
                  dst: item.dst,
                  name_src: normalize_item_name_field(item.name_src),
                  name_dst: normalize_item_name_field(item.name_dst),
                };
          },
        },
      }),
    );
    const service = new ProofreadingCache({
      cache,
      workerClient: worker,
      createQueryPort: create_query_port,
      readPages: async () => [],
    });
    try {
      const initial = await service.filterPanel({ filters });
      expect(initial.sectionRevisions.items).toBe(1);
      expect(initial.data.outcome_count_by_code).toEqual({ GLOSSARY: 1 });
      expect(initial.data.glossary_term_entries).toMatchObject([{ entry_id: "hp", count: 1 }]);
      expect((await service.filterPanel({ filters })).data).toEqual(initial.data);

      revisions.items++;
      items[0] = create_cache_item({ dst: "生命值" });
      await service.applyChange({
        ...create_delta_change({ items: { mode: "delta", records: [items[0]!] } }),
        sectionRevisions: revisions,
      });
      const changed = await service.filterPanel({ filters });
      expect(changed.sectionRevisions.items).toBe(2);
      expect(changed.data.outcome_count_by_code).toEqual({ NO_WARNING: 1 });
      expect(changed.data.glossary_term_entries).toEqual([]);
      expect(changed.data.without_glossary_miss_count).toBe(1);
      expect(worker.runProofreading).toHaveBeenCalledTimes(1);

      const quality = cache.quality.readBlock();
      cache.quality.readBlock = () => ({
        ...quality,
        glossary: {
          ...quality.glossary,
          entries: quality.glossary.entries.map((entry) => ({ ...entry, dst: "血量" })),
        },
      });
      revisions.quality++;
      await service.applyChange({
        ...create_delta_change({ updatedSections: ["quality"] }),
        sectionRevisions: revisions,
      });
      const rebuilt = await service.filterPanel({ filters });
      expect(rebuilt.sectionRevisions.quality).toBe(2);
      expect(rebuilt.data.outcome_count_by_code).toEqual({ GLOSSARY: 1 });
      expect(rebuilt.data.glossary_term_entries).toMatchObject([
        { entry_id: "hp", dst: "血量", count: 1 },
      ]);
      expect(worker.runProofreading).toHaveBeenCalledTimes(2);
      expect(create_query_port).toHaveBeenCalledTimes(1);

      service.clearProject();
      expect((await service.filterPanel({ filters })).data).toEqual(rebuilt.data);
      expect(create_query_port).toHaveBeenCalledTimes(2);
    } finally {
      await service.dispose();
      await worker.dispose();
    }
  });

  it("冷同步不读全量数组，同身份合并且 reader 吸收前最多一批在途", async () => {
    const items = Array.from({ length: 20_001 }, (_, index) =>
      create_cache_item({ item_id: index + 1, row_number: index + 1 }),
    );
    const worker = new ComputeWorkerClient({ execution: { kind: "in_process" } });
    const run = worker.runProofreading.bind(worker);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sizes: number[] = [];
    vi.spyOn(worker, "runProofreading").mockImplementation((job) =>
      run({
        ...job,
        accept: async (batch, result) => {
          await job.accept(batch, result);
          sizes.push(batch.length);
          if (sizes.length === 1) {
            entered.resolve();
            await release.promise;
          }
        },
      }),
    );
    const cache = create_cache_read_port({ items });
    const reader = create_test_reader(cache);
    const service = new ProofreadingCache({
      cache,
      workerClient: worker,
      queryPort: reader,
      readPages: async () => [],
    });
    const first = service.sync();
    const second = service.sync();
    try {
      await entered.promise;
      expect(sizes).toEqual([20_000]);
      expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toEqual([]);
      service.clearProject("E:/Project/other.lg");
      const third = service.sync();
      release.resolve();
      const [a, b, c] = await Promise.all([first, second, third]);
      expect(a).toEqual(b);
      expect(c).toEqual(a);
      expect(sizes).toEqual([20_000, 1]);
      expect(worker.runProofreading).toHaveBeenCalledOnce();
      expect((await service.itemsByRowIds({ row_ids: ["1", "20001"] })).data).toHaveLength(2);
      expect(worker.runProofreading).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await worker.dispose();
    }
  });

  it("构建中提交撤销旧批次，收尾完成后才能启动新构建，最终只发布新修订", async () => {
    const items = [create_cache_item()];
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const worker = new ComputeWorkerClient({ execution: { kind: "in_process" } });
    const run = worker.runProofreading.bind(worker);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let jobs = 0;
    vi.spyOn(worker, "runProofreading").mockImplementation((job) => {
      jobs++;
      return run({
        ...job,
        accept: async (batch, result) => {
          await job.accept(batch, result);
          if (jobs === 1) {
            entered.resolve();
            await release.promise;
          }
        },
      });
    });
    const cache = create_cache_read_port({ items, revisions });
    const reader = create_test_reader(cache);
    const service = new ProofreadingCache({
      cache,
      workerClient: worker,
      queryPort: reader,
      readPages: async () => [],
    });
    const old = service.sync();
    const rejected = expect(old).rejects.toMatchObject({ code: "runtime.cancelled" });
    try {
      await entered.promise;
      revisions.items++;
      items[0] = create_cache_item({ dst: "生命值" });
      service.applyChange({
        projectPath: "/project/a.lg",
        items: { mode: "full", itemCount: items.length },
        updatedSections: ["items"],
        sectionRevisions: revisions,
      });
      const current = service.sync();
      expect(jobs).toBe(1);
      expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toEqual([]);
      release.resolve();
      await rejected;
      expect((await current).data.revisions.items).toBe(2);
      expect(jobs).toBe(2);
      expect((await service.itemsByRowIds({ row_ids: ["1"] })).data).toMatchObject([
        { dst: "生命值" },
      ]);
    } finally {
      release.resolve();
      await worker.dispose();
    }
  });

  it("错误评估批次不发布半状态，失败后可按原入口重新构建", async () => {
    const worker = new ComputeWorkerClient({ execution: { kind: "in_process" } });
    const run = worker.runProofreading.bind(worker);
    vi.spyOn(worker, "runProofreading").mockImplementationOnce((job) =>
      run({ ...job, accept: (items) => job.accept(items, { evaluations: [] }) }),
    );
    const cache = create_cache_read_port({});
    const reader = create_test_reader(cache);
    const service = new ProofreadingCache({
      cache,
      workerClient: worker,
      queryPort: reader,
      readPages: async () => [],
    });
    try {
      await expect(service.sync()).rejects.toMatchObject({ code: "runtime.internal_invariant" });
      expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toEqual([]);
      await service.sync();
      expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toHaveLength(1);
    } finally {
      await worker.dispose();
    }
  });

  it.each(["project", "epoch", "clear"] as const)(
    "吸收完成但尚未发布时 %s 变化不能发布旧构建",
    async (change) => {
      const port = create_cache_read_port({});
      const snapshot = port.snapshot();
      port.snapshot = () => ({ ...snapshot });
      const worker = new ComputeWorkerClient({ execution: { kind: "in_process" } });
      const run = worker.runProofreading.bind(worker);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.spyOn(worker, "runProofreading").mockImplementationOnce((job) =>
        run({
          ...job,
          accept: async (items, result) => {
            await job.accept(items, result);
            entered.resolve();
            await release.promise;
          },
        }),
      );
      const reader = create_test_reader(port);
      const service = new ProofreadingCache({
        cache: port,
        workerClient: worker,
        queryPort: reader,
        readPages: async () => [],
      });
      const pending = service.sync();
      const rejected = expect(pending).rejects.toThrow();
      try {
        await entered.promise;
        if (change === "project") snapshot.projectPath = "E:/Project/new.lg";
        else if (change === "epoch") snapshot.epoch++;
        else service.clearProject();
        release.resolve();
        await rejected;
        expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toEqual([]);
        expect((await service.sync()).data.projectId).toBe(snapshot.projectPath);
        expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toHaveLength(1);
      } finally {
        release.resolve();
        await worker.dispose();
      }
    },
  );

  it("实际文件判定上下文变化撤销文本同步，纯文件重排仍复用", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const worker = create_worker(async () => {
      entered.resolve();
      await release.promise;
    });
    const port = create_cache_read_port({});
    let file_type = "TXT";
    port.files.readFileEntries = () => [{ rel_path: "script.txt", file_type, sort_index: 0 }];
    const service = new ProofreadingCache({
      cache: port,
      workerClient: worker,
      queryPort: create_test_reader(port),
      readPages: async () => [],
    });
    const old = service.sync();
    const rejected = expect(old).rejects.toMatchObject({ code: "runtime.cancelled" });
    try {
      await entered.promise;
      file_type = "RENPY";
      release.resolve();
      await rejected;
      await service.sync();
      expect(worker.runProofreading).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await worker.dispose();
    }
  });

  it("完整条目保留所有字段，隔离嵌套引用且不启动质量评估", async () => {
    const extra_field = { nested: { values: [1, false, null, "", '{"nested":true}'] } };
    const item = create_cache_item({
      dst: "",
      name_src: ["角色", "旁白"],
      name_dst: null,
      extra_field,
    });
    const expected_item = structuredClone(item); // 查看结果被修改后，预期仍保留原始事实。
    const worker = create_worker();
    const cache_port = create_cache_read_port({ items: [item] });
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });
    const result = await cache.rawItem(1);
    expect(result).toEqual({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
      data: expected_item,
    });
    (result.data.name_src as string[])[0] = "查看修改";
    (result.data.extra_field as typeof extra_field).nested.values.push("查看修改");
    expect((await cache.rawItem(1)).data).toEqual(expected_item);
    await expect(cache.rawItem(2)).rejects.toMatchObject({
      diagnostic_context: { reason: "proofreading_item_not_found", item_id: 2 },
    });
    expect(worker.runProofreading).not.toHaveBeenCalled();
  });

  it("完整条目读取期间条目修订前进时拒绝迟到结果", async () => {
    const revisions = { items: 1 };
    const cache_port = create_cache_read_port({ revisions });
    const item = create_cache_item();
    cache_port.items.readItem = async () => {
      revisions.items = 9;
      return item;
    };
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: create_worker(),
      queryPort: create_test_reader(cache_port),
    });
    await expect(cache.rawItem(1)).rejects.toMatchObject({
      code: "request.validation_failed",
      diagnostic_context: { reason: "stale_proofreading_item", item_id: 1 },
    });
  });

  it("同一工程身份下只执行一次 sync task 并用本地 reader 查询", async () => {
    const worker = create_worker();
    const cache_port = create_cache_read_port({});
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });

    const sync = await cache.sync();
    const view = await cache.list({
      filters: sync.data.defaultFilters,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
    });
    const context = await cache.context({ row_id: "1" });
    const warnings = await cache.warnings({
      warning_types: [...PROOFREADING_WARNING_CODES],
      keywords: [],
      scope: "all",
      offset: 0,
      limit: 20,
    });

    expect(worker.runProofreading).toHaveBeenCalledTimes(1);
    expect(worker.sync_inputs[0]).toMatchObject({
      projectId: "E:/Project/demo.lg",
      processingConfig: {
        source_language: "JA",
        target_language: "ZH",
      },
      total_item_count: 1,
    });
    expect(view).toMatchObject({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
      data: { row_count: 1 },
    });
    expect(context).toMatchObject({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
      data: [{ row_id: "1" }],
    });
    expect(warnings).toMatchObject({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
      data: { total_item_count: 1, items: [{ item_id: 1 }] },
    });
  });

  it("已同步身份的列表和窗口查询不会重复读取条目窗口", async () => {
    const worker = create_worker();
    const cache_port = create_cache_read_port({});
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });

    const sync = await cache.sync();
    const read_batches = vi.spyOn(cache_port.items, "readBatches");
    const view = await cache.list({
      filters: sync.data.defaultFilters,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
    });
    await cache.rowIndex({ view_id: view.data.view_id, row_id: "1" });
    await cache.window({ view_id: view.data.view_id, start: 0, count: 10 });

    expect(read_batches).not.toHaveBeenCalled();
  });

  it.each<{
    file_type: "TRANS" | "EPUB" | "RPGMAKER_MV_MZ" | "RPGMAKER_RGSS" | "WOLFRPG" | "GODOT";
    extra_field: ProjectItemPublicRecord["extra_field"];
    internal_file_path: string;
  }>([
    {
      file_type: "TRANS",
      extra_field: { trans_ref: { file_key: "data/Actors.json", row_index: 0 } },
      internal_file_path: "data/Actors.json",
    },
    {
      file_type: "RPGMAKER_MV_MZ",
      extra_field: {
        rpgmaker_mv_mz: {
          internal_file_path: "data/Actors.json",
          usage: "text",
          location: { kind: "field", path: [1, "name"] },
        },
      },
      internal_file_path: "data/Actors.json",
    },
    {
      file_type: "WOLFRPG",
      extra_field: {
        wolfrpg: {
          internal_file_path: "Data/MapData/Map001.mps",
          usage: "text",
          location: { kind: "map_command", event: 0, page: 0, command: 0, code: 101, string: 0 },
        },
      },
      internal_file_path: "Data/MapData/Map001.mps",
    },
    {
      file_type: "RPGMAKER_RGSS",
      extra_field: {
        rpgmaker_rgss: {
          internal_file_path: "Data/Actors.rvdata2",
          usage: "text",
          location: { kind: "field", path: [1, { field: "@name" }] },
        },
      },
      internal_file_path: "Data/Actors.rvdata2",
    },
    {
      file_type: "EPUB",
      extra_field: { epub: { doc_path: "OEBPS/Text/ch01.xhtml" } },
      internal_file_path: "OEBPS/Text/ch01.xhtml",
    },
    {
      file_type: "GODOT",
      extra_field: {
        godot: {
          internal_file_path: "main.gdc",
          usage: "text",
          location: { kind: "gdsc", token: 0 },
        },
      },
      internal_file_path: "main.gdc",
    },
  ])(
    "$file_type 的列表、详情和候选共用运行态内部路径",
    async ({ file_type, extra_field, internal_file_path }) => {
      const worker = create_worker();
      const items = [
        create_cache_item({
          file_path: "game.trans",
          file_type,
          src: "A",
          dst: "甲",
          extra_field,
        }),
      ];
      const cache_port = create_cache_read_port({ items });
      cache_port.files.readFileEntries = () => [
        { rel_path: "game.trans", file_type, sort_index: 0 },
      ];
      const cache = new ProofreadingCache({
        readPages: async () => [],
        cache: cache_port,
        workerClient: worker,
        queryPort: create_test_reader(cache_port),
      });

      const rows = await cache.itemsByRowIds({ row_ids: ["1"] });

      const sync = await cache.sync();
      const view = await cache.list({
        filters: sync.data.defaultFilters,
        keyword: "",
        scope: "all",
        is_regex: false,
        sort_state: null,
      });
      expect(sync.data.files).toEqual([
        { file_path: "game.trans", internal_file_path, kind: "item", count: 1 },
      ]);
      expect(view.data.window_rows[0]).toMatchObject({ item: { internal_file_path } });
      expect(rows.data[0]).toMatchObject({
        item_id: 1,
        internal_file_path,
      });
    },
  );

  it("文件修订复用文本评估，项目语言变化重新评估", async () => {
    const worker = create_worker();
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const languages: { source_language: "JA"; target_language: "ZH" | "EN" } = {
      source_language: "JA",
      target_language: "ZH",
    };
    const cache_port = create_cache_read_port({ revisions, languages });
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });

    await cache.sync();
    revisions.files = 2;
    await cache.sync();
    languages.target_language = "EN";
    await cache.sync();

    expect(worker.runProofreading).toHaveBeenCalledTimes(2);
    expect(
      worker.sync_inputs.map((input) => [
        input.revisions.files,
        input.processingConfig.target_language,
      ]),
    ).toEqual([
      [1, "ZH"],
      [2, "EN"],
    ]);
  });

  it("只清理匹配工程或当前校对缓存", async () => {
    const worker = create_worker();
    const cache_port = create_cache_read_port({});
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });
    await cache.sync();

    await cache.clearProject("E:/Project/other.lg");
    await cache.sync();
    await cache.clearProject("E:/Project/demo.lg");
    await cache.sync();
    await cache.clearProject();
    await cache.sync();

    expect(worker.runProofreading).toHaveBeenCalledTimes(3);
  });

  it("已同步后 item 增量会应用到本地校对列表运行态", async () => {
    const worker = create_worker();
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const items = [
      create_cache_item({
        src: "HP",
        dst: "HP",
      }),
    ];
    const cache_port = create_cache_read_port({ revisions, items });
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });
    const sync = await cache.sync();
    const view = await cache.list({
      filters: sync.data.defaultFilters,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
    });
    revisions.items = 2;
    items[0] = { ...items[0]!, dst: "生命值" };

    await cache.applyChange({
      ...create_delta_change({ items: { mode: "delta", records: items } }),
      sectionRevisions: revisions,
    });
    const next_sync = await cache.sync();
    const rows = await cache.itemsByRowIds({ row_ids: ["1"] });
    const warnings = await cache.warnings({
      warning_types: [...PROOFREADING_WARNING_CODES],
      keywords: [],
      scope: "all",
      offset: 0,
      limit: 20,
    });
    const old_window = await cache.window({ view_id: view.data.view_id, start: 0, count: 10 });

    expect(worker.runProofreading).toHaveBeenCalledTimes(1);
    expect(next_sync.data.revisions.items).toBe(2);
    expect(rows.data).toMatchObject([{ item_id: 1, dst: "生命值" }]);
    expect(warnings.data).toMatchObject({ total_item_count: 0, items: [] });
    expect(old_window.data.rows).toMatchObject([{ item: { item_id: 1, dst: "生命值" } }]);
  });

  it("规范行增量更新旧列表窗口内容并保留排序", async () => {
    const worker = create_worker();
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const items = [
      create_cache_item({
        item_id: 1,
        row_number: 1,
        src: "A",
        dst: "M",
        status: "NONE",
      }),
      create_cache_item({
        item_id: 2,
        row_number: 2,
        src: "B",
        dst: "Z",
        status: "NONE",
      }),
    ];
    const cache_port = create_cache_read_port({ revisions, items });
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });
    const sync = await cache.sync();
    const view = await cache.list({
      filters: sync.data.defaultFilters,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: { column_id: "dst", direction: "ascending" },
      window_start: 0,
      window_count: 10,
    });
    revisions.items = 2;
    items[1] = { ...items[1]!, dst: "A", status: "PROCESSED" };

    await cache.applyChange({
      ...create_delta_change({
        items: {
          mode: "delta",
          records: [items[1]!],
        },
      }),
      sectionRevisions: revisions,
    });
    const window = await cache.window({
      view_id: view.data.view_id,
      start: 0,
      count: 10,
    });

    expect(worker.runProofreading).toHaveBeenCalledTimes(1);
    expect(window.data.rows.map((row) => row.row_id)).toEqual(["1", "2"]);
    expect(window.data.rows.filter((row) => row.kind === "item")[1]?.item).toMatchObject({
      item_id: 2,
      dst: "A",
      status: "PROCESSED",
    });
  });

  it("评估修订前进而正文尚未同步时拒绝混读旧文本", async () => {
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const cache_port = create_cache_read_port({ revisions });
    const reader = create_test_reader(cache_port);
    const service = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: create_worker(),
      queryPort: reader,
    });
    await service.sync();
    revisions.items = 2;

    expect(() => reader.read_items_by_row_ids({ row_ids: ["1"] })).toThrow(
      expect.objectContaining({
        code: "request.validation_failed",
        diagnostic_context: { reason: "stale_proofreading_text", item_id: 1 },
      }),
    );

    await service.sync();
    expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toHaveLength(1);
  });

  it("quality 变化会失效已同步的文本评估", async () => {
    const worker = create_worker();
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const cache_port = create_cache_read_port({ revisions });
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });
    await cache.sync();
    revisions.quality = 2;

    await cache.applyChange({
      ...create_delta_change({
        updatedSections: ["quality"],
      }),
      sectionRevisions: revisions,
    });
    await cache.sync();

    expect(worker.runProofreading).toHaveBeenCalledTimes(2);
  });

  it("窗口投影保留姓名与内部路径，完整构建与增量一致", async () => {
    const initial_item = create_cache_item({
      file_path: "game.json",
      file_type: "RPGMAKER_MV_MZ",
      src: "HP",
      dst: "HP",
      name_src: ["角色", "旁白"],
      name_dst: ["角色", "旁白"],
      extra_field: {
        rpgmaker_mv_mz: {
          internal_file_path: "data/Actors.json",
          usage: "text",
          location: { kind: "field", path: [1, "name"] },
          private_blob: "宽元数据".repeat(512),
        },
      },
      tag: "private tag",
      skip_internal_filter: true,
    });
    const updated_item = {
      ...initial_item,
      dst: "生命值",
      name_dst: ["Role", "Narration"],
    };
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const items = [initial_item];
    const port = create_cache_read_port({ revisions, items });
    port.files.readFileEntries = () => [
      { rel_path: "game.json", file_type: "RPGMAKER_MV_MZ", sort_index: 0 },
    ];
    const worker = create_worker();
    const service = new ProofreadingCache({
      readPages: async () => [],
      cache: port,
      workerClient: worker,
      queryPort: create_test_reader(port),
    });

    const sync = await service.sync();
    const view = await service.list({
      filters: sync.data.defaultFilters,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
    });
    const warnings = await service.warnings({
      warning_types: [...PROOFREADING_WARNING_CODES],
      keywords: [],
      scope: "all",
      offset: 0,
      limit: 20,
    });
    expect(view.data.window_rows[0]).toMatchObject({
      kind: "item",
      item: {
        item_id: 1,
        name_src: ["角色", "旁白"],
        name_dst: ["角色", "旁白"],
        internal_file_path: "data/Actors.json",
      },
    });
    expect(warnings.data.total_item_count).toBe(1);
    expect((await service.rawItem(1)).data).toEqual(initial_item);

    revisions.items = 2;
    items[0] = updated_item;
    await service.applyChange({
      ...create_delta_change({ items: { mode: "delta", records: [updated_item] } }),
      sectionRevisions: revisions,
    });
    const delta_rows = await service.itemsByRowIds({ row_ids: ["1"] });

    const full_port = create_cache_read_port({ revisions, items: [updated_item] });
    full_port.files.readFileEntries = port.files.readFileEntries;
    const full_worker = create_worker();
    const full_service = new ProofreadingCache({
      readPages: async () => [],
      cache: full_port,
      workerClient: full_worker,
      queryPort: create_test_reader(full_port),
    });
    await full_service.sync();
    const full_rows = await full_service.itemsByRowIds({ row_ids: ["1"] });

    expect(delta_rows.data).toEqual(full_rows.data);
    expect(delta_rows.data[0]).toMatchObject({
      item_id: 1,
      dst: "生命值",
      name_dst: ["Role", "Narration"],
      internal_file_path: "data/Actors.json",
    });
    await worker.dispose();
    await full_worker.dispose();
  });
});

it("页面修订号单独触发补读，滚动和文本增量复用页面与评估", async () => {
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0, pdf: 1 };
  const cache = create_cache_read_port({ revisions, items: [] });
  cache.files.readFileEntries = () => [
    { rel_path: "book.pdf", file_type: "PDF", sort_index: 0 },
    { rel_path: "script.txt", file_type: "TXT", sort_index: 1 },
  ];
  const readPages = vi.fn(async () => [
    {
      file_path: "book.pdf",
      document: {
        digest: "test",
        pages: [
          {
            page: 1,
            width: 300,
            height: 300,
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
  const service = new ProofreadingCache({
    cache,
    readPages,
    workerClient: worker,
    queryPort: create_test_reader(cache),
  });
  const initial = await service.sync();
  const view = await service.list({
    filters: initial.data.defaultFilters,
    keyword: "",
    scope: "all",
    is_regex: false,
    sort_state: null,
  });
  expect(view.data.window_rows).toMatchObject([{ kind: "page" }]);
  expect(view.data.row_count).toBe(1);
  revisions.pdf++;
  const updated = await service.sync();
  await service.window({ view_id: view.data.view_id, start: 0, count: 10 });
  expect(updated.data.revisions.pdf).toBe(2);
  expect(worker.runProofreading).toHaveBeenCalledTimes(1);
  expect(readPages).toHaveBeenCalledTimes(2);
  revisions.items++;
  await service.applyChange({ ...create_delta_change(), sectionRevisions: revisions });
  await service.sync();
  expect(readPages).toHaveBeenCalledTimes(2);
  expect(worker.runProofreading).toHaveBeenCalledTimes(1);
  revisions.quality++;
  await service.applyChange({
    ...create_delta_change({ updatedSections: ["quality"] }),
    sectionRevisions: revisions,
  });
  await service.sync();
  expect(readPages).toHaveBeenCalledTimes(2);
  expect(worker.runProofreading).toHaveBeenCalledTimes(2);
  expect(
    (
      await service.list({
        filters: initial.data.defaultFilters,
        keyword: "",
        scope: "all",
        is_regex: false,
        sort_state: null,
      })
    ).data.window_rows,
  ).toMatchObject([{ kind: "page" }]);
});

it("页面读取排队期间撤销同步，迟到页面不能恢复旧工程索引", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cache = create_cache_read_port({});
  const reader = create_test_reader(cache);
  const service = new ProofreadingCache({
    cache,
    readPages: async () => {
      entered.resolve();
      await release.promise;
      return [];
    },
    workerClient: create_worker(),
    queryPort: reader,
  });
  const sync = service.sync();
  const rejected = expect(sync).rejects.toMatchObject({ code: "runtime.cancelled" });
  await entered.promise;
  service.clearProject();
  release.resolve();
  await rejected;
  expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toEqual([]);
});

it("撤销同步后，迟到计算结果不能恢复旧工程索引", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cache = create_cache_read_port({});
  const worker = create_worker(() => pending);
  const reader = create_test_reader(cache);
  const readPages = vi.fn(async () => []);
  const service = new ProofreadingCache({
    cache,
    readPages,
    workerClient: worker,
    queryPort: reader,
  });
  const sync = service.sync();
  const rejected = expect(sync).rejects.toThrow();
  await service.clearProject();
  release();
  await rejected;
  expect(readPages).not.toHaveBeenCalled();
  expect(reader.read_items_by_row_ids({ row_ids: ["1"] })).toEqual([]);
});

it("首刷合并同一行的多次译文提交，并读取最新文件顺序", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
  const items = [
    create_cache_item({ item_id: 1, file_path: "a.txt" }),
    create_cache_item({ item_id: 2, file_path: "b.txt" }),
  ];
  const cache = create_cache_read_port({ revisions, items });
  cache.files.readFileEntries = () => [
    { rel_path: "a.txt", file_type: "TXT", sort_index: 0 },
    { rel_path: "b.txt", file_type: "TXT", sort_index: 1 },
  ];
  const entered = Promise.withResolvers<void>();
  const worker = create_worker(async () => {
    entered.resolve();
    await pending;
  });
  const service = new ProofreadingCache({
    cache,
    workerClient: worker,
    queryPort: create_test_reader(cache),
    readPages: async () => [],
  });
  const first = service.sync();
  await entered.promise;
  for (const dst of ["中间译文", "生命值"]) {
    const item = create_cache_item({ file_path: "a.txt", dst });
    items[0] = item;
    revisions.items++;
    service.applyChange(
      create_delta_change({
        items: { mode: "delta", records: [item] },
        sectionRevisions: revisions,
      }),
    );
  }
  const second = service.sync();
  revisions.files++;
  cache.files.readFileEntries = () => [
    { rel_path: "b.txt", file_type: "TXT", sort_index: 0 },
    { rel_path: "a.txt", file_type: "TXT", sort_index: 1 },
  ];
  service.applyChange(
    create_delta_change({ updatedSections: ["files"], sectionRevisions: revisions }),
  );
  release();
  const [result, concurrent] = await Promise.all([first, second]);
  expect(concurrent).toEqual(result);
  expect(result.data.revisions).toEqual({ ...revisions, pdf: 0 });
  expect(result.data.files.map((file) => file.file_path)).toEqual(["b.txt", "a.txt"]);
  const { data: rows } = await service.itemsByRowIds({ row_ids: ["1", "2"] });
  expect(rows[0]).toMatchObject({ dst: "生命值" });
  expect(rows[0]?.warnings.map((warning) => warning.code)).not.toContain("GLOSSARY");
  expect(rows[1]?.warnings.map((warning) => warning.code)).toContain("GLOSSARY");
  expect(worker.runProofreading).toHaveBeenCalledTimes(1);
});

it("生产 SQLite 冷构建期间合并行级 delta，提交后一次性追平评估结果", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
  const items = [
    create_cache_item({ item_id: 1, file_path: "a.txt" }),
    create_cache_item({ item_id: 2, file_path: "b.txt" }),
  ];
  const cache = create_cache_read_port({ revisions, items });
  cache.files.readFileEntries = () => [
    { rel_path: "a.txt", file_type: "TXT", sort_index: 0 },
    { rel_path: "b.txt", file_type: "TXT", sort_index: 1 },
  ];
  const worker = create_worker(async () => {
    entered.resolve();
    await release.promise;
  });
  const service = new ProofreadingCache({
    cache,
    workerClient: worker,
    createQueryPort: () =>
      ProofreadingQuerySession.create({
        root_dir: null,
        native_fs: default_native_fs,
        read_files: () => cache.files.readFileEntries(),
        text_source: {
          readItemText: (item_id) => {
            const item = cache.read_item_sync(item_id);
            return item === null
              ? null
              : {
                  src: item.src,
                  dst: item.dst,
                  name_src: normalize_item_name_field(item.name_src),
                  name_dst: normalize_item_name_field(item.name_dst),
                };
          },
        },
      }),
    readPages: async () => [],
  });
  try {
    const cold_list = service.list({
      filters: {
        outcomes: PROOFREADING_OUTCOME_GROUPS.flatMap((group) => [...group.outcome_codes]),
        files: { mode: "default" },
        glossary_entry_ids: [],
        include_without_glossary_miss: true,
      },
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
    });
    await entered.promise;
    for (const dst of ["中间译文", "生命值"]) {
      const updated = create_cache_item({ item_id: 1, file_path: "a.txt", dst });
      items[0] = updated;
      revisions.items++;
      service.applyChange(
        create_delta_change({
          items: { mode: "delta", records: [updated] },
          sectionRevisions: revisions,
        }),
      );
    }
    release.resolve();
    const list_result = await cold_list;
    expect(list_result.sectionRevisions.items).toBe(3);
    const { data: rows } = await service.itemsByRowIds({ row_ids: ["1", "2"] });
    expect(rows[0]).toMatchObject({ dst: "生命值" });
    expect(rows[0]?.warnings.map((warning) => warning.code)).not.toContain("GLOSSARY");
    expect(rows[1]?.warnings.map((warning) => warning.code)).toContain("GLOSSARY");
    expect(worker.runProofreading).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await service.dispose();
  }
});

it("生产会话创建遇到存储错误时每个身份只自动重建一次", async () => {
  const cache = create_cache_read_port({});
  const create = vi.fn(async (): Promise<never> => {
    throw new AppError("file.io_failed", {
      diagnostic_context: { reason: "test_proofreading_query_storage" },
    });
  });
  const service = new ProofreadingCache({
    cache,
    createQueryPort: create,
    workerClient: create_worker(),
    readPages: async () => [],
  });
  await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
  await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
  // 第二次失败后保留首次原因并停止自动重试，查询不再创建会话。
  await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
  expect(create).toHaveBeenCalledTimes(2);

  // 清理工程或身份变化后重新允许一次自动重建。
  service.clearProject();
  await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
  expect(create).toHaveBeenCalledTimes(3);
  await service.dispose();
});

it("热同步响应的修订号绑定返回快照，不借用等待期间发生的新文件修订", async () => {
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
  const cache_port = create_cache_read_port({ revisions });
  const service = new ProofreadingCache({
    cache: cache_port,
    queryPort: create_test_reader(cache_port),
    workerClient: create_worker(),
    readPages: async () => [],
  });
  await service.sync();
  const pending = service.sync();
  revisions.files = 2;
  await service.applyChange({
    ...create_delta_change({ updatedSections: ["files"] }),
    sectionRevisions: revisions,
  });
  const old = await pending;
  expect(old.data.revisions.files).toBe(1);
  expect(old.sectionRevisions.files).toBe(1);
  const current = await service.sync();
  expect(current.data.revisions.files).toBe(2);
  expect(current.sectionRevisions.files).toBe(2);
});

it("热同步文件存储失败后自动重建一次并成功", async () => {
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
  const cache = create_cache_read_port({ revisions });
  const create = vi.fn(async () => {
    const reader = create_test_reader(cache);
    let sync_files_calls = 0;
    let failed = false;
    return {
      ...reader,
      is_available: () => !failed,
      sync_files: (...args: Parameters<typeof reader.sync_files>) => {
        sync_files_calls += 1;
        // 首次冷同步成功后，第二次文件同步模拟会话存储故障。
        if (sync_files_calls === 2) {
          failed = true;
          throw new AppError("file.io_failed", {
            diagnostic_context: { reason: "test_proofreading_query_storage" },
          });
        }
        return reader.sync_files(...args);
      },
    };
  });
  const service = new ProofreadingCache({
    cache,
    createQueryPort: create,
    workerClient: create_worker(),
    readPages: async () => [],
  });
  await service.sync();
  revisions.files = 2;
  await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
  expect(create).toHaveBeenCalledTimes(1);

  // 下一次查询按同一身份自动重建一次。
  const rebuilt = await service.sync();
  expect(rebuilt.sectionRevisions.files).toBe(2);
  expect(create).toHaveBeenCalledTimes(2);
  await service.dispose();
});

it("同一身份第二次热同步存储故障后停止自动重建", async () => {
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
  const cache = create_cache_read_port({ revisions });
  const create = vi.fn(async () => {
    const reader = create_test_reader(cache);
    let sync_files_calls = 0;
    let failed = false;
    return {
      ...reader,
      is_available: () => !failed,
      sync_files: (...args: Parameters<typeof reader.sync_files>) => {
        sync_files_calls += 1;
        if (sync_files_calls === 2) {
          failed = true;
          throw new AppError("file.io_failed", {
            diagnostic_context: { reason: "test_proofreading_query_storage" },
          });
        }
        return reader.sync_files(...args);
      },
    };
  });
  const service = new ProofreadingCache({
    cache,
    createQueryPort: create,
    workerClient: create_worker(),
    readPages: async () => [],
  });
  await service.sync();

  revisions.files = 2;
  await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
  expect(create).toHaveBeenCalledTimes(1);
  await service.sync();
  expect(create).toHaveBeenCalledTimes(2);

  // 同一身份第二次故障后保留错误并停止自动重建，直到身份变化。
  revisions.files = 3;
  await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
  expect(create).toHaveBeenCalledTimes(2);
  await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
  expect(create).toHaveBeenCalledTimes(2);
  await service.dispose();
});

it("后台回收关闭生产会话后，热同步在文件与页面未变时也进入同一恢复路径", async () => {
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
  const cache = create_cache_read_port({ revisions });
  let failed = false;
  const failure = new AppError("file.io_failed", {
    diagnostic_context: { reason: "test_background_collect_storage" },
  });
  const create = vi.fn(async () => {
    const reader = create_test_reader(cache);
    return {
      ...reader,
      is_available: () => !failed,
      unavailable_error: () => (failed ? failure : null),
    };
  });
  const service = new ProofreadingCache({
    cache,
    createQueryPort: create,
    workerClient: create_worker(),
    readPages: async () => [],
  });
  try {
    await service.sync();
    // 后台回收在没有任何查询失败的情况下关闭端口；`sync()` 仍须发现并修复。
    failed = true;
    await expect(service.sync()).rejects.toMatchObject({ code: "file.io_failed" });
    expect(create).toHaveBeenCalledTimes(1);

    failed = false;
    const rebuilt = await service.sync();
    expect(rebuilt.sectionRevisions).toMatchObject(revisions);
    expect(create).toHaveBeenCalledTimes(2);
  } finally {
    await service.dispose();
  }
});

it("同一端口故障被并发取消者与接替者共享时只消耗一次重建额度", async () => {
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
  const cache = create_cache_read_port({ revisions });
  const failure = new AppError("file.io_failed", {
    diagnostic_context: { reason: "test_shared_port_failure" },
  });
  const base = create_test_reader(cache);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let failed = false;
  const create = vi.fn(async () => ({
    ...base,
    is_available: () => !failed,
    read_list_view: (query: Parameters<typeof base.read_list_view>[0]) => {
      // 同一端口上两个等待方收到同一错误对象；缓存不能把它计成两次真实故障。
      if (!failed) return base.read_list_view(query);
      entered.resolve();
      return release.promise.then(() => {
        throw failure;
      });
    },
  }));
  const service = new ProofreadingCache({
    cache,
    createQueryPort: create,
    workerClient: create_worker(),
    readPages: async () => [],
  });
  const initial = await service.sync();
  const query = {
    filters: initial.data.defaultFilters,
    keyword: "",
    scope: "all" as const,
    is_regex: false,
    sort_state: null,
  };
  failed = true;
  const first = service.list(query);
  const second = service.list(query);
  const rejected = [
    expect(first).rejects.toMatchObject({ code: "file.io_failed" }),
    expect(second).rejects.toMatchObject({ code: "file.io_failed" }),
  ];
  await entered.promise;
  release.resolve();
  await Promise.all(rejected);

  // 两次调用共享一次故障；若各计一次，下一次同步会直接报告不可用而不重建。
  failed = false;
  await service.sync();
  expect(create).toHaveBeenCalledTimes(2);
  await service.dispose();
});

it("等待列表读取期间修订前进时拒绝迟到结果", async () => {
  const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
  const cache = create_cache_read_port({ revisions });
  const base = create_test_reader(cache);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const port = {
    ...base,
    read_list_view: (query: Parameters<typeof base.read_list_view>[0]) => {
      // 结果在修订前进前已经读出，迟到发布必须由缓存重新校验身份。
      const view = base.read_list_view(query);
      entered.resolve();
      return release.promise.then(() => view);
    },
  };
  const service = new ProofreadingCache({
    cache,
    workerClient: create_worker(),
    queryPort: port,
    readPages: async () => [],
  });
  const initial = await service.sync();
  const pending = service.list({
    filters: initial.data.defaultFilters,
    keyword: "",
    scope: "all",
    is_regex: false,
    sort_state: null,
  });
  const rejected = expect(pending).rejects.toMatchObject({
    code: "runtime.cancelled",
    diagnostic_context: expect.objectContaining({ reason: "stale_proofreading_sync" }),
  });
  await entered.promise;
  revisions.items = 2;
  release.resolve();
  await rejected;
});

it("旧查询端口的迟到错误收口为取消且不能关闭新端口", async () => {
  const base_cache = create_cache_read_port({});
  let epoch = 1;
  const cache: TestCacheReadPort = {
    ...base_cache,
    snapshot: () => ({ ...base_cache.snapshot(), epoch }),
  };
  const first_reader = create_test_reader(cache);
  const second_reader = create_test_reader(cache);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const failure = new AppError("file.io_failed", {
    diagnostic_context: { reason: "late_old_query_port" },
  });
  const create = vi.fn(async () => {
    if (create.mock.calls.length === 1) {
      return {
        ...first_reader,
        read_list_view: () => {
          entered.resolve();
          return release.promise.then(() => {
            throw failure;
          });
        },
      };
    }
    return second_reader;
  });
  const service = new ProofreadingCache({
    cache,
    createQueryPort: create,
    workerClient: create_worker(),
    readPages: async () => [],
  });
  const initial = await service.sync();
  const stale = service.list({
    filters: initial.data.defaultFilters,
    keyword: "",
    scope: "all",
    is_regex: false,
    sort_state: null,
  });
  await entered.promise;

  epoch = 2;
  await service.sync();
  release.resolve();
  await expect(stale).rejects.toMatchObject({ code: "runtime.cancelled" });
  expect(create).toHaveBeenCalledTimes(2);
  await service.dispose();
});
