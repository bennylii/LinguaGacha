import type { PDFSummary } from "../../shared/pdf";
import type { ProjectFileRecord } from "../project/project-file-records";
import type { ProjectItemPublicRecord } from "../../domain/item";
import type { QualityRuleBlock } from "../../shared/quality/quality-rule-state";
import type { ProjectPrompts } from "../../domain/prompt";
import type { ProjectLanguageSettings } from "../../domain/project-settings";
import type { ProjectDataSectionRevisions } from "../../shared/project-event";
import type {
  ProofreadingItemText,
  ProofreadingItemTextLiteralPrefilter,
  ProofreadingPrefilteredItemTexts,
} from "../../shared/proofreading/proofreading-types";

/**
 * CacheFreshness 表示 session 热读缓存是否可直接服务查询。
 */
export type CacheFreshness = "empty" | "fresh" | "recoverable_error";

/**
 * CacheSnapshot 是跨缓存模块共享的最小项目身份与 revision 快照。
 */
export type CacheSnapshot = {
  projectPath: string;
  epoch: number;
  freshness: CacheFreshness;
  sectionRevisions: ProjectDataSectionRevisions;
  itemCount: number;
};

/** 同时限制批次数量与保守估算的 UTF-16 输入字节；超长单条独立返回。 */
export type ItemBatchBudget = Readonly<{ max_items: number; max_bytes: number }>;

/** 批次投影只同步借读当前完整记录；返回的小结果在交给消费方前仍会隔离复制。 */
export type ItemBatchProjection<T> = (item: Readonly<ProjectItemPublicRecord>) => T;

/**
 * 同步正文读取器只暴露校对需要的窄字段，完整条目从数据库窗口读取；
 * 由 `database` 层实现，写入口负责失效，缓存组合根负责关闭。
 */
export interface ProjectItemTextReaderPort {
  readItemText(itemId: number): ProofreadingItemText | null;
  /** 稀疏 id 一次读取，避免 warning 页逐条打开全库区间。 */
  readItemTexts(itemIds: readonly number[]): ReadonlyMap<number, ProofreadingItemText>;
  /** 字面量搜索预过滤读取，跳过确定不命中的原始 JSON 行。 */
  readItemTextsForLiteralSearch?(
    itemIds: readonly number[],
    prefilter: ProofreadingItemTextLiteralPrefilter,
  ): ProofreadingPrefilteredItemTexts;
  invalidate(): void;
  close(): void;
}

/**
 * CacheReadPort 限定视图缓存只能读取项目快照，不能写入底层缓存。
 */
export interface CacheReadPort {
  readonly items: {
    readItem(itemId: number): Promise<ProjectItemPublicRecord | null>;
    readBatches<T>(
      budget: ItemBatchBudget,
      project: ItemBatchProjection<T>,
    ): AsyncIterableIterator<T[]>;
  };
  readonly files: {
    readFileEntries(): ProjectFileRecord[];
  };
  readonly pdf: {
    readBlock(): Record<string, PDFSummary>;
  };
  readonly quality: {
    readBlock(): QualityRuleBlock;
  };
  readonly prompts: {
    readBlock(): ProjectPrompts;
  };
  readonly languages: {
    readBlock(): ProjectLanguageSettings;
  };

  readSectionRevisions(): ProjectDataSectionRevisions;
  snapshot(): CacheSnapshot;
}
