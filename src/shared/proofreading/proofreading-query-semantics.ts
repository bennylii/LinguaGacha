import type { GlossaryApplication } from "../quality/glossary";
import { compare_proofreading_text } from "./list";
import {
  PROOFREADING_OUTCOME_GROUPS,
  clone_proofreading_file_selection,
  type ProofreadingFileSelection,
  type ProofreadingFilterOptions,
  type ProofreadingFilterPanelState,
  type ProofreadingFilterPanelTermEntry,
} from "./proofreading-types";

// 默认窗口大小只影响调用方未传 count 时的读取量，不是请求上限。
export const PROOFREADING_DEFAULT_WINDOW_COUNT = 160;

/** 外部筛选输入可能与默认筛选合并，未提供的维度沿用默认值。 */
export function normalize_proofreading_filter_options(args: {
  filters: Partial<ProofreadingFilterOptions> | undefined;
  defaultFilters: ProofreadingFilterOptions;
}): ProofreadingFilterOptions {
  const filters = args.filters;
  const has_outcomes = Array.isArray(filters?.outcomes);
  const has_glossary_entry_ids = Array.isArray(filters?.glossary_entry_ids);
  const has_include_without_glossary_miss =
    typeof filters?.include_without_glossary_miss === "boolean";

  return {
    outcomes: has_outcomes
      ? [...new Set((filters?.outcomes ?? []).map((value) => String(value)))]
      : [...args.defaultFilters.outcomes],
    files: clone_proofreading_file_selection(filters?.files ?? args.defaultFilters.files),
    glossary_entry_ids: has_glossary_entry_ids
      ? [...new Set((filters?.glossary_entry_ids ?? []).map((value) => String(value)))]
      : [...args.defaultFilters.glossary_entry_ids],
    include_without_glossary_miss: has_include_without_glossary_miss
      ? Boolean(filters?.include_without_glossary_miss)
      : args.defaultFilters.include_without_glossary_miss,
  };
}

/** 查询开始时编译一次，逐行匹配不拼接或序列化路径。 */
export function compile_proofreading_file_selection(
  selection: ProofreadingFileSelection | undefined,
): Map<string, Set<string | null>> | null {
  if (selection === undefined || selection.mode === "default") return null;
  const files = new Map<string, Set<string | null>>();
  for (const file of selection.values) {
    let paths = files.get(file.file_path);
    if (!paths) files.set(file.file_path, (paths = new Set()));
    paths.add(file.internal_file_path);
  }
  return files;
}

/** 术语 miss 只看字段级落实结果，不依赖是否产生 GLOSSARY 警告。 */
export function item_has_proofreading_glossary_miss(item: {
  glossary_applications: readonly GlossaryApplication[];
}): boolean {
  return item.glossary_applications.some((application) =>
    application.fields.some((field) => !field.applied),
  );
}

/** 单次查询的筛选上下文，列表、警告和筛选面板共用同一编译结果。 */
export type ProofreadingFilterContext = {
  outcome_set: Set<string> | null;
  files: Map<string, Set<string | null>> | null;
  glossary_filter_enabled: boolean;
  glossary_entry_id_set: Set<string>;
  include_without_glossary_miss: boolean;
};

/** 将可选校对筛选值编译成单次查询上下文，大列表过滤时直接复用集合。 */
export function create_proofreading_filter_context(args: {
  filters: Partial<ProofreadingFilterOptions>;
}): ProofreadingFilterContext {
  const glossary_filter_enabled =
    args.filters.glossary_entry_ids !== undefined ||
    args.filters.include_without_glossary_miss !== undefined;

  return {
    outcome_set: args.filters.outcomes === undefined ? null : new Set(args.filters.outcomes),
    files: compile_proofreading_file_selection(args.filters.files),
    glossary_filter_enabled,
    glossary_entry_id_set: glossary_filter_enabled
      ? new Set(args.filters.glossary_entry_ids ?? [])
      : new Set<string>(),
    include_without_glossary_miss: args.filters.include_without_glossary_miss ?? false,
  };
}

/** 列表和筛选计数共享文件范围判断，页面归入无内部路径的叶子。 */
export function row_matches_proofreading_files(
  row: { kind: "item" | "page"; file_path: string; internal_file_path: string | null },
  files: ProofreadingFilterContext["files"],
): boolean {
  if (files === null) return true;
  return files.get(row.file_path)?.has(row.internal_file_path) ?? false;
}

