import type { QualityRuleKind } from "../../domain/quality";
import {
  prepare_quality_statistics_rules,
  prepare_quality_statistics_text_groups,
  type QualityStatisticsPreparedRules,
} from "../../shared/quality/quality-statistics-input";
import {
  merge_quality_statistics_example_candidates,
  order_quality_statistics_example_candidates,
  type QualityStatisticsExampleCandidate,
  type QualityStatisticsTextGroup,
} from "../../shared/quality/quality-statistics";
import type { ProjectDataSectionRevisions } from "../../shared/project-event";
import type {
  QualityRuleStatisticsWorkerTaskInput,
  QualityRuleStatisticsWorkerTaskResult,
} from "../worker/tasks/quality-rule-statistics-worker-task";
import type { ProjectCommittedChange } from "../project/project-committed-change";
import type { CacheReadPort, ItemBatchBudget } from "./cache-types";
import * as AppErrors from "../../shared/error";

// 单批 worker 输入上限；超长单条仍独占一批，不跳过任何 item。
const QUALITY_STATISTICS_WINDOW_BUDGET: ItemBatchBudget = Object.freeze({
  max_items: 20_000,
  max_bytes: 16 * 1024 * 1024,
});
// 修订漂移只允许有界重算，避免单个请求无限追赶提交。
const QUALITY_STATISTICS_MAX_ATTEMPTS = 3;

export type QualityRuleStatistics = Omit<
  QualityRuleStatisticsWorkerTaskResult,
  "subset_parents_by_entry_id" | "example_item_indexes_by_entry_id"
> & {
  subset_parents_by_entry_id: Record<string, string[]>;
};

export type QualityRuleStatisticsCacheResult = {
  projectPath: string;
  sectionRevisions: ProjectDataSectionRevisions;
  statistics: QualityRuleStatistics;
};

type QualityRuleStatisticsCacheValue = {
  projectPath: string;
  sectionRevisions: ProjectDataSectionRevisions;
  statistics: QualityRuleStatistics;
};

type QualityRuleStatisticsCacheEntry = {
  subsetParents: Record<string, string[]> | null; // item 变化时仍可复用的字面包含父项
  statistics: Promise<QualityRuleStatisticsCacheValue> | null; // 已完成结果与同 key 并发请求共用同一 Promise
};

type QualityRuleStatisticsItemWindow = {
  items: Array<Record<string, unknown>>; // 当前窗口的数据库 item 事实
  next_item_id: number; // 下一窗口从该 id 之后继续
};

type QualityRuleStatisticsCacheReadPort = Pick<
  CacheReadPort,
  "quality" | "readSectionRevisions" | "snapshot"
> & {
  /** 读取有界 item 窗口；实现方负责数据库游标，统计缓存负责修订守卫。 */
  readItemWindow(
    after_item_id: number,
    budget: ItemBatchBudget,
  ): Promise<QualityRuleStatisticsItemWindow>;
};

type QualityRuleStatisticsWorkerClient = {
  /** 提交唯一受支持的质量统计任务，不暴露 worker 队列的其它能力。 */
  run(
    task: { type: "quality_rule_statistics"; input: QualityRuleStatisticsWorkerTaskInput },
    signal: AbortSignal,
  ): Promise<QualityRuleStatisticsWorkerTaskResult>;
};

type QualityStatisticsSourceIdentity = {
  projectPath: string;
  sectionRevisions: ProjectDataSectionRevisions;
  itemRevision: number;
  qualityRevision: number;
};

// 修订漂移不是业务失败，只在当前请求内触发有界重算。
class QualityStatisticsSourceDrift extends Error {}

/** 质量规则统计缓存以项目变更精准失效为准，命中时不读取或哈希全量 item。 */
export class QualityRuleStatisticsCache {
  private readonly cache_reader: QualityRuleStatisticsCacheReadPort; // 唯一规则与 item 窗口来源
  private readonly worker_client: QualityRuleStatisticsWorkerClient; // 重型统计的无状态执行边界
  private readonly values = new Map<QualityRuleKind, QualityRuleStatisticsCacheEntry>(); // 按规则域隔离失效

  /** 注入只读项目快照、item 窗口端口与质量统计 worker。 */
  public constructor(options: {
    cache: QualityRuleStatisticsCacheReadPort;
    workerClient: QualityRuleStatisticsWorkerClient;
  }) {
    this.cache_reader = options.cache;
    this.worker_client = options.workerClient;
  }

