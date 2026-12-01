import type { DatabaseSync, StatementSync } from "node:sqlite";

import { AppError } from "../../shared/error";
import { read_item_name_text } from "../../shared/item-name";
import type { GlossaryApplication } from "../../shared/quality/glossary";
import type { PDFPageRecord } from "../../shared/pdf";
import {
  compare_proofreading_status_order,
  compare_proofreading_text,
  type ProofreadingSortState,
} from "../../shared/proofreading/list";
import {
  build_proofreading_page_row_id,
  build_proofreading_warning_summary_from_counts,
  clone_proofreading_filter_options,
  is_proofreading_page_row_id,
  proofreading_page_status,
  PROOFREADING_NO_WARNING_CODE,
  PROOFREADING_OUTCOME_GROUPS,
  PROOFREADING_STATUS_ORDER,
  resolve_proofreading_outcomes,
  resolve_proofreading_status_sort_rank,
  type ProofreadingEvaluatedRecord,
  type ProofreadingFilterOptions,
  type ProofreadingFilterPanelState,
  type ProofreadingItemText,
  type ProofreadingItemTextLiteralPrefilter,
  type ProofreadingSearchScope,
  type ProofreadingTextIdentity,
  type ProofreadingTextSource,
  type ProofreadingWarning,
} from "../../shared/proofreading/proofreading-types";
import { is_nfkc_safe_text, normalize_literal_text } from "../../shared/text/literal-matcher";
import {
  create_text_keywords_matcher,
  type TextKeywordsMatcher,
} from "../../shared/text/text-pattern";
import {
  build_default_proofreading_filters,
  create_proofreading_filter_context,
  finalize_proofreading_filter_panel,
  normalize_proofreading_filter_options,
  normalize_proofreading_window_bounds,
  type ProofreadingFilterContext,
} from "../../shared/proofreading/proofreading-query-semantics";

/**
 * Q4a 测试自有 schema v2 版本。它是可删除重建的派生缓存，不是项目事实源；
 * 该版本只用于小样本机制验证，尚未接入生产 reader。
 */
export const PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION = 2;

// 只缓存面板聚合，不缓存行集合；计入键、字符串与对象开销的保守估算。
const PANEL_CACHE_BUDGET = Object.freeze({ entries: 16, bytes: 2 * 1024 * 1024 });
const WARNING_CONTINUATION_KEY_MAX_CHARS = 32 * 1024;
type PanelTerm = ProofreadingFilterPanelState["glossary_term_entries"][number];
type PanelFacet =
  | { kind: "outcomes"; counts: Record<string, number> }
  | { kind: "glossary"; terms: PanelTerm[]; without_miss: number };

// 只允许在这些自有表全部存在时把既有库视为完整 v2；缺表说明 schema 已被破坏。
const QUERY_SCHEMA_TABLES = [
  "query_generation",
  "query_file",
  "query_status",
  "query_outcome",
  "query_warning_code",
  "query_glossary_entry",
  "query_row",
  "query_row_outcome",
  "query_warning",
  "query_glossary",
  "query_view",
  "query_view_member",
  "query_view_state",
] as const;

type QuerySchemaTable = (typeof QUERY_SCHEMA_TABLES)[number];

// 既有 v2 库不执行建表，只按列集合校验；空库建表后再用同一份清单自检。
const QUERY_SCHEMA_COLUMNS: Readonly<Record<QuerySchemaTable, readonly string[]>> = {
  query_generation: [
    "generation_key",
    "generation_id",
    "row_count",
    "item_count",
    "page_count",
    "complete",
    "default_filters_json",
  ],
  query_file: [
    "generation_key",
    "file_key",
    "file_path",
    "internal_file_path",
    "file_order",
    "path_rank",
    "file_type",
  ],
  query_status: ["generation_key", "status_key", "sort_rank", "status"],
  query_outcome: ["generation_key", "outcome_key", "code"],
  query_warning_code: ["generation_key", "code_key", "code"],
  query_glossary_entry: ["generation_key", "entry_key", "entry_id"],
  query_row: [
    "generation_key",
    "row_key",
    "kind_rank",
    "file_key",
    "position",
    "status_key",
    "source_blank",
    "file_order",
    "path_rank",
    "has_glossary_miss",
    "has_glossary_warning",
    "outcome_mask",
  ],
  query_row_outcome: ["generation_key", "row_key", "outcome_key"],
  query_warning: ["generation_key", "row_key", "ordinal", "code_key", "payload_json"],
  query_glossary: [
    "generation_key",
    "row_key",
    "ordinal",
    "entry_key",
    "has_miss",
    "src",
    "dst",
    "payload_json",
  ],
  query_view: ["view_key", "view_id", "generation_key", "row_count", "query_json", "status"],
  query_view_member: ["view_key", "ordinal", "row_key"],
  query_view_state: ["singleton", "active_view_key", "candidate_view_key", "next_view_sequence"],
};

const QUERY_SCHEMA_INDEXES = [
  "query_file_pair",
  "query_row_natural",
  "query_row_path_sort",
  "query_row_status_sort",
  "query_row_file",
  "query_row_outcome_code",
  "query_warning_code_key",
  "query_warning_row",
  "query_glossary_entry_key",
  "query_glossary_entry_miss",
  "query_glossary_row",
  "query_glossary_row_miss",
  "query_view_id",
  "query_view_member_row",
] as const;

const SQL = Object.freeze({
  // 派生临时查询缓存不跨进程复用；关闭 fsync 避免自动 checkpoint 阻塞主线程，同时保持 WAL 与临时文件上限。
  pragma: `PRAGMA journal_mode=WAL;
PRAGMA synchronous=OFF;
PRAGMA foreign_keys=ON;
PRAGMA temp_store=FILE;`,
  create_schema: `CREATE TABLE IF NOT EXISTS query_generation (
    generation_key INTEGER PRIMARY KEY,
    generation_id TEXT NOT NULL UNIQUE,
    row_count INTEGER NOT NULL,
    item_count INTEGER NOT NULL,
    page_count INTEGER NOT NULL,
    complete INTEGER NOT NULL,
    default_filters_json TEXT
  );
  CREATE TABLE IF NOT EXISTS query_file (
    generation_key INTEGER NOT NULL,
    file_key INTEGER NOT NULL,
    file_path TEXT NOT NULL,
    internal_file_path TEXT,
    file_order INTEGER NOT NULL,
    path_rank INTEGER NOT NULL,
    file_type TEXT NOT NULL,
    PRIMARY KEY (generation_key, file_key)
  );
  CREATE TABLE IF NOT EXISTS query_status (
    generation_key INTEGER NOT NULL,
    status_key INTEGER NOT NULL,
    sort_rank INTEGER NOT NULL,
    status TEXT NOT NULL,
    PRIMARY KEY (generation_key, status_key)
  );
  CREATE TABLE IF NOT EXISTS query_outcome (
    generation_key INTEGER NOT NULL,
    outcome_key INTEGER NOT NULL,
    code TEXT NOT NULL,
    PRIMARY KEY (generation_key, outcome_key)
  );
  CREATE TABLE IF NOT EXISTS query_warning_code (
    generation_key INTEGER NOT NULL,
    code_key INTEGER NOT NULL,
    code TEXT NOT NULL,
    PRIMARY KEY (generation_key, code_key)
  );
  CREATE TABLE IF NOT EXISTS query_glossary_entry (
    generation_key INTEGER NOT NULL,
    entry_key INTEGER NOT NULL,
    entry_id TEXT NOT NULL,
    PRIMARY KEY (generation_key, entry_key)
  );
  CREATE TABLE IF NOT EXISTS query_row (
    generation_key INTEGER NOT NULL,
    row_key INTEGER NOT NULL,
    kind_rank INTEGER NOT NULL,
    file_key INTEGER NOT NULL,
    position INTEGER NOT NULL,
    status_key INTEGER NOT NULL,
    source_blank INTEGER NOT NULL,
    file_order INTEGER NOT NULL,
    path_rank INTEGER NOT NULL,
    has_glossary_miss INTEGER NOT NULL,
    has_glossary_warning INTEGER NOT NULL,
    outcome_mask INTEGER NOT NULL,
    PRIMARY KEY (generation_key, row_key)
  );
  CREATE TABLE IF NOT EXISTS query_row_outcome (
    generation_key INTEGER NOT NULL,
    row_key INTEGER NOT NULL,
    outcome_key INTEGER NOT NULL,
    PRIMARY KEY (generation_key, row_key, outcome_key)
  );
  CREATE TABLE IF NOT EXISTS query_warning (
    generation_key INTEGER NOT NULL,
    row_key INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    code_key INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (generation_key, row_key, ordinal)
  );
  CREATE TABLE IF NOT EXISTS query_glossary (
    generation_key INTEGER NOT NULL,
    row_key INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    entry_key INTEGER NOT NULL,
    has_miss INTEGER NOT NULL,
    src TEXT NOT NULL,
    dst TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (generation_key, row_key, ordinal)
  );
  CREATE TABLE IF NOT EXISTS query_view (
    view_key INTEGER PRIMARY KEY,
    view_id TEXT NOT NULL,
    generation_key INTEGER NOT NULL,
    row_count INTEGER NOT NULL,
    query_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('candidate', 'active', 'retired', 'discarded'))
  );
  CREATE TABLE IF NOT EXISTS query_view_member (
    view_key INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    row_key INTEGER NOT NULL,
    PRIMARY KEY (view_key, ordinal)
  );
  CREATE TABLE IF NOT EXISTS query_view_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    active_view_key INTEGER,
    candidate_view_key INTEGER,
    next_view_sequence INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS query_file_pair ON query_file(generation_key, file_path, internal_file_path);
  CREATE INDEX IF NOT EXISTS query_row_natural ON query_row(generation_key, file_order, position, kind_rank, row_key, outcome_mask, file_key, has_glossary_miss);
  CREATE INDEX IF NOT EXISTS query_row_path_sort ON query_row(generation_key, path_rank, file_order, position, kind_rank, row_key);
  CREATE INDEX IF NOT EXISTS query_row_status_sort ON query_row(generation_key, status_key, file_order, position, kind_rank, row_key);
  CREATE INDEX IF NOT EXISTS query_row_file ON query_row(generation_key, file_key, position, kind_rank, row_key, outcome_mask, has_glossary_miss);
  CREATE INDEX IF NOT EXISTS query_row_outcome_code ON query_row_outcome(generation_key, outcome_key, row_key);
  CREATE INDEX IF NOT EXISTS query_warning_code_key ON query_warning(generation_key, code_key, row_key);
  CREATE INDEX IF NOT EXISTS query_warning_row ON query_warning(generation_key, row_key);
  CREATE INDEX IF NOT EXISTS query_glossary_entry_key ON query_glossary(generation_key, entry_key, row_key);
  CREATE INDEX IF NOT EXISTS query_glossary_entry_miss ON query_glossary(generation_key, entry_key, row_key) WHERE has_miss = 1;
  CREATE INDEX IF NOT EXISTS query_glossary_row ON query_glossary(generation_key, row_key);
  CREATE INDEX IF NOT EXISTS query_glossary_row_miss ON query_glossary(generation_key, row_key, entry_key, src, dst) WHERE has_miss = 1;
  CREATE UNIQUE INDEX IF NOT EXISTS query_view_id ON query_view(view_id);
  CREATE UNIQUE INDEX IF NOT EXISTS query_view_member_row ON query_view_member(view_key, row_key);
  INSERT OR IGNORE INTO query_view_state
    (singleton, active_view_key, candidate_view_key, next_view_sequence)
    VALUES (1, NULL, NULL, 0);`,
  insert_generation: `INSERT INTO query_generation
    (generation_id, row_count, item_count, page_count, complete, default_filters_json)
    VALUES (?, 0, 0, 0, 0, NULL)`,
  insert_file: `INSERT INTO query_file
    (generation_key, file_key, file_path, internal_file_path, file_order, path_rank, file_type)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
  insert_status: `INSERT OR IGNORE INTO query_status (generation_key, status_key, sort_rank, status) VALUES (?, ?, ?, ?)`,
  update_status_sort_rank: `UPDATE query_status SET sort_rank = ? WHERE generation_key = ? AND status_key = ?`,
  insert_outcome: `INSERT OR IGNORE INTO query_outcome (generation_key, outcome_key, code) VALUES (?, ?, ?)`,
  insert_warning_code: `INSERT OR IGNORE INTO query_warning_code (generation_key, code_key, code) VALUES (?, ?, ?)`,
  insert_glossary_entry: `INSERT OR IGNORE INTO query_glossary_entry (generation_key, entry_key, entry_id) VALUES (?, ?, ?)`,
  insert_row: `INSERT INTO query_row
    (generation_key, row_key, kind_rank, file_key, position, status_key, source_blank,
     file_order, path_rank, has_glossary_miss, has_glossary_warning, outcome_mask)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  insert_row_outcome: `INSERT INTO query_row_outcome (generation_key, row_key, outcome_key) VALUES (?, ?, ?)`,
  insert_warning: `INSERT INTO query_warning
    (generation_key, row_key, ordinal, code_key, payload_json) VALUES (?, ?, ?, ?, ?)`,
  insert_glossary: `INSERT INTO query_glossary
    (generation_key, row_key, ordinal, entry_key, has_miss, src, dst, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  complete_generation: `UPDATE query_generation SET row_count = ?, item_count = ?, page_count = ?,
    complete = 1, default_filters_json = ? WHERE generation_key = ?`,
  update_generation_counts: `UPDATE query_generation SET row_count = ?, item_count = ?, page_count = ?,
    default_filters_json = ? WHERE generation_key = ?`,
  insert_view: `INSERT INTO query_view
    (view_id, generation_key, row_count, query_json, status)
    VALUES (?, ?, 0, ?, 'candidate')`,
  insert_view_member: `INSERT INTO query_view_member (view_key, ordinal, row_key) VALUES (?, ?, ?)`,
  read_view_member_last_natural_key: `SELECT rp.file_order AS file_order, rp.position AS position,
    rp.kind_rank AS kind_rank, rp.row_key AS row_key
    FROM query_view_member vm
    JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = vm.row_key
    WHERE vm.view_key = ? AND vm.ordinal = ?`,
  update_candidate_row_count: `UPDATE query_view SET row_count = ?
    WHERE view_key = ? AND status = 'candidate'`,
  activate_view: `UPDATE query_view SET status = 'active', row_count = ?
    WHERE view_key = ? AND status = 'candidate'`,
  retire_view: `UPDATE query_view SET status = 'retired'
    WHERE view_key = ? AND status = 'active'`,
  discard_view: `UPDATE query_view SET status = 'discarded'
    WHERE view_key = ? AND status = 'candidate'`,
  set_view_candidate: `UPDATE query_view_state SET candidate_view_key = ?
    WHERE singleton = 1`,
  clear_view_candidate: `UPDATE query_view_state SET candidate_view_key = NULL
    WHERE singleton = 1 AND candidate_view_key = ?`,
  publish_view: `UPDATE query_view_state SET active_view_key = ?, candidate_view_key = NULL
    WHERE singleton = 1 AND candidate_view_key = ?`,
  retire_active_view: `UPDATE query_view_state SET active_view_key = NULL
    WHERE singleton = 1 AND active_view_key = ?`,
  clear_stale_view_candidate: `UPDATE query_view_state SET candidate_view_key = NULL
    WHERE singleton = 1 AND candidate_view_key = ?`,
  delete_view_members: `DELETE FROM query_view_member WHERE view_key = ?`,
  delete_view_member_batch: `DELETE FROM query_view_member
    WHERE view_key = ? AND ordinal IN (
      SELECT ordinal FROM query_view_member WHERE view_key = ? ORDER BY ordinal LIMIT ?
    )`,
  delete_view: `DELETE FROM query_view WHERE view_key = ?`,
  update_item_row: `UPDATE query_row SET kind_rank = 0, file_key = ?, position = ?,
    status_key = ?, source_blank = ?, file_order = ?, path_rank = ?,
    has_glossary_miss = ?, has_glossary_warning = ?, outcome_mask = ?
    WHERE generation_key = ? AND row_key = ? AND kind_rank = 0`,
  update_page_row: `UPDATE query_row SET status_key = ?, outcome_mask = ?
    WHERE generation_key = ? AND row_key = ? AND kind_rank = 1`,
  delete_row_outcomes: `DELETE FROM query_row_outcome WHERE generation_key = ? AND row_key = ?`,
  delete_row_warnings: `DELETE FROM query_warning WHERE generation_key = ? AND row_key = ?`,
  delete_row_glossary: `DELETE FROM query_glossary WHERE generation_key = ? AND row_key = ?`,
  delete_row: `DELETE FROM query_row WHERE generation_key = ? AND row_key = ?`,
  create_deleted_rows_temp: `CREATE TEMP TABLE IF NOT EXISTS query_deleted_rows (
      row_key INTEGER PRIMARY KEY
    )`,
  clear_deleted_rows_temp: `DELETE FROM temp.query_deleted_rows`,
  insert_deleted_rows_temp: `INSERT INTO temp.query_deleted_rows (row_key)
    SELECT rp.row_key FROM query_row rp
    JOIN query_file f ON f.generation_key = rp.generation_key AND f.file_key = rp.file_key
    WHERE rp.generation_key = ? AND rp.kind_rank = 1`,
  delete_view_members_for_rows: `DELETE FROM query_view_member
    WHERE view_key = ? AND row_key IN (SELECT row_key FROM temp.query_deleted_rows)`,
  delete_outcomes_for_rows: `DELETE FROM query_row_outcome
    WHERE generation_key = ? AND row_key IN (SELECT row_key FROM temp.query_deleted_rows)`,
  delete_warnings_for_rows: `DELETE FROM query_warning
    WHERE generation_key = ? AND row_key IN (SELECT row_key FROM temp.query_deleted_rows)`,
  delete_glossary_for_rows: `DELETE FROM query_glossary
    WHERE generation_key = ? AND row_key IN (SELECT row_key FROM temp.query_deleted_rows)`,
  delete_rows_for_rows: `DELETE FROM query_row
    WHERE generation_key = ? AND row_key IN (SELECT row_key FROM temp.query_deleted_rows)`,
  create_renumber_temp: `CREATE TEMP TABLE IF NOT EXISTS query_view_member_renumber (
      ordinal INTEGER PRIMARY KEY,
      row_key INTEGER NOT NULL
    )`,
  clear_renumber_temp: `DELETE FROM temp.query_view_member_renumber`,
  insert_renumber_temp: `INSERT INTO temp.query_view_member_renumber (ordinal, row_key)
    SELECT ROW_NUMBER() OVER (ORDER BY ordinal) - 1, row_key
    FROM query_view_member WHERE view_key = ?`,
  delete_all_view_members: `DELETE FROM query_view_member WHERE view_key = ?`,
  insert_renumbered_members: `INSERT INTO query_view_member (view_key, ordinal, row_key)
    SELECT ?, ordinal, row_key FROM temp.query_view_member_renumber ORDER BY ordinal`,
});

export type ProofreadingQueryAdapterFile = Readonly<{
  file_path: string;
  kind: "item" | "page";
}>;

export type ProofreadingQueryAdapterCommitSummary = Readonly<{
  row_count: number;
  item_count: number;
  page_count: number;
}>;

export type ProofreadingQueryAdapterSearchQuery = Readonly<{
  keywords: readonly string[];
  scope: ProofreadingSearchScope;
  is_regex: boolean;
  case_sensitive?: boolean;
}>;

/** 页面正文不在 schema v2 行投影内，搜索时由调用方提供的窄源端口读取。 */
export type ProofreadingQueryAdapterPageTextSource = Readonly<{
  // 仅返回已翻译页面正文；无翻译或非 translate 页面返回 null。
  readPageText(file_path: string, page: number): string | null;
}>;

/**
 * Q4c 外部归并的机制候选上限，尚未冻结为生产预算。
 * 字符数按 JS 字符串长度计账，仅用于限制本次排序工作区，不是 SQLite 文件字节数。
 */
export type ProofreadingQueryAdapterTextSortLimits = Readonly<{
  chunk_rows?: number;
  merge_fan_in?: number;
  scan_budget_rows?: number;
  max_workspace_rows?: number;
  max_workspace_chars?: number;
}>;

export type ProofreadingQueryAdapterListQuery = Readonly<{
  filters: Partial<ProofreadingFilterOptions>;
  sort_state: ProofreadingSortState | null;
  search?: ProofreadingQueryAdapterSearchQuery;
}>;

export type ProofreadingQueryAdapterWarningQuery = Readonly<{
  warning_types: readonly string[];
  statuses?: readonly string[];
  file_paths?: readonly string[];
  search?: ProofreadingQueryAdapterSearchQuery;
  offset: number;
  limit: number;
}>;

export type ProofreadingQueryAdapterFileCount = Readonly<{
  file_path: string;
  internal_file_path: string | null;
  kind_rank: number;
  file_type: string;
  count: number;
}>;

/** 上下文投影只携带定位和行号；正文与评估证据由调用方按最终成员读取。 */
export type ProofreadingQueryAdapterContextRecord = Readonly<{
  item_id: number;
  row_number: number;
}>;

export type ProofreadingQueryAdapterPageSyncSummary = Readonly<{
  inserted_pages: number;
  updated_pages: number;
  deleted_pages: number;
  pruned_view_members: number;
  view_id: string | null;
}>;

export type ProofreadingQueryAdapterGeneration = Readonly<{
  generation_key: number;
  generation_id: string;
}>;

export type ProofreadingQueryAdapterViewQuery = Readonly<{
  filters: Partial<ProofreadingFilterOptions>;
  sort_state: ProofreadingSortState | null;
  search?: ProofreadingQueryAdapterSearchQuery;
  abort_signal?: AbortSignal;
  window_start?: number;
  window_count?: number;
  window_anchor?: Readonly<{ row_id: string; offset: number }>;
}>;

export type ProofreadingQueryAdapterViewWindow = Readonly<{
  view_id: string;
  row_count: number;
  window_start: number;
  row_ids: string[];
  /** 仅非法正则时返回诊断；合法查询不带此字段。 */
  invalid_regex_message?: string;
}>;

export type ProofreadingQueryAdapterViewCandidate = Readonly<{
  view_id: string;
  /**
   * 本次候选的输入批次上限：预取成员一次写完；无搜索、无排序的自然序用 16,384；
   * 搜索、显式排序和其他游标保持 1,024，避免同步扫描整代正文。
   */
  batch_size: number;
  /** 返回本次推进的扫描/归并行数；调用方在大于 0 时继续，0 表示构建完成。 */
  append_batch: (batch_size?: number) => number;
  is_complete: () => boolean;
  publish: () => ProofreadingQueryAdapterViewWindow;
  cancel: () => boolean;
}>;

export type ProofreadingQueryAdapterPageIdentity = Readonly<{
  file_path: string;
  page: number;
}>;

export type ProofreadingQueryAdapterDeletedPages = Readonly<{
  deleted_pages: number;
  pruned_view_members: number;
  view_id: string | null;
}>;

export type ProofreadingQueryAdapterCollectedView = Readonly<{
  deleted_members: number;
  view_removed: boolean;
}>;

type SqlValue = string | number | null;

type QueryWhere = Readonly<{
  sql: string;
  params: SqlValue[];
  empty: boolean;
}>;

// 条目行在 kind_rank 上排在页面之前，与公开行身份的文本比较次序一致。
const ITEM_KIND_RANK = 0;
const PAGE_KIND_RANK = 1;

// 已知状态沿用固定词表秩；运行时扩展状态从该位置起分配整数身份键。
const KNOWN_STATUS_COUNT = PROOFREADING_STATUS_ORDER.length;
const PROCESSED_STATUS_KEY = resolve_proofreading_status_sort_rank("PROCESSED");
// 13 个内置结果码固定编码到低 13 位，用于覆盖索引位掩码过滤；运行时扩展结果码自动回退到 EXISTS。
const KNOWN_OUTCOME_BIT_BY_CODE: ReadonlyMap<string, number> = new Map(
  PROOFREADING_OUTCOME_GROUPS.flatMap((group) => group.outcome_codes).map(
    (code, index) => [code, 1 << index] as const,
  ),
);
// 内置非 PROCESSED 状态与 outcome 一一对应，且与内置 warning / NO_WARNING 词表互斥，
// 单选时可直接通过覆盖索引 `query_row_status_sort` 定位而无需扫 `query_row_outcome` 或 `query_row_natural`。
const NON_PROCESSED_STATUS_CODES: ReadonlySet<string> = new Set(
  PROOFREADING_STATUS_ORDER.filter((status) => status !== "PROCESSED"),
);
// 非多警告结果码每行至多命中其一且彼此互斥，用于无文件/无术语筛选时 O(1) 汇总计数。
const SINGLETON_OUTCOME_CODES: ReadonlySet<string> = new Set([
  PROOFREADING_NO_WARNING_CODE,
  ...NON_PROCESSED_STATUS_CODES,
]);
const DEFAULT_VIEW_BATCH_SIZE = 20_000;

// 16,384 行用于纯 SQL（无搜索、无正文排序）批写；文字搜索与正文排序保持 1,024 行输入。
const PLAIN_SQL_VIEW_BATCH_SIZE = 16_384;
const SCANNED_VIEW_BATCH_SIZE = 1_024;

// 选择性预取上限；命中数不超过上限时直接从高选择性索引驱动并支持排序与搜索复用。
const MAX_OUTCOME_PREFETCH_ROWS = 32_768;
// 警告连续翻页缓存上限；导出全量警告时一次按自然序取完 row_key，后续页 O(1) 切片。
const MAX_WARNING_CONTINUATION_ROWS = 65_536;

function compute_outcome_mask(outcomes: readonly string[]): number {
  let mask = 0;
  for (const code of outcomes) {
    const bit = KNOWN_OUTCOME_BIT_BY_CODE.get(code);
    if (bit !== undefined) mask |= bit;
  }
  return mask;
}

// Q4c 外部归并的机制候选值：小样本验证分块、扇入、扫描预算与工作区上限，尚非冻结预算。
const DEFAULT_TEXT_SORT_LIMITS: NormalizedTextSortLimits = Object.freeze({
  chunk_rows: 256,
  merge_fan_in: 8,
  scan_budget_rows: 1_024,
  max_workspace_rows: 250_000,
  max_workspace_chars: 64 * 1024 * 1024,
});

const TEXT_SORT_TABLE_PREFIX = "query_text_sort_run_";

type NaturalSortKey = Readonly<{
  file_order: number;
  position: number;
  kind_rank: number;
  row_key: number;
}>;

type PositionSortKey = Readonly<{
  position: number;
  kind_rank: number;
  row_key: number;
}>;

type ViewBatchRow = NaturalSortKey &
  Readonly<{
    path_rank: number;
    file_key: number;
  }>;

type PrefetchedViewRow = ViewBatchRow &
  Readonly<{
    status_key: number;
  }>;

type FileGroupTarget = Readonly<{
  file_path: string;
  file_order: number;
  path_rank: number;
  file_keys: readonly number[];
  all_keys_selected: boolean;
}>;

type NaturalViewBuildCursor = Readonly<{ kind: "natural"; last: NaturalSortKey | null }>;

type FileGroupsViewBuildCursor = Readonly<{
  kind: "file_groups";
  groups: readonly FileGroupTarget[];
  group_index: number;
  last: PositionSortKey | null;
}>;

type StatusViewBuildCursor = Readonly<{
  kind: "status";
  status_keys: readonly number[];
  group_index: number;
  last: NaturalSortKey | null;
  omit_where?: boolean;
}>;

type ViewBuildCursor = NaturalViewBuildCursor | FileGroupsViewBuildCursor | StatusViewBuildCursor;

type WarningContinuationState =
  | Readonly<{
      kind: "cached_keys";
      key: string;
      next_offset: number;
      total: number;
      row_keys: readonly number[];
    }>
  | Readonly<{
      kind: "cursor";
      key: string;
      next_offset: number;
      total: number;
      last: NaturalSortKey;
    }>;

type SearchBuildState = {
  matcher: TextKeywordsMatcher;
  scope: ProofreadingSearchScope;
  active: boolean;
  literal_prefilter: ProofreadingItemTextLiteralPrefilter | null;
};

type TextSortColumn = "src" | "dst";

type TextSortRow = Readonly<{
  row_key: number;
  file_order: number;
  position: number;
  kind_rank: number;
  sort_text: string;
}>;

type TextSortRunCursor = {
  run_id: number;
  next_ordinal: number;
  current: TextSortRow | null;
};

type TextSortBuildState = {
  column: TextSortColumn;
  descending: boolean;
  table_name: string;
  phase: "scan" | "merge" | "done";
  buffer: TextSortRow[];
  next_run_id: number;
  run_ids: number[];
  run_rows: Map<number, number>;
  run_chars: Map<number, number>;
  workspace_rows: number;
  workspace_chars: number;
  merge_cursors: TextSortRunCursor[] | null;
  workspace_active: boolean;
};

type ActiveSelectiveDriverPlan = {
  kind: "glossary" | "outcome";
  from_join_sql: string;
  from_join_params: SqlValue[];
  where_sql: string;
  where_params: SqlValue[];
};

type SelectiveDriverPlan = { kind: "empty" } | ActiveSelectiveDriverPlan;

type ViewBuildState = {
  view_id: string;
  view_key: number;
  /** 本次候选自己的输入批次上限；无参推进与同步回收预算都以此为准。 */
  batch_size: number;
  normalized_filters: ProofreadingFilterOptions;
  query: ProofreadingQueryAdapterViewQuery;
  /** 构建开始时的查询身份；相同身份且事实未变时可以直接复用活动视图。 */
  identity: string;
  expected_rows: number | null;
  written: number;
  finished: boolean;
  /** 非空时纯 SQL 选择性视图可直接一次在 SQLite 内定序并写入 `query_view_member`，避免 JS 往返。 */
  selective_sql_plan: ActiveSelectiveDriverPlan | null;
  /** 非空时成员顺序已由预取查询确定，直接按序写入或供搜索/正文排序分批消费，不再扫描 `query_row`。 */
  prefetched_rows: ViewBatchRow[] | null;
  prefetched_offset: number;
  cursor: ViewBuildCursor;
  data_version: number;
  search: SearchBuildState | null;
  text_sort: TextSortBuildState | null;
};

type NormalizedTextSortLimits = Readonly<{
  chunk_rows: number;
  merge_fan_in: number;
  scan_budget_rows: number;
  max_workspace_rows: number;
  max_workspace_chars: number;
}>;

function read_string(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function read_number(value: unknown, fallback: number): number {
  return typeof value === "number" || typeof value === "bigint" ? Number(value) : fallback;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

// SQLite 的变量上限与表达式深度都有限；大批身份集合要么分块，要么作为单个 JSON 参数。
const INLINE_SET_BIND_LIMIT = 900;
const BULK_READ_CHUNK = 512;

function chunk_values<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size));
  }
  return chunks;
}

/** 小集合内联绑定，大集合走 JSON1 表函数，避免超出变量上限或 OR 表达式深度。 */
function build_integer_set_clause(expression: string, keys: readonly number[]): QueryWhere {
  if (keys.length === 0) return { sql: "", params: [], empty: true };
  if (keys.length <= INLINE_SET_BIND_LIMIT) {
    return {
      sql: `${expression} IN (${placeholders(keys.length)})`,
      params: [...keys],
      empty: false,
    };
  }
  return {
    sql: `${expression} IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify(keys)],
    empty: false,
  };
}

