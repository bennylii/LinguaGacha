import { DatabaseSync } from "node:sqlite";

import { read_project_revision } from "../../domain/project-revision";
import { default_native_fs } from "../../native/native-fs";
import {
  add_project_translation_status_count,
  create_project_translation_status_counts,
  type ProjectTranslationStatusCounts,
} from "../../shared/project-translation-stats";
import { JsonTool } from "../../shared/utils/json-tool";
import { database_error } from "./database-error";
import { row_number, row_text } from "./sqlite-row";

const STATUS_COUNTS_BUSY_TIMEOUT_MS = 5000; // 与工程读取一致，外部写入短暂持锁时等待而不是立即失败。
const ITEMS_REVISION_META_KEY = "project_runtime_revision.items";

/**
 * 工作台与工程统计共享的按文件状态计数快照。
 * `revision` 与计数来自同一读取事务，消费方据此判断是否可复用。
 */
export type ProjectStatusCountsSnapshot = {
  revision: number;
  counts: ReadonlyArray<readonly [string, ProjectTranslationStatusCounts]>;
};

/**
 * 每个文件只返回状态计数；空文件路径单独成桶，项目统计仍包含这些条目。
 */
export function read_item_status_counts_with_db(
  db: DatabaseSync,
): Map<string, ProjectTranslationStatusCounts> {
  const counts_by_file = new Map<string, ProjectTranslationStatusCounts>();
  const rows = db
    .prepare(
      `SELECT COALESCE(json_extract(data, '$.file_path'), '') AS file_path,
              COALESCE(json_extract(data, '$.status'), 'NONE') AS status,
              COUNT(*) AS count
       FROM items
       GROUP BY file_path, status`,
    )
    .all();
  for (const row of rows) {
    const file_path = row_text(row, "file_path");
    const counts = counts_by_file.get(file_path) ?? create_project_translation_status_counts();
    add_project_translation_status_count(counts, row_text(row, "status"), row_number(row, "count"));
    counts_by_file.set(file_path, counts);
  }
  return counts_by_file;
}

/**
 * 独立只读连接聚合工作台统计，供 worker 在后台读取而不占用后端主线程。
 * 修订与计数必须在同一事务内读取，避免提交窗口拼出新旧事实。
 */
export function read_project_status_counts_snapshot(
  project_path: string,
): ProjectStatusCountsSnapshot {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(default_native_fs.to_native_path(project_path), {
      timeout: STATUS_COUNTS_BUSY_TIMEOUT_MS,
      readOnly: true,
    });
    db.exec("BEGIN");
    const revision = read_items_revision(db);
    const counts = read_item_status_counts_with_db(db);
    db.exec("COMMIT");
    return { revision, counts: [...counts] };
  } catch (error) {
    throw database_error(error, project_path, "status_counts");
  } finally {
    db?.close();
  }
}

/** 与公开 section revision 共用同一 meta 口径。 */
function read_items_revision(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(ITEMS_REVISION_META_KEY);
  if (row === undefined) return 0;
  return read_project_revision(JsonTool.parseStrict(row_text(row, "value")));
}