  /** 读取当前规则统计；只有 miss 才捕获规则和 item 窗口并启动 worker。 */
  public async read(rule_key: QualityRuleKind): Promise<QualityRuleStatisticsCacheResult> {
    this.cache_reader.readSectionRevisions(); // 命中缓存前仍确认热缓存可服务。
    const snapshot = this.cache_reader.snapshot();
    if (snapshot.projectPath === "") throw new AppErrors.AppError("project.not_loaded");

    const entry = this.read_entry(rule_key);
    const value = await (entry.statistics ?? this.compute(rule_key, entry));
    return {
      projectPath: value.projectPath,
      sectionRevisions: value.sectionRevisions,
      statistics: value.statistics,
    };
  }

  /** 清空全部已完成结果、进行中请求引用和可复用父项。 */
  public clear(): void {
    this.values.clear();
  }

  /** 规则变化同时失效统计与父项；item 变化只失效受影响规则的统计。 */
  public applyChange(
    change: Pick<ProjectCommittedChange, "updatedSections" | "qualityStatisticsScope">,
  ): void {
    if (change.updatedSections.includes("quality")) {
      this.clear();
      return;
    }
    const scope = change.qualityStatisticsScope;
    if (scope === "none") return;
    if (scope === "all") {
      for (const entry of this.values.values()) entry.statistics = null;
      return;
    }
    const entry = this.values.get(scope);
    if (entry !== undefined) entry.statistics = null;
  }

  /** 捕获一次不可变输入并缓存 worker Promise；失败时只移除当前请求。 */
  private compute(
    rule_key: QualityRuleKind,
    entry: QualityRuleStatisticsCacheEntry,
  ): Promise<QualityRuleStatisticsCacheValue> {
    const promise = this.compute_statistics(rule_key, entry)
      .then((value): QualityRuleStatisticsCacheValue => {
        if (this.values.get(rule_key) === entry) {
          entry.subsetParents = value.statistics.subset_parents_by_entry_id;
        }
        return value;
      })
      .catch((error: unknown) => {
        if (this.values.get(rule_key) === entry && entry.statistics === promise) {
          entry.statistics = null;
        }
        throw error;
      });
    entry.statistics = promise;
    return promise;
  }