/** 术语筛选支持“无术语缺失”开关和指定 miss 术语列表两种语义。 */
export function item_matches_proofreading_glossary_filter(
  item: { glossary_applications: readonly GlossaryApplication[] },
  context: ProofreadingFilterContext,
): boolean {
  if (!context.glossary_filter_enabled) {
    return true;
  }

  if (!item_has_proofreading_glossary_miss(item)) {
    return context.include_without_glossary_miss;
  }

  if (context.glossary_entry_id_set.size === 0) {
    return false;
  }

  return item.glossary_applications.some((application) => {
    return (
      context.glossary_entry_id_set.has(application.entry_id) &&
      application.fields.some((field) => !field.applied)
    );
  });
}

/** 页面没有术语应用事实，只在保留无缺失条目时进入结果。 */
export function page_matches_proofreading_glossary_filter(
  context: ProofreadingFilterContext,
): boolean {
  return !context.glossary_filter_enabled || context.include_without_glossary_miss;
}

/** 默认筛选选择分组声明的常用范围，并稳定追加运行时新增的成功检查类型。 */
export function build_default_proofreading_filters(args: {
  translated_outcome_codes: Iterable<string>;
  glossary_entry_ids: Iterable<string>;
}): ProofreadingFilterOptions {
  const known_outcomes = PROOFREADING_OUTCOME_GROUPS.flatMap((group) => [...group.outcome_codes]);
  const known_outcome_set = new Set<string>(known_outcomes);
  const default_outcomes = PROOFREADING_OUTCOME_GROUPS.filter(
    (group) => group.selected_by_default,
  ).flatMap((group) => [...group.outcome_codes]);
  const extra_outcomes = [...args.translated_outcome_codes]
    .filter((outcome) => !known_outcome_set.has(outcome))
    .sort((left, right) => left.localeCompare(right));

  return {
    outcomes: [...default_outcomes, ...extra_outcomes],
    files: { mode: "default" },
    glossary_entry_ids: [...args.glossary_entry_ids].sort(compare_proofreading_text),
    include_without_glossary_miss: true,
  };
}

/** 术语展示项按命中数降序，同数按稳定身份排序。 */
export function compare_proofreading_filter_panel_terms(
  left: ProofreadingFilterPanelTermEntry,
  right: ProofreadingFilterPanelTermEntry,
): number {
  return right.count - left.count || left.entry_id.localeCompare(right.entry_id);
}

/** 面板的固定结果词表、运行时扩展项与术语顺序由同一出口收口。 */
export function finalize_proofreading_filter_panel(args: {
  outcome_count_by_code: Record<string, number>;
  terms: Iterable<ProofreadingFilterPanelTermEntry>;
  without_glossary_miss_count: number;
  global_outcome_codes: Iterable<string>;
}): ProofreadingFilterPanelState {
  const known_outcomes = PROOFREADING_OUTCOME_GROUPS.flatMap((group) => [...group.outcome_codes]);
  const known_set = new Set<string>(known_outcomes);
  // 扩展选项来自当前文本结果，查询条件本身不创建面板选项。
  const extra_outcomes = [...args.global_outcome_codes]
    .filter((value) => !known_set.has(value))
    .sort((left, right) => left.localeCompare(right));
  return {
    available_outcomes: [...known_outcomes, ...extra_outcomes],
    outcome_count_by_code: args.outcome_count_by_code,
    glossary_term_entries: [...args.terms].sort(compare_proofreading_filter_panel_terms),
    without_glossary_miss_count: args.without_glossary_miss_count,
  };
}

/** 虚拟窗口边界在读取边界内收敛，调用方传入越界值时不会破坏缓存读取。 */
export function normalize_proofreading_window_bounds(args: {
  start: number | undefined;
  count: number | undefined;
  row_count: number;
}): { start: number; count: number } {
  const normalized_start = Math.min(
    Math.max(0, Math.trunc(args.start ?? 0)),
    Math.max(0, args.row_count),
  );
  const normalized_count = Math.max(0, Math.trunc(args.count ?? PROOFREADING_DEFAULT_WINDOW_COUNT));

  return {
    start: normalized_start,
    count: normalized_count,
  };
}