function normalize_view_batch_size(value: number | undefined): number {
  if (value === undefined) return DEFAULT_VIEW_BATCH_SIZE;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new AppError("runtime.internal_invariant", {
      diagnostic_context: { reason: "proofreading_query_adapter_view_batch_invalid" },
    });
  }
  return value;
}

/**
 * 查询身份只包含成员集合与顺序的决定因素，窗口起点/计数/锚点在读取时另行计算。
 * 正文身份只在正文参与筛选或排序时纳入；自然序成员由行事实的 `data_version` 约束。
 */
function create_view_query_identity(
  filters: ProofreadingFilterOptions,
  sort_state: ProofreadingSortState | null,
  search: ProofreadingQueryAdapterSearchQuery | undefined,
  text_identity: ProofreadingTextIdentity | null,
): string {
  return JSON.stringify({
    filters,
    sort_state:
      sort_state === null
        ? null
        : { column_id: sort_state.column_id, direction: sort_state.direction },
    search:
      search === undefined
        ? null
        : {
            keywords: search.keywords,
            scope: search.scope,
            is_regex: search.is_regex,
            case_sensitive: search.case_sensitive === true,
          },
    text_identity,
  });
}

function normalize_text_sort_limit(
  value: number | undefined,
  fallback: number,
  minimum: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new AppError("runtime.internal_invariant", {
      diagnostic_context: { reason: "proofreading_query_adapter_text_sort_limit_invalid" },
    });
  }
  return value;
}

function normalize_text_sort_limits(
  limits: ProofreadingQueryAdapterTextSortLimits | undefined,
): NormalizedTextSortLimits {
  return {
    chunk_rows: normalize_text_sort_limit(
      limits?.chunk_rows,
      DEFAULT_TEXT_SORT_LIMITS.chunk_rows,
      1,
    ),
    merge_fan_in: normalize_text_sort_limit(
      limits?.merge_fan_in,
      DEFAULT_TEXT_SORT_LIMITS.merge_fan_in,
      2,
    ),
    scan_budget_rows: normalize_text_sort_limit(
      limits?.scan_budget_rows,
      DEFAULT_TEXT_SORT_LIMITS.scan_budget_rows,
      1,
    ),
    max_workspace_rows: normalize_text_sort_limit(
      limits?.max_workspace_rows,
      DEFAULT_TEXT_SORT_LIMITS.max_workspace_rows,
      1,
    ),
    max_workspace_chars: normalize_text_sort_limit(
      limits?.max_workspace_chars,
      DEFAULT_TEXT_SORT_LIMITS.max_workspace_chars,
      1,
    ),
  };
}

/** 每个候选使用独立 TEMP 表，迟到取消不会误删后续候选的工作区。 */
function build_text_sort_table_name(view_key: number): string {
  return `${TEXT_SORT_TABLE_PREFIX}${view_key}`;
}

function build_text_sort_create_sql(table_name: string): string {
  return `CREATE TEMP TABLE IF NOT EXISTS ${table_name} (
    run_id INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    row_key INTEGER NOT NULL,
    file_order INTEGER NOT NULL,
    position INTEGER NOT NULL,
    kind_rank INTEGER NOT NULL,
    sort_text TEXT NOT NULL,
    PRIMARY KEY (run_id, ordinal)
  )`;
}

function build_text_sort_insert_sql(table_name: string): string {
  return `INSERT INTO temp.${table_name}
    (run_id, ordinal, row_key, file_order, position, kind_rank, sort_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)`;
}

function build_text_sort_read_sql(table_name: string): string {
  return `SELECT ordinal, row_key, file_order, position, kind_rank, sort_text
    FROM temp.${table_name} WHERE run_id = ? AND ordinal >= ?
    ORDER BY ordinal LIMIT 1`;
}

function build_text_sort_delete_sql(table_name: string): string {
  return `DELETE FROM temp.${table_name} WHERE run_id = ?`;
}

function build_text_sort_drop_sql(table_name: string): string {
  return `DROP TABLE IF EXISTS temp.${table_name}`;
}

/** 搜索范围与 reader 完全一致：原文/译文只查对应字段组，all 取并集；零临时数组分配。 */
function matches_text_search(text: ProofreadingItemText, search: SearchBuildState): boolean {
  const matcher = search.matcher;
  if (search.scope !== "dst") {
    if (matcher.matches(text.src)) return true;
    if (text.name_src !== null && text.name_src !== "") {
      const name_src = read_item_name_text(text.name_src);
      if (name_src !== "" && matcher.matches(name_src)) return true;
    }
    if (search.scope === "src") return false;
  }
  if (matcher.matches(text.dst)) return true;
  if (text.name_dst !== null && text.name_dst !== "") {
    const name_dst = read_item_name_text(text.name_dst);
    if (name_dst !== "" && matcher.matches(name_dst)) return true;
  }
  return false;
}

/** 仅当所有字面量关键词 NFKC 安全且不含需 JSON 转义字符时，才启用原始 JSON 文本预过滤。 */
function is_json_raw_prefilter_safe_keyword(keyword: string): boolean {
  if (keyword === "" || !is_nfkc_safe_text(keyword)) return false;
  for (let index = 0; index < keyword.length; index += 1) {
    const code = keyword.charCodeAt(index);
    if (code <= 0x1f || code === 0x22 || code === 0x5c || code === 0x2f) return false;
  }
  return true;
}

function build_literal_search_prefilter(
  search: ProofreadingQueryAdapterSearchQuery,
  matcher: TextKeywordsMatcher,
  active: boolean,
): ProofreadingItemTextLiteralPrefilter | null {
  if (!active || search.is_regex || matcher.keywords.length === 0) return null;
  const case_sensitive = search.case_sensitive === true;
  const keywords: string[] = [];
  for (const raw_keyword of matcher.keywords) {
    const normalized = normalize_literal_text(raw_keyword.trim(), case_sensitive);
    if (!is_json_raw_prefilter_safe_keyword(normalized)) return null;
    keywords.push(normalized);
  }
  return { keywords, case_sensitive };
}

function parse_view_item_row_key(row_id: string): number | null {
  const value = Number(row_id);
  return Number.isSafeInteger(value) && value > 0 && String(value) === row_id ? value : null;
}

function parse_view_page_row_id(row_id: string): { file_path: string; page: number } | null {
  if (!row_id.startsWith("page:")) return null;
  let value: unknown;
  try {
    value = JSON.parse(row_id.slice("page:".length));
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [file_path, page] = value as unknown[];
  if (typeof file_path !== "string" || !Number.isSafeInteger(page) || Number(page) < 1) {
    return null;
  }
  return build_proofreading_page_row_id(file_path, Number(page)) === row_id
    ? { file_path, page: Number(page) }
    : null;
}

/** 文件键按 `(file_path, internal_file_path)` 分对；JSON 编码同时区分 null 与空串。 */
function build_file_pair_key(file_path: string, internal_file_path: string | null): string {
  return JSON.stringify([file_path, internal_file_path]);
}

/**
 * schema 初始化按既有版本分流：空库落戳并建表；已是 v2 的库只校验结构与版本，
 * 不覆盖版本号；其他版本明确拒绝，重建由拥有连接生命周期的调用方处理。
 */
export function create_proofreading_query_schema_v2(db: DatabaseSync): void {
  db.exec(SQL.pragma);
  const version = read_number(db.prepare("PRAGMA user_version").get()?.user_version, 0);
  if (version !== 0 && version !== PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION) {
    throw new AppError("file.invalid_structure", {
      diagnostic_context: {
        reason: "proofreading_query_adapter_schema_version_mismatch",
        actual_version: version,
        expected_version: PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION,
      },
    });
  }

  if (version === 0) {
    db.exec(SQL.create_schema);
    db.exec(`PRAGMA user_version=${PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION}`);
  }
  assert_proofreading_query_schema_v2(db);
}

/** 版本号只说明曾经落戳；表、列或索引缺失仍按结构损坏拒绝。 */
function assert_proofreading_query_schema_v2(db: DatabaseSync): void {
  const table_count = read_number(
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM sqlite_master
         WHERE type = 'table' AND name IN (${placeholders(QUERY_SCHEMA_TABLES.length)})`,
      )
      .get(...QUERY_SCHEMA_TABLES)?.count,
    0,
  );
  if (table_count !== QUERY_SCHEMA_TABLES.length) {
    throw new AppError("file.invalid_structure", {
      diagnostic_context: { reason: "proofreading_query_adapter_schema_incomplete" },
    });
  }

  for (const table of QUERY_SCHEMA_TABLES) {
    const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
      (column) => read_string(column.name, ""),
    );
    if (
      columns.length !== QUERY_SCHEMA_COLUMNS[table].length ||
      QUERY_SCHEMA_COLUMNS[table].some((column) => !columns.includes(column))
    ) {
      throw new AppError("file.invalid_structure", {
        diagnostic_context: {
          reason: "proofreading_query_adapter_schema_column_mismatch",
          table,
        },
      });
    }
  }

  const index_count = read_number(
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM sqlite_master
         WHERE type = 'index' AND name IN (${placeholders(QUERY_SCHEMA_INDEXES.length)})`,
      )
      .get(...QUERY_SCHEMA_INDEXES)?.count,
    0,
  );
  if (index_count !== QUERY_SCHEMA_INDEXES.length) {
    throw new AppError("file.invalid_structure", {
      diagnostic_context: { reason: "proofreading_query_adapter_schema_index_missing" },
    });
  }

  const view_state_count = read_number(
    db.prepare("SELECT COUNT(*) AS count FROM query_view_state WHERE singleton = 1").get()?.count,
    0,
  );
  if (view_state_count !== 1) {
    throw new AppError("file.invalid_structure", {
      diagnostic_context: { reason: "proofreading_query_adapter_view_state_missing" },
    });
  }
}

/**
 * 同一外层文件下的内部文件分别读取邻项后，只保留自然序最近的一侧。
 * `before` 按位置降序保留最近项，`after` 按位置升序保留最近项；最终统一恢复正序。
 */
function merge_context_candidates(
  kept: ProofreadingQueryAdapterContextRecord[],
  candidates: readonly ProofreadingQueryAdapterContextRecord[],
  radius: number,
  direction: "before" | "after",
): void {
  if (candidates.length === 0 || radius <= 0) return;
  const order = direction === "before" ? -1 : 1;
  kept.push(...candidates);
  kept.sort(
    (left, right) => order * (left.row_number - right.row_number || left.item_id - right.item_id),
  );
  if (kept.length > radius) kept.length = radius;
}

/**
 * Q4a 的 SQL 查询适配器。
 *
 * 责任边界：接收调用方拥有的 SQLite 连接，只读写 `query_*` 表；不拥有连接、文件、
 * WAL 或生产 reader。schema v2 的行级存储只用整数代理键：`generation_key`、`file_key`、
 * `row_key`、`status_key`、`outcome_key`、`code_key`、`entry_key`；文本只留在文件、状态、
 * 结果、警告码和术语码表。因此写入路径不会在提交阶段回写正文行（Q4-D2a、Q4-D2b）。
 *
 * 自然序不保存 ordinal 列，而是保存构成排序的整数列并由索引定序：
 * `file_order`、`position`、`kind_rank`、`row_key`。条目对条目的兜底是数值 `item_id`；
 * 条目与页面混合时条目在先，与公开行身份的文本比较次序一致。页面的公开身份由
 * `query_file.file_path` 与 `query_row.position` 可重建，因此整数键不丢信息。
 */
export class ProofreadingQueryAdapter {
  private readonly db: DatabaseSync;
  private readonly generation_id: string;
  private file_order_by_path: Map<string, number>;
  private path_rank_by_path: Map<string, number>;
  private readonly text_source: ProofreadingTextSource | null;
  private text_identity: ProofreadingTextIdentity | null;
  private readonly page_text_source: ProofreadingQueryAdapterPageTextSource | null;
  private readonly text_sort_limits: NormalizedTextSortLimits;
  private file_key_by_pair = new Map<string, number>();
  private path_by_file_key = new Map<number, string>();
  private file_type_by_file_key = new Map<number, string>();
  private status_key_by_status = new Map<string, number>();
  private outcome_key_by_code = new Map<string, number>();
  private warning_code_key_by_code = new Map<string, number>();
  private entry_key_by_entry_id = new Map<string, number>();
  private generation_key = 0;
  private next_file_key = 1;
  private next_status_key = KNOWN_STATUS_COUNT;
  private next_outcome_key = 1;
  private next_warning_code_key = 1;
  private next_entry_key = 1;
  private next_page_row_key = -1;
  private stmt_read_view_member_row_keys: StatementSync | null = null;
  private complete = false;
  // 构建期顺带记录默认筛选依赖的去重事实，提交时无需回扫整代正文行。
  private translated_outcome_codes = new Set<string>();
  private glossary_miss_entry_ids = new Set<string>();
  // 文本查询候选在批间可能与其他调用交错；内容/页面变化后不得继续混读候选。
  private data_version = 0;
  // 最近发布的活动视图身份；只有同一适配器、事实与查询都未变化时才允许直接复用。
  private active_view_reuse: {
    view_id: string;
    data_version: number;
    identity: string;
  } | null = null;
  private readonly panel_cache = new Map<string, { value: PanelFacet; bytes: number }>();
  private panel_cache_bytes = 0;
  // 连续翻页优先复用上限内的有序 row_key 切片；超过上限回退自然序游标。
  private warning_continuation: WarningContinuationState | null = null;
  private default_filters_cache: ProofreadingFilterOptions | null = null;
  // 文件计数聚合按 `data_version` 复用；完整同步的文件、页面阶段共享同一代行事实。
  private file_counts_cache: {
    data_version: number;
    counts: ProofreadingQueryAdapterFileCount[];
  } | null = null;
  // 整代 outcome 计数在构建期随写入累计；首次面板不再扫描 outcome 索引。
  // 内容或页面事实变化后按 `data_version` 失效并延迟重建。
  private build_outcome_counts = new Map<number, number>();
  private outcome_counts_cache: {
    data_version: number;
    counts: Map<number, number>;
  } | null = null;

