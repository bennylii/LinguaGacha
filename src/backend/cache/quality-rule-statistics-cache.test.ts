import { create_empty_quality_rule_block } from "../project/project-data-reader";
import { describe, expect, it, vi } from "vitest";

import type { ProjectItemPublicRecord } from "../../domain/item";
import type { QualityRuleBlock } from "../../shared/quality/quality-rule-state";
import { prepare_quality_statistics_task_input } from "../../shared/quality/quality-statistics-input";
import { run_quality_rule_statistics_worker_task } from "../worker/tasks/quality-rule-statistics-worker-task";
import { QualityRuleStatisticsCache } from "./quality-rule-statistics-cache";

type AnalysisCacheOptions = ConstructorParameters<typeof QualityRuleStatisticsCache>[0];
type AnalysisCacheReadPort = AnalysisCacheOptions["cache"] & {
  items_value: ProjectItemPublicRecord[];
  window_size: number;
  revisions: { items: number; quality: number };
  quality_value: QualityRuleBlock;
};
type AnalysisWorker = AnalysisCacheOptions["workerClient"];
type AnalysisWorkerTask = Parameters<AnalysisWorker["run"]>[0];

/** 构造可替换顶层切片的完整规则块，未声明规则保持空切片。 */
function create_quality_block(overrides: Partial<QualityRuleBlock> = {}): QualityRuleBlock {
  return {
    ...create_empty_quality_rule_block(),
    glossary: {
      enabled: true,
      mode: "off",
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
    post_replacement: {
      enabled: true,
      mode: "off",
      revision: 1,
      entries: [
        {
          entry_id: "hp-post",
          src: "生命值",
          dst: "体力",
          regex: false,
          case_sensitive: false,
        },
      ],
    },
    ...overrides,
  };
}

/** 暴露可更新文本与窗口大小，观察规则统计的分批和失效范围。 */
function create_cache_read_port(
  options: {
    items?: ProjectItemPublicRecord[];
    windowSize?: number;
    quality?: QualityRuleBlock;
    onWindowRead?: (port: AnalysisCacheReadPort) => void;
  } = {},
): AnalysisCacheReadPort {
  const port: AnalysisCacheReadPort = {
    items_value: options.items ?? [create_item()],
    window_size: options.windowSize ?? 1000,
    revisions: { items: 1, quality: 1 },
    quality_value: options.quality ?? create_quality_block(),
    snapshot: vi.fn(() => ({
      projectPath: "E:/Project/demo.lg",
      epoch: 1,
      freshness: "fresh" as const,
      sectionRevisions: { ...port.revisions },
      itemCount: port.items_value.length,
    })),
    readSectionRevisions: vi.fn(() => ({ ...port.revisions })),
    readItemWindow: vi.fn(async (after_item_id: number) => {
      const records = port.items_value
        .filter((item) => item.item_id > after_item_id)
        .slice(0, port.window_size);
      const window = {
        items: records.map((item) => ({ ...item })),
        next_item_id: records.at(-1)?.item_id ?? after_item_id,
      };
      options.onWindowRead?.(port);
      return window;
    }),
    quality: {
      readBlock: vi.fn(() => ({ ...port.quality_value })),
    },
  };
  return port;
}

/** 构造能命中术语和译后替换的文本。 */
function create_item(overrides: Partial<ProjectItemPublicRecord> = {}): ProjectItemPublicRecord {
  return {
    item_id: 1,
    src: "HP",
    dst: "生命值",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: 0,
    file_type: "TXT",
    file_path: "script.txt",
    status: "PROCESSED",
    skip_internal_filter: false,
    ...overrides,
  };
}

/** 返回确定结果，记录统计与父项是否重复计算。 */
function create_worker(
  options: { afterRun?: (task: AnalysisWorkerTask) => void } = {},
): AnalysisWorker & {
  run: ReturnType<typeof vi.fn>;
} {
  const run = vi.fn(async (task: AnalysisWorkerTask) => {
    if (task.type !== "quality_rule_statistics") throw new Error("unexpected task");
    const offset = task.input.item_index_offset ?? 0;
    const has_items = task.input.text_groups.length > 0;
    const result = {
      entry_ids: task.input.entry_ids,
      hits_by_entry_id: Object.fromEntries(
        task.input.entry_ids.map((id: string) => [id, has_items ? 1 : 0]),
      ),
      examples_by_entry_id: Object.fromEntries(
        task.input.entry_ids.map((id: string) => [id, has_items ? [`example-${offset}`] : []]),
      ),
      example_item_indexes_by_entry_id: Object.fromEntries(
        task.input.entry_ids.map((id: string) => [id, has_items ? [offset] : []]),
      ),
      ...(task.input.include_subset_parents
        ? {
            subset_parents_by_entry_id: {},
          }
        : {}),
    };
    options.afterRun?.(task);
    return result;
  });
  return { run };
}

/** 真实执行 worker 统计，用于验证多批合并等价。 */
function create_real_worker(
  options: { afterRun?: (task: AnalysisWorkerTask) => void } = {},
): AnalysisWorker & {
  run: ReturnType<typeof vi.fn>;
} {
  const run = vi.fn(async (task: AnalysisWorkerTask) => {
    if (task.type !== "quality_rule_statistics") throw new Error("unexpected task");
    const result = run_quality_rule_statistics_worker_task(task.input);
    options.afterRun?.(task);
    return result;
  });
  return { run };
}

/** 默认提交文本变化，用覆盖字段表达其它失效来源。 */
function create_cache_change(
  overrides: Partial<Parameters<QualityRuleStatisticsCache["applyChange"]>[0]> = {},
): Parameters<QualityRuleStatisticsCache["applyChange"]>[0] {
  return {
    qualityStatisticsScope: "post_replacement",
    updatedSections: ["items"],
    ...overrides,
  };
}

describe("QualityRuleStatisticsCache", () => {
  it("重复和并发读取复用同一个 worker 结果", async () => {
    const port = create_cache_read_port();
    const worker = create_worker();
    const cache = new QualityRuleStatisticsCache({ cache: port, workerClient: worker });

    await Promise.all([cache.read("glossary"), cache.read("glossary")]);
    await cache.read("glossary");

    expect(worker.run).toHaveBeenCalledTimes(1);
    expect(worker.run.mock.calls[0]?.[0]).toMatchObject({
      type: "quality_rule_statistics",
      input: { include_subset_parents: true },
    });
  });

  it("缓存命中不读取质量规则或 item 窗口，不计算内容签名", async () => {
    const port = create_cache_read_port();
    const cache = new QualityRuleStatisticsCache({ cache: port, workerClient: create_worker() });
    await cache.read("glossary");
    vi.mocked(port.quality.readBlock).mockClear();
    vi.mocked(port.readItemWindow).mockClear();

    await cache.read("glossary");

    expect(port.quality.readBlock).not.toHaveBeenCalled();
    expect(port.readItemWindow).not.toHaveBeenCalled();
  });

  it("worker 失败后允许重新计算", async () => {
    const worker = create_worker();
    worker.run.mockRejectedValueOnce(new Error("worker failed"));
    const cache = new QualityRuleStatisticsCache({
      cache: create_cache_read_port(),
      workerClient: worker,
    });

    await expect(cache.read("glossary")).rejects.toThrow("worker failed");
    await expect(cache.read("glossary")).resolves.toMatchObject({
      statistics: { entry_ids: ["hp"] },
    });
    expect(worker.run).toHaveBeenCalledTimes(2);
  });

  it("只改译文仅失效后置替换统计，并复用已有父项", async () => {
    const worker = create_worker();
    const cache = new QualityRuleStatisticsCache({
      cache: create_cache_read_port(),
      workerClient: worker,
    });
    await cache.read("glossary");
    await cache.read("post_replacement");

    cache.applyChange(create_cache_change());
    await cache.read("glossary");
    await cache.read("post_replacement");

    expect(worker.run).toHaveBeenCalledTimes(3);
    expect(worker.run.mock.calls[2]?.[0]).toMatchObject({
      input: { include_subset_parents: false },
    });
  });

  it("无文本变化保留统计，条目全量失效仍复用规则包含关系", async () => {
    const worker = create_worker();
    const cache = new QualityRuleStatisticsCache({
      cache: create_cache_read_port(),
      workerClient: worker,
    });
    await cache.read("glossary");
    cache.applyChange(create_cache_change({ qualityStatisticsScope: "none" }));
    await cache.read("glossary");
    expect(worker.run).toHaveBeenCalledTimes(1);
    cache.applyChange(
      create_cache_change({ updatedSections: ["items"], qualityStatisticsScope: "all" }),
    );
    await cache.read("glossary");
    expect(worker.run).toHaveBeenCalledTimes(2);
    expect(worker.run.mock.calls[1]?.[0]).toMatchObject({
      input: { include_subset_parents: false },
    });
  });

  it("质量规则全量变化同时失效统计和父项", async () => {
    const worker = create_worker();
    const cache = new QualityRuleStatisticsCache({
      cache: create_cache_read_port(),
      workerClient: worker,
    });
    await cache.read("glossary");
    cache.applyChange(
      create_cache_change({
        updatedSections: ["quality"],
      }),
    );
    await cache.read("glossary");

    expect(worker.run).toHaveBeenCalledTimes(2);
    expect(worker.run.mock.calls[1]?.[0]).toMatchObject({
      input: { include_subset_parents: true },
    });
  });

  it("多窗口统计与单批完整输入在 hits、examples 和父项上等价", async () => {
    const items = Array.from({ length: 7 }, (_, index) =>
      create_item({
        item_id: index + 1,
        src: `HP 术语 ${index}`,
        dst: `生命值 ${index}`,
        name_src: index % 3 === 0 ? "Alice" : null,
      }),
    );
    const port = create_cache_read_port({ items, windowSize: 3 });
    const worker = create_real_worker();
    const cache = new QualityRuleStatisticsCache({ cache: port, workerClient: worker });

    const result = await cache.read("glossary");
    const one_shot = prepare_quality_statistics_task_input({
      rule_key: "glossary",
      entries: port.quality_value.glossary.entries,
      items,
    });
    const expected = run_quality_rule_statistics_worker_task({
      ...one_shot,
      include_subset_parents: true,
    });

    expect(result.statistics).toEqual({
      entry_ids: expected.entry_ids,
      hits_by_entry_id: expected.hits_by_entry_id,
      examples_by_entry_id: expected.examples_by_entry_id,
      subset_parents_by_entry_id: expected.subset_parents_by_entry_id ?? {},
    });
    expect(worker.run.mock.calls.map(([task]) => task.input.item_index_offset)).toEqual([0, 3, 6]);
    expect(worker.run.mock.calls.map(([task]) => task.input.text_groups.length)).toEqual([3, 3, 1]);
    expect(worker.run.mock.calls.map(([task]) => task.input.include_subset_parents)).toEqual([
      true,
      false,
      false,
    ]);
    expect(worker.run.mock.calls[0]?.[0].input).not.toHaveProperty("items");
  });

  it("多窗口保留 text_preserve 引用映射与单批统计等价", async () => {
    const items = Array.from({ length: 5 }, (_, index) =>
      create_item({
        item_id: index + 1,
        src: `正文 [https://example.com/${index}]`,
        dst: `译文 [https://example.com/${index}]`,
      }),
    );
    const quality = create_quality_block({
      text_preserve: {
        enabled: true,
        mode: "off",
        revision: 1,
        entries: [{ entry_id: "link", src: "\\[[^\\]]+\\]", info: "" }],
      },
    });
    const port = create_cache_read_port({ items, windowSize: 2, quality });
    const cache = new QualityRuleStatisticsCache({
      cache: port,
      workerClient: create_real_worker(),
    });

    const result = await cache.read("text_preserve");
    const one_shot = prepare_quality_statistics_task_input({
      rule_key: "text_preserve",
      entries: quality.text_preserve.entries,
      items,
    });
    const expected = run_quality_rule_statistics_worker_task({
      ...one_shot,
      include_subset_parents: true,
    });

    expect(result.statistics).toEqual({
      entry_ids: expected.entry_ids,
      hits_by_entry_id: expected.hits_by_entry_id,
      examples_by_entry_id: expected.examples_by_entry_id,
      subset_parents_by_entry_id: expected.subset_parents_by_entry_id ?? {},
    });
  });

  it("零条目工程仍执行一次纯规则父项任务", async () => {
    const quality = create_quality_block({
      glossary: {
        enabled: true,
        mode: "off",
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
          {
            entry_id: "max-hp",
            src: "Max HP",
            dst: "最大生命值",
            info: "",
            evidence: "",
            case_sensitive: false,
          },
        ],
      },
    });
    const worker = create_real_worker();
    const cache = new QualityRuleStatisticsCache({
      cache: create_cache_read_port({ items: [], quality }),
      workerClient: worker,
    });

    const result = await cache.read("glossary");

    expect(worker.run).toHaveBeenCalledTimes(1);
    expect(worker.run.mock.calls[0]?.[0]).toMatchObject({
      input: {
        text_groups: [],
        item_index_offset: 0,
        include_subset_parents: true,
      },
    });
    expect(result.statistics).toEqual({
      entry_ids: ["hp", "max-hp"],
      hits_by_entry_id: { hp: 0, "max-hp": 0 },
      examples_by_entry_id: { hp: [], "max-hp": [] },
      subset_parents_by_entry_id: { hp: ["Max HP"] },
    });
  });

  it("窗口读取后修订漂移会丢弃尝试并从新修订重算", async () => {
    let window_reads = 0;
    const port = create_cache_read_port({
      onWindowRead: (current_port) => {
        window_reads += 1;
        if (window_reads === 1) {
          current_port.items_value = [create_item({ src: "none" })];
          current_port.revisions.items += 1;
        }
      },
    });
    const cache = new QualityRuleStatisticsCache({
      cache: port,
      workerClient: create_real_worker(),
    });

    const result = await cache.read("glossary");

    expect(port.readItemWindow).toHaveBeenCalledTimes(3);
    expect(result.sectionRevisions).toEqual({ items: 2, quality: 1 });
    expect(result.statistics.hits_by_entry_id).toEqual({ hp: 0 });
  });

  it("worker 结果吸收后修订漂移会丢弃整次尝试", async () => {
    const port = create_cache_read_port();
    let first_result = true;
    const worker = create_real_worker({
      afterRun: () => {
        if (!first_result) return;
        first_result = false;
        port.items_value = [create_item({ src: "none" })];
        port.revisions.items += 1;
      },
    });
    const cache = new QualityRuleStatisticsCache({ cache: port, workerClient: worker });

    const result = await cache.read("glossary");

    expect(worker.run).toHaveBeenCalledTimes(2);
    expect(result.sectionRevisions.items).toBe(2);
    expect(result.statistics.hits_by_entry_id).toEqual({ hp: 0 });
  });

  it("质量规则漂移后重读规则再统计", async () => {
    let window_reads = 0;
    const port = create_cache_read_port({
      items: [create_item({ src: "MP" })],
      onWindowRead: (current_port) => {
        window_reads += 1;
        if (window_reads === 1) {
          current_port.quality_value = create_quality_block({
            glossary: {
              enabled: true,
              mode: "off",
              revision: 2,
              entries: [
                {
                  entry_id: "mp",
                  src: "MP",
                  dst: "魔力",
                  info: "",
                  evidence: "",
                  case_sensitive: false,
                },
              ],
            },
          });
          current_port.revisions.quality += 1;
        }
      },
    });
    const cache = new QualityRuleStatisticsCache({
      cache: port,
      workerClient: create_worker(),
    });

    const result = await cache.read("glossary");

    expect(result.statistics.entry_ids).toEqual(["mp"]);
    expect(result.statistics.hits_by_entry_id).toEqual({ mp: 1 });
    expect(result.sectionRevisions.quality).toBe(2);
  });

  it("持续修订漂移在三次尝试后以取消结束", async () => {
    const port = create_cache_read_port({
      onWindowRead: (current_port) => {
        current_port.revisions.items += 1;
      },
    });
    const worker = create_worker();
    const cache = new QualityRuleStatisticsCache({ cache: port, workerClient: worker });

    await expect(cache.read("glossary")).rejects.toMatchObject({
      code: "runtime.cancelled",
      diagnostic_context: {
        reason: "quality_statistics_source_changed",
        attempts: 3,
      },
    });
    expect(port.readItemWindow).toHaveBeenCalledTimes(3);
    expect(worker.run).not.toHaveBeenCalled();
  });
});
