/** 工程条目状态的统计结果，完成率由后端统一计算。 */
export type ProjectTranslationStats = {
  total_items: number;
  completed_count: number;
  failed_count: number;
  pending_count: number;
  skipped_count: number;
  completion_percent: number;
};

export type ProjectTranslationStatsResponse = {
  projectPath: string;
  stats: ProjectTranslationStats;
};

/** 状态分组计数的唯一内存形状，SQL 聚合与逐条统计共用。 */
export type ProjectTranslationStatusCounts = {
  total_count: number;
  completed_count: number;
  failed_count: number;
  skipped_count: number;
  pending_count: number;
};

/** 成功和跳过均计入完成；仍有未完成对象时取整最高为 99%。 */
export function calculate_completion_percent(
  total: number,
  completed: number,
  skipped: number,
): number {
  if (total === 0) return 0;
  const finished = completed + skipped;
  return finished === total ? 100 : Math.min(99, Math.round((finished / total) * 100));
}

/** 状态归属集中在这里，避免 SQL 分组与内存统计各维护一份。 */
export function classify_project_translation_status(
  status: string,
): "completed" | "failed" | "skipped" | "pending" {
  switch (status) {
    case "PROCESSED":
      return "completed";
    case "ERROR":
      return "failed";
    case "EXCLUDED":
    case "RULE_SKIPPED":
    case "LANGUAGE_SKIPPED":
    case "DUPLICATED":
      return "skipped";
    default:
      return "pending";
  }
}

/** 建立空的文件状态计数，零条目资产使用同一形状。 */
export function create_project_translation_status_counts(): ProjectTranslationStatusCounts {
  return {
    total_count: 0,
    completed_count: 0,
    failed_count: 0,
    skipped_count: 0,
    pending_count: 0,
  };
}

/** 并入一个状态批次；总数始终累计全部条目。 */
export function add_project_translation_status_count(
  counts: ProjectTranslationStatusCounts,
  status: string,
  count = 1,
): void {
  counts.total_count += count;
  switch (classify_project_translation_status(status)) {
    case "completed":
      counts.completed_count += count;
      break;
    case "failed":
      counts.failed_count += count;
      break;
    case "skipped":
      counts.skipped_count += count;
      break;
    case "pending":
      counts.pending_count += count;
      break;
  }
}

/** 合并两个已分组计数，供项目级统计汇总文件桶。 */
export function merge_project_translation_status_counts(
  target: ProjectTranslationStatusCounts,
  source: ProjectTranslationStatusCounts,
): void {
  target.total_count += source.total_count;
  target.completed_count += source.completed_count;
  target.failed_count += source.failed_count;
  target.skipped_count += source.skipped_count;
  target.pending_count += source.pending_count;
}

/** 从分组计数生成公开统计，完成率只在状态收齐后计算。 */
export function build_project_translation_stats_from_counts(
  counts: ProjectTranslationStatusCounts,
): ProjectTranslationStats {
  return {
    total_items: counts.total_count,
    completed_count: counts.completed_count,
    failed_count: counts.failed_count,
    skipped_count: counts.skipped_count,
    pending_count: counts.pending_count,
    completion_percent: calculate_completion_percent(
      counts.total_count,
      counts.completed_count,
      counts.skipped_count,
    ),
  };
}

/** 只读取条目状态，供磁盘预览和已加载工程使用同一统计口径。 */
export function build_project_translation_stats(
  items: readonly { status: string }[],
): ProjectTranslationStats {
  const counts = create_project_translation_status_counts();
  for (const item of items) add_project_translation_status_count(counts, item.status);
  return build_project_translation_stats_from_counts(counts);
}