  /** 有界重算整次统计，保证结果只来自同一个 items/quality 修订。 */
  private async compute_statistics(
    rule_key: QualityRuleKind,
    entry: QualityRuleStatisticsCacheEntry,
  ): Promise<QualityRuleStatisticsCacheValue> {
    for (let attempt = 1; attempt <= QUALITY_STATISTICS_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await this.compute_statistics_attempt(rule_key, entry);
      } catch (error) {
        if (!(error instanceof QualityStatisticsSourceDrift)) throw error;
        if (attempt === QUALITY_STATISTICS_MAX_ATTEMPTS) {
          throw new AppErrors.AppError("runtime.cancelled", {
            diagnostic_context: {
              reason: "quality_statistics_source_changed",
              rule_key,
              attempts: attempt,
            },
          });
        }
      }
    }
    throw new AppErrors.AppError("runtime.internal_invariant");
  }

  /** 规则准备一次，文本组按窗口准备，逐窗口累计 hits 与 example 候选。 */
  private async compute_statistics_attempt(
    rule_key: QualityRuleKind,
    entry: QualityRuleStatisticsCacheEntry,
  ): Promise<QualityRuleStatisticsCacheValue> {
    const identity = this.capture_source_identity();
    const prepared = prepare_quality_statistics_rules({
      rule_key,
      entries: this.cache_reader.quality.readBlock()[rule_key].entries,
    });
    const include_subset_parents = entry.subsetParents === null;
    const hits_by_entry_id = new Map<string, number>();
    const example_candidates_by_entry_id = new Map<string, QualityStatisticsExampleCandidate[]>();
    for (const entry_id of prepared.entry_ids) {
      hits_by_entry_id.set(entry_id, 0);
      example_candidates_by_entry_id.set(entry_id, []);
    }
    let subset_parents = entry.subsetParents;
    let after_item_id = 0;
    let item_index_offset = 0;
    let window_count = 0;

    while (true) {
      this.assert_source_identity(identity);
      const window = await this.cache_reader.readItemWindow(
        after_item_id,
        QUALITY_STATISTICS_WINDOW_BUDGET,
      );
      this.assert_source_identity(identity);

      if (window.items.length === 0) {
        // 零条目工程仍需在缓存缺父项时执行一次纯规则任务。
        if (window_count === 0 && include_subset_parents) {
          const result = await this.run_worker(prepared, [], 0, true);
          this.assert_source_identity(identity);
          subset_parents = this.read_subset_parents(result);
        }
        break;
      }

      const result = await this.run_worker(
        prepared,
        prepare_quality_statistics_text_groups({ rule_key, items: window.items }),
        item_index_offset,
        include_subset_parents && window_count === 0,
      );
      this.assert_source_identity(identity);
      this.accumulate_worker_result(
        result,
        prepared,
        hits_by_entry_id,
        example_candidates_by_entry_id,
      );
      if (window_count === 0 && include_subset_parents) {
        subset_parents = this.read_subset_parents(result);
      }
      item_index_offset += window.items.length;
      after_item_id = window.next_item_id;
      window_count += 1;
    }

    if (subset_parents === null) {
      throw new Error("Quality rule statistics is missing subset parent results.");
    }
    this.assert_source_identity(identity);
    return {
      projectPath: identity.projectPath,
      sectionRevisions: identity.sectionRevisions,
      statistics: {
        entry_ids: prepared.entry_ids,
        hits_by_entry_id: Object.fromEntries(hits_by_entry_id),
        examples_by_entry_id: Object.fromEntries(
          prepared.entry_ids.map((entry_id) => [
            entry_id,
            order_quality_statistics_example_candidates(
              example_candidates_by_entry_id.get(entry_id) ?? [],
            ).map((candidate) => candidate.text),
          ]),
        ),
        subset_parents_by_entry_id: subset_parents,
      },
    };
  }

  /** 每批只提交当前窗口的规则与文本组，worker 仍保持无状态。 */
  private run_worker(
    prepared: QualityStatisticsPreparedRules,
    text_groups: QualityStatisticsTextGroup[],
    item_index_offset: number,
    include_subset_parents: boolean,
  ): Promise<QualityRuleStatisticsWorkerTaskResult> {
    return this.worker_client.run(
      {
        type: "quality_rule_statistics",
        input: {
          ...prepared,
          text_groups,
          item_index_offset,
          include_subset_parents,
        },
      },
      new AbortController().signal,
    );
  }

  /** 窗口互不重叠，因此 hits 可直接相加；example 按全局索引走同一二槽选择。 */
  private accumulate_worker_result(
    result: QualityRuleStatisticsWorkerTaskResult,
    prepared: QualityStatisticsPreparedRules,
    hits_by_entry_id: Map<string, number>,
    example_candidates_by_entry_id: Map<string, QualityStatisticsExampleCandidate[]>,
  ): void {
    for (const entry_id of prepared.entry_ids) {
      hits_by_entry_id.set(
        entry_id,
        (hits_by_entry_id.get(entry_id) ?? 0) + (result.hits_by_entry_id[entry_id] ?? 0),
      );
      const examples = result.examples_by_entry_id[entry_id] ?? [];
      const item_indexes = result.example_item_indexes_by_entry_id[entry_id] ?? [];
      if (examples.length !== item_indexes.length) {
        throw new AppErrors.AppError("runtime.internal_invariant", {
          diagnostic_context: {
            reason: "quality_statistics_example_index_mismatch",
            entry_id,
          },
        });
      }
      const candidates = example_candidates_by_entry_id.get(entry_id);
      if (candidates === undefined) continue;
      merge_quality_statistics_example_candidates(
        candidates,
        entry_id,
        item_indexes.map((item_index, index) => ({ item_index, text: examples[index]! })),
      );
    }
  }

  /** 首批请求父项，后续窗口不再重复计算纯规则关系。 */
  private read_subset_parents(
    result: QualityRuleStatisticsWorkerTaskResult,
  ): Record<string, string[]> {
    const subset_parents = result.subset_parents_by_entry_id ?? null;
    if (subset_parents === null) {
      throw new Error("Quality rule statistics is missing subset parent results.");
    }
    return subset_parents;
  }

  /** 统一捕获任务起点，后续窗口与 worker 结果只比较影响统计的修订。 */
  private capture_source_identity(): QualityStatisticsSourceIdentity {
    const section_revisions = this.cache_reader.readSectionRevisions();
    return {
      projectPath: this.cache_reader.snapshot().projectPath,
      sectionRevisions: section_revisions,
      itemRevision: Number(section_revisions.items ?? 0),
      qualityRevision: Number(section_revisions.quality ?? 0),
    };
  }

  /** 任一窗口或 worker 结果跨修订时丢弃整次尝试。 */
  private assert_source_identity(expected: QualityStatisticsSourceIdentity): void {
    const current = this.capture_source_identity();
    if (
      current.projectPath !== expected.projectPath ||
      current.itemRevision !== expected.itemRevision ||
      current.qualityRevision !== expected.qualityRevision
    ) {
      throw new QualityStatisticsSourceDrift();
    }
  }

  /** 读取或建立单个规则域的统计与父项槽位。 */
  private read_entry(rule_key: QualityRuleKind): QualityRuleStatisticsCacheEntry {
    const entry = this.values.get(rule_key) ?? { subsetParents: null, statistics: null };
    this.values.set(rule_key, entry);
    return entry;
  }
}