  public constructor(args: {
    db: DatabaseSync;
    generation_id: string;
    files: readonly ProofreadingQueryAdapterFile[];
    text_source?: ProofreadingTextSource;
    text_identity?: ProofreadingTextIdentity;
    page_text_source?: ProofreadingQueryAdapterPageTextSource;
    text_sort_limits?: ProofreadingQueryAdapterTextSortLimits;
  }) {
    this.db = args.db;
    this.generation_id = args.generation_id;
    if ((args.text_source === undefined) !== (args.text_identity === undefined)) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_text_source_incomplete" },
      });
    }
    this.text_source = args.text_source ?? null;
    this.text_identity = args.text_identity ?? null;
    this.page_text_source = args.page_text_source ?? null;
    this.text_sort_limits = normalize_text_sort_limits(args.text_sort_limits);
    // 文件顺序与路径排序在开始写入前一次确定；行只引用整数，不再事后整表回写。
    // 与 reader 的 `file_order` 一致：同一路径重复声明时后一个索引胜出。
    const file_order = new Map<string, number>();
    args.files.forEach((file, index) => file_order.set(file.file_path, index));
    const paths = [...file_order.keys()].sort(compare_proofreading_text);
    const path_rank = new Map<string, number>();
    // 比较器相等的路径共享同一秩；否则文件列排序会在相等键上引入不存在的顺序。
    let rank = -1;
    let previous_path: string | null = null;
    for (const path of paths) {
      if (previous_path === null || compare_proofreading_text(previous_path, path) !== 0) {
        rank += 1;
      }
      path_rank.set(path, rank);
      previous_path = path;
    }
    this.file_order_by_path = file_order;
    this.path_rank_by_path = path_rank;
    this.begin();
  }

  private begin(): void {
    this.run_transaction("begin_generation", () => {
      const result = this.db.prepare(SQL.insert_generation).run(this.generation_id);
      this.generation_key = Number(result.lastInsertRowid);
    });
  }

  /** 追加一批条目事实；候选在 commit 前不进入查询出口。 */
  public append_items(items: readonly ProofreadingEvaluatedRecord[]): void {
    this.assert_building();
    const added_outcome_counts = new Map<number, number>();
    this.run_transaction("append_items", () => {
      const insert_row = this.db.prepare(SQL.insert_row);
      const insert_outcome = this.db.prepare(SQL.insert_row_outcome);
      const insert_warning = this.db.prepare(SQL.insert_warning);
      const insert_glossary = this.db.prepare(SQL.insert_glossary);
      for (const item of items) {
        if (!Number.isSafeInteger(item.item_id) || item.item_id < 1) {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: { reason: "proofreading_query_adapter_item_id_invalid" },
          });
        }
        const file_key = this.require_file(item.file_path, item.internal_file_path, item.file_type);
        const status_key = this.require_status(item.status);
        const has_glossary_miss = item.glossary_applications.some((application) =>
          application.fields.some((field) => !field.applied),
        );
        const has_glossary_warning = item.warnings.some((warning) => warning.code === "GLOSSARY");
        const outcomes = resolve_proofreading_outcomes(item);
        insert_row.run(
          this.generation_key,
          item.item_id,
          ITEM_KIND_RANK,
          file_key,
          item.row_number,
          status_key,
          item.source_blank ? 1 : 0,
          this.read_file_order(item.file_path),
          this.read_path_rank(item.file_path),
          has_glossary_miss ? 1 : 0,
          has_glossary_warning ? 1 : 0,
          compute_outcome_mask(outcomes),
        );
        for (const outcome of outcomes) {
          const outcome_key = this.require_outcome(outcome);
          insert_outcome.run(this.generation_key, item.item_id, outcome_key);
          added_outcome_counts.set(outcome_key, (added_outcome_counts.get(outcome_key) ?? 0) + 1);
        }
        // 提交期默认筛选只需要成功条目的结果码；页面行不属于该集合。
        if (item.status === "PROCESSED") {
          for (const outcome of outcomes) this.translated_outcome_codes.add(outcome);
        }
        item.warnings.forEach((warning, ordinal) => {
          insert_warning.run(
            this.generation_key,
            item.item_id,
            ordinal,
            this.require_warning_code(warning.code),
            JSON.stringify(warning),
          );
        });
        item.glossary_applications.forEach((application, ordinal) => {
          const has_miss = application.fields.some((field) => !field.applied);
          insert_glossary.run(
            this.generation_key,
            item.item_id,
            ordinal,
            this.require_entry(application.entry_id),
            has_miss ? 1 : 0,
            application.src,
            application.dst,
            JSON.stringify(application),
          );
          if (has_miss) this.glossary_miss_entry_ids.add(application.entry_id);
        });
      }
    });
    this.add_outcome_counts(added_outcome_counts);
  }

  /** 追加页面行；页面没有正文投影，只保存状态、文件与自然位置。 */
  public append_pages(pages: readonly PDFPageRecord[]): void {
    this.assert_building();
    const added_outcome_counts = new Map<number, number>();
    this.run_transaction("append_pages", () => {
      const insert_row = this.db.prepare(SQL.insert_row);
      const insert_outcome = this.db.prepare(SQL.insert_row_outcome);
      for (const { file_path, page } of pages) {
        const file_key = this.require_file(file_path, null, "PDF");
        const status = proofreading_page_status(page.translation);
        const status_key = this.require_status(status);
        // 页面行没有数值 item_id，因此用负整数键区分；同一代内单调递减，不与条目键冲突。
        const row_key = this.next_page_row_key;
        this.next_page_row_key -= 1;
        const outcomes = resolve_proofreading_outcomes({ status, warnings: [] });
        insert_row.run(
          this.generation_key,
          row_key,
          PAGE_KIND_RANK,
          file_key,
          page.page,
          status_key,
          0,
          this.read_file_order(file_path),
          this.read_path_rank(file_path),
          0,
          0,
          compute_outcome_mask(outcomes),
        );
        for (const outcome of outcomes) {
          const outcome_key = this.require_outcome(outcome);
          insert_outcome.run(this.generation_key, row_key, outcome_key);
          added_outcome_counts.set(outcome_key, (added_outcome_counts.get(outcome_key) ?? 0) + 1);
        }
      }
    });
    this.add_outcome_counts(added_outcome_counts);
  }

  /** 完成候选：校验计数、定扩展状态排序秩并落默认筛选；正文行不做整代回写。 */
  public commit(args?: {
    expected_rows?: number;
    expected_items?: number;
    expected_pages?: number;
  }): ProofreadingQueryAdapterCommitSummary {
    this.assert_building();
    const summary = this.run_transaction("commit_generation", () => {
      const counts = this.read_counts();
      if (
        (args?.expected_rows !== undefined && counts.row_count !== args.expected_rows) ||
        (args?.expected_items !== undefined && counts.item_count !== args.expected_items) ||
        (args?.expected_pages !== undefined && counts.page_count !== args.expected_pages)
      ) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_count_mismatch" },
        });
      }

      // 排序秩只落在状态码表上；身份键与行数据保持写入时形状，提交不扫描正文行。
      this.assign_unknown_status_sort_ranks();

      // 构建期已按写入事实累计默认筛选依赖；提交只读取去重集合，不回扫整代行。
      const default_filters = build_default_proofreading_filters({
        translated_outcome_codes: [...this.translated_outcome_codes],
        glossary_entry_ids: [...this.glossary_miss_entry_ids],
      });
      this.db
        .prepare(SQL.complete_generation)
        .run(
          counts.row_count,
          counts.item_count,
          counts.page_count,
          JSON.stringify(default_filters),
          this.generation_key,
        );
      return { ...counts, default_filters };
    });
    this.complete = true;
    this.default_filters_cache = summary.default_filters;
    this.outcome_counts_cache = {
      data_version: this.data_version,
      counts: this.build_outcome_counts,
    };
    return {
      row_count: summary.row_count,
      item_count: summary.item_count,
      page_count: summary.page_count,
    };
  }

  /**
   * 开始一个未发布的列表候选。候选成员按批写入，只有 publish 后才会成为公开活动视图；
   * 同一缓存文件最多保留一个候选指针，旧活动视图在发布前继续服务。
   */
  public begin_list_view(
    query: ProofreadingQueryAdapterViewQuery,
  ): ProofreadingQueryAdapterViewCandidate {
    this.assert_complete();
    this.throw_if_aborted(query.abort_signal);
    const normalized_filters = this.read_normalized_filters(query.filters);
    const search = this.create_search_build_state(query.search);
    const text_sort = this.create_text_sort_build_state(query.sort_state);
    if (text_sort !== null || search?.active === true) {
      this.require_text_source();
    }
    const needs_text_scan = search?.active === true || text_sort !== null;
    // 高选择性结果集（术语缺失或低基数 outcome）：纯 SQL 路径直接在 SQLite 内定序并整批写入成员表；
    // 搜索与正文排序先拉取有序候选，供正文分批扫描复用。
    const selective_plan = this.resolve_selective_driver(normalized_filters);
    const selective_sql_plan =
      !needs_text_scan && selective_plan !== null && selective_plan.kind !== "empty"
        ? selective_plan
        : null;
    const prefetched_rows =
      selective_plan === null
        ? null
        : selective_plan.kind === "empty"
          ? []
          : needs_text_scan
            ? this.materialize_selective_prefetch_rows(
                selective_plan,
                text_sort === null ? query.sort_state : null,
              )
            : null;
    const batch_size =
      !needs_text_scan && selective_plan !== null
        ? MAX_OUTCOME_PREFETCH_ROWS
        : needs_text_scan
          ? SCANNED_VIEW_BATCH_SIZE
          : PLAIN_SQL_VIEW_BATCH_SIZE;
    // 搜索会改变成员集合；纯 SQL 选择性路径在单次写入时直接确定成员数，无需重复整代计数。
    const expected_rows =
      search?.active === true || selective_sql_plan !== null
        ? null
        : prefetched_rows === null
          ? this.read_filtered_row_count(normalized_filters)
          : prefetched_rows.length;
    const cursor = this.create_view_build_cursor(
      normalized_filters,
      text_sort === null ? query.sort_state : null,
    );
    const invalid_regex_message = search?.matcher.invalid_regex?.message ?? null;
    const identity = create_view_query_identity(
      normalized_filters,
      query.sort_state,
      query.search,
      text_sort !== null || search?.active === true ? this.text_identity : null,
    );
    const data_version = this.data_version;

    let view_id = "";
    let view_key = 0;
    this.run_transaction("begin_view", () => {
      const state = this.read_view_state();
      if (state.candidate_view_key !== null) {
        const candidate = this.db
          .prepare("SELECT status FROM query_view WHERE view_key = ?")
          .get(state.candidate_view_key) as { status?: string } | undefined;
        if (candidate?.status === "candidate") {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_exists" },
          });
        }
        // 指针指向已结束/缺失的候选时只清理指针；未发布候选不能阻塞后续查询。
        this.db.prepare(SQL.clear_stale_view_candidate).run(state.candidate_view_key);
      }
      this.drop_orphan_text_sort_tables();

      const sequence = read_number(
        this.db.prepare("SELECT next_view_sequence FROM query_view_state WHERE singleton = 1").get()
          ?.next_view_sequence,
        0,
      );
      const next_sequence = sequence + 1;
      this.db
        .prepare("UPDATE query_view_state SET next_view_sequence = ? WHERE singleton = 1")
        .run(next_sequence);
      view_id = `${this.generation_id}:${next_sequence}`;
      const result = this.db.prepare(SQL.insert_view).run(
        view_id,
        this.generation_key,
        JSON.stringify({
          filters: normalized_filters,
          sort_state: query.sort_state,
          search:
            query.search === undefined
              ? null
              : {
                  keywords: query.search.keywords,
                  scope: query.search.scope,
                  is_regex: query.search.is_regex,
                  case_sensitive: query.search.case_sensitive === true,
                },
          invalid_regex_message,
          window_start: query.window_start,
          window_count: query.window_count,
          window_anchor: query.window_anchor,
        }),
      );
      view_key = Number(result.lastInsertRowid);
      this.db.prepare(SQL.set_view_candidate).run(view_key);
    });

    if (text_sort !== null) text_sort.table_name = build_text_sort_table_name(view_key);
    const build_state: ViewBuildState = {
      view_id,
      view_key,
      batch_size,
      normalized_filters,
      query,
      identity,
      expected_rows,
      written: 0,
      finished: expected_rows === 0,
      selective_sql_plan,
      prefetched_rows,
      prefetched_offset: 0,
      cursor,
      data_version,
      search,
      text_sort,
    };
    return {
      view_id,
      batch_size,
      // 无参调用沿用候选自己的上限：搜索/排序的 1,024 行额度不能被默认值绕开。
      append_batch: (batch_size) =>
        this.append_view_batch(build_state, batch_size ?? build_state.batch_size),
      is_complete: () => build_state.finished,
      publish: () => this.publish_view(build_state),
      cancel: () => this.cancel_view(build_state),
    };
  }

  /** 同步测试入口：按批写完候选后发布，返回首窗口；批次仍受候选自身上限约束。 */
  public create_list_view(
    query: ProofreadingQueryAdapterViewQuery,
    batch_size?: number,
  ): ProofreadingQueryAdapterViewWindow {
    const candidate = this.begin_list_view(query);
    try {
      const limit = Math.min(batch_size ?? candidate.batch_size, candidate.batch_size);
      while (candidate.append_batch(limit) > 0) {
        // 批次边界由 append_batch 自己的短事务负责。
      }
      return candidate.publish();
    } catch (cause) {
      candidate.cancel();
      throw cause;
    }
  }

  /** 评估身份随正文源修订推进；候选代自身仍由调用方在完整同步时重建。 */
  public update_text_identity(identity: ProofreadingTextIdentity): void {
    this.text_identity = identity;
  }

  /**
   * 文件结构变化只刷新文件顺序和路径秩，不重建条目行。
   *
   * 与 reader 语义一致：声明的文件按最后出现位置定序；已移除但仍被旧行引用的路径
   * 排在声明文件之后，并按共享文本比较器定序。`query_row` 的镜像列同一事务更新，
   * 自然序和文件列排序不需要回表。排序没有实际变化时只接替映射，不回写整代行。
   *
   * @returns 是否改写了已发布代的排序事实；调用方可据此跳过视图失效。
   */
  public sync_files(files: readonly ProofreadingQueryAdapterFile[]): boolean {
    this.assert_complete();
    const file_order = new Map<string, number>();
    files.forEach((file, index) => file_order.set(file.file_path, index));
    const current_paths = this.db
      .prepare(
        `SELECT file_path, MIN(file_order) AS file_order, MIN(path_rank) AS path_rank
         FROM query_file WHERE generation_key = ? GROUP BY file_path`,
      )
      .all(this.generation_key) as {
      file_path: string;
      file_order: number | bigint;
      path_rank: number | bigint;
    }[];
    const known_paths = current_paths.map((row) => read_string(row.file_path, ""));
    const removed_paths = known_paths
      .filter((file_path) => !file_order.has(file_path))
      .sort(compare_proofreading_text);
    const declared_count = file_order.size;
    removed_paths.forEach((file_path, index) => {
      file_order.set(file_path, declared_count + index);
    });

    // 路径比较器可能把不同字符串判为相等；相等路径共享同一秩，避免引入额外顺序。
    const sorted_paths = [...file_order.keys()].sort(compare_proofreading_text);
    const path_rank = new Map<string, number>();
    let rank = -1;
    let previous_path: string | null = null;
    for (const file_path of sorted_paths) {
      if (previous_path === null || compare_proofreading_text(previous_path, file_path) !== 0) {
        rank += 1;
      }
      path_rank.set(file_path, rank);
      previous_path = file_path;
    }

    // 首次同步沿用构建时写入的顺序；只有真实变化才触碰行镜像列。
    const changed_paths = current_paths
      .filter(
        (row) =>
          file_order.get(read_string(row.file_path, "")) !== read_number(row.file_order, -1) ||
          path_rank.get(read_string(row.file_path, "")) !== read_number(row.path_rank, -1),
      )
      .map((row) => read_string(row.file_path, ""));
    if (changed_paths.length === 0) {
      this.file_order_by_path = file_order;
      this.path_rank_by_path = path_rank;
      return false;
    }

    this.run_transaction("sync_files", () => {
      // 映射与 SQL 共用事务边界；失败回滚后后续写入仍引用旧文件顺序。
      this.file_order_by_path = file_order;
      this.path_rank_by_path = path_rank;
      const update_file = this.db.prepare(
        `UPDATE query_file SET file_order = ?, path_rank = ?
         WHERE generation_key = ? AND file_path = ?`,
      );
      const update_rows = this.db.prepare(
        `UPDATE query_row SET file_order = ?, path_rank = ?
         WHERE generation_key = ? AND file_key IN (
           SELECT file_key FROM query_file WHERE generation_key = ? AND file_path = ?
         )`,
      );
      for (const file_path of changed_paths) {
        const order = file_order.get(file_path) ?? 0;
        const rank_value = path_rank.get(file_path) ?? 0;
        update_file.run(order, rank_value, this.generation_key, file_path);
        update_rows.run(order, rank_value, this.generation_key, this.generation_key, file_path);
      }
    });
    this.advance_data_version();
    return true;
  }

  /**
   * 页面同步按 `(file_path, page)` 保留既有行键：只改发生变化的页面状态、插入新页、
   * 删除消失页。删除页同时从活动视图剪除并重排 ordinal；新页只经新视图进入。
   */
  public replace_pages(pages: readonly PDFPageRecord[]): ProofreadingQueryAdapterPageSyncSummary {
    this.assert_complete();
    const next_pages = new Map<string, PDFPageRecord>();
    for (const { file_path, page } of pages) {
      next_pages.set(JSON.stringify([file_path, page.page]), { file_path, page });
    }

    const summary = this.run_transaction("sync_pages", () => {
      // 页面行使用会话内唯一分配的负整数行键，主键范围直接命中页行；
      // 按 `kind_rank` 过滤会退化为整代条目行扫描。
      const existing = (
        this.db
          .prepare(
            `SELECT rp.row_key AS row_key, rp.position AS position,
               f.file_path AS file_path, s.status AS status
             FROM query_row rp
             JOIN query_file f ON f.generation_key = rp.generation_key AND f.file_key = rp.file_key
             JOIN query_status s ON s.generation_key = rp.generation_key AND s.status_key = rp.status_key
             WHERE rp.generation_key = ? AND rp.row_key < 0`,
          )
          .all(this.generation_key) as {
          row_key: number | bigint;
          position: number | bigint;
          file_path: string;
          status: string;
        }[]
      ).map((row) => ({
        row_key: read_number(row.row_key, 0),
        position: read_number(row.position, 0),
        file_path: read_string(row.file_path, ""),
        status: read_string(row.status, ""),
      }));
      const existing_by_key = new Map(
        existing.map((row) => [JSON.stringify([row.file_path, row.position]), row] as const),
      );

      let inserted_pages = 0;
      let updated_pages = 0;
      const insert_row = this.db.prepare(SQL.insert_row);
      const insert_outcome = this.db.prepare(SQL.insert_row_outcome);
      const update_page_row = this.db.prepare(SQL.update_page_row);
      const delete_row_outcomes = this.db.prepare(SQL.delete_row_outcomes);

      for (const [key, { file_path, page }] of next_pages) {
        const status = proofreading_page_status(page.translation);
        const previous = existing_by_key.get(key);
        if (previous !== undefined) {
          existing_by_key.delete(key);
          if (previous.status === status) continue;
          const outcomes = resolve_proofreading_outcomes({ status, warnings: [] });
          update_page_row.run(
            this.require_status(status),
            compute_outcome_mask(outcomes),
            this.generation_key,
            previous.row_key,
          );
          delete_row_outcomes.run(this.generation_key, previous.row_key);
          for (const outcome of outcomes) {
            insert_outcome.run(
              this.generation_key,
              previous.row_key,
              this.require_outcome(outcome),
            );
          }
          updated_pages += 1;
          continue;
        }

        const file_key = this.require_file(file_path, null, "PDF");
        const row_key = this.next_page_row_key;
        this.next_page_row_key -= 1;
        const outcomes = resolve_proofreading_outcomes({ status, warnings: [] });
        insert_row.run(
          this.generation_key,
          row_key,
          PAGE_KIND_RANK,
          file_key,
          page.page,
          this.require_status(status),
          0,
          this.read_file_order(file_path),
          this.read_path_rank(file_path),
          0,
          0,
          compute_outcome_mask(outcomes),
        );
        for (const outcome of outcomes) {
          insert_outcome.run(this.generation_key, row_key, this.require_outcome(outcome));
        }
        inserted_pages += 1;
      }

      const deleted_row_keys = [...existing_by_key.values()].map((row) => row.row_key);
      let pruned_view_members = 0;
      let view_id: string | null = null;
      if (deleted_row_keys.length > 0) {
        const active_view = this.read_active_view_row();
        this.db.exec(SQL.create_deleted_rows_temp);
        this.db.prepare(SQL.clear_deleted_rows_temp).run();
        const insert_deleted = this.db.prepare(
          "INSERT OR IGNORE INTO temp.query_deleted_rows (row_key) VALUES (?)",
        );
        for (const row_key of deleted_row_keys) insert_deleted.run(row_key);
        if (active_view !== null) {
          pruned_view_members = read_number(
            this.db.prepare(SQL.delete_view_members_for_rows).run(active_view.view_key).changes,
            0,
          );
          if (pruned_view_members > 0) {
            this.renumber_view_members(active_view.view_key);
            this.db
              .prepare("UPDATE query_view SET row_count = ? WHERE view_key = ?")
              .run(
                read_number(
                  this.db
                    .prepare("SELECT COUNT(*) AS count FROM query_view_member WHERE view_key = ?")
                    .get(active_view.view_key)?.count,
                  0,
                ),
                active_view.view_key,
              );
          }
          view_id = active_view.view_id;
        }
        this.db.prepare(SQL.delete_warnings_for_rows).run(this.generation_key);
        this.db.prepare(SQL.delete_glossary_for_rows).run(this.generation_key);
        this.db.prepare(SQL.delete_outcomes_for_rows).run(this.generation_key);
        this.db.prepare(SQL.delete_rows_for_rows).run(this.generation_key);
        this.db.prepare(SQL.clear_deleted_rows_temp).run();
      }

      if (inserted_pages + updated_pages + deleted_row_keys.length > 0) {
        this.refresh_generation_counts();
      }
      return {
        inserted_pages,
        updated_pages,
        deleted_pages: deleted_row_keys.length,
        pruned_view_members,
        view_id,
      };
    });
    if (summary.inserted_pages + summary.updated_pages + summary.deleted_pages > 0) {
      this.advance_data_version();
    }
    return summary;
  }

  /** 文件计数按自然序首次出现顺序返回，供同步状态重建文件选择列表。 */
  public read_file_counts(): ProofreadingQueryAdapterFileCount[] {
    this.assert_complete();
    // 计数只在行或文件事实变化时前进；同一次完整同步的文件/页面阶段复用同一份聚合。
    const cached = this.file_counts_cache;
    if (cached !== null && cached.data_version === this.data_version) {
      return cached.counts.map((count) => ({ ...count }));
    }
    const counts = (
      this.db
        .prepare(
          `SELECT f.file_path AS file_path, f.internal_file_path AS internal_file_path,
             f.file_type AS file_type, rp.kind_rank AS kind_rank, COUNT(*) AS count
           FROM query_row rp
           JOIN query_file f ON f.generation_key = rp.generation_key AND f.file_key = rp.file_key
           WHERE rp.generation_key = ?
           GROUP BY f.file_path, f.internal_file_path, f.file_type, rp.kind_rank
           ORDER BY MIN(rp.file_order), MIN(rp.position), MIN(rp.kind_rank), MIN(rp.row_key)`,
        )
        .all(this.generation_key) as {
        file_path: string;
        internal_file_path: string | null;
        file_type: string;
        kind_rank: number | bigint;
        count: number | bigint;
      }[]
    ).map((row) => ({
      file_path: read_string(row.file_path, ""),
      internal_file_path:
        row.internal_file_path === null ? null : read_string(row.internal_file_path, ""),
      file_type: read_string(row.file_type, ""),
      kind_rank: read_number(row.kind_rank, 0),
      count: read_number(row.count, 0),
    }));
    this.file_counts_cache = { data_version: this.data_version, counts };
    return counts.map((count) => ({ ...count }));
  }

  /**
   * 上下文按同外层文件路径和自然序读取：目标项始终包含，前后各取最多 `radius`
   * 个非空正文项，跨出同文件即停止。页面不参与上下文。
   *
   * 各内部文件沿 `query_row_file` 做有界范围读取，再合并全局最近邻项；结果只保留
   * 定位和行号，不再展开评估证据。`source_blank` 不在索引中，空白密集时仍可能
   * 扫描该文件键的较大范围，这是本方法的已知复杂度边界。
   */
  public read_context_records(
    row_id: string,
    radius: number,
  ): ProofreadingQueryAdapterContextRecord[] {
    this.assert_complete();
    const item_id = parse_view_item_row_key(row_id);
    if (item_id === null) return [];
    const target = this.db
      .prepare(
        `SELECT rp.position AS position, f.file_path AS file_path
         FROM query_row rp
         JOIN query_file f ON f.generation_key = rp.generation_key AND f.file_key = rp.file_key
         WHERE rp.generation_key = ? AND rp.row_key = ? AND rp.kind_rank = 0`,
      )
      .get(this.generation_key, item_id) as
      | { position: number | bigint; file_path: string }
      | undefined;
    if (target === undefined) return [];
    const position = read_number(target.position, 0);
    const file_path = read_string(target.file_path, "");

    // 同一外层路径的全部内部文件共享自然序位置；按路径取文件键，无需重新 JOIN。
    const file_keys = (
      this.db
        .prepare(
          `SELECT file_key FROM query_file
           WHERE generation_key = ? AND file_path = ?`,
        )
        .all(this.generation_key, file_path) as { file_key: number | bigint }[]
    ).map((row) => read_number(row.file_key, 0));

    const before: ProofreadingQueryAdapterContextRecord[] = [];
    const after: ProofreadingQueryAdapterContextRecord[] = [];
    const select_before = this.db.prepare(
      `SELECT row_key AS row_key, position AS position
       FROM query_row
       WHERE generation_key = ? AND file_key = ? AND kind_rank = 0 AND source_blank = 0
         AND (position, kind_rank, row_key) < (?, 0, ?)
       ORDER BY position DESC, kind_rank DESC, row_key DESC
       LIMIT ?`,
    );
    const select_after = this.db.prepare(
      `SELECT row_key AS row_key, position AS position
       FROM query_row
       WHERE generation_key = ? AND file_key = ? AND kind_rank = 0 AND source_blank = 0
         AND (position, kind_rank, row_key) > (?, 0, ?)
       ORDER BY position ASC, kind_rank ASC, row_key ASC
       LIMIT ?`,
    );
    const read_side = (
      statement: typeof select_before,
      file_key: number,
      direction: "before" | "after",
      kept: ProofreadingQueryAdapterContextRecord[],
    ): void => {
      const rows = statement.all(this.generation_key, file_key, position, item_id, radius) as {
        row_key: number | bigint;
        position: number | bigint;
      }[];
      merge_context_candidates(
        kept,
        rows.map((row) => ({
          item_id: read_number(row.row_key, 0),
          row_number: read_number(row.position, 0),
        })),
        radius,
        direction,
      );
    };
    for (const file_key of file_keys) {
      read_side(select_before, file_key, "before", before);
      read_side(select_after, file_key, "after", after);
    }

    // 前邻项按自然序恢复升序，再补目标；目标即使空正文也保留。
    before.reverse();
    return [...before, { item_id, row_number: position }, ...after];
  }

  /** 完整代切换时把旧代页面行复制到新代；新代尚未发布视图，行键可重新分配。 */
  public copy_pages_from(source_generation_key: number): number {
    this.assert_building();
    const pages = this.db
      .prepare(
        `SELECT f.file_path AS file_path, rp.position AS position, s.status AS status,
           rp.source_blank AS source_blank
         FROM query_row rp
         JOIN query_file f ON f.generation_key = rp.generation_key AND f.file_key = rp.file_key
         JOIN query_status s ON s.generation_key = rp.generation_key AND s.status_key = rp.status_key
         WHERE rp.generation_key = ? AND rp.kind_rank = 1
         ORDER BY rp.file_order, rp.position, rp.row_key`,
      )
      .all(source_generation_key) as {
      file_path: string;
      position: number | bigint;
      status: string;
      source_blank: number | bigint;
    }[];
    if (pages.length === 0) return 0;

    const added_outcome_counts = new Map<number, number>();
    this.run_transaction("copy_pages", () => {
      const insert_row = this.db.prepare(SQL.insert_row);
      const insert_outcome = this.db.prepare(SQL.insert_row_outcome);
      for (const page of pages) {
        const file_path = read_string(page.file_path, "");
        const status = read_string(page.status, "");
        const file_key = this.require_file(file_path, null, "PDF");
        const row_key = this.next_page_row_key;
        this.next_page_row_key -= 1;
        const outcomes = resolve_proofreading_outcomes({ status, warnings: [] });
        insert_row.run(
          this.generation_key,
          row_key,
          PAGE_KIND_RANK,
          file_key,
          read_number(page.position, 0),
          this.require_status(status),
          read_number(page.source_blank, 0),
          this.read_file_order(file_path),
          this.read_path_rank(file_path),
          0,
          0,
          compute_outcome_mask(outcomes),
        );
        for (const outcome of outcomes) {
          const outcome_key = this.require_outcome(outcome);
          insert_outcome.run(this.generation_key, row_key, outcome_key);
          added_outcome_counts.set(outcome_key, (added_outcome_counts.get(outcome_key) ?? 0) + 1);
        }
      }
    });
    this.add_outcome_counts(added_outcome_counts);
    return pages.length;
  }

  /**
   * 删除不再服务的整代。调用方必须先撤销该代的活动视图指针；
   * 本方法只清理 `query_*` 自有行，不触碰连接或文件。
   */
  public delete_generation(generation_key: number): void {
    this.run_transaction("delete_generation", () => {
      this.db
        .prepare(
          `DELETE FROM query_view_member WHERE view_key IN (
             SELECT view_key FROM query_view WHERE generation_key = ?
           )`,
        )
        .run(generation_key);
      for (const table of [
        "query_view",
        "query_row_outcome",
        "query_warning",
        "query_glossary",
        "query_row",
        "query_file",
        "query_status",
        "query_outcome",
        "query_warning_code",
        "query_glossary_entry",
      ]) {
        this.db.prepare(`DELETE FROM ${table} WHERE generation_key = ?`).run(generation_key);
      }
      this.db.prepare("DELETE FROM query_generation WHERE generation_key = ?").run(generation_key);
    });
    if (generation_key === this.generation_key) {
      this.active_view_reuse = null;
      this.advance_data_version();
    }
  }

  public read_generation(): ProofreadingQueryAdapterGeneration {
    return { generation_key: this.generation_key, generation_id: this.generation_id };
  }

  /**
   * 相同查询在事实未变化时直接读取现有活动视图。重复筛选/搜索只计算窗口，
   * 不再预取或重写整份成员；查询身份、`data_version` 或活动指针任一变化都返回 `null`。
   */
  public read_reusable_list_view(
    query: ProofreadingQueryAdapterViewQuery,
  ): ProofreadingQueryAdapterViewWindow | null {
    this.assert_complete();
    this.throw_if_aborted(query.abort_signal);
    const record = this.active_view_reuse;
    if (record === null) return null;
    if (record.data_version !== this.data_version) {
      this.active_view_reuse = null;
      return null;
    }
    const normalized_filters = this.read_normalized_filters(query.filters);
    const search = this.create_search_build_state(query.search);
    const text_sort = this.create_text_sort_build_state(query.sort_state);
    const identity = create_view_query_identity(
      normalized_filters,
      query.sort_state,
      query.search,
      text_sort !== null || search?.active === true ? this.text_identity : null,
    );
    if (identity !== record.identity) return null;
    const window = this.read_view_window(query, record.view_id);
    if (window.view_id === "") {
      // 活动指针已被其他路径撤销；丢弃失效身份，让调用方正常重建。
      this.active_view_reuse = null;
      return null;
    }
    return window;
  }

  /** 活动视图窗口只按 view_key + ordinal 范围读取，滚动不使用 OFFSET 重扫。 */
  public read_list_window(query: {
    view_id: string;
    start: number;
    count: number;
  }): ProofreadingQueryAdapterViewWindow {
    this.assert_complete();
    const view = this.read_active_view(query.view_id);
    if (view === null) {
      return { view_id: "", row_count: 0, window_start: 0, row_ids: [] };
    }
    const bounds = normalize_proofreading_window_bounds({
      start: query.start,
      count: query.count,
      row_count: view.row_count,
    });
    const window: ProofreadingQueryAdapterViewWindow = {
      view_id: view.view_id,
      row_count: view.row_count,
      window_start: bounds.start,
      row_ids: this.read_view_member_row_ids(view.view_key, bounds.start, bounds.count),
    };
    const invalid_regex_message = this.read_view_invalid_regex_message(view.query_json);
    return invalid_regex_message === undefined ? window : { ...window, invalid_regex_message };
  }

  public read_row_ids_range(query: { view_id: string; start: number; count: number }): string[] {
    return this.read_list_window(query).row_ids;
  }

  public resolve_row_index(query: { view_id: string; row_id: string }): number | undefined {
    this.assert_complete();
    const view = this.read_active_view(query.view_id);
    if (view === null) return undefined;
    return this.resolve_view_member_index(view.view_key, query.row_id);
  }

  /** 返回当前代已退役或已丢弃且可回收的视图身份；活动/候选视图永远不在其中。 */
  public read_collectable_view_ids(): string[] {
    this.assert_complete();
    return (
      this.db
        .prepare(
          `SELECT view_id FROM query_view
           WHERE generation_key = ? AND status IN ('retired', 'discarded')
           ORDER BY view_key`,
        )
        .all(this.generation_key) as { view_id: string }[]
    ).map((row) => read_string(row.view_id, ""));
  }

  /**
   * 文件结构或完整代切换时撤销公开视图，并丢弃同一代尚未发布的候选；
   * 成员由结算后的 collect_view 分批删除。不能留下可在结构变化后迟到的候选。
   */
  public invalidate_active_view(): string | null {
    this.assert_complete();
    this.active_view_reuse = null;
    let view_id: string | null = null;
    this.run_transaction("invalidate_view", () => {
      const state = this.read_view_state();
      const row = this.db
        .prepare(
          `SELECT v.view_key AS view_key, v.view_id AS view_id
           FROM query_view v
           JOIN query_view_state s ON s.singleton = 1 AND s.active_view_key = v.view_key
           WHERE v.generation_key = ? AND v.status = 'active'`,
        )
        .get(this.generation_key) as { view_key: number | bigint; view_id: string } | undefined;
      if (row !== undefined) {
        const view_key = read_number(row.view_key, 0);
        this.db.prepare(SQL.retire_view).run(view_key);
        this.db.prepare(SQL.retire_active_view).run(view_key);
        view_id = read_string(row.view_id, "");
      }

      if (state.candidate_view_key === null) return;
      const candidate = this.db
        .prepare("SELECT status, generation_key FROM query_view WHERE view_key = ?")
        .get(state.candidate_view_key) as
        | { status: string; generation_key: number | bigint }
        | undefined;
      if (
        candidate?.status !== "candidate" ||
        read_number(candidate.generation_key, 0) !== this.generation_key
      ) {
        return;
      }
      this.db.prepare(SQL.discard_view).run(state.candidate_view_key);
      this.db.prepare(SQL.clear_view_candidate).run(state.candidate_view_key);
      this.drop_text_sort_table(state.candidate_view_key);
    });
    return view_id;
  }

  /**
   * 结算后按批回收 retired/discarded 视图。活动或候选视图永远不可回收；
   * 最后一批删除成员后同时移除视图元数据。
   */
  public collect_view(
    view_id: string,
    batch_size = DEFAULT_VIEW_BATCH_SIZE,
  ): ProofreadingQueryAdapterCollectedView {
    this.assert_complete();
    const limit = normalize_view_batch_size(batch_size);
    return this.run_transaction("collect_view", () => {
      const row = this.db
        .prepare("SELECT view_key, status FROM query_view WHERE view_id = ?")
        .get(view_id) as { view_key: number | bigint; status: string } | undefined;
      if (row === undefined) return { deleted_members: 0, view_removed: false };
      const view_key = read_number(row.view_key, 0);
      const state = this.read_view_state();
      const status = read_string(row.status, "");
      if (
        state.active_view_key === view_key ||
        state.candidate_view_key === view_key ||
        status === "active" ||
        status === "candidate"
      ) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_view_not_collectable" },
        });
      }

      const deleted_members = read_number(
        this.db.prepare(SQL.delete_view_member_batch).run(view_key, view_key, limit).changes,
        0,
      );
      // 每批删除后只判断是否还有成员；COUNT(*) 会随剩余成员线性扫描，形成二次成本。
      const remaining = this.db
        .prepare("SELECT 1 AS found FROM query_view_member WHERE view_key = ? LIMIT 1")
        .get(view_key);
      let view_removed = false;
      if (remaining === undefined) {
        this.db.prepare(SQL.delete_view).run(view_key);
        this.drop_text_sort_table(view_key);
        view_removed = true;
      }
      return { deleted_members, view_removed };
    });
  }

  /**
   * 普通内容/评估增量更新行事实与筛选计数，但保留活动视图成员和顺序。
   * 这是 reader `apply_item_delta` 的适配器对应入口，不触发视图重建。
   */
  public apply_item_delta(item: ProofreadingEvaluatedRecord): void {
    this.apply_item_deltas([item]);
  }

  /** 批次增量共用一个事务，避免按行重复刷新码表与默认筛选。 */
  public apply_item_deltas(items: readonly ProofreadingEvaluatedRecord[]): void {
    this.assert_complete();
    if (items.length === 0) return;
    this.run_transaction("apply_item_delta", () => {
      for (const item of items) this.apply_item_delta_row(item);
      this.assign_unknown_status_sort_ranks();
      this.refresh_default_filters();
    });
    this.advance_data_version();
  }

  private apply_item_delta_row(item: ProofreadingEvaluatedRecord): void {
    if (!Number.isSafeInteger(item.item_id) || item.item_id < 1) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_item_id_invalid" },
      });
    }
    const exists = this.db
      .prepare(
        "SELECT 1 AS found FROM query_row WHERE generation_key = ? AND row_key = ? AND kind_rank = 0",
      )
      .get(this.generation_key, item.item_id);
    if (exists === undefined) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_item_missing" },
      });
    }

    const file_key = this.require_file(item.file_path, item.internal_file_path, item.file_type);
    const status_key = this.require_status(item.status);
    const has_glossary_miss = item.glossary_applications.some((application) =>
      application.fields.some((field) => !field.applied),
    );
    const has_glossary_warning = item.warnings.some((warning) => warning.code === "GLOSSARY");
    const outcomes = resolve_proofreading_outcomes(item);
    this.db
      .prepare(SQL.update_item_row)
      .run(
        file_key,
        item.row_number,
        status_key,
        item.source_blank ? 1 : 0,
        this.read_file_order(item.file_path),
        this.read_path_rank(item.file_path),
        has_glossary_miss ? 1 : 0,
        has_glossary_warning ? 1 : 0,
        compute_outcome_mask(outcomes),
        this.generation_key,
        item.item_id,
      );
    this.delete_row_details(item.item_id);
    for (const outcome of outcomes) {
      this.db
        .prepare(SQL.insert_row_outcome)
        .run(this.generation_key, item.item_id, this.require_outcome(outcome));
    }
    this.insert_row_details(item);
  }

  /** 页面内容更新只改状态和结果，活动视图成员保持不变。 */
  public apply_page_delta(page: PDFPageRecord): boolean {
    this.assert_complete();
    let updated = false;
    this.run_transaction("apply_page_delta", () => {
      const file_key = this.require_file(page.file_path, null, "PDF");
      const row = this.db
        .prepare(
          `SELECT row_key FROM query_row
           WHERE generation_key = ? AND file_key = ? AND kind_rank = 1 AND position = ?`,
        )
        .get(this.generation_key, file_key, page.page.page) as
        | { row_key: number | bigint }
        | undefined;
      if (row === undefined) return;
      const row_key = read_number(row.row_key, 0);
      const status = proofreading_page_status(page.page.translation);
      const outcomes = resolve_proofreading_outcomes({ status, warnings: [] });
      this.db
        .prepare(SQL.update_page_row)
        .run(
          this.require_status(status),
          compute_outcome_mask(outcomes),
          this.generation_key,
          row_key,
        );
      this.db.prepare(SQL.delete_row_outcomes).run(this.generation_key, row_key);
      for (const outcome of outcomes) {
        this.db
          .prepare(SQL.insert_row_outcome)
          .run(this.generation_key, row_key, this.require_outcome(outcome));
      }
      updated = true;
    });
    if (updated) this.advance_data_version();
    return updated;
  }

  /**
   * 页面删除从活动视图剪除成员并在同一事务内重排 ordinal；其他视图不参与当前列表，
   * 但仍按各自生命周期回收，不能把删除页面重新加回。
   */
  public delete_pages(
    pages: readonly ProofreadingQueryAdapterPageIdentity[],
  ): ProofreadingQueryAdapterDeletedPages {
    this.assert_complete();
    const unique_pages = new Map<string, ProofreadingQueryAdapterPageIdentity>();
    for (const page of pages) {
      if (!Number.isSafeInteger(page.page) || page.page < 1) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_page_invalid" },
        });
      }
      unique_pages.set(`${page.file_path}\u0000${page.page}`, page);
    }
    if (unique_pages.size === 0) {
      return { deleted_pages: 0, pruned_view_members: 0, view_id: null };
    }

    const deleted = this.run_transaction("delete_pages", () => {
      const predicates: string[] = [];
      const params: SqlValue[] = [this.generation_key];
      for (const page of unique_pages.values()) {
        predicates.push("(f.file_path = ? AND rp.position = ?)");
        params.push(page.file_path, page.page);
      }
      this.db.exec(SQL.create_deleted_rows_temp);
      this.db.prepare(SQL.clear_deleted_rows_temp).run();
      this.db
        .prepare(
          `${SQL.insert_deleted_rows_temp}
           AND f.internal_file_path IS NULL AND (${predicates.join(" OR ")})`,
        )
        .run(...params);
      const deleted_pages = read_number(
        this.db.prepare("SELECT COUNT(*) AS count FROM temp.query_deleted_rows").get()?.count,
        0,
      );
      if (deleted_pages === 0) {
        this.db.prepare(SQL.clear_deleted_rows_temp).run();
        return { deleted_pages: 0, pruned_view_members: 0, view_id: null };
      }

      const active_view = this.read_active_view_row();
      let pruned_view_members = 0;
      if (active_view !== null) {
        pruned_view_members = read_number(
          this.db.prepare(SQL.delete_view_members_for_rows).run(active_view.view_key).changes,
          0,
        );
        if (pruned_view_members > 0) {
          this.renumber_view_members(active_view.view_key);
          this.db
            .prepare("UPDATE query_view SET row_count = ? WHERE view_key = ?")
            .run(
              read_number(
                this.db
                  .prepare("SELECT COUNT(*) AS count FROM query_view_member WHERE view_key = ?")
                  .get(active_view.view_key)?.count,
                0,
              ),
              active_view.view_key,
            );
        }
      }

      this.db.prepare(SQL.delete_outcomes_for_rows).run(this.generation_key);
      this.db.prepare(SQL.delete_warnings_for_rows).run(this.generation_key);
      this.db.prepare(SQL.delete_glossary_for_rows).run(this.generation_key);
      this.db.prepare(SQL.delete_rows_for_rows).run(this.generation_key);
      this.refresh_generation_counts();
      this.db.prepare(SQL.clear_deleted_rows_temp).run();
      return {
        deleted_pages,
        pruned_view_members,
        view_id: active_view?.view_id ?? null,
      };
    });
    if (deleted.deleted_pages > 0) this.advance_data_version();
    return deleted;
  }

  /** Q4b 验证入口：窗口范围读取和行索引均应走自有索引。 */
  public explain_view_window(): string[] {
    this.assert_complete();
    const rows = this.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT vm.ordinal AS ordinal
         FROM query_view_member vm
         JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = vm.row_key
         WHERE vm.view_key = ? AND vm.ordinal >= ?
         ORDER BY vm.ordinal LIMIT ?`,
      )
      .all(this.generation_key, 1, 0, 10) as { detail: string }[];
    return rows.map((row) => read_string(row.detail, ""));
  }

  public read_default_filters(): ProofreadingFilterOptions {
    this.assert_complete();
    if (this.default_filters_cache !== null) {
      return clone_proofreading_filter_options(this.default_filters_cache);
    }
    const row = this.db
      .prepare(
        "SELECT default_filters_json FROM query_generation WHERE generation_key = ? AND complete = 1",
      )
      .get(this.generation_key);
    if (row === undefined) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_generation_missing" },
      });
    }
    const parsed = JSON.parse(
      read_string(row.default_filters_json, "null"),
    ) as ProofreadingFilterOptions;
    this.default_filters_cache = parsed;
    return clone_proofreading_filter_options(parsed);
  }

  /** 返回当前查询的完整有序行身份；窗口切片由 Q4b 的视图表负责。 */
  public read_row_ids(query: ProofreadingQueryAdapterListQuery): string[] {
    this.assert_complete();
    this.assert_sql_query_supports_text(query, "read_row_ids");
    const filters = this.read_normalized_filters(query.filters);
    const context = create_proofreading_filter_context({ filters });
    if (query.sort_state?.column_id === "status") {
      const where = this.build_filter_where(filters, "rp");
      if (where.empty) return [];
      return this.read_status_sorted_row_ids(where, query.sort_state.direction);
    }
    if (query.sort_state?.column_id === "file" || context.files !== null) {
      const non_file_where = this.build_non_file_filter_where(filters, "rp");
      if (non_file_where.empty) return [];
      const order =
        query.sort_state?.column_id === "file"
          ? query.sort_state.direction === "descending"
            ? "file_desc"
            : "file_asc"
          : "natural";
      return this.read_file_grouped_row_ids(
        this.build_file_group_targets(context.files, order),
        non_file_where,
      );
    }
    const where = this.build_filter_where(filters, "rp");
    if (where.empty) return [];
    const order = this.build_order_clause(query.sort_state, "rp");
    const rows = this.db
      .prepare(
        `SELECT rp.row_key AS row_key, rp.kind_rank AS kind_rank, rp.file_key AS file_key,
           rp.position AS position
         FROM query_row rp WHERE rp.generation_key = ?${where.sql} ORDER BY ${order}`,
      )
      .all(this.generation_key, ...where.params) as {
      row_key: number | bigint;
      kind_rank: number | bigint;
      file_key: number | bigint;
      position: number | bigint;
    }[];
    return rows.map((row) => this.read_public_row_id(row));
  }

  public read_row_count(query: ProofreadingQueryAdapterListQuery): number {
    this.assert_complete();
    this.assert_sql_query_supports_text(query, "read_row_count");
    return this.read_filtered_row_count(this.read_normalized_filters(query.filters));
  }

  /**
   * 计数按选择性分层走最短路径：
   * 1. 无文件/无术语筛选时直接复用整代互斥 outcome 计数，仅多警告才查 `query_row_outcome`；
   * 2. 仅查术语缺失时从 `query_glossary` 部分索引驱动；
   * 3. 选中文件时直接走覆盖索引 `query_row_file`；
   * 4. 其余走覆盖索引 `query_row_natural` + `outcome_mask` 位掩码过滤。
   */
  private read_filtered_row_count(filters: ProofreadingFilterOptions): number {
    const context = create_proofreading_filter_context({ filters });
    const file = this.build_file_clause(context.files, "rp");
    if (file.empty) return 0;
    const outcome = this.build_outcome_clause(context, "rp");
    if (outcome.empty) return 0;
    const glossary = this.build_glossary_clause(context, "rp");
    if (glossary.empty) return 0;

    if (file.sql === "" && glossary.sql === "") {
      return this.read_global_outcome_row_count(context.outcome_set);
    }

    const file_sql = file.sql === "" ? "" : ` AND ${file.sql}`;
    const outcome_sql = outcome.sql === "" ? "" : ` AND ${outcome.sql}`;
    const glossary_sql = glossary.sql === "" ? "" : ` AND ${glossary.sql}`;

    if (context.glossary_filter_enabled && !context.include_without_glossary_miss) {
      const entry_keys = [...context.glossary_entry_id_set]
        .map((entry_id) => this.entry_key_by_entry_id.get(entry_id))
        .filter((key): key is number => key !== undefined);
      if (entry_keys.length === 0) return 0;
      const entry_clause = build_integer_set_clause("g.entry_key", entry_keys);
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT DISTINCT g.row_key AS row_key
             FROM query_glossary g INDEXED BY query_glossary_entry_miss
             WHERE g.generation_key = ? AND g.has_miss = 1 AND ${entry_clause.sql}
           ) k
           JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key
           WHERE rp.kind_rank = 0 AND rp.has_glossary_miss = 1${file_sql}${outcome_sql}`,
        )
        .get(
          this.generation_key,
          ...entry_clause.params,
          this.generation_key,
          ...file.params,
          ...outcome.params,
        );
      return read_number(row?.count, 0);
    }

    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM query_row rp
         WHERE rp.generation_key = ?${file_sql}${outcome_sql}${glossary_sql}`,
      )
      .get(this.generation_key, ...file.params, ...outcome.params, ...glossary.params);
    return read_number(row?.count, 0);
  }

  /** 只返回真实 warning 命中的文本行；页面没有 warning，不进入结果。 */
  public read_warning_page(query: ProofreadingQueryAdapterWarningQuery): {
    total_item_count: number;
    rows: ProofreadingEvaluatedRecord[];
  } {
    this.assert_complete();
    if (query.statuses !== undefined && !query.statuses.includes("PROCESSED")) {
      return { total_item_count: 0, rows: [] };
    }
    const warning_keys = query.warning_types
      .map((code) => this.outcome_key_by_code.get(code))
      .filter((key): key is number => key !== undefined);
    if (warning_keys.length === 0) return { total_item_count: 0, rows: [] };

    const warning_clause = build_integer_set_clause("o.outcome_key", warning_keys);
    const warning_outcome_clause = this.build_outcome_codes_clause(
      new Set(query.warning_types),
      "rp",
    );
    if (warning_outcome_clause.empty) return { total_item_count: 0, rows: [] };
    const file_clause =
      query.file_paths === undefined
        ? null
        : build_integer_set_clause("rp.file_key", this.resolve_file_keys_by_path(query.file_paths));
    if (file_clause?.empty === true) return { total_item_count: 0, rows: [] };

    const search = query.search === undefined ? null : this.create_search_build_state(query.search);
    if (search?.active === true) {
      return this.read_warning_page_with_search(
        query,
        warning_clause,
        warning_outcome_clause,
        file_clause,
        search,
      );
    }

    const sorted_warning_keys = [...new Set(warning_keys)].sort((left, right) => left - right);
    const continuation_key = JSON.stringify([
      sorted_warning_keys,
      file_clause === null ? null : file_clause.params,
    ]);
    const previous = this.warning_continuation;
    if (
      previous?.kind === "cached_keys" &&
      previous.key === continuation_key &&
      previous.next_offset === query.offset
    ) {
      const bounds = normalize_proofreading_window_bounds({
        start: query.offset,
        count: query.limit,
        row_count: previous.total,
      });
      if (bounds.count === 0) return { total_item_count: previous.total, rows: [] };
      const slice = previous.row_keys.slice(bounds.start, bounds.start + bounds.count);
      this.warning_continuation = {
        ...previous,
        next_offset: bounds.start + slice.length,
      };
      return {
        total_item_count: previous.total,
        rows: this.read_records_by_row_keys(slice),
      };
    }

    const file_sql = file_clause === null ? "" : ` AND ${file_clause.sql}`;
    const file_params = file_clause === null ? [] : file_clause.params;
    const cursor_continuation =
      previous?.kind === "cursor" &&
      previous.key === continuation_key &&
      previous.next_offset === query.offset
        ? previous
        : null;

    // 常规警告规模（<= 65,536）直接从 outcome 索引按自然序一次取完 row_key，
    // 导出连续翻页时后续页 O(1) 切片，避免逐页全表扫描 query_row。
    if (cursor_continuation === null) {
      const fetched = this.db
        .prepare(
          `SELECT rp.row_key AS row_key
           FROM (
             SELECT DISTINCT o.row_key AS row_key
             FROM query_row_outcome o INDEXED BY query_row_outcome_code
             WHERE o.generation_key = ? AND ${warning_clause.sql}
           ) k
           JOIN query_row rp
             ON rp.generation_key = ? AND rp.row_key = k.row_key AND rp.kind_rank = 0
           WHERE 1 = 1${file_sql}
           ORDER BY ${this.natural_order_clause("rp")}
           LIMIT ${MAX_WARNING_CONTINUATION_ROWS + 1}`,
        )
        .all(
          this.generation_key,
          ...warning_clause.params,
          this.generation_key,
          ...file_params,
        ) as { row_key: number | bigint }[];
      if (fetched.length <= MAX_WARNING_CONTINUATION_ROWS) {
        const row_keys = fetched.map((row) => read_number(row.row_key, 0));
        const total = row_keys.length;
        const bounds = normalize_proofreading_window_bounds({
          start: query.offset,
          count: query.limit,
          row_count: total,
        });
        if (bounds.count === 0) {
          this.warning_continuation = null;
          return { total_item_count: total, rows: [] };
        }
        const slice = row_keys.slice(bounds.start, bounds.start + bounds.count);
        this.warning_continuation =
          slice.length === 0 || continuation_key.length > WARNING_CONTINUATION_KEY_MAX_CHARS
            ? null
            : {
                kind: "cached_keys",
                key: continuation_key,
                next_offset: bounds.start + slice.length,
                total,
                row_keys,
              };
        return {
          total_item_count: total,
          rows: this.read_records_by_row_keys(slice),
        };
      }
    }

    // 超出缓存上限的大规模警告集合回退到覆盖索引自然序游标分页。
    const total =
      cursor_continuation?.total ??
      read_number(
        this.db
          .prepare(
            `SELECT COUNT(*) AS count FROM (
               SELECT o.row_key
               FROM query_row_outcome o INDEXED BY query_row_outcome_code
               JOIN query_row rp
                 ON rp.generation_key = o.generation_key
                AND rp.row_key = o.row_key
                AND rp.kind_rank = 0
               WHERE o.generation_key = ? AND ${warning_clause.sql}${file_sql}
               GROUP BY o.row_key
             )`,
          )
          .get(this.generation_key, ...warning_clause.params, ...file_params)?.count,
        0,
      );
    const bounds = normalize_proofreading_window_bounds({
      start: query.offset,
      count: query.limit,
      row_count: total,
    });
    if (bounds.count === 0) return { total_item_count: total, rows: [] };
    const outcome_sql =
      warning_outcome_clause.sql === "" ? "" : ` AND ${warning_outcome_clause.sql}`;
    const cursor_sql =
      cursor_continuation === null
        ? ""
        : " AND (rp.file_order, rp.position, rp.kind_rank, rp.row_key) > (?, ?, ?, ?)";
    const cursor_params =
      cursor_continuation === null
        ? []
        : [
            cursor_continuation.last.file_order,
            cursor_continuation.last.position,
            cursor_continuation.last.kind_rank,
            cursor_continuation.last.row_key,
          ];
    const rows = this.db
      .prepare(
        `SELECT rp.row_key AS row_key, rp.file_order AS file_order,
             rp.position AS position, rp.kind_rank AS kind_rank
           FROM query_row rp
           WHERE rp.generation_key = ? AND rp.kind_rank = 0${outcome_sql}${file_sql}${cursor_sql}
           ORDER BY ${this.natural_order_clause("rp")} LIMIT ? OFFSET ?`,
      )
      .all(
        this.generation_key,
        ...warning_outcome_clause.params,
        ...file_params,
        ...cursor_params,
        bounds.count,
        cursor_continuation === null ? bounds.start : 0,
      ) as {
      row_key: number | bigint;
      file_order: number | bigint;
      position: number | bigint;
      kind_rank: number | bigint;
    }[];
    const records = this.read_records_by_row_keys(rows.map((row) => read_number(row.row_key, 0)));
    const last = rows.at(-1);
    this.warning_continuation =
      last === undefined || continuation_key.length > WARNING_CONTINUATION_KEY_MAX_CHARS
        ? null
        : {
            kind: "cursor",
            key: continuation_key,
            next_offset: bounds.start + rows.length,
            total,
            last: {
              file_order: Number(last.file_order),
              position: Number(last.position),
              kind_rank: Number(last.kind_rank),
              row_key: Number(last.row_key),
            },
          };
    return { total_item_count: total, rows: records };
  }

  /**
   * 警告关键字查询优先从 outcome 索引取自然序候选，按 1,024 批量读正文匹配；
   * 超过上限时回退到 `query_row_natural` 覆盖索引游标分批扫描。
   */
  private read_warning_page_with_search(
    query: ProofreadingQueryAdapterWarningQuery,
    warning_clause: QueryWhere,
    warning_outcome_clause: QueryWhere,
    file_clause: QueryWhere | null,
    search: SearchBuildState,
  ): { total_item_count: number; rows: ProofreadingEvaluatedRecord[] } {
    const bounds = normalize_proofreading_window_bounds({
      start: query.offset,
      count: query.limit,
      row_count: Number.MAX_SAFE_INTEGER,
    });
    const batch_size = SCANNED_VIEW_BATCH_SIZE;
    const file_sql = file_clause === null ? "" : ` AND ${file_clause.sql}`;
    const file_params = file_clause === null ? [] : file_clause.params;
    const fetched = this.db
      .prepare(
        `SELECT rp.row_key AS row_key, rp.file_key AS file_key, rp.position AS position,
           rp.kind_rank AS kind_rank, rp.file_order AS file_order, rp.path_rank AS path_rank
         FROM (
           SELECT DISTINCT o.row_key AS row_key
           FROM query_row_outcome o INDEXED BY query_row_outcome_code
           WHERE o.generation_key = ? AND ${warning_clause.sql}
         ) k
         JOIN query_row rp
           ON rp.generation_key = ? AND rp.row_key = k.row_key AND rp.kind_rank = 0
         WHERE 1 = 1${file_sql}
         ORDER BY ${this.natural_order_clause("rp")}
         LIMIT ${MAX_WARNING_CONTINUATION_ROWS + 1}`,
      )
      .all(
        this.generation_key,
        ...warning_clause.params,
        this.generation_key,
        ...file_params,
      ) as ViewBatchRow[];

    let total = 0;
    const row_keys: number[] = [];
    if (fetched.length <= MAX_WARNING_CONTINUATION_ROWS) {
      for (let offset = 0; offset < fetched.length; offset += batch_size) {
        const batch_rows = fetched
          .slice(offset, offset + batch_size)
          .map((row) => this.read_view_batch_row(row));
        const read_item_text = this.create_search_batch_item_text_lookup(batch_rows, search);
        for (const batch_row of batch_rows) {
          if (!this.row_matches_search(batch_row, search, read_item_text)) continue;
          total += 1;
          if (total > bounds.start && row_keys.length < bounds.count) {
            row_keys.push(batch_row.row_key);
          }
        }
      }
      return { total_item_count: total, rows: this.read_records_by_row_keys(row_keys) };
    }

    const outcome_sql =
      warning_outcome_clause.sql === "" ? "" : ` AND ${warning_outcome_clause.sql}`;
    let last: NaturalSortKey | null = null;
    while (true) {
      const cursor_sql =
        last === null
          ? ""
          : " AND (rp.file_order, rp.position, rp.kind_rank, rp.row_key) > (?, ?, ?, ?)";
      const rows = this.db
        .prepare(
          `SELECT rp.row_key AS row_key, rp.file_key AS file_key, rp.position AS position,
             rp.kind_rank AS kind_rank, rp.file_order AS file_order, rp.path_rank AS path_rank
           FROM query_row rp
           WHERE rp.generation_key = ? AND rp.kind_rank = 0${outcome_sql}${file_sql}${cursor_sql}
           ORDER BY ${this.natural_order_clause("rp")} LIMIT ?`,
        )
        .all(
          this.generation_key,
          ...warning_outcome_clause.params,
          ...file_params,
          ...(last === null ? [] : [last.file_order, last.position, last.kind_rank, last.row_key]),
          batch_size,
        ) as ViewBatchRow[];
      if (rows.length === 0) break;
      const batch_rows = rows.map((row) => this.read_view_batch_row(row));
      const read_item_text = this.create_search_batch_item_text_lookup(batch_rows, search);
      for (const batch_row of batch_rows) {
        if (!this.row_matches_search(batch_row, search, read_item_text)) continue;
        total += 1;
        if (total > bounds.start && row_keys.length < bounds.count) {
          row_keys.push(batch_row.row_key);
        }
      }
      const last_row = batch_rows[batch_rows.length - 1]!;
      last = {
        file_order: last_row.file_order,
        position: last_row.position,
        kind_rank: last_row.kind_rank,
        row_key: last_row.row_key,
      };
    }
    return { total_item_count: total, rows: this.read_records_by_row_keys(row_keys) };
  }

  /** 警告摘要按不同成功条目与警告类型去重，总数是各类型计数之和。 */
  public read_warning_summary() {
    this.assert_complete();
    const rows = this.db
      .prepare(
        `SELECT c.code AS code, COUNT(DISTINCT w.row_key) AS count
         FROM query_warning w
         JOIN query_row rp ON rp.generation_key = w.generation_key AND rp.row_key = w.row_key
         JOIN query_warning_code c ON c.generation_key = w.generation_key AND c.code_key = w.code_key
         WHERE w.generation_key = ? AND rp.kind_rank = 0 AND rp.status_key = ?
         GROUP BY c.code`,
      )
      .all(this.generation_key, PROCESSED_STATUS_KEY) as {
      code: string;
      count: number | bigint;
    }[];
    return build_proofreading_warning_summary_from_counts(
      new Map(rows.map((row) => [read_string(row.code, ""), read_number(row.count, 0)])),
    );
  }

  /** 面板整代 outcome 计数：构建期直接复用，事实变化后从索引重建一次。 */
  private read_outcome_counts(): ReadonlyMap<number, number> {
    const cached = this.outcome_counts_cache;
    if (cached !== null && cached.data_version === this.data_version) return cached.counts;
    const counts = new Map<number, number>();
    const rows = this.db
      .prepare(
        `SELECT outcome_key AS outcome_key, COUNT(*) AS count
         FROM query_row_outcome WHERE generation_key = ? GROUP BY outcome_key`,
      )
      .all(this.generation_key) as { outcome_key: number | bigint; count: number | bigint }[];
    for (const row of rows) {
      counts.set(read_number(row.outcome_key, 0), read_number(row.count, 0));
    }
    this.outcome_counts_cache = { data_version: this.data_version, counts };
    return counts;
  }

  /** 面板的每个维度只忽略自己的筛选，保留可恢复选项。 */
  public read_filter_panel(
    filters: Partial<ProofreadingFilterOptions>,
  ): ProofreadingFilterPanelState {
    this.assert_complete();
    const normalized = this.read_normalized_filters(filters);
    const context = create_proofreading_filter_context({ filters: normalized });
    const file = this.build_file_clause(context.files, "rp");
    if (file.empty) {
      return this.finalize_panel({}, [], 0);
    }

    // 结果维度只依赖文件；术语维度依赖文件和 outcome，均忽略术语自身选择。
    // 整数集合按值归一化，重复/重排的选择复用同一结果，空选择不等于默认全部。
    const file_key = this.panel_selection_key(file);
    const file_suffix = file.sql === "" ? "" : ` AND ${file.sql}`;
    const outcomes_key = `outcomes:${file_key}`;
    let outcomes = this.read_panel_facet(outcomes_key);
    if (outcomes?.kind !== "outcomes") {
      const counts: Record<string, number> = {};
      const code_by_key = new Map([...this.outcome_key_by_code].map(([code, key]) => [key, code]));
      if (file.sql === "") {
        // 无文件限制时计数与筛选无关；构建期已累计整代计数，首次面板无需扫描索引。
        for (const [key, count] of this.read_outcome_counts()) {
          const code = code_by_key.get(key);
          if (code !== undefined) counts[code] = count;
        }
      } else {
        // 已选文件从文件索引驱动，不能为少量文件再扫描整代 outcome。
        const rows = this.db
          .prepare(
            `SELECT o.outcome_key AS outcome_key, COUNT(*) AS count
             FROM query_row rp INDEXED BY query_row_file CROSS JOIN query_row_outcome o
               ON o.generation_key = rp.generation_key AND o.row_key = rp.row_key
             WHERE rp.generation_key = ?${file_suffix} GROUP BY o.outcome_key`,
          )
          .all(this.generation_key, ...file.params) as {
          outcome_key: number;
          count: number | bigint;
        }[];
        for (const row of rows) {
          const code = code_by_key.get(Number(row.outcome_key));
          if (code !== undefined) counts[code] = read_number(row.count, 0);
        }
      }
      outcomes = { kind: "outcomes", counts };
      this.cache_panel_facet(outcomes_key, outcomes);
    }

    const outcome_keys = this.resolve_outcome_keys(context);
    const outcome = this.build_outcome_clause(context, "rp");
    const outcome_selection_key = outcome.empty
      ? "empty"
      : outcome_keys === null
        ? "all"
        : JSON.stringify([...new Set(outcome_keys)].sort((a, b) => a - b));
    const glossary_key = `glossary:${file_key}:${outcome_selection_key}`;
    let glossary = this.read_panel_facet(glossary_key);
    if (glossary?.kind !== "glossary") {
      glossary = this.read_panel_glossary(file, outcome, context.outcome_set);
      this.cache_panel_facet(glossary_key, glossary);
    }
    // 缓存从不跨查询暴露可变引用；调用方改返回值不能污染后续查询。
    return this.finalize_panel(
      { ...outcomes.counts },
      glossary.terms.map((term) => ({ ...term })),
      glossary.without_miss,
    );
  }

  private read_panel_glossary(
    file: QueryWhere,
    outcome: QueryWhere,
    outcome_codes: ReadonlySet<string> | null,
  ): Extract<PanelFacet, { kind: "glossary" }> {
    if (outcome.empty) return { kind: "glossary", terms: [], without_miss: 0 };

    const file_suffix = file.sql === "" ? "" : ` AND ${file.sql}`;
    const outcome_suffix = outcome.sql === "" ? "" : ` AND ${outcome.sql}`;
    const without_glossary_miss_count =
      file.sql === ""
        ? this.read_panel_without_miss(outcome, outcome_codes)
        : this.read_file_panel_without_miss(file, outcome);

    // 面板只聚合术语缺失行；部分覆盖索引保留 row_key 顺序（正文/证据页局部性），
    // 并直接提供 entry/src/dst，避免扫描整张 glossary 表或按 entry 顺序随机回表。
    const term_rows = this.db
      .prepare(
        `SELECT g.entry_key AS entry_key, MIN(g.src) AS src, MIN(g.dst) AS dst, COUNT(*) AS count
         FROM query_glossary g INDEXED BY query_glossary_row_miss
         JOIN query_row rp ON rp.generation_key = g.generation_key AND rp.row_key = g.row_key
         WHERE g.generation_key = ? AND rp.kind_rank = 0
           AND rp.has_glossary_warning = 1 AND g.has_miss = 1${file_suffix}${outcome_suffix}
         GROUP BY g.entry_key`,
      )
      .all(this.generation_key, ...file.params, ...outcome.params) as {
      entry_key: number;
      src: string;
      dst: string;
      count: number | bigint;
    }[];
    const terms: PanelTerm[] = [];
    const id_by_key = new Map([...this.entry_key_by_entry_id].map(([id, key]) => [key, id]));
    for (const row of term_rows) {
      terms.push({
        entry_id: id_by_key.get(Number(row.entry_key))!,
        src: read_string(row.src, ""),
        dst: read_string(row.dst, ""),
        count: read_number(row.count, 0),
      });
    }

    return { kind: "glossary", terms, without_miss: without_glossary_miss_count };
  }

  /**
   * 无文件筛选时，“无术语缺失”计数 = 结果行数 - 术语缺失条目数。
   * 结果行数优先由互斥 outcome 计数 O(1) 累加，只对多警告集合按 `query_row_outcome` 去重；
   * 缺失条目由 `query_glossary_row_miss` 部分索引定位，不扫描整张 glossary 表。
   */
  private read_panel_without_miss(
    outcome: QueryWhere,
    outcome_codes: ReadonlySet<string> | null,
  ): number {
    const matching_rows = this.read_global_outcome_row_count(outcome_codes);
    const missing = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM (
           SELECT DISTINCT g.row_key AS row_key
           FROM query_glossary g INDEXED BY query_glossary_row_miss
           WHERE g.generation_key = ? AND g.has_miss = 1
         ) g
         JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = g.row_key
         WHERE rp.kind_rank = 0 AND rp.has_glossary_miss = 1${outcome.sql === "" ? "" : ` AND ${outcome.sql}`}`,
      )
      .get(this.generation_key, this.generation_key, ...outcome.params) as
      | { count: number | bigint }
      | undefined;
    return matching_rows - read_number(missing?.count, 0);
  }

  /**
   * 整代结果行计数：互斥 outcome 直接按内存计数 O(1) 累加，单个警告/自定义 outcome 也无重复；
   * 仅当选中至少两个可重叠警告/自定义 outcome 时，才只对这部分结果键做 `COUNT(DISTINCT)`。
   */
  private read_global_outcome_row_count(outcome_codes: ReadonlySet<string> | null): number {
    if (outcome_codes === null) return this.read_generation_row_count();
    const present_codes: string[] = [];
    for (const code of outcome_codes) {
      if (this.outcome_key_by_code.has(code)) present_codes.push(code);
    }
    if (present_codes.length === 0) return 0;
    if (present_codes.length === this.outcome_key_by_code.size) {
      return this.read_generation_row_count();
    }
    const singleton_keys: number[] = [];
    const overlap_keys: number[] = [];
    for (const code of present_codes) {
      const key = this.outcome_key_by_code.get(code)!;
      if (SINGLETON_OUTCOME_CODES.has(code)) singleton_keys.push(key);
      else overlap_keys.push(key);
    }
    const counts = this.read_outcome_counts();
    let total = 0;
    for (const key of singleton_keys) total += counts.get(key) ?? 0;
    if (overlap_keys.length === 0) return total;
    if (overlap_keys.length === 1) return total + (counts.get(overlap_keys[0]!) ?? 0);
    const clause = build_integer_set_clause("o.outcome_key", overlap_keys);
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT o.row_key) AS count
         FROM query_row_outcome o INDEXED BY query_row_outcome_code
         WHERE o.generation_key = ? AND ${clause.sql}`,
      )
      .get(this.generation_key, ...clause.params) as { count: number | bigint } | undefined;
    return total + read_number(row?.count, 0);
  }

  private read_generation_row_count(): number {
    const row = this.db
      .prepare("SELECT row_count FROM query_generation WHERE generation_key = ? AND complete = 1")
      .get(this.generation_key);
    return read_number(row?.row_count, 0);
  }

  /** 选中文件时从文件索引驱动，保留原有逐行聚合，避免额外扫描整代结果。 */
  private read_file_panel_without_miss(file: QueryWhere, outcome: QueryWhere): number {
    const file_suffix = file.sql === "" ? "" : ` AND ${file.sql}`;
    const outcome_suffix = outcome.sql === "" ? "" : ` AND ${outcome.sql}`;
    const counts = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN rp.kind_rank = 1 THEN 1 ELSE 0 END), 0) AS page_count,
           COALESCE(SUM(CASE WHEN rp.kind_rank = 0 AND rp.has_glossary_miss = 0 THEN 1 ELSE 0 END), 0) AS item_count
         FROM query_row rp
         WHERE rp.generation_key = ?${file_suffix}${outcome_suffix}`,
      )
      .get(this.generation_key, ...file.params, ...outcome.params) as
      | { page_count: number | bigint; item_count: number | bigint }
      | undefined;
    return read_number(counts?.page_count, 0) + read_number(counts?.item_count, 0);
  }

  private read_panel_facet(key: string): PanelFacet | undefined {
    const cached = this.panel_cache.get(key);
    if (cached === undefined) return;
    this.panel_cache.delete(key);
    this.panel_cache.set(key, cached);
    return cached.value;
  }

  private panel_selection_key(where: QueryWhere): string {
    // 大集合使用 JSON1 单参数；不能 Number(JSON) 后把不同集合都折叠成 null。
    const keys = where.params.flatMap((value) =>
      typeof value === "string" ? (JSON.parse(value) as number[]) : [Number(value)],
    );
    return JSON.stringify([...new Set(keys)].sort((a, b) => a - b));
  }

  private cache_panel_facet(key: string, value: PanelFacet): void {
    let bytes = key.length * 2 + 128;
    if (value.kind === "outcomes") {
      for (const code of Object.keys(value.counts)) bytes += code.length * 2 + 64;
    } else {
      for (const term of value.terms) {
        bytes += (term.entry_id.length + term.src.length + term.dst.length) * 2 + 128;
        if (bytes > PANEL_CACHE_BUDGET.bytes) return;
      }
    }
    if (bytes > PANEL_CACHE_BUDGET.bytes) return;
    while (
      this.panel_cache.size >= PANEL_CACHE_BUDGET.entries ||
      this.panel_cache_bytes + bytes > PANEL_CACHE_BUDGET.bytes
    ) {
      const oldest = this.panel_cache.keys().next().value;
      if (oldest === undefined) break;
      this.panel_cache_bytes -= this.panel_cache.get(oldest)!.bytes;
      this.panel_cache.delete(oldest);
    }
    this.panel_cache.set(key, { value, bytes });
    this.panel_cache_bytes += bytes;
  }

  /** 只在事实事务成功后撤销派生计数；回滚不能发布新版本或污染旧面板。 */
  private advance_data_version(): void {
    this.data_version += 1;
    this.panel_cache.clear();
    this.panel_cache_bytes = 0;
    this.warning_continuation = null;
    this.default_filters_cache = null;
  }

  /** 批量读取文本投影与评估证据；页面和缺失身份按读者语义跳过。 */
  public read_items_by_row_ids(row_ids: readonly string[]): ProofreadingEvaluatedRecord[] {
    this.assert_complete();
    if (row_ids.length === 0) return [];
    const row_keys = row_ids.flatMap((row_id) => {
      if (is_proofreading_page_row_id(row_id)) return [];
      const value = Number(row_id);
      // 只接受规范十进制文本，避免 "010" 之类的非规范输入命中别的条目。
      return Number.isSafeInteger(value) && value > 0 && String(value) === row_id ? [value] : [];
    });
    return this.read_records_by_row_keys(row_keys);
  }

  /** Q4a 验证入口：返回实际列表查询计划，Q4d 不携带该诊断口。 */
  public explain_list_query(query: ProofreadingQueryAdapterListQuery): string[] {
    this.assert_complete();
    const filters = this.read_normalized_filters(query.filters);
    const context = create_proofreading_filter_context({ filters });
    const where = this.build_filter_where(filters, "rp");
    if (where.empty) return [];
    const text_query = this.is_text_query(query);
    if (query.sort_state?.column_id === "status" && !text_query) {
      const details: string[] = [];
      for (const status of this.read_status_order(query.sort_state.direction)) {
        details.push(
          ...this.explain_status_group(where, status.status_key).map(
            (detail) => `[${status.status}] ${detail}`,
          ),
        );
      }
      return details;
    }
    if ((query.sort_state?.column_id === "file" && !text_query) || context.files !== null) {
      const non_file_where = this.build_non_file_filter_where(filters, "rp");
      if (non_file_where.empty) return [];
      const order =
        query.sort_state?.column_id === "file" && !text_query
          ? query.sort_state.direction === "descending"
            ? "file_desc"
            : "file_asc"
          : "natural";
      const groups = this.build_file_group_targets(context.files, order);
      const details: string[] = [];
      for (const group of groups) {
        details.push(
          ...this.explain_file_group(non_file_where, group).map(
            (detail) => `[${group.file_path}] ${detail}`,
          ),
        );
      }
      return details;
    }
    if (!text_query && query.sort_state === null && context.files === null) {
      const single_status_key = this.resolve_single_non_processed_status_key(context.outcome_set);
      if (single_status_key !== null) {
        const glossary = this.build_glossary_clause(context, "rp");
        if (!glossary.empty && glossary.sql === "") {
          return this.explain_status_group(
            { sql: "", params: [], empty: false },
            single_status_key,
          );
        }
      }
    }
    // 文字搜索/正文排序先走自然序有界扫描；分块与归并不由 SQLite 排序承担。
    const order = text_query
      ? this.natural_order_clause("rp")
      : this.build_order_clause(query.sort_state, "rp");
    const rows = this.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT rp.row_key AS row_key FROM query_row rp
         WHERE rp.generation_key = ?${where.sql} ORDER BY ${order}`,
      )
      .all(this.generation_key, ...where.params) as { detail: string }[];
    return rows.map((row) => read_string(row.detail, ""));
  }

  /** Q4a 验证入口：返回警告摘要的实际查询计划。 */
  public explain_warning_summary(): string[] {
    this.assert_complete();
    const rows = this.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT c.code AS code, COUNT(DISTINCT w.row_key) AS count
         FROM query_warning w
         JOIN query_row rp ON rp.generation_key = w.generation_key AND rp.row_key = w.row_key
         JOIN query_warning_code c ON c.generation_key = w.generation_key AND c.code_key = w.code_key
         WHERE w.generation_key = ? AND rp.kind_rank = 0 AND rp.status_key = ?
         GROUP BY c.code`,
      )
      .all(this.generation_key, PROCESSED_STATUS_KEY) as { detail: string }[];
    return rows.map((row) => read_string(row.detail, ""));
  }

  private read_view_state(): {
    active_view_key: number | null;
    candidate_view_key: number | null;
    next_view_sequence: number;
  } {
    const row = this.db
      .prepare(
        "SELECT active_view_key, candidate_view_key, next_view_sequence FROM query_view_state WHERE singleton = 1",
      )
      .get() as
      | {
          active_view_key: number | bigint | null;
          candidate_view_key: number | bigint | null;
          next_view_sequence: number | bigint;
        }
      | undefined;
    if (row === undefined) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_view_state_missing" },
      });
    }
    return {
      active_view_key: row.active_view_key === null ? null : read_number(row.active_view_key, 0),
      candidate_view_key:
        row.candidate_view_key === null ? null : read_number(row.candidate_view_key, 0),
      next_view_sequence: read_number(row.next_view_sequence, 0),
    };
  }

  private read_active_view(view_id: string): {
    view_key: number;
    view_id: string;
    row_count: number;
    query_json: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT v.view_key AS view_key, v.view_id AS view_id, v.row_count AS row_count,
           v.query_json AS query_json
         FROM query_view v
         JOIN query_view_state s ON s.singleton = 1 AND s.active_view_key = v.view_key
         WHERE v.view_id = ? AND v.generation_key = ? AND v.status = 'active'`,
      )
      .get(view_id, this.generation_key) as
      | {
          view_key: number | bigint;
          view_id: string;
          row_count: number | bigint;
          query_json: string;
        }
      | undefined;
    if (row === undefined) return null;
    return {
      view_key: read_number(row.view_key, 0),
      view_id: read_string(row.view_id, ""),
      row_count: read_number(row.row_count, 0),
      query_json: read_string(row.query_json, ""),
    };
  }

  private read_active_view_row(): { view_key: number; view_id: string } | null {
    const row = this.db
      .prepare(
        `SELECT v.view_key AS view_key, v.view_id AS view_id
         FROM query_view v
         JOIN query_view_state s ON s.singleton = 1 AND s.active_view_key = v.view_key
         WHERE v.generation_key = ? AND v.status = 'active'`,
      )
      .get(this.generation_key) as { view_key: number | bigint; view_id: string } | undefined;
    return row === undefined
      ? null
      : { view_key: read_number(row.view_key, 0), view_id: read_string(row.view_id, "") };
  }

  private read_view_member_row_ids(view_key: number, start: number, count: number): string[] {
    if (count <= 0) return [];
    this.stmt_read_view_member_row_keys ??= this.db.prepare(
      `SELECT vm.row_key AS row_key
       FROM query_view_member vm
       WHERE vm.view_key = ? AND vm.ordinal >= ?
       ORDER BY vm.ordinal LIMIT ?`,
    );
    const rows = this.stmt_read_view_member_row_keys.all(view_key, start, count) as {
      row_key: number | bigint;
    }[];
    if (rows.length === 0) return [];
    const row_keys: number[] = [];
    const fallback_row_keys: number[] = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row_key = read_number(rows[index]!.row_key, 0);
      row_keys.push(row_key);
      if (row_key <= 0) fallback_row_keys.push(row_key);
    }
    if (fallback_row_keys.length === 0) {
      // 条目行满足 `row_key > 0` 且公开 `row_id === String(row_key)`，直接免去 1:1 回查 `query_row`。
      const row_ids: string[] = [];
      for (let index = 0; index < row_keys.length; index += 1) {
        row_ids.push(String(row_keys[index]!));
      }
      return row_ids;
    }
    const page_id_by_key = new Map<number, string>();
    for (const chunk of chunk_values(fallback_row_keys, BULK_READ_CHUNK)) {
      const key_clause = build_integer_set_clause("rp.row_key", chunk);
      const page_rows = this.db
        .prepare(
          `SELECT rp.row_key AS row_key, rp.kind_rank AS kind_rank,
             rp.file_key AS file_key, rp.position AS position
           FROM query_row rp
           WHERE rp.generation_key = ? AND ${key_clause.sql}`,
        )
        .all(this.generation_key, ...key_clause.params) as {
        row_key: number | bigint;
        kind_rank: number | bigint;
        file_key: number | bigint;
        position: number | bigint;
      }[];
      for (const page_row of page_rows) {
        page_id_by_key.set(read_number(page_row.row_key, 0), this.read_public_row_id(page_row));
      }
    }
    const row_ids: string[] = [];
    for (let index = 0; index < row_keys.length; index += 1) {
      const row_key = row_keys[index]!;
      if (row_key > 0) {
        row_ids.push(String(row_key));
      } else {
        const public_id = page_id_by_key.get(row_key);
        if (public_id !== undefined) row_ids.push(public_id);
      }
    }
    return row_ids;
  }

  private resolve_view_member_index(view_key: number, row_id: string): number | undefined {
    const item_row_key = parse_view_item_row_key(row_id);
    if (item_row_key !== null) {
      const row = this.db
        .prepare("SELECT ordinal FROM query_view_member WHERE view_key = ? AND row_key = ?")
        .get(view_key, item_row_key) as { ordinal: number | bigint } | undefined;
      return row === undefined ? undefined : read_number(row.ordinal, 0);
    }

    const page = parse_view_page_row_id(row_id);
    if (page === null) return undefined;
    const row = this.db
      .prepare(
        `SELECT vm.ordinal AS ordinal
         FROM query_file f
         JOIN query_row rp ON rp.generation_key = f.generation_key AND rp.file_key = f.file_key
         JOIN query_view_member vm ON vm.view_key = ? AND vm.row_key = rp.row_key
         WHERE f.generation_key = ? AND f.file_path = ? AND f.internal_file_path IS NULL
           AND rp.kind_rank = 1 AND rp.position = ?`,
      )
      .get(view_key, this.generation_key, page.file_path, page.page) as
      | { ordinal: number | bigint }
      | undefined;
    return row === undefined ? undefined : read_number(row.ordinal, 0);
  }

  private create_view_build_cursor(
    filters: ProofreadingFilterOptions,
    sort_state: ProofreadingSortState | null,
  ): ViewBuildCursor {
    const context = create_proofreading_filter_context({ filters });
    const single_status_key = this.resolve_single_non_processed_status_key(context.outcome_set);
    if (sort_state?.column_id === "status") {
      if (single_status_key !== null) {
        const file = this.build_file_clause(context.files, "rp");
        const glossary = this.build_glossary_clause(context, "rp");
        if (!file.empty && !glossary.empty && file.sql === "" && glossary.sql === "") {
          return {
            kind: "status",
            status_keys: [single_status_key],
            group_index: 0,
            last: null,
            omit_where: true,
          };
        }
      }
      return {
        kind: "status",
        status_keys: this.read_status_order(sort_state.direction).map(
          (status) => status.status_key,
        ),
        group_index: 0,
        last: null,
      };
    }
    if (sort_state?.column_id === "file") {
      return {
        kind: "file_groups",
        groups: this.build_file_group_targets(
          context.files,
          sort_state.direction === "descending" ? "file_desc" : "file_asc",
        ),
        group_index: 0,
        last: null,
      };
    }
    if (context.files !== null) {
      return {
        kind: "file_groups",
        groups: this.build_file_group_targets(context.files, "natural"),
        group_index: 0,
        last: null,
      };
    }
    // 无文件与术语条件且单选内置非 PROCESSED 状态时，直接按 `query_row_status_sort` 覆盖索引步进，
    // 跳过全代无关状态行与 `outcome_mask` 评估（典型如 438k 行 `RULE_SKIPPED`）。
    if (single_status_key !== null) {
      const glossary = this.build_glossary_clause(context, "rp");
      if (!glossary.empty && glossary.sql === "") {
        return {
          kind: "status",
          status_keys: [single_status_key],
          group_index: 0,
          last: null,
          omit_where: true,
        };
      }
    }
    return { kind: "natural", last: null };
  }

  /** 搜索状态沿用共享 matcher；非法正则保持非过滤，并由窗口返回诊断信息。 */
  private create_search_build_state(
    search: ProofreadingQueryAdapterSearchQuery | undefined,
  ): SearchBuildState | null {
    if (search === undefined) return null;
    const matcher = create_text_keywords_matcher({
      keywords: search.keywords,
      is_regex: search.is_regex,
      case_sensitive: search.case_sensitive === true,
    });
    const active = matcher.keywords.length > 0 && matcher.invalid_regex === null;
    return {
      matcher,
      scope: search.scope,
      active,
      literal_prefilter: build_literal_search_prefilter(search, matcher, active),
    };
  }

  private create_text_sort_build_state(
    sort_state: ProofreadingSortState | null,
  ): TextSortBuildState | null {
    if (sort_state === null || (sort_state.column_id !== "src" && sort_state.column_id !== "dst")) {
      return null;
    }
    return {
      column: sort_state.column_id,
      descending: sort_state.direction === "descending",
      table_name: "",
      phase: "scan",
      buffer: [],
      next_run_id: 0,
      run_ids: [],
      run_rows: new Map(),
      run_chars: new Map(),
      workspace_rows: 0,
      workspace_chars: 0,
      merge_cursors: null,
      workspace_active: false,
    };
  }

  private require_text_source(): {
    source: ProofreadingTextSource;
    identity: ProofreadingTextIdentity;
  } {
    const source = this.text_source;
    const identity = this.text_identity;
    if (source === null || identity === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_text_source_missing" },
      });
    }
    return { source, identity };
  }

  /** 缺源说明评估修订与正文源不一致；不能当作空文本继续搜索或排序。 */
  private require_item_text(item_id: number): ProofreadingItemText {
    const { source, identity } = this.require_text_source();
    const text = source.readItemText(item_id, identity);
    if (text === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_item_text_missing", item_id },
      });
    }
    return text;
  }

  /**
   * 批次正文读取优先调用 `readItemTexts` 一次展开稀疏 id，显著降低搜索/正文排序的逐行读取开销；
   * 仅实现单条读取的测试桩自动回退到 `require_item_text`。
   */
  private create_batch_item_text_lookup(
    rows: readonly ViewBatchRow[],
  ): (item_id: number) => ProofreadingItemText {
    const { source, identity } = this.require_text_source();
    if (typeof source.readItemTexts !== "function") {
      return (item_id) => this.require_item_text(item_id);
    }
    const item_ids: number[] = [];
    for (const row of rows) {
      if (row.kind_rank === ITEM_KIND_RANK) item_ids.push(row.row_key);
    }
    const text_map =
      item_ids.length === 0
        ? new Map<number, ProofreadingItemText>()
        : source.readItemTexts(item_ids, identity);
    return (item_id) => {
      const text = text_map.get(item_id);
      if (text === undefined) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_item_text_missing", item_id },
        });
      }
      return text;
    };
  }

  /**
   * 字面量搜索专用批次正文读取：当正文源支持原始 JSON 预过滤且搜索条件安全时，
   * 确定不命中的行直接返回 `null`（跳过 `JSON.parse`），缺失条目仍显式抛错；
   * 否则回退到常规 `create_batch_item_text_lookup`。
   */
  private create_search_batch_item_text_lookup(
    rows: readonly ViewBatchRow[],
    search: SearchBuildState,
  ): (item_id: number) => ProofreadingItemText | null {
    const prefilter = search.literal_prefilter;
    if (prefilter === null) {
      return this.create_batch_item_text_lookup(rows);
    }
    const { source, identity } = this.require_text_source();
    if (typeof source.readItemTextsForLiteralSearch !== "function") {
      return this.create_batch_item_text_lookup(rows);
    }
    const item_ids: number[] = [];
    for (const row of rows) {
      if (row.kind_rank === ITEM_KIND_RANK) item_ids.push(row.row_key);
    }
    if (item_ids.length === 0) {
      return () => null;
    }
    const result = source.readItemTextsForLiteralSearch(item_ids, prefilter, identity);
    if (result.missing_item_id !== null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "proofreading_query_adapter_item_text_missing",
          item_id: result.missing_item_id,
        },
      });
    }
    return (item_id) => result.candidates.get(item_id) ?? null;
  }

  /**
   * 单选内置非 PROCESSED 状态（如 `LANGUAGE_SKIPPED`、`RULE_SKIPPED`）时，
   * 行状态与 outcome 一一对应，可直接走覆盖索引 `query_row_status_sort`。
   */
  private resolve_single_non_processed_status_key(
    outcome_set: ReadonlySet<string> | null,
  ): number | null {
    if (outcome_set === null || outcome_set.size !== 1) return null;
    const [code] = outcome_set;
    if (code === undefined || !NON_PROCESSED_STATUS_CODES.has(code)) return null;
    return this.status_key_by_status.get(code) ?? null;
  }

  private throw_if_aborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted === true) {
      throw new AppError("runtime.cancelled", {
        diagnostic_context: { reason: "proofreading_query_adapter_view_cancelled" },
      });
    }
  }

  /** SQL 快查只承担筛选/自然序/文件/状态排序；文本搜索与正文排序必须走视图构建。 */
  private is_text_query(query: ProofreadingQueryAdapterListQuery): boolean {
    return (
      query.search !== undefined ||
      query.sort_state?.column_id === "src" ||
      query.sort_state?.column_id === "dst"
    );
  }

  private assert_sql_query_supports_text(
    query: ProofreadingQueryAdapterListQuery,
    operation: string,
  ): void {
    if (this.is_text_query(query)) {
      throw new AppError("request.validation_failed", {
        diagnostic_context: {
          reason: "proofreading_query_adapter_text_query_requires_view",
          operation,
        },
      });
    }
  }

  private is_view_candidate_current(view_key: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 AS found FROM query_view v
           JOIN query_view_state s ON s.singleton = 1 AND s.candidate_view_key = v.view_key
           WHERE v.view_key = ? AND v.generation_key = ? AND v.status = 'candidate'`,
        )
        .get(view_key, this.generation_key) !== undefined
    );
  }

  private require_view_candidate_current(view_key: number): void {
    if (!this.is_view_candidate_current(view_key)) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
      });
    }
  }

  /**
   * 解析高选择性驱动计划（“仅术语缺失”或“低基数 outcome”）：
   * - 纯 SQL 视图可直接凭此计划在 SQLite 内一次完成定序与成员写入，避免 JS 对象分配与逐行插入；
   * - 搜索与正文排序则借 `materialize_selective_prefetch_rows` 拉取有序候选集合复用。
   * 宽结果集返回 `null`，沿用覆盖索引分批扫描路径。
   */
  private resolve_selective_driver(filters: ProofreadingFilterOptions): SelectiveDriverPlan | null {
    const context = create_proofreading_filter_context({ filters });
    const file = this.build_file_clause(context.files, "rp");
    if (file.empty) return { kind: "empty" };
    const outcome = this.build_outcome_clause(context, "rp");
    if (outcome.empty) return { kind: "empty" };
    const glossary = this.build_glossary_clause(context, "rp");
    if (glossary.empty) return { kind: "empty" };

    const file_sql = file.sql === "" ? "" : ` AND ${file.sql}`;
    const outcome_sql = outcome.sql === "" ? "" : ` AND ${outcome.sql}`;
    const glossary_sql = glossary.sql === "" ? "" : ` AND ${glossary.sql}`;

    // 驱动 1：仅看术语缺失条目时，直接从部分覆盖索引 `query_glossary_entry_miss` 驱动。
    if (context.glossary_filter_enabled && !context.include_without_glossary_miss) {
      const entry_keys = [...context.glossary_entry_id_set]
        .map((entry_id) => this.entry_key_by_entry_id.get(entry_id))
        .filter((key): key is number => key !== undefined);
      if (entry_keys.length === 0) return { kind: "empty" };
      const entry_clause = build_integer_set_clause("g.entry_key", entry_keys);
      const probe = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT DISTINCT g.row_key FROM query_glossary g
               INDEXED BY query_glossary_entry_miss
             WHERE g.generation_key = ? AND g.has_miss = 1 AND ${entry_clause.sql}
             LIMIT ${MAX_OUTCOME_PREFETCH_ROWS + 1}
           )`,
        )
        .get(this.generation_key, ...entry_clause.params);
      const probe_count = read_number(probe?.count, 0);
      if (probe_count === 0) return { kind: "empty" };
      if (probe_count <= MAX_OUTCOME_PREFETCH_ROWS) {
        return {
          kind: "glossary",
          from_join_sql: `FROM (SELECT DISTINCT g.row_key FROM query_glossary g
                 INDEXED BY query_glossary_entry_miss
               WHERE g.generation_key = ? AND g.has_miss = 1 AND ${entry_clause.sql}) k
          JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key`,
          from_join_params: [this.generation_key, ...entry_clause.params, this.generation_key],
          where_sql: `WHERE rp.kind_rank = 0 AND rp.has_glossary_miss = 1${file_sql}${outcome_sql}`,
          where_params: [...file.params, ...outcome.params],
        };
      }
    }

    // 驱动 2：选择性 outcome 驱动（仅当 outcome 条件实际收窄结果集时启用，全选直接走覆盖索引批写）。
    if (outcome.sql === "") return null;
    const outcome_set = context.outcome_set;
    if (outcome_set === null || outcome_set.size === 0) return null;
    const outcome_keys = [...outcome_set]
      .map((code) => this.outcome_key_by_code.get(code))
      .filter((key): key is number => key !== undefined);
    if (outcome_keys.length === 0) return { kind: "empty" };
    const outcome_counts = this.read_outcome_counts();
    let upper_bound = 0;
    // 任一单个已选 outcome 本身就超出上限时，无需再跑 `LIMIT 32769` 探针。
    for (const key of outcome_keys) {
      const count = outcome_counts.get(key) ?? 0;
      if (count > MAX_OUTCOME_PREFETCH_ROWS) return null;
      upper_bound += count;
    }
    if (upper_bound === 0) return { kind: "empty" };

    // 单个 outcome_key 在 `query_row_outcome` 主键下天然唯一，且基数已由 `outcome_counts` 证实 <= 上限，
    // 直接免去探针与 `DISTINCT` 临时排序；内置非 PROCESSED 状态更可直接走 `query_row_status_sort` 覆盖索引。
    if (outcome_keys.length === 1) {
      const single_status_key = this.resolve_single_non_processed_status_key(outcome_set);
      if (single_status_key !== null) {
        return {
          kind: "outcome",
          from_join_sql: "FROM query_row rp",
          from_join_params: [],
          where_sql: `WHERE rp.generation_key = ? AND rp.status_key = ?${file_sql}${glossary_sql}`,
          where_params: [
            this.generation_key,
            single_status_key,
            ...file.params,
            ...glossary.params,
          ],
        };
      }
      return {
        kind: "outcome",
        from_join_sql: `FROM query_row_outcome k INDEXED BY query_row_outcome_code
          JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key`,
        from_join_params: [this.generation_key],
        where_sql: `WHERE k.generation_key = ? AND k.outcome_key = ?${file_sql}${glossary_sql}`,
        where_params: [this.generation_key, outcome_keys[0]!, ...file.params, ...glossary.params],
      };
    }

    const outcome_key_clause = build_integer_set_clause("o.outcome_key", outcome_keys);
    if (outcome_key_clause.empty) return { kind: "empty" };

    // 仅当各 outcome 计数和可能超出上限时，才运行 `LIMIT 32769` 去重并集探针。
    if (upper_bound > MAX_OUTCOME_PREFETCH_ROWS) {
      const probe = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM (
             SELECT DISTINCT o.row_key FROM query_row_outcome o
               INDEXED BY query_row_outcome_code
             WHERE o.generation_key = ? AND ${outcome_key_clause.sql}
             LIMIT ${MAX_OUTCOME_PREFETCH_ROWS + 1}
           )`,
        )
        .get(this.generation_key, ...outcome_key_clause.params);
      const probe_count = read_number(probe?.count, 0);
      if (probe_count > MAX_OUTCOME_PREFETCH_ROWS) return null;
      if (probe_count === 0) return { kind: "empty" };
    }

    return {
      kind: "outcome",
      from_join_sql: `FROM (SELECT DISTINCT o.row_key FROM query_row_outcome o
             INDEXED BY query_row_outcome_code
           WHERE o.generation_key = ? AND ${outcome_key_clause.sql}) k
      JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key`,
      from_join_params: [this.generation_key, ...outcome_key_clause.params, this.generation_key],
      where_sql: `WHERE 1 = 1${file_sql}${glossary_sql}`,
      where_params: [...file.params, ...glossary.params],
    };
  }

  /** 将已确认不超过预取上限的选择性驱动物化为有序行列表（供搜索、正文排序或小批步进消费）。 */
  private materialize_selective_prefetch_rows(
    plan: ActiveSelectiveDriverPlan,
    sort_state: ProofreadingSortState | null,
  ): ViewBatchRow[] {
    const rows = this.db
      .prepare(
        `SELECT rp.file_order AS file_order, rp.position AS position,
           rp.kind_rank AS kind_rank, rp.row_key AS row_key, rp.path_rank AS path_rank,
           rp.file_key AS file_key, rp.status_key AS status_key
         ${plan.from_join_sql}
         ${plan.where_sql}`,
      )
      .all(...plan.from_join_params, ...plan.where_params) as PrefetchedViewRow[];
    return this.sort_prefetched_rows(rows, sort_state);
  }

  /** 为纯 SQL 选择性视图生成 `ROW_NUMBER() OVER (ORDER BY ...)` 排序表达式。 */
  private build_selective_sql_order_clause(sort_state: ProofreadingSortState | null): string {
    if (sort_state?.column_id === "file") {
      const order = sort_state.direction === "descending" ? "DESC" : "ASC";
      return `rp.path_rank ${order}, ${this.natural_order_clause("rp")}`;
    }
    if (sort_state?.column_id === "status") {
      const order = sort_state.direction === "descending" ? "DESC" : "ASC";
      return `qs.sort_rank ${order}, qs.status_key ${order}, ${this.natural_order_clause("rp")}`;
    }
    return this.natural_order_clause("rp");
  }

  private sort_prefetched_rows(
    raw_rows: readonly PrefetchedViewRow[],
    sort_state: ProofreadingSortState | null,
  ): ViewBatchRow[] {
    const normalized = raw_rows.map((row) => ({
      ...this.read_view_batch_row(row),
      status_key: read_number(row.status_key, 0),
    }));
    const compare_natural = (left: ViewBatchRow, right: ViewBatchRow): number =>
      left.file_order - right.file_order ||
      left.position - right.position ||
      left.kind_rank - right.kind_rank ||
      left.row_key - right.row_key;

    if (sort_state?.column_id === "file") {
      const descending = sort_state.direction === "descending";
      normalized.sort((left, right) => {
        const diff = left.path_rank - right.path_rank;
        if (diff !== 0) return descending ? -diff : diff;
        return compare_natural(left, right);
      });
    } else if (sort_state?.column_id === "status") {
      const rank_by_status_key = new Map(
        this.read_status_order(sort_state.direction).map(
          (status, index) => [status.status_key, index] as const,
        ),
      );
      normalized.sort((left, right) => {
        const diff =
          (rank_by_status_key.get(left.status_key) ?? Number.MAX_SAFE_INTEGER) -
          (rank_by_status_key.get(right.status_key) ?? Number.MAX_SAFE_INTEGER);
        if (diff !== 0) return diff;
        return compare_natural(left, right);
      });
    } else {
      normalized.sort(compare_natural);
    }
    return normalized;
  }

  /** 为单个文件分组生成覆盖索引友好的 scope 条件（单键用 `query_row_file`，多键用 `query_row_natural`）。 */
  private build_file_group_scope(
    group: FileGroupTarget,
    alias: string,
  ): { sql: string; params: SqlValue[] } {
    if (group.file_keys.length === 1) {
      return { sql: `${alias}.file_key = ?`, params: [group.file_keys[0]!] };
    }
    if (group.all_keys_selected) {
      return { sql: `${alias}.file_order = ?`, params: [group.file_order] };
    }
    const key_clause = build_integer_set_clause(`${alias}.file_key`, group.file_keys);
    return {
      sql: `${alias}.file_order = ? AND ${key_clause.sql}`,
      params: [group.file_order, ...key_clause.params],
    };
  }

  private read_next_view_batch(
    state: ViewBuildState,
    limit: number,
  ): { rows: ViewBatchRow[]; cursor: ViewBuildCursor; empty: boolean } {
    if (state.prefetched_rows !== null) {
      const rows = state.prefetched_rows.slice(
        state.prefetched_offset,
        state.prefetched_offset + limit,
      );
      state.prefetched_offset += rows.length;
      return { rows, cursor: state.cursor, empty: rows.length === 0 };
    }

    if (state.cursor.kind === "file_groups") {
      const non_file_where = this.build_non_file_filter_where(state.normalized_filters, "rp");
      if (non_file_where.empty) {
        return { rows: [], cursor: state.cursor, empty: true };
      }
      const cursor = state.cursor;
      const rows: ViewBatchRow[] = [];
      let group_index = cursor.group_index;
      let last = cursor.last;
      while (rows.length < limit && group_index < cursor.groups.length) {
        const remaining = limit - rows.length;
        const group = cursor.groups[group_index]!;
        const scope = this.build_file_group_scope(group, "rp");
        const cursor_sql =
          last === null ? "" : " AND (rp.position, rp.kind_rank, rp.row_key) > (?, ?, ?)";
        const params: SqlValue[] = [
          this.generation_key,
          ...scope.params,
          ...non_file_where.params,
          ...(last === null ? [] : [last.position, last.kind_rank, last.row_key]),
          remaining,
        ];
        const group_rows = this.db
          .prepare(
            // `file_order` 与 `path_rank` 在组内恒定；只查覆盖索引 `query_row_file`/`query_row_natural` 的列避免回表。
            `SELECT rp.position AS position, rp.kind_rank AS kind_rank,
               rp.row_key AS row_key, rp.file_key AS file_key
             FROM query_row rp
             WHERE rp.generation_key = ? AND ${scope.sql}${non_file_where.sql}${cursor_sql}
             ORDER BY rp.position ASC, rp.kind_rank ASC, rp.row_key ASC LIMIT ?`,
          )
          .all(...params) as Array<
          Pick<ViewBatchRow, "position" | "kind_rank" | "row_key" | "file_key">
        >;
        if (group_rows.length === 0) {
          group_index += 1;
          last = null;
          continue;
        }
        rows.push(
          ...group_rows.map((row) =>
            this.read_view_batch_row({
              ...row,
              file_order: group.file_order,
              path_rank: group.path_rank,
            }),
          ),
        );
        const last_row = rows[rows.length - 1]!;
        last = {
          position: last_row.position,
          kind_rank: last_row.kind_rank,
          row_key: last_row.row_key,
        };
        if (group_rows.length < remaining) {
          group_index += 1;
          last = null;
        }
      }
      return {
        rows,
        cursor: { kind: "file_groups", groups: cursor.groups, group_index, last },
        empty: rows.length === 0,
      };
    }

    const where =
      state.cursor.kind === "status" && state.cursor.omit_where === true
        ? { sql: "", params: [] as SqlValue[], empty: false }
        : this.build_filter_where(state.normalized_filters, "rp");
    if (where.empty) {
      return { rows: [], cursor: state.cursor, empty: true };
    }

    if (state.cursor.kind === "status") {
      const cursor = state.cursor;
      const rows: ViewBatchRow[] = [];
      let group_index = cursor.group_index;
      let last = cursor.last;
      while (rows.length < limit && group_index < cursor.status_keys.length) {
        const remaining = limit - rows.length;
        const status_key = cursor.status_keys[group_index]!;
        const cursor_sql =
          last === null
            ? ""
            : " AND (rp.file_order, rp.position, rp.kind_rank, rp.row_key) > (?, ?, ?, ?)";
        const params: SqlValue[] = [
          this.generation_key,
          ...where.params,
          status_key,
          ...(last === null ? [] : [last.file_order, last.position, last.kind_rank, last.row_key]),
          remaining,
        ];
        const group_rows = this.db
          .prepare(
            `SELECT rp.file_order AS file_order, rp.position AS position,
               rp.kind_rank AS kind_rank, rp.row_key AS row_key, rp.path_rank AS path_rank,
               rp.file_key AS file_key
             FROM query_row rp
             WHERE rp.generation_key = ?${where.sql} AND rp.status_key = ?${cursor_sql}
             ORDER BY ${this.natural_order_clause("rp")} LIMIT ?`,
          )
          .all(...params) as ViewBatchRow[];
        if (group_rows.length === 0) {
          group_index += 1;
          last = null;
          continue;
        }
        rows.push(...group_rows.map((row) => this.read_view_batch_row(row)));
        const last_row = rows[rows.length - 1]!;
        last = {
          file_order: last_row.file_order,
          position: last_row.position,
          kind_rank: last_row.kind_rank,
          row_key: last_row.row_key,
        };
        if (group_rows.length < remaining) {
          group_index += 1;
          last = null;
        }
      }
      return {
        rows,
        cursor: {
          kind: "status",
          status_keys: cursor.status_keys,
          group_index,
          last,
          ...(cursor.omit_where === true ? { omit_where: true } : {}),
        },
        empty: rows.length === 0,
      };
    }

    const last = state.cursor.last;
    const cursor_sql =
      last === null
        ? ""
        : " AND (rp.file_order, rp.position, rp.kind_rank, rp.row_key) > (?, ?, ?, ?)";
    const params: SqlValue[] = [
      this.generation_key,
      ...where.params,
      ...(last === null ? [] : [last.file_order, last.position, last.kind_rank, last.row_key]),
      limit,
    ];
    const rows = (
      this.db
        .prepare(
          // 自然序批读调用方不消费 `path_rank`；去掉该列使扫描留在覆盖索引 `query_row_natural` 内。
          `SELECT rp.file_order AS file_order, rp.position AS position,
             rp.kind_rank AS kind_rank, rp.row_key AS row_key, rp.file_key AS file_key
           FROM query_row rp
           WHERE rp.generation_key = ?${where.sql}${cursor_sql}
           ORDER BY ${this.natural_order_clause("rp")} LIMIT ?`,
        )
        .all(...params) as Array<Omit<ViewBatchRow, "path_rank">>
    ).map((row) => this.read_view_batch_row({ ...row, path_rank: 0 }));
    const next_last = rows.length === 0 ? last : rows[rows.length - 1]!;
    return {
      rows,
      cursor: {
        kind: "natural",
        last:
          next_last === null
            ? null
            : {
                file_order: next_last.file_order,
                position: next_last.position,
                kind_rank: next_last.kind_rank,
                row_key: next_last.row_key,
              },
      },
      empty: rows.length === 0,
    };
  }

  private read_view_batch_row(row: ViewBatchRow): ViewBatchRow {
    return {
      file_order: read_number(row.file_order, 0),
      position: read_number(row.position, 0),
      kind_rank: read_number(row.kind_rank, 0),
      row_key: read_number(row.row_key, 0),
      path_rank: read_number(row.path_rank, 0),
      file_key: read_number(row.file_key, 0),
    };
  }

  private append_view_batch(state: ViewBuildState, batch_size?: number): number {
    // 候选声明的上限是本次构建的输入批次上限；显式传更大的批次也不能绕过小批路径。
    const limit = Math.min(normalize_view_batch_size(batch_size), state.batch_size);
    this.assert_view_current(state);
    if (state.finished) return 0;
    if (state.text_sort !== null) return this.append_text_sort_batch(state, limit);
    if (state.search?.active === true) return this.append_search_view_batch(state, limit);
    return this.append_plain_view_batch(state, limit);
  }

  private append_plain_view_batch(state: ViewBuildState, limit: number): number {
    if (state.selective_sql_plan !== null) {
      return this.append_selective_sql_view_batch(state, limit, state.selective_sql_plan);
    }

    if (state.prefetched_rows !== null) {
      // 预取行已按目标顺序排好；会话用候选声明的上限一次写完，避免小批提交反复写 WAL。
      const rows = state.prefetched_rows.slice(state.written, state.written + limit);
      if (rows.length === 0) {
        state.finished = true;
        return 0;
      }
      this.write_view_members(state, rows);
      if (state.written >= state.prefetched_rows.length) state.finished = true;
      return rows.length;
    }

    if (state.cursor.kind === "natural") {
      return this.append_natural_view_batch(state, limit, state.cursor);
    }
    if (state.cursor.kind === "file_groups") {
      return this.append_file_groups_view_batch(state, limit, state.cursor);
    }
    return this.append_status_view_batch(state, limit, state.cursor);
  }

  /**
   * 纯 SQL 选择性视图单次落盘：成员数已由高选择性索引证实 <= 32,768，直接在 SQLite 内完成
   * `ROW_NUMBER() OVER (ORDER BY ...)` 定序与 `INSERT INTO query_view_member`，省去 JS 对象封送、
   * 内存排序与逐行写入的往返开销；若调用方显式指定小于上限的步进批次，再回退为一次预取后分块写入。
   */
  private append_selective_sql_view_batch(
    state: ViewBuildState,
    limit: number,
    plan: ActiveSelectiveDriverPlan,
  ): number {
    if (limit < MAX_OUTCOME_PREFETCH_ROWS) {
      state.prefetched_rows = this.materialize_selective_prefetch_rows(
        plan,
        state.query.sort_state,
      );
      state.selective_sql_plan = null;
      const rows = state.prefetched_rows.slice(state.written, state.written + limit);
      if (rows.length === 0) {
        state.finished = true;
        return 0;
      }
      this.write_view_members(state, rows);
      if (state.written >= state.prefetched_rows.length) state.finished = true;
      return rows.length;
    }

    const sort_state = state.query.sort_state;
    const status_join =
      sort_state?.column_id === "status"
        ? " JOIN query_status qs ON qs.generation_key = rp.generation_key AND qs.status_key = rp.status_key"
        : "";
    const order_clause = this.build_selective_sql_order_clause(sort_state);
    const sql = `INSERT INTO query_view_member (view_key, ordinal, row_key)
      SELECT ?, ROW_NUMBER() OVER (ORDER BY ${order_clause}) - 1, rp.row_key
      ${plan.from_join_sql}${status_join}
      ${plan.where_sql}`;

    const inserted = this.run_transaction("append_view_batch", () => {
      this.require_view_candidate_current(state.view_key);
      const count = read_number(
        this.db.prepare(sql).run(state.view_key, ...plan.from_join_params, ...plan.where_params)
          .changes,
        0,
      );
      if (count > 0) {
        const updated = this.db.prepare(SQL.update_candidate_row_count).run(count, state.view_key);
        if (read_number(updated.changes, 0) !== 1) {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
          });
        }
      }
      return count;
    });

    state.written = inserted;
    state.finished = true;
    state.selective_sql_plan = null;
    return inserted;
  }

  /**
   * 按文件分组在 SQL 内编号并整批写入（16,384 行/批）：每组直接扫 `query_row_file` 或
   * `query_row_natural` 覆盖索引，避免文件列排序（尤其降序）退化为临时排序或回表。
   */
  private append_file_groups_view_batch(
    state: ViewBuildState,
    limit: number,
    cursor: FileGroupsViewBuildCursor,
  ): number {
    const non_file_where = this.build_non_file_filter_where(state.normalized_filters, "rp");
    if (non_file_where.empty || cursor.group_index >= cursor.groups.length) {
      state.finished = true;
      return 0;
    }
    const written_before = state.written;
    const result = this.run_transaction("append_view_batch", () => {
      this.require_view_candidate_current(state.view_key);
      let inserted_total = 0;
      let group_index = cursor.group_index;
      let last = cursor.last;

      while (inserted_total < limit && group_index < cursor.groups.length) {
        const remaining = limit - inserted_total;
        const group = cursor.groups[group_index]!;
        const scope = this.build_file_group_scope(group, "rp");
        const cursor_sql =
          last === null ? "" : " AND (rp.position, rp.kind_rank, rp.row_key) > (?, ?, ?)";
        const sql = `INSERT INTO query_view_member (view_key, ordinal, row_key)
          SELECT ?, ? + ROW_NUMBER() OVER (
            ORDER BY batch.position, batch.kind_rank, batch.row_key
          ) - 1, batch.row_key
          FROM (
            SELECT rp.position AS position, rp.kind_rank AS kind_rank, rp.row_key AS row_key
            FROM query_row rp
            WHERE rp.generation_key = ? AND ${scope.sql}${non_file_where.sql}${cursor_sql}
            ORDER BY rp.position ASC, rp.kind_rank ASC, rp.row_key ASC LIMIT ?
          ) AS batch`;
        const inserted = read_number(
          this.db
            .prepare(sql)
            .run(
              state.view_key,
              written_before + inserted_total,
              this.generation_key,
              ...scope.params,
              ...non_file_where.params,
              ...(last === null ? [] : [last.position, last.kind_rank, last.row_key]),
              remaining,
            ).changes,
          0,
        );
        inserted_total += inserted;
        if (inserted < remaining) {
          group_index += 1;
          last = null;
          continue;
        }
        const last_row = this.db
          .prepare(SQL.read_view_member_last_natural_key)
          .get(this.generation_key, state.view_key, written_before + inserted_total - 1) as
          | {
              position: number | bigint;
              kind_rank: number | bigint;
              row_key: number | bigint;
            }
          | undefined;
        if (last_row === undefined) {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: { reason: "proofreading_query_adapter_view_member_invalid" },
          });
        }
        last = {
          position: read_number(last_row.position, 0),
          kind_rank: read_number(last_row.kind_rank, 0),
          row_key: read_number(last_row.row_key, 0),
        };
        break;
      }

      if (inserted_total > 0) {
        const updated = this.db
          .prepare(SQL.update_candidate_row_count)
          .run(written_before + inserted_total, state.view_key);
        if (read_number(updated.changes, 0) !== 1) {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
          });
        }
      }
      return { inserted_total, group_index, last };
    });

    state.written = written_before + result.inserted_total;
    state.cursor = {
      kind: "file_groups",
      groups: cursor.groups,
      group_index: result.group_index,
      last: result.last,
    };
    if (result.inserted_total === 0 || result.group_index >= cursor.groups.length) {
      state.finished = true;
    }
    return result.inserted_total;
  }

  /**
   * 按状态分组在 SQL 内编号并整批写入（16,384 行/批）：每组直接扫 `query_row_status_sort`，
   * 跨组写入仍合并在同一短事务内，大幅减少状态排序的事务与 JS 往返次数。
   */
  private append_status_view_batch(
    state: ViewBuildState,
    limit: number,
    cursor: StatusViewBuildCursor,
  ): number {
    const where =
      cursor.omit_where === true
        ? { sql: "", params: [] as SqlValue[], empty: false }
        : this.build_filter_where(state.normalized_filters, "rp");
    if (where.empty || cursor.group_index >= cursor.status_keys.length) {
      state.finished = true;
      return 0;
    }
    const written_before = state.written;
    const result = this.run_transaction("append_view_batch", () => {
      this.require_view_candidate_current(state.view_key);
      let inserted_total = 0;
      let group_index = cursor.group_index;
      let last = cursor.last;

      while (inserted_total < limit && group_index < cursor.status_keys.length) {
        const remaining = limit - inserted_total;
        const status_key = cursor.status_keys[group_index]!;
        const cursor_sql =
          last === null
            ? ""
            : " AND (rp.file_order, rp.position, rp.kind_rank, rp.row_key) > (?, ?, ?, ?)";
        const sql = `INSERT INTO query_view_member (view_key, ordinal, row_key)
          SELECT ?, ? + ROW_NUMBER() OVER (
            ORDER BY batch.file_order, batch.position, batch.kind_rank, batch.row_key
          ) - 1, batch.row_key
          FROM (
            SELECT rp.file_order AS file_order, rp.position AS position,
              rp.kind_rank AS kind_rank, rp.row_key AS row_key
            FROM query_row rp
            WHERE rp.generation_key = ?${where.sql} AND rp.status_key = ?${cursor_sql}
            ORDER BY ${this.natural_order_clause("rp")} LIMIT ?
          ) AS batch`;
        const inserted = read_number(
          this.db
            .prepare(sql)
            .run(
              state.view_key,
              written_before + inserted_total,
              this.generation_key,
              ...where.params,
              status_key,
              ...(last === null
                ? []
                : [last.file_order, last.position, last.kind_rank, last.row_key]),
              remaining,
            ).changes,
          0,
        );
        inserted_total += inserted;
        if (inserted < remaining) {
          group_index += 1;
          last = null;
          continue;
        }
        const last_row = this.db
          .prepare(SQL.read_view_member_last_natural_key)
          .get(this.generation_key, state.view_key, written_before + inserted_total - 1) as
          | {
              file_order: number | bigint;
              position: number | bigint;
              kind_rank: number | bigint;
              row_key: number | bigint;
            }
          | undefined;
        if (last_row === undefined) {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: { reason: "proofreading_query_adapter_view_member_invalid" },
          });
        }
        last = {
          file_order: read_number(last_row.file_order, 0),
          position: read_number(last_row.position, 0),
          kind_rank: read_number(last_row.kind_rank, 0),
          row_key: read_number(last_row.row_key, 0),
        };
        break;
      }

      if (inserted_total > 0) {
        const updated = this.db
          .prepare(SQL.update_candidate_row_count)
          .run(written_before + inserted_total, state.view_key);
        if (read_number(updated.changes, 0) !== 1) {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
          });
        }
      }
      return { inserted_total, group_index, last };
    });

    state.written = written_before + result.inserted_total;
    state.cursor = {
      kind: "status",
      status_keys: cursor.status_keys,
      group_index: result.group_index,
      last: result.last,
      ...(cursor.omit_where === true ? { omit_where: true } : {}),
    };
    if (result.inserted_total === 0 || result.group_index >= cursor.status_keys.length) {
      state.finished = true;
    }
    return result.inserted_total;
  }

  /**
   * 自然序宽视图在 SQL 内编号并整批写入：先用现有筛选与 keyset 游标 LIMIT 出窄批次，
   * 再以明确排序列加 `state.written` 生成 ordinal。编号只作用于该批，避免对整代排序。
   *
   * 成员、末游标所需键和候选计数在同一短事务内完成；`changes` 给出实际写入数，
   * 末行按 `(view_key, ordinal)` 精确读取，不依赖 `RETURNING` 顺序。JS 累计数与游标
   * 只在提交成功后推进，失败时整批回滚且候选仍可取消。
   */
  private append_natural_view_batch(
    state: ViewBuildState,
    limit: number,
    cursor: NaturalViewBuildCursor,
  ): number {
    const where = this.build_filter_where(state.normalized_filters, "rp");
    if (where.empty) {
      state.finished = true;
      return 0;
    }
    const last = cursor.last;
    const cursor_sql =
      last === null
        ? ""
        : " AND (rp.file_order, rp.position, rp.kind_rank, rp.row_key) > (?, ?, ?, ?)";
    const params: SqlValue[] = [
      ...where.params,
      ...(last === null ? [] : [last.file_order, last.position, last.kind_rank, last.row_key]),
      limit,
    ];
    const written_before = state.written;
    const sql = `INSERT INTO query_view_member (view_key, ordinal, row_key)
      SELECT ?, ? + ROW_NUMBER() OVER (
        ORDER BY batch.file_order, batch.position, batch.kind_rank, batch.row_key
      ) - 1, batch.row_key
      FROM (
        SELECT rp.file_order AS file_order, rp.position AS position,
          rp.kind_rank AS kind_rank, rp.row_key AS row_key
        FROM query_row rp
        WHERE rp.generation_key = ?${where.sql}${cursor_sql}
        ORDER BY ${this.natural_order_clause("rp")} LIMIT ?
      ) AS batch`;

    const result = this.run_transaction("append_view_batch", () => {
      this.require_view_candidate_current(state.view_key);
      const inserted = read_number(
        this.db.prepare(sql).run(state.view_key, written_before, this.generation_key, ...params)
          .changes,
        0,
      );
      if (inserted === 0) return { inserted, last: null };
      const last_row = this.db
        .prepare(SQL.read_view_member_last_natural_key)
        .get(this.generation_key, state.view_key, written_before + inserted - 1) as
        | {
            file_order: number | bigint;
            position: number | bigint;
            kind_rank: number | bigint;
            row_key: number | bigint;
          }
        | undefined;
      if (last_row === undefined) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_view_member_invalid" },
        });
      }
      const updated = this.db
        .prepare(SQL.update_candidate_row_count)
        .run(written_before + inserted, state.view_key);
      if (read_number(updated.changes, 0) !== 1) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
        });
      }
      return {
        inserted,
        last: {
          file_order: read_number(last_row.file_order, 0),
          position: read_number(last_row.position, 0),
          kind_rank: read_number(last_row.kind_rank, 0),
          row_key: read_number(last_row.row_key, 0),
        } satisfies NaturalSortKey,
      };
    });

    if (result.inserted === 0) {
      state.finished = true;
      return 0;
    }
    state.written = written_before + result.inserted;
    state.cursor = { kind: "natural", last: result.last };
    if (result.inserted < limit) state.finished = true;
    return result.inserted;
  }

  private append_search_view_batch(state: ViewBuildState, limit: number): number {
    const search = state.search;
    if (search === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_search_missing" },
      });
    }
    try {
      const selection = this.read_next_view_batch(state, limit);
      if (selection.empty) {
        state.finished = true;
        state.cursor = selection.cursor;
        return 0;
      }
      const read_item_text = this.create_search_batch_item_text_lookup(selection.rows, search);
      const matches = selection.rows.filter((row) =>
        this.row_matches_search(row, search, read_item_text),
      );
      this.write_view_members(state, matches);
      state.cursor = selection.cursor;
      if (selection.rows.length < limit) state.finished = true;
      // 返回已扫描行数而不是命中数；零命中批次不能提前结束调用方的拉取循环。
      return selection.rows.length;
    } catch (cause) {
      this.discard_view_candidate(state);
      throw cause;
    }
  }

  private append_text_sort_batch(state: ViewBuildState, limit: number): number {
    try {
      return this.advance_text_sort_build(state, limit);
    } catch (cause) {
      this.discard_view_candidate(state);
      throw cause;
    }
  }

  private advance_text_sort_build(state: ViewBuildState, limit: number): number {
    const text_sort = state.text_sort;
    if (text_sort === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_text_sort_missing" },
      });
    }
    if (text_sort.phase === "scan") {
      const scan_limit = Math.min(limit, this.text_sort_limits.scan_budget_rows);
      const selection = this.read_next_view_batch(state, scan_limit);
      if (selection.rows.length > 0) {
        const chunk_rows = this.text_sort_limits.chunk_rows;
        const active_search = state.search?.active === true ? state.search : null;
        const read_item_text =
          active_search !== null
            ? this.create_search_batch_item_text_lookup(selection.rows, active_search)
            : this.create_batch_item_text_lookup(selection.rows);
        const read_sort_item_text = (item_id: number): ProofreadingItemText => {
          const text = read_item_text(item_id);
          if (text === null) {
            throw new AppError("runtime.internal_invariant", {
              diagnostic_context: {
                reason: "proofreading_query_adapter_item_text_missing",
                item_id,
              },
            });
          }
          return text;
        };
        for (const row of selection.rows) {
          if (
            active_search !== null &&
            !this.row_matches_search(row, active_search, read_item_text)
          ) {
            continue;
          }
          text_sort.buffer.push(
            this.create_text_sort_row(row, text_sort.column, read_sort_item_text),
          );
          // 扫描批可以大于 chunk；达到块上限立即落盘，单次运行表不随扫描预算放大。
          if (text_sort.buffer.length >= chunk_rows) this.flush_text_sort_buffer(state);
        }
        state.cursor = selection.cursor;
      }
      if (selection.empty || selection.rows.length < scan_limit) {
        this.flush_text_sort_buffer(state);
        text_sort.phase = "merge";
      }
      if (selection.rows.length > 0) return selection.rows.length;
    }
    return this.advance_text_sort_merge(state, limit);
  }

  private advance_text_sort_merge(state: ViewBuildState, limit: number): number {
    const text_sort = state.text_sort;
    if (text_sort === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_text_sort_missing" },
      });
    }
    while (true) {
      if (text_sort.run_ids.length === 0) {
        this.finish_text_sort(state);
        return 0;
      }
      if (text_sort.run_ids.length > this.text_sort_limits.merge_fan_in) {
        const merged = this.merge_text_sort_group(state);
        if (merged > 0) return merged;
        continue;
      }
      const written = this.merge_text_sort_to_view(state, limit);
      if (written > 0) return written;
      if (state.finished) return 0;
      // 游标已空但运行表仍有记录属于内部不一致；结束候选而不是无界循环。
      this.finish_text_sort(state);
      return 0;
    }
  }

  private flush_text_sort_buffer(state: ViewBuildState): void {
    const text_sort = state.text_sort;
    if (text_sort === null || text_sort.buffer.length === 0) return;
    const rows = text_sort.buffer.toSorted((left, right) =>
      this.compare_text_sort_rows(state, left, right),
    );
    text_sort.buffer.length = 0;
    const run_id = text_sort.next_run_id++;
    const chars = rows.reduce((sum, row) => sum + row.sort_text.length, 0);
    this.assert_text_sort_budget(
      rows.length,
      chars,
      text_sort.workspace_rows,
      text_sort.workspace_chars,
    );
    this.ensure_text_sort_workspace(state);
    this.run_transaction("write_text_sort_run", () => {
      const insert = this.db.prepare(build_text_sort_insert_sql(text_sort.table_name));
      rows.forEach((row, ordinal) => {
        insert.run(
          run_id,
          ordinal,
          row.row_key,
          row.file_order,
          row.position,
          row.kind_rank,
          row.sort_text,
        );
      });
    });
    text_sort.run_ids.push(run_id);
    text_sort.run_rows.set(run_id, rows.length);
    text_sort.run_chars.set(run_id, chars);
    text_sort.workspace_rows += rows.length;
    text_sort.workspace_chars += chars;
  }

  private merge_text_sort_group(state: ViewBuildState): number {
    const text_sort = state.text_sort;
    if (text_sort === null) return 0;
    const fan_in = this.text_sort_limits.merge_fan_in;
    const source_ids = text_sort.run_ids.slice(0, fan_in);
    const source_rows = source_ids.reduce(
      (sum, run_id) => sum + (text_sort.run_rows.get(run_id) ?? 0),
      0,
    );
    const source_chars = source_ids.reduce(
      (sum, run_id) => sum + (text_sort.run_chars.get(run_id) ?? 0),
      0,
    );
    const target_id = text_sort.next_run_id++;
    // 归并期间源运行与新运行同时存在，预算必须覆盖这个峰值。
    this.assert_text_sort_budget(
      source_rows,
      source_chars,
      text_sort.workspace_rows,
      text_sort.workspace_chars,
    );
    this.ensure_text_sort_workspace(state);
    this.run_transaction("merge_text_sort_group", () => {
      const read = this.db.prepare(build_text_sort_read_sql(text_sort.table_name));
      const insert = this.db.prepare(build_text_sort_insert_sql(text_sort.table_name));
      const delete_run = this.db.prepare(build_text_sort_delete_sql(text_sort.table_name));
      const cursors = source_ids.map((run_id) => ({
        run_id,
        next_ordinal: 0,
        current: this.read_text_sort_row(read, run_id, 0),
      }));
      let ordinal = 0;
      while (true) {
        let best = -1;
        for (let index = 0; index < cursors.length; index += 1) {
          const current = cursors[index]!.current;
          if (current === null) continue;
          const best_row = best < 0 ? null : cursors[best]!.current;
          if (best_row === null || this.compare_text_sort_rows(state, current, best_row) < 0) {
            best = index;
          }
        }
        if (best < 0) break;
        const cursor = cursors[best]!;
        const row = cursor.current!;
        insert.run(
          target_id,
          ordinal,
          row.row_key,
          row.file_order,
          row.position,
          row.kind_rank,
          row.sort_text,
        );
        ordinal += 1;
        cursor.next_ordinal += 1;
        cursor.current = this.read_text_sort_row(read, cursor.run_id, cursor.next_ordinal);
      }
      for (const run_id of source_ids) delete_run.run(run_id);
    });

    for (const run_id of source_ids) {
      text_sort.run_rows.delete(run_id);
      text_sort.run_chars.delete(run_id);
    }
    text_sort.run_ids = [...text_sort.run_ids.slice(source_ids.length), target_id];
    text_sort.run_rows.set(target_id, source_rows);
    text_sort.run_chars.set(target_id, source_chars);
    // 源运行被等量合并结果替换，工作区总量不变；重叠峰值已在写入前校验。
    return source_rows;
  }

  private merge_text_sort_to_view(state: ViewBuildState, limit: number): number {
    const text_sort = state.text_sort;
    if (text_sort === null) return 0;
    if (text_sort.merge_cursors === null) {
      const read = this.db.prepare(build_text_sort_read_sql(text_sort.table_name));
      text_sort.merge_cursors = text_sort.run_ids.map((run_id) => ({
        run_id,
        next_ordinal: 0,
        current: this.read_text_sort_row(read, run_id, 0),
      }));
    }
    const read = this.db.prepare(build_text_sort_read_sql(text_sort.table_name));
    const merge_limit = Math.min(limit, this.text_sort_limits.chunk_rows);
    const rows: TextSortRow[] = [];
    for (let step = 0; step < merge_limit; step += 1) {
      let best: TextSortRunCursor | null = null;
      for (const cursor of text_sort.merge_cursors) {
        if (cursor.current === null) continue;
        if (
          best === null ||
          this.compare_text_sort_rows(state, cursor.current, best.current!) < 0
        ) {
          best = cursor;
        }
      }
      if (best === null) break;
      rows.push(best.current!);
      best.next_ordinal += 1;
      best.current = this.read_text_sort_row(read, best.run_id, best.next_ordinal);
    }
    this.write_view_members(state, rows);
    if (text_sort.merge_cursors.every((cursor) => cursor.current === null)) {
      this.finish_text_sort(state);
    }
    return rows.length;
  }

  private read_text_sort_row(
    read: StatementSync,
    run_id: number,
    ordinal: number,
  ): TextSortRow | null {
    const row = read.get(run_id, ordinal) as
      | {
          ordinal: number | bigint;
          row_key: number | bigint;
          file_order: number | bigint;
          position: number | bigint;
          kind_rank: number | bigint;
          sort_text: string;
        }
      | undefined;
    if (row === undefined) return null;
    return {
      row_key: read_number(row.row_key, 0),
      file_order: read_number(row.file_order, 0),
      position: read_number(row.position, 0),
      kind_rank: read_number(row.kind_rank, 0),
      sort_text: read_string(row.sort_text, ""),
    };
  }

  private compare_text_sort_rows(
    state: ViewBuildState,
    left: TextSortRow,
    right: TextSortRow,
  ): number {
    const text_result = compare_proofreading_text(left.sort_text, right.sort_text);
    if (text_result !== 0) {
      return state.text_sort?.descending === true ? -text_result : text_result;
    }
    // 降序只反转排序列，同值继续沿自然顺序兜底。
    return (
      left.file_order - right.file_order ||
      left.position - right.position ||
      left.kind_rank - right.kind_rank ||
      left.row_key - right.row_key
    );
  }

  private create_text_sort_row(
    row: ViewBatchRow,
    column: TextSortColumn,
    read_item_text: (item_id: number) => ProofreadingItemText,
  ): TextSortRow {
    let sort_text: string;
    if (row.kind_rank === ITEM_KIND_RANK) {
      sort_text = read_item_text(row.row_key)[column];
    } else {
      // 与 reader 的页面排序文本一致：原文用补零页码，译文固定为空串。
      sort_text = column === "src" ? String(row.position).padStart(12, "0") : "";
    }
    return {
      row_key: row.row_key,
      file_order: row.file_order,
      position: row.position,
      kind_rank: row.kind_rank,
      sort_text,
    };
  }

  private row_matches_search(
    row: ViewBatchRow,
    search: SearchBuildState,
    read_item_text: (item_id: number) => ProofreadingItemText | null,
  ): boolean {
    if (row.kind_rank === ITEM_KIND_RANK) {
      const text = read_item_text(row.row_key);
      return text !== null && matches_text_search(text, search);
    }
    // reader 仅在非 src 范围匹配已翻译页面正文。
    if (search.scope === "src") return false;
    if (this.page_text_source === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_page_text_source_missing" },
      });
    }
    const file_path = this.path_by_file_key.get(row.file_key) ?? "";
    const page_text = this.page_text_source.readPageText(file_path, row.position);
    return page_text !== null && search.matcher.matches(page_text);
  }

  private ensure_text_sort_workspace(state: ViewBuildState): void {
    const text_sort = state.text_sort;
    if (text_sort === null || text_sort.workspace_active) return;
    this.db.exec(build_text_sort_create_sql(text_sort.table_name));
    text_sort.workspace_active = true;
  }

  private assert_text_sort_budget(
    rows: number,
    chars: number,
    workspace_rows: number,
    workspace_chars: number,
  ): void {
    if (
      workspace_rows + rows > this.text_sort_limits.max_workspace_rows ||
      workspace_chars + chars > this.text_sort_limits.max_workspace_chars
    ) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "proofreading_query_adapter_text_sort_budget_exceeded",
          rows: workspace_rows + rows,
          chars: workspace_chars + chars,
          max_rows: this.text_sort_limits.max_workspace_rows,
          max_chars: this.text_sort_limits.max_workspace_chars,
        },
      });
    }
  }

  private finish_text_sort(state: ViewBuildState): void {
    this.clear_text_sort_workspace(state);
    const text_sort = state.text_sort;
    if (text_sort !== null) text_sort.phase = "done";
    state.finished = true;
  }

  private clear_text_sort_workspace(state: ViewBuildState): void {
    const text_sort = state.text_sort;
    if (text_sort === null) return;
    if (text_sort.workspace_active) {
      this.db.exec(build_text_sort_drop_sql(text_sort.table_name));
      text_sort.workspace_active = false;
    }
    // 预算失败可能发生在建表前，仍须释放已排序缓冲和运行表记账。
    text_sort.buffer.length = 0;
    text_sort.run_ids = [];
    text_sort.run_rows.clear();
    text_sort.run_chars.clear();
    text_sort.workspace_rows = 0;
    text_sort.workspace_chars = 0;
    text_sort.merge_cursors = null;
  }

  private drop_orphan_text_sort_tables(): void {
    const rows = this.db
      .prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name LIKE ?")
      .all(`${TEXT_SORT_TABLE_PREFIX}%`) as { name: string }[];
    for (const row of rows) {
      const name = read_string(row.name, "");
      if (/^query_text_sort_run_\d+$/.test(name)) {
        this.db.exec(`DROP TABLE IF EXISTS temp.${name}`);
      }
    }
  }

  private drop_text_sort_table(view_key: number): void {
    this.db.exec(build_text_sort_drop_sql(build_text_sort_table_name(view_key)));
  }

  private assert_view_current(state: ViewBuildState): void {
    if (state.query.abort_signal?.aborted === true) {
      this.discard_view_candidate(state);
      throw new AppError("runtime.cancelled", {
        diagnostic_context: { reason: "proofreading_query_adapter_view_cancelled" },
      });
    }
    if (this.data_version !== state.data_version) {
      // 视图成员与筛选/排序事实必须来自同一版本；让调用方以新请求重试，而不是发布混读结果。
      this.discard_view_candidate(state);
      throw new AppError("data.revision_conflict", {
        diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_data_changed" },
      });
    }
    this.require_view_candidate_current(state.view_key);
  }

  private write_view_members(state: ViewBuildState, rows: readonly { row_key: number }[]): void {
    if (rows.length === 0) return;
    this.run_transaction("append_view_batch", () => {
      this.require_view_candidate_current(state.view_key);
      const insert_member = this.db.prepare(SQL.insert_view_member);
      rows.forEach((row, index) => {
        insert_member.run(state.view_key, state.written + index, row.row_key);
      });
      const updated = this.db
        .prepare(SQL.update_candidate_row_count)
        .run(state.written + rows.length, state.view_key);
      if (read_number(updated.changes, 0) !== 1) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
        });
      }
    });
    state.written += rows.length;
  }

  private publish_view(state: ViewBuildState): ProofreadingQueryAdapterViewWindow {
    this.assert_view_current(state);
    if (
      !state.finished ||
      (state.expected_rows !== null && state.written !== state.expected_rows)
    ) {
      this.discard_view_candidate(state);
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_incomplete" },
      });
    }

    // 完整性校验在发布事务外完成；发布事务只切换候选元数据和活动指针。
    // 成员行身份唯一由 `query_view_member_row` 保证，无需再对整组做 DISTINCT 计数。
    const bounds = this.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(ordinal) AS min_ordinal, MAX(ordinal) AS max_ordinal
         FROM query_view_member WHERE view_key = ?`,
      )
      .get(state.view_key) as
      | {
          count: number | bigint;
          min_ordinal: number | bigint | null;
          max_ordinal: number | bigint | null;
        }
      | undefined;
    const member_count = read_number(bounds?.count, 0);
    const min_ordinal =
      bounds?.min_ordinal === null || bounds?.min_ordinal === undefined
        ? null
        : read_number(bounds.min_ordinal, 0);
    const max_ordinal =
      bounds?.max_ordinal === null || bounds?.max_ordinal === undefined
        ? null
        : read_number(bounds.max_ordinal, 0);
    if (
      member_count !== state.written ||
      (member_count > 0 && (min_ordinal !== 0 || max_ordinal !== member_count - 1))
    ) {
      this.discard_view_candidate(state);
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_view_member_invalid" },
      });
    }

    this.run_transaction("publish_view", () => {
      const current = this.read_view_state();
      if (current.candidate_view_key !== state.view_key) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
        });
      }
      if (current.active_view_key !== null) {
        this.db.prepare(SQL.retire_view).run(current.active_view_key);
      }
      const activated = this.db.prepare(SQL.activate_view).run(state.written, state.view_key);
      if (read_number(activated.changes, 0) !== 1) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
        });
      }
      const published = this.db.prepare(SQL.publish_view).run(state.view_key, state.view_key);
      if (read_number(published.changes, 0) !== 1) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_adapter_view_candidate_not_current" },
        });
      }
    });

    this.clear_text_sort_workspace(state);
    this.active_view_reuse = {
      view_id: state.view_id,
      data_version: this.data_version,
      identity: state.identity,
    };
    return this.read_view_window(state.query, state.view_id);
  }

  private read_view_window(
    query: ProofreadingQueryAdapterViewQuery,
    view_id: string,
  ): ProofreadingQueryAdapterViewWindow {
    const view = this.read_active_view(view_id);
    if (view === null) {
      return { view_id: "", row_count: 0, window_start: 0, row_ids: [] };
    }
    const anchor_offset = query.window_anchor?.offset ?? 0;
    const anchor_index =
      query.window_anchor === undefined
        ? undefined
        : this.resolve_view_member_index(view.view_key, query.window_anchor.row_id);
    const bounds = normalize_proofreading_window_bounds({
      start: anchor_index === undefined ? query.window_start : anchor_index - anchor_offset,
      count: query.window_count,
      row_count: view.row_count,
    });
    const window: ProofreadingQueryAdapterViewWindow = {
      view_id: view.view_id,
      row_count: view.row_count,
      window_start: bounds.start,
      row_ids: this.read_view_member_row_ids(view.view_key, bounds.start, bounds.count),
    };
    const invalid_regex_message = this.read_view_invalid_regex_message(view.query_json);
    return invalid_regex_message === undefined ? window : { ...window, invalid_regex_message };
  }

  private read_view_invalid_regex_message(query_json: string): string | undefined {
    const parsed = JSON.parse(query_json) as { invalid_regex_message?: unknown } | null;
    return typeof parsed?.invalid_regex_message === "string"
      ? parsed.invalid_regex_message
      : undefined;
  }

  private cancel_view(state: ViewBuildState): boolean {
    return this.discard_view_candidate(state);
  }

  private discard_view_candidate(state: ViewBuildState): boolean {
    const discarded = this.run_transaction("discard_view", () => {
      const current = this.read_view_state();
      if (current.candidate_view_key !== state.view_key) return false;
      this.db.prepare(SQL.discard_view).run(state.view_key);
      this.db.prepare(SQL.clear_view_candidate).run(state.view_key);
      return true;
    });
    this.clear_text_sort_workspace(state);
    return discarded;
  }

  private delete_row_details(row_key: number): void {
    this.db.prepare(SQL.delete_row_outcomes).run(this.generation_key, row_key);
    this.db.prepare(SQL.delete_row_warnings).run(this.generation_key, row_key);
    this.db.prepare(SQL.delete_row_glossary).run(this.generation_key, row_key);
  }

  private insert_row_details(item: ProofreadingEvaluatedRecord): void {
    item.warnings.forEach((warning, ordinal) => {
      this.db
        .prepare(SQL.insert_warning)
        .run(
          this.generation_key,
          item.item_id,
          ordinal,
          this.require_warning_code(warning.code),
          JSON.stringify(warning),
        );
    });
    item.glossary_applications.forEach((application, ordinal) => {
      this.db
        .prepare(SQL.insert_glossary)
        .run(
          this.generation_key,
          item.item_id,
          ordinal,
          this.require_entry(application.entry_id),
          application.fields.some((field) => !field.applied) ? 1 : 0,
          application.src,
          application.dst,
          JSON.stringify(application),
        );
    });
  }

  private refresh_default_filters(): void {
    const glossary_entry_ids = this.read_glossary_entry_ids();
    // 增量更新可能消除或引入术语缺失词条，同步刷新内存集合以维持术语全选短路不变量。
    this.glossary_miss_entry_ids = new Set(glossary_entry_ids);
    const default_filters = build_default_proofreading_filters({
      translated_outcome_codes: this.read_translated_outcome_codes(),
      glossary_entry_ids,
    });
    this.db
      .prepare("UPDATE query_generation SET default_filters_json = ? WHERE generation_key = ?")
      .run(JSON.stringify(default_filters), this.generation_key);
  }

  private refresh_generation_counts(): void {
    const counts = this.read_counts();
    const default_filters_json = JSON.stringify(this.read_default_filters());
    this.db
      .prepare(SQL.update_generation_counts)
      .run(
        counts.row_count,
        counts.item_count,
        counts.page_count,
        default_filters_json,
        this.generation_key,
      );
  }

  private renumber_view_members(view_key: number): void {
    this.db.exec(SQL.create_renumber_temp);
    this.db.prepare(SQL.clear_renumber_temp).run();
    this.db.prepare(SQL.insert_renumber_temp).run(view_key);
    this.db.prepare(SQL.delete_all_view_members).run(view_key);
    this.db.prepare(SQL.insert_renumbered_members).run(view_key);
    this.db.prepare(SQL.clear_renumber_temp).run();
  }

  /**
   * 已知状态直接使用固定词表秩作为身份键；运行时扩展状态按首次出现分配整数身份键。
   * 身份键写入后不再变化，状态列排序改用码表的 `sort_rank`。
   */
  private require_status(status: string): number {
    const cached = this.status_key_by_status.get(status);
    if (cached !== undefined) return cached;
    const rank = resolve_proofreading_status_sort_rank(status);
    const key = rank < KNOWN_STATUS_COUNT ? rank : this.next_status_key++;
    // 扩展状态的最终排序秩依赖整批出现的集合，提交时再定；先以身份键占位。
    this.db.prepare(SQL.insert_status).run(this.generation_key, key, key, status);
    this.status_key_by_status.set(status, key);
    return key;
  }

  private require_outcome(code: string): number {
    const cached = this.outcome_key_by_code.get(code);
    if (cached !== undefined) return cached;
    const key = this.next_outcome_key++;
    this.db.prepare(SQL.insert_outcome).run(this.generation_key, key, code);
    this.outcome_key_by_code.set(code, key);
    return key;
  }

  /** 只在写入事务成功后合并，回滚不会让面板计数比行事实多。 */
  private add_outcome_counts(added: ReadonlyMap<number, number>): void {
    for (const [key, count] of added) {
      this.build_outcome_counts.set(key, (this.build_outcome_counts.get(key) ?? 0) + count);
    }
  }

  private require_warning_code(code: string): number {
    const cached = this.warning_code_key_by_code.get(code);
    if (cached !== undefined) return cached;
    const key = this.next_warning_code_key++;
    this.db.prepare(SQL.insert_warning_code).run(this.generation_key, key, code);
    this.warning_code_key_by_code.set(code, key);
    return key;
  }

  private require_entry(entry_id: string): number {
    const cached = this.entry_key_by_entry_id.get(entry_id);
    if (cached !== undefined) return cached;
    const key = this.next_entry_key++;
    this.db.prepare(SQL.insert_glossary_entry).run(this.generation_key, key, entry_id);
    this.entry_key_by_entry_id.set(entry_id, key);
    return key;
  }

  /**
   * 文件键按 `(file_path, internal_file_path)` 分配。路径与排序必须在构造时声明，
   * 才能让行写入直接引用整数而不需要提交期扫描；未声明的路径属于调用方契约错误。
   */
  private require_file(
    file_path: string,
    internal_file_path: string | null,
    file_type: string,
  ): number {
    const pair_key = build_file_pair_key(file_path, internal_file_path);
    const cached = this.file_key_by_pair.get(pair_key);
    if (cached !== undefined) {
      if (this.file_type_by_file_key.get(cached) !== file_type) {
        throw new AppError("runtime.internal_invariant", {
          diagnostic_context: {
            reason: "proofreading_query_adapter_file_type_conflict",
            file_path,
          },
        });
      }
      return cached;
    }
    const file_order = this.file_order_by_path.get(file_path);
    const path_rank = this.path_rank_by_path.get(file_path);
    if (file_order === undefined || path_rank === undefined) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "proofreading_query_adapter_file_not_declared",
          file_path,
        },
      });
    }
    const file_key = this.next_file_key++;
    this.db
      .prepare(SQL.insert_file)
      .run(
        this.generation_key,
        file_key,
        file_path,
        internal_file_path,
        file_order,
        path_rank,
        file_type,
      );
    this.file_key_by_pair.set(pair_key, file_key);
    this.path_by_file_key.set(file_key, file_path);
    this.file_type_by_file_key.set(file_key, file_type);
    return file_key;
  }

  private read_file_order(file_path: string): number {
    return this.file_order_by_path.get(file_path) ?? 0;
  }

  private read_path_rank(file_path: string): number {
    return this.path_rank_by_path.get(file_path) ?? 0;
  }

  /**
   * 扩展状态的相对次序依赖整批出现的集合，只能在提交时确定；但只更新状态码表的
   * `sort_rank`，身份键与正文行保持不变。排序秩从已知词表末尾起连续分配。
   */
  private assign_unknown_status_sort_ranks(): void {
    const rows = (
      this.db
        .prepare(
          `SELECT status_key, sort_rank, status FROM query_status
           WHERE generation_key = ? AND status_key >= ?`,
        )
        .all(this.generation_key, KNOWN_STATUS_COUNT) as {
        status_key: number | bigint;
        sort_rank: number | bigint;
        status: string;
      }[]
    ).map((row) => ({
      status_key: read_number(row.status_key, 0),
      sort_rank: read_number(row.sort_rank, 0),
      status: read_string(row.status, ""),
    }));
    rows.sort((left, right) => compare_proofreading_status_order(left.status, right.status));
    const update_sort_rank = this.db.prepare(SQL.update_status_sort_rank);
    rows.forEach((row, index) => {
      const sort_rank = KNOWN_STATUS_COUNT + index;
      if (row.sort_rank !== sort_rank) {
        update_sort_rank.run(sort_rank, this.generation_key, row.status_key);
      }
    });
  }

  /** 状态码表按 `sort_rank` 给出分组读取顺序；降序只反转组序，组内仍是自然序。 */
  private read_status_order(
    direction: "ascending" | "descending",
  ): Array<{ status_key: number; status: string }> {
    const order = direction === "descending" ? "DESC" : "ASC";
    return (
      this.db
        .prepare(
          `SELECT status_key, status FROM query_status
           WHERE generation_key = ? ORDER BY sort_rank ${order}, status_key ${order}`,
        )
        .all(this.generation_key) as { status_key: number | bigint; status: string }[]
    ).map((row) => ({
      status_key: read_number(row.status_key, 0),
      status: read_string(row.status, ""),
    }));
  }

  /** 每个状态组单独走自然序索引，再按组序拼接；避免为状态列引入整表临时排序。 */
  private read_status_sorted_row_ids(
    where: QueryWhere,
    direction: "ascending" | "descending",
  ): string[] {
    const statement = this.db.prepare(
      `SELECT rp.row_key AS row_key, rp.kind_rank AS kind_rank, rp.file_key AS file_key,
         rp.position AS position
       FROM query_row rp
       WHERE rp.generation_key = ?${where.sql} AND rp.status_key = ?
       ORDER BY ${this.natural_order_clause("rp")}`,
    );
    const row_ids: string[] = [];
    for (const status of this.read_status_order(direction)) {
      const rows = statement.all(this.generation_key, ...where.params, status.status_key) as {
        row_key: number | bigint;
        kind_rank: number | bigint;
        file_key: number | bigint;
        position: number | bigint;
      }[];
      row_ids.push(...rows.map((row) => this.read_public_row_id(row)));
    }
    return row_ids;
  }

  private explain_status_group(where: QueryWhere, status_key: number): string[] {
    const rows = this.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT rp.row_key AS row_key FROM query_row rp
         WHERE rp.generation_key = ?${where.sql} AND rp.status_key = ?
         ORDER BY ${this.natural_order_clause("rp")}`,
      )
      .all(this.generation_key, ...where.params, status_key) as { detail: string }[];
    return rows.map((row) => read_string(row.detail, ""));
  }

  /** 按文件分组走覆盖索引读取完整有序行身份，避免文件降序排序退化为临时排序。 */
  private read_file_grouped_row_ids(
    groups: readonly FileGroupTarget[],
    non_file_where: QueryWhere,
  ): string[] {
    const row_ids: string[] = [];
    for (const group of groups) {
      const scope = this.build_file_group_scope(group, "rp");
      const rows = this.db
        .prepare(
          `SELECT rp.row_key AS row_key, rp.kind_rank AS kind_rank, rp.file_key AS file_key,
             rp.position AS position
           FROM query_row rp
           WHERE rp.generation_key = ? AND ${scope.sql}${non_file_where.sql}
           ORDER BY rp.position ASC, rp.kind_rank ASC, rp.row_key ASC`,
        )
        .all(this.generation_key, ...scope.params, ...non_file_where.params) as {
        row_key: number | bigint;
        kind_rank: number | bigint;
        file_key: number | bigint;
        position: number | bigint;
      }[];
      row_ids.push(...rows.map((row) => this.read_public_row_id(row)));
    }
    return row_ids;
  }

  private explain_file_group(non_file_where: QueryWhere, group: FileGroupTarget): string[] {
    const scope = this.build_file_group_scope(group, "rp");
    const rows = this.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT rp.row_key AS row_key FROM query_row rp
         WHERE rp.generation_key = ? AND ${scope.sql}${non_file_where.sql}
         ORDER BY rp.position ASC, rp.kind_rank ASC, rp.row_key ASC`,
      )
      .all(this.generation_key, ...scope.params, ...non_file_where.params) as { detail: string }[];
    return rows.map((row) => read_string(row.detail, ""));
  }

  private read_public_row_id(row: {
    row_key: number | bigint;
    kind_rank: number | bigint;
    file_key: number | bigint;
    position: number | bigint;
  }): string {
    const row_key = read_number(row.row_key, 0);
    if (read_number(row.kind_rank, 0) === ITEM_KIND_RANK) return String(row_key);
    const file_path = this.path_by_file_key.get(read_number(row.file_key, 0)) ?? "";
    return build_proofreading_page_row_id(file_path, read_number(row.position, 0));
  }

  /** 大身份集合按块读取；每块绑定数远低于 SQLite 变量上限，输出顺序仍由输入决定。 */
  private read_records_by_row_keys(row_keys: readonly number[]): ProofreadingEvaluatedRecord[] {
    if (row_keys.length === 0) return [];
    // 重复身份只查询一次；返回值仍按调用方输入顺序展开。
    const unique_row_keys = [...new Set(row_keys)];
    const rows: {
      row_key: number | bigint;
      file_key: number | bigint;
      position: number | bigint;
      status_key: number | bigint;
      source_blank: number | bigint;
    }[] = [];
    for (const chunk of chunk_values(unique_row_keys, BULK_READ_CHUNK)) {
      rows.push(
        ...(this.db
          .prepare(
            `SELECT row_key, file_key, position, status_key, source_blank
             FROM query_row
             WHERE generation_key = ? AND kind_rank = 0 AND row_key IN (${placeholders(chunk.length)})`,
          )
          .all(this.generation_key, ...chunk) as typeof rows),
      );
    }
    if (rows.length === 0) return [];

    const file_keys = [...new Set(rows.map((row) => read_number(row.file_key, 0)))];
    const file_by_key = new Map<
      number,
      {
        file_key: number | bigint;
        file_path: string;
        internal_file_path: string | null;
        file_type: string;
      }
    >();
    for (const chunk of chunk_values(file_keys, BULK_READ_CHUNK)) {
      const file_rows = this.db
        .prepare(
          `SELECT file_key, file_path, internal_file_path, file_type FROM query_file
           WHERE generation_key = ? AND file_key IN (${placeholders(chunk.length)})`,
        )
        .all(this.generation_key, ...chunk) as {
        file_key: number | bigint;
        file_path: string;
        internal_file_path: string | null;
        file_type: string;
      }[];
      for (const row of file_rows) file_by_key.set(read_number(row.file_key, 0), row);
    }

    const status_keys = [...new Set(rows.map((row) => read_number(row.status_key, 0)))];
    const status_by_key = new Map<number, string>();
    for (const chunk of chunk_values(status_keys, BULK_READ_CHUNK)) {
      const status_rows = this.db
        .prepare(
          `SELECT status_key, status FROM query_status
           WHERE generation_key = ? AND status_key IN (${placeholders(chunk.length)})`,
        )
        .all(this.generation_key, ...chunk) as {
        status_key: number | bigint;
        status: string;
      }[];
      for (const row of status_rows) {
        status_by_key.set(read_number(row.status_key, 0), read_string(row.status, ""));
      }
    }

    const warnings_by_row_key = new Map<number, ProofreadingWarning[]>();
    for (const chunk of chunk_values(unique_row_keys, BULK_READ_CHUNK)) {
      const warning_rows = (
        this.db
          .prepare(
            `SELECT row_key, payload_json FROM query_warning
             WHERE generation_key = ? AND row_key IN (${placeholders(chunk.length)})
             ORDER BY row_key, ordinal`,
          )
          .all(this.generation_key, ...chunk) as {
          row_key: number | bigint;
          payload_json: string;
        }[]
      ).map((row) => ({
        row_key: read_number(row.row_key, 0),
        payload: JSON.parse(read_string(row.payload_json, "null")) as ProofreadingWarning,
      }));
      for (const row of warning_rows) {
        const list = warnings_by_row_key.get(row.row_key) ?? [];
        list.push(row.payload);
        warnings_by_row_key.set(row.row_key, list);
      }
    }

    const glossary_by_row_key = new Map<number, GlossaryApplication[]>();
    for (const chunk of chunk_values(unique_row_keys, BULK_READ_CHUNK)) {
      const glossary_rows = (
        this.db
          .prepare(
            `SELECT row_key, payload_json FROM query_glossary
             WHERE generation_key = ? AND row_key IN (${placeholders(chunk.length)})
             ORDER BY row_key, ordinal`,
          )
          .all(this.generation_key, ...chunk) as {
          row_key: number | bigint;
          payload_json: string;
        }[]
      ).map((row) => ({
        row_key: read_number(row.row_key, 0),
        payload: JSON.parse(read_string(row.payload_json, "null")) as GlossaryApplication,
      }));
      for (const row of glossary_rows) {
        const list = glossary_by_row_key.get(row.row_key) ?? [];
        list.push(row.payload);
        glossary_by_row_key.set(row.row_key, list);
      }
    }

    const record_by_row_key = new Map<number, ProofreadingEvaluatedRecord>();
    for (const row of rows) {
      const row_key = read_number(row.row_key, 0);
      const file = file_by_key.get(read_number(row.file_key, 0));
      if (file === undefined) continue;
      record_by_row_key.set(row_key, {
        item_id: row_key,
        file_path: read_string(file.file_path, ""),
        internal_file_path:
          file.internal_file_path === null ? null : read_string(file.internal_file_path, ""),
        row_number: read_number(row.position, 0),
        status: status_by_key.get(read_number(row.status_key, 0)) ?? "",
        file_type: read_string(file.file_type, ""),
        source_blank: read_number(row.source_blank, 0) === 1,
        warnings: warnings_by_row_key.get(row_key) ?? [],
        glossary_applications: glossary_by_row_key.get(row_key) ?? [],
      });
    }

    return row_keys.flatMap((row_key) => {
      const record = record_by_row_key.get(row_key);
      return record === undefined ? [] : [record];
    });
  }

  private read_normalized_filters(
    filters: Partial<ProofreadingFilterOptions>,
  ): ProofreadingFilterOptions {
    return normalize_proofreading_filter_options({
      filters,
      defaultFilters: this.read_default_filters(),
    });
  }

  private build_filter_where(filters: ProofreadingFilterOptions, alias: string): QueryWhere {
    const context = create_proofreading_filter_context({ filters });
    const file = this.build_file_clause(context.files, alias);
    if (file.empty) return { sql: "", params: [], empty: true };
    const outcome = this.build_outcome_clause(context, alias);
    if (outcome.empty) return { sql: "", params: [], empty: true };
    const glossary = this.build_glossary_clause(context, alias);
    if (glossary.empty) return { sql: "", params: [], empty: true };
    const parts = [file.sql, outcome.sql, glossary.sql].filter((part) => part !== "");
    return {
      sql: parts.length === 0 ? "" : ` AND ${parts.join(" AND ")}`,
      params: [...file.params, ...outcome.params, ...glossary.params],
      empty: false,
    };
  }

  /** 文件分组查询已由外层约束 file_key/file_order，内部只叠加 outcome 与术语条件。 */
  private build_non_file_filter_where(
    filters: ProofreadingFilterOptions,
    alias: string,
  ): QueryWhere {
    const context = create_proofreading_filter_context({ filters });
    const outcome = this.build_outcome_clause(context, alias);
    if (outcome.empty) return { sql: "", params: [], empty: true };
    const glossary = this.build_glossary_clause(context, alias);
    if (glossary.empty) return { sql: "", params: [], empty: true };
    const parts = [outcome.sql, glossary.sql].filter((part) => part !== "");
    return {
      sql: parts.length === 0 ? "" : ` AND ${parts.join(" AND ")}`,
      params: [...outcome.params, ...glossary.params],
      empty: false,
    };
  }

  /**
   * 按唯一 `file_path`（对应唯一 `file_order`）组织文件分组：
   * - `file_asc` / `file_desc` 按 `(path_rank ASC/DESC, file_order ASC)` 排序，
   *   即使两个不同路径共享同一 `path_rank`，仍保持与 `ORDER BY path_rank, file_order` 一致；
   * - 每组内按 `(position, kind_rank, row_key)` 扫覆盖索引，彻底避免临时 B-tree 与回表。
   */
  private build_file_group_targets(
    files: ProofreadingFilterContext["files"],
    order: "natural" | "file_asc" | "file_desc",
  ): FileGroupTarget[] {
    if (files !== null && files.size === 0) return [];
    const total_keys_by_path = new Map<string, number>();
    for (const file_path of this.path_by_file_key.values()) {
      total_keys_by_path.set(file_path, (total_keys_by_path.get(file_path) ?? 0) + 1);
    }
    const keys_by_path = new Map<string, number[]>();
    if (files === null) {
      for (const [file_key, file_path] of this.path_by_file_key) {
        const list = keys_by_path.get(file_path) ?? [];
        list.push(file_key);
        keys_by_path.set(file_path, list);
      }
    } else {
      for (const [file_path, internal_paths] of files) {
        for (const internal_file_path of internal_paths) {
          const file_key = this.file_key_by_pair.get(
            build_file_pair_key(file_path, internal_file_path),
          );
          if (file_key === undefined) continue;
          const list = keys_by_path.get(file_path) ?? [];
          list.push(file_key);
          keys_by_path.set(file_path, list);
        }
      }
    }
    const groups: FileGroupTarget[] = [];
    for (const [file_path, file_keys] of keys_by_path) {
      if (file_keys.length === 0) continue;
      groups.push({
        file_path,
        file_order: this.read_file_order(file_path),
        path_rank: this.read_path_rank(file_path),
        file_keys,
        all_keys_selected: file_keys.length === (total_keys_by_path.get(file_path) ?? 0),
      });
    }
    groups.sort((left, right) => {
      if (order === "natural") return left.file_order - right.file_order;
      const path_diff = left.path_rank - right.path_rank;
      if (path_diff !== 0) return order === "file_desc" ? -path_diff : path_diff;
      return left.file_order - right.file_order;
    });
    return groups;
  }

  /** 文件选择在内存映射中解析为整数键；大选择不会生成超长 `OR` 或多于变量上限的绑定。 */
  private build_file_clause(files: ProofreadingFilterContext["files"], alias: string): QueryWhere {
    if (files === null) return { sql: "", params: [], empty: false };
    if (files.size === 0) return { sql: "", params: [], empty: true };
    const file_keys: number[] = [];
    for (const [file_path, internal_paths] of files) {
      for (const internal_file_path of internal_paths) {
        const file_key = this.file_key_by_pair.get(
          build_file_pair_key(file_path, internal_file_path),
        );
        if (file_key !== undefined) file_keys.push(file_key);
      }
    }
    return build_integer_set_clause(`${alias}.file_key`, file_keys);
  }

  /** 警告页只按文件路径筛选，因此同一路径下的内部路径一起命中。 */
  private resolve_file_keys_by_path(file_paths: readonly string[]): number[] {
    if (file_paths.length === 0) return [];
    const selected = new Set(file_paths);
    const file_keys: number[] = [];
    for (const [file_key, file_path] of this.path_by_file_key) {
      if (selected.has(file_path)) file_keys.push(file_key);
    }
    return file_keys;
  }

  /** outcome 选择解析为整数身份键；`null` 表示不筛选，空数组表示选择不会命中结果。 */
  private resolve_outcome_keys(context: ProofreadingFilterContext): number[] | null {
    if (context.outcome_set === null) return null;
    return [...context.outcome_set]
      .map((code) => this.outcome_key_by_code.get(code))
      .filter((key): key is number => key !== undefined);
  }

  private build_outcome_clause(context: ProofreadingFilterContext, alias: string): QueryWhere {
    return this.build_outcome_codes_clause(context.outcome_set, alias);
  }

  /**
   * 13 个内置结果码走覆盖索引的 `outcome_mask` 位掩码判断，避免 92 万行逐行相关 `EXISTS`；
   * 选满本代全部已注册结果码时直接省略条件；运行时扩展结果码保留 `EXISTS` 无损回退。
   */
  private build_outcome_codes_clause(codes: ReadonlySet<string> | null, alias: string): QueryWhere {
    if (codes === null) return { sql: "", params: [], empty: false };
    let known_mask = 0;
    const custom_keys: number[] = [];
    let present_count = 0;
    for (const code of codes) {
      const key = this.outcome_key_by_code.get(code);
      if (key === undefined) continue;
      present_count += 1;
      const bit = KNOWN_OUTCOME_BIT_BY_CODE.get(code);
      if (bit !== undefined) known_mask |= bit;
      else custom_keys.push(key);
    }
    if (present_count === 0) return { sql: "", params: [], empty: true };
    if (present_count === this.outcome_key_by_code.size) {
      return { sql: "", params: [], empty: false };
    }
    if (custom_keys.length === 0) {
      return {
        sql: `(${alias}.outcome_mask & ?) != 0`,
        params: [known_mask],
        empty: false,
      };
    }
    const custom_clause = build_integer_set_clause("o.outcome_key", custom_keys);
    const custom_exists = `EXISTS (SELECT 1 FROM query_row_outcome o WHERE o.generation_key = ${alias}.generation_key AND o.row_key = ${alias}.row_key AND ${custom_clause.sql})`;
    if (known_mask === 0) {
      return { sql: custom_exists, params: custom_clause.params, empty: false };
    }
    return {
      sql: `((${alias}.outcome_mask & ?) != 0 OR ${custom_exists})`,
      params: [known_mask, ...custom_clause.params],
      empty: false,
    };
  }

  private build_glossary_clause(context: ProofreadingFilterContext, alias: string): QueryWhere {
    if (!context.glossary_filter_enabled) return { sql: "", params: [], empty: false };
    const include_without_miss = context.include_without_glossary_miss;
    const entry_keys = [...context.glossary_entry_id_set]
      .map((entry_id) => this.entry_key_by_entry_id.get(entry_id))
      .filter((key): key is number => key !== undefined);
    if (!include_without_miss && entry_keys.length === 0) {
      return { sql: "", params: [], empty: true };
    }
    // 本代全部活跃术语缺失词条都已选中时：带“无缺失”等价于全通过，不带“无缺失”等价于 has_glossary_miss = 1。
    let covers_all_misses = true;
    for (const entry_id of this.glossary_miss_entry_ids) {
      if (!context.glossary_entry_id_set.has(entry_id)) {
        covers_all_misses = false;
        break;
      }
    }
    if (include_without_miss && covers_all_misses) {
      return { sql: "", params: [], empty: false };
    }
    if (include_without_miss && entry_keys.length === 0) {
      // 页面行 `has_glossary_miss` 恒为 0，与无缺失条目共享同一覆盖列条件。
      return { sql: `${alias}.has_glossary_miss = 0`, params: [], empty: false };
    }
    if (!include_without_miss && covers_all_misses) {
      return { sql: `${alias}.has_glossary_miss = 1`, params: [], empty: false };
    }
    const clause = build_integer_set_clause("g.entry_key", entry_keys);
    const exists_miss = `EXISTS (SELECT 1 FROM query_glossary g WHERE g.generation_key = ${alias}.generation_key AND g.row_key = ${alias}.row_key AND g.has_miss = 1 AND ${clause.sql})`;
    if (!include_without_miss) {
      return {
        sql: `(${alias}.has_glossary_miss = 1 AND ${exists_miss})`,
        params: clause.params,
        empty: false,
      };
    }
    return {
      sql: `(${alias}.has_glossary_miss = 0 OR ${exists_miss})`,
      params: clause.params,
      empty: false,
    };
  }

  /**
   * 自然序完全由整数列定序：工程文件顺序、行号/页码、行类型、稳定键。
   * 条目对条目的稳定键是数值 `item_id`；条目与页面在 `kind_rank` 处已分开，因此与
   * 现有 reader 的「条目用数值 ID，混合组合用行身份比较器」结果一致。
   */
  private natural_order_clause(alias: string): string {
    return `${alias}.file_order ASC, ${alias}.position ASC, ${alias}.kind_rank ASC, ${alias}.row_key ASC`;
  }

  /**
   * 排序列不含正文文本；降序只反转显式排序列，不反转自然序兜底。
   * 状态列在调用前已按码表排序秩分组处理，不进入这个单查询排序入口。
   */
  private build_order_clause(sort_state: ProofreadingSortState | null, alias: string): string {
    if (sort_state === null) return this.natural_order_clause(alias);
    const direction = sort_state.direction === "descending" ? "DESC" : "ASC";
    if (sort_state.column_id === "file") {
      return `${alias}.path_rank ${direction}, ${this.natural_order_clause(alias)}`;
    }
    if (sort_state.column_id === "status") {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "q4a_status_sort_requires_grouped_read" },
      });
    }
    if (sort_state.column_id === "src" || sort_state.column_id === "dst") {
      throw new AppError("request.validation_failed", {
        diagnostic_context: { reason: "q4a_text_sort_not_supported" },
      });
    }
    return this.natural_order_clause(alias);
  }

  private finalize_panel(
    outcome_count_by_code: Record<string, number>,
    terms: {
      entry_id: string;
      src: string;
      dst: string;
      count: number;
    }[],
    without_glossary_miss_count: number,
  ): ProofreadingFilterPanelState {
    const global_outcome_codes = (
      this.db
        .prepare("SELECT code FROM query_outcome WHERE generation_key = ?")
        .all(this.generation_key) as { code: string }[]
    ).map((row) => read_string(row.code, ""));
    return finalize_proofreading_filter_panel({
      outcome_count_by_code,
      terms,
      without_glossary_miss_count,
      global_outcome_codes,
    });
  }

  private read_counts(): ProofreadingQueryAdapterCommitSummary {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS row_count,
           COALESCE(SUM(CASE WHEN kind_rank = 0 THEN 1 ELSE 0 END), 0) AS item_count,
           COALESCE(SUM(CASE WHEN kind_rank = 1 THEN 1 ELSE 0 END), 0) AS page_count
         FROM query_row WHERE generation_key = ?`,
      )
      .get(this.generation_key);
    return {
      row_count: read_number(row?.row_count, 0),
      item_count: read_number(row?.item_count, 0),
      page_count: read_number(row?.page_count, 0),
    };
  }

  private read_translated_outcome_codes(): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT c.code AS code
           FROM query_row_outcome o
           JOIN query_row rp ON rp.generation_key = o.generation_key AND rp.row_key = o.row_key
           JOIN query_outcome c ON c.generation_key = o.generation_key AND c.outcome_key = o.outcome_key
           WHERE o.generation_key = ? AND rp.kind_rank = 0 AND rp.status_key = ?`,
        )
        .all(this.generation_key, PROCESSED_STATUS_KEY) as { code: string }[]
    ).map((row) => read_string(row.code, ""));
  }

  private read_glossary_entry_ids(): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT e.entry_id AS entry_id
           FROM query_glossary g
           JOIN query_glossary_entry e ON e.generation_key = g.generation_key AND e.entry_key = g.entry_key
           WHERE g.generation_key = ? AND g.has_miss = 1`,
        )
        .all(this.generation_key) as { entry_id: string }[]
    ).map((row) => read_string(row.entry_id, ""));
  }

  /**
   * 键分配与连接共用事务边界：任何一步失败都恢复事务开始前的内存分配，
   * 避免回滚后的重试引用已被 SQL 撤销的文件/状态/结果键。
   */
  private snapshot_state() {
    return {
      file_key_by_pair: new Map(this.file_key_by_pair),
      path_by_file_key: new Map(this.path_by_file_key),
      file_type_by_file_key: new Map(this.file_type_by_file_key),
      file_order_by_path: new Map(this.file_order_by_path),
      path_rank_by_path: new Map(this.path_rank_by_path),
      status_key_by_status: new Map(this.status_key_by_status),
      outcome_key_by_code: new Map(this.outcome_key_by_code),
      warning_code_key_by_code: new Map(this.warning_code_key_by_code),
      entry_key_by_entry_id: new Map(this.entry_key_by_entry_id),
      translated_outcome_codes: new Set(this.translated_outcome_codes),
      glossary_miss_entry_ids: new Set(this.glossary_miss_entry_ids),
      generation_key: this.generation_key,
      next_file_key: this.next_file_key,
      next_status_key: this.next_status_key,
      next_outcome_key: this.next_outcome_key,
      next_warning_code_key: this.next_warning_code_key,
      next_entry_key: this.next_entry_key,
      next_page_row_key: this.next_page_row_key,
    };
  }

  private restore_state(state: ReturnType<ProofreadingQueryAdapter["snapshot_state"]>): void {
    this.file_key_by_pair = state.file_key_by_pair;
    this.path_by_file_key = state.path_by_file_key;
    this.file_type_by_file_key = state.file_type_by_file_key;
    this.file_order_by_path = state.file_order_by_path;
    this.path_rank_by_path = state.path_rank_by_path;
    this.status_key_by_status = state.status_key_by_status;
    this.outcome_key_by_code = state.outcome_key_by_code;
    this.warning_code_key_by_code = state.warning_code_key_by_code;
    this.entry_key_by_entry_id = state.entry_key_by_entry_id;
    this.translated_outcome_codes = state.translated_outcome_codes;
    this.glossary_miss_entry_ids = state.glossary_miss_entry_ids;
    this.generation_key = state.generation_key;
    this.next_file_key = state.next_file_key;
    this.next_status_key = state.next_status_key;
    this.next_outcome_key = state.next_outcome_key;
    this.next_warning_code_key = state.next_warning_code_key;
    this.next_entry_key = state.next_entry_key;
    this.next_page_row_key = state.next_page_row_key;
    this.file_counts_cache = null;
    this.default_filters_cache = null;
  }

  private assert_building(): void {
    if (this.complete) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_generation_complete" },
      });
    }
  }

  private assert_complete(): void {
    if (!this.complete) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_adapter_generation_incomplete" },
      });
    }
  }

  private run_transaction<T>(operation: string, run: () => T): T {
    const snapshot = this.snapshot_state();
    try {
      this.db.exec("BEGIN");
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (cause) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // 回滚失败时保留原始错误；连接状态由调用方在 Q4d 生命周期边界处理。
      }
      this.restore_state(snapshot);
      if (cause instanceof AppError) throw cause;
      throw new AppError("runtime.internal_invariant", {
        cause,
        diagnostic_context: { reason: `proofreading_query_adapter_${operation}_failed` },
      });
    }
  }
}
