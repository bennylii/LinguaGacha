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
import type { CacheReadPort } from "./cache-types";

import { ProofreadingCache } from "./proofreading-cache";
import { ItemCache } from "./item-cache";
import { PROOFREADING_WARNING_CODES } from "../../shared/proofreading/proofreading-types";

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
function create_cache_read_port(options: {
  epoch?: number;
  revisions?: Record<string, number>;
  items?: ProjectItemPublicRecord[];
  languages?: { source_language: "JA" | "EN"; target_language: "ZH" | "EN" };
}): CacheReadPort {
  const revisions = options.revisions ?? { files: 1, items: 1, quality: 1, proofreading: 0 };
  const items = options.items ?? [create_cache_item()];
  return {
    snapshot: () => ({
      projectPath: "E:/Project/demo.lg",
      epoch: options.epoch ?? 1,
      freshness: "fresh",
      sectionRevisions: revisions,
      itemCount: items.length,
    }),
    readSectionRevisions: () => revisions,
    items: {
      readItems: () => items,
      readBatches: (budget, project) => {
        const cache = new ItemCache();
        cache.replace(items);
        return cache.readBatches(budget, project);
      },
      readItem: (itemId: number) => {
        const item = items.find((entry) => entry.item_id === itemId);
        return item === undefined ? null : { ...item };
      },
    },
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
function create_test_reader(cache: CacheReadPort) {
  return createProofreadingReader({
    text_source: {
      readItemText: (item_id, identity) => {
        const revisions = cache.readSectionRevisions();
        if (Number(revisions.items ?? 0) !== identity.revisions.items) {
          throw new AppError("request.validation_failed", {
            diagnostic_context: { reason: "stale_proofreading_text", item_id },
          });
        }
        const item = cache.items.readItem(item_id);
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
  it("冷同步不读全量数组，同身份合并且 reader 吸收前最多一批在途", async () => {
    const items = Array.from({ length: 20_001 }, (_, index) =>
      create_cache_item({ item_id: index + 1, row_number: index + 1 }),
    );
    const storage = new ItemCache();
    storage.replace(items);
    const read_all = vi.spyOn(storage, "readItems").mockImplementation(() => {
      throw new Error("Full reads are forbidden in sync.");
    });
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
    const cache = { ...create_cache_read_port({ items }), items: storage };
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
      expect(read_all).not.toHaveBeenCalled();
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
    const storage = new ItemCache();
    storage.replace(items);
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
    const cache = { ...create_cache_read_port({ items, revisions }), items: storage };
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
      const records = [create_cache_item({ dst: "生命值" })];
      storage.applyChange({ mode: "delta", records });
      service.applyChange({
        ...create_delta_change({ items: { mode: "delta", records } }),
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
    const rejected = expect(old).rejects.toMatchObject({ code: "request.validation_failed" });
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

  it("完整条目保留所有字段，隔离嵌套引用且不启动质量评估", () => {
    const extra_field = { nested: { values: [1, false, null, "", '{"nested":true}'] } };
    const item = create_cache_item({
      dst: "",
      name_src: ["角色", "旁白"],
      name_dst: null,
      extra_field,
    });
    const expected_item = structuredClone(item); // 查看结果被修改后，预期仍保留原始缓存事实。
    const worker = create_worker();
    const cache_port = create_cache_read_port({ items: [item] });
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: cache_port,
      workerClient: worker,
      queryPort: create_test_reader(cache_port),
    });
    const result = cache.rawItem(1);
    expect(result).toEqual({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
      data: expected_item,
    });
    (result.data.name_src as string[])[0] = "查看修改";
    (result.data.extra_field as typeof extra_field).nested.values.push("查看修改");
    expect(cache.rawItem(1).data).toEqual(expected_item);
    expect(() => cache.rawItem(2)).toThrow(
      expect.objectContaining({
        diagnostic_context: { reason: "proofreading_item_not_found", item_id: 2 },
      }),
    );
    expect(worker.runProofreading).not.toHaveBeenCalled();
  });

  it("完整条目读取后采集恢复后的工程修订", () => {
    const revisions = { items: 1 };
    const items = new ItemCache(() => {
      revisions.items = 9;
    });
    items.replace([create_cache_item()]);
    const cache_port = create_cache_read_port({ revisions });
    const effective_port = {
      ...cache_port,
      items,
      snapshot: () => structuredClone(cache_port.snapshot()),
    };
    const cache = new ProofreadingCache({
      readPages: async () => [],
      cache: effective_port,
      workerClient: create_worker(),
      queryPort: create_test_reader(effective_port),
    });
    expect(cache.rawItem(1).sectionRevisions).toEqual({ items: 9 });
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

  it("已同步身份的列表和窗口查询不会重复读取全量 items", async () => {
    const worker = create_worker();
    const cache_port = create_cache_read_port({});
    const read_items = vi.spyOn(cache_port.items, "readItems");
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
    await cache.rowIndex({ view_id: view.data.view_id, row_id: "1" });
    await cache.window({ view_id: view.data.view_id, start: 0, count: 10 });

    expect(read_items).not.toHaveBeenCalled();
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

  it("真实 ItemCache 的投影保留姓名与内部路径，完整构建与增量一致", async () => {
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
    const storage = new ItemCache();
    storage.replace([initial_item]);
    const port = create_cache_read_port({ revisions, items: [initial_item] });
    port.files.readFileEntries = () => [
      { rel_path: "game.json", file_type: "RPGMAKER_MV_MZ", sort_index: 0 },
    ];
    const worker = create_worker();
    const effective_port = { ...port, items: storage };
    const service = new ProofreadingCache({
      readPages: async () => [],
      cache: effective_port,
      workerClient: worker,
      queryPort: create_test_reader(effective_port),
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
    expect(service.rawItem(1).data).toEqual(initial_item);

    revisions.items = 2;
    storage.applyChange({ mode: "delta", records: [updated_item] });
    const read_text_after_commit = vi.spyOn(storage, "readItem");
    await service.applyChange({
      ...create_delta_change({ items: { mode: "delta", records: [updated_item] } }),
      sectionRevisions: revisions,
    });
    // 基础事实已先覆盖旧正文，旧计数只能来自常驻评估事实。
    expect(read_text_after_commit).not.toHaveBeenCalled();
    read_text_after_commit.mockRestore();
    const delta_rows = await service.itemsByRowIds({ row_ids: ["1"] });

    const full_storage = new ItemCache();
    full_storage.replace([updated_item]);
    const full_port = create_cache_read_port({ revisions, items: [updated_item] });
    full_port.files.readFileEntries = port.files.readFileEntries;
    const full_worker = create_worker();
    const full_effective_port = { ...full_port, items: full_storage };
    const full_service = new ProofreadingCache({
      readPages: async () => [],
      cache: full_effective_port,
      workerClient: full_worker,
      queryPort: create_test_reader(full_effective_port),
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
  const rejected = expect(sync).rejects.toMatchObject({ code: "request.validation_failed" });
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

it.each(["files", "items"] as const)(
  "评估进行中发生 %s 变化，按文本依赖决定是否接受结果",
  async (section) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const cache = create_cache_read_port({
      revisions,
      items: [
        create_cache_item({ item_id: 1, file_path: "a.txt" }),
        create_cache_item({ item_id: 2, file_path: "b.txt" }),
      ],
    });
    const files = vi.fn(() => [
      { rel_path: "a.txt", file_type: "TXT", sort_index: 0 },
      { rel_path: "b.txt", file_type: "TXT", sort_index: 1 },
    ]);
    cache.files.readFileEntries = files;
    const entered = Promise.withResolvers<void>();
    const worker = create_worker(async () => {
      entered.resolve();
      await pending;
    });
    const reader = create_test_reader(cache);
    const service = new ProofreadingCache({
      cache,
      workerClient: worker,
      queryPort: reader,
      readPages: async () => [],
    });
    const sync = service.sync();
    const rejected = section === "items" ? expect(sync).rejects.toThrow() : null;
    await entered.promise;
    revisions[section]++;
    files.mockReturnValue([
      { rel_path: "b.txt", file_type: "TXT", sort_index: 0 },
      { rel_path: "a.txt", file_type: "TXT", sort_index: 1 },
    ]);
    await service.applyChange({
      ...(section === "items"
        ? create_delta_change()
        : create_delta_change({
            updatedSections: ["files"],
          })),
      sectionRevisions: revisions,
    });
    release();
    if (rejected !== null) {
      await rejected;
      expect(reader.read_items_by_row_ids({ row_ids: ["1", "2"] })).toEqual([]);
    } else {
      const result = await sync;
      expect(result.sectionRevisions.files).toBe(2);
      expect(result.data.files.map((file) => file.file_path)).toEqual(["b.txt", "a.txt"]);
      const view = await service.list({
        filters: result.data.defaultFilters,
        keyword: "",
        scope: "all",
        is_regex: false,
        sort_state: null,
      });
      expect(view.data.window_rows.map((row) => row.row_id)).toEqual(["2", "1"]);
    }
    expect(worker.runProofreading).toHaveBeenCalledTimes(1);
  },
);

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
    code: "request.validation_failed",
    diagnostic_context: expect.objectContaining({ reason: "stale_proofreading_sync" }),
  });
  await entered.promise;
  revisions.items = 2;
  release.resolve();
  await rejected;
});
