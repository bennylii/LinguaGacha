import { hash as hash_bytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type { ItemStatus } from "../../domain/item";
import {
  build_project_item_duplicate_key,
  is_project_item_coordinator_status,
  type ProjectItemDuplicateIdentity,
} from "../../shared/project/project-item-duplicates";

export const ITEM_DUPLICATE_SCOPE_TABLE = "item_duplicate_scope";
export const ITEM_DUPLICATE_SCOPE_HASH_INDEX = "idx_item_duplicate_scope_hash";

export const CREATE_ITEM_DUPLICATE_SCOPE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${ITEM_DUPLICATE_SCOPE_TABLE} (
    item_id INTEGER PRIMARY KEY,
    hash BLOB NOT NULL
  );
`;
export const CREATE_ITEM_DUPLICATE_SCOPE_HASH_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS ${ITEM_DUPLICATE_SCOPE_HASH_INDEX}
    ON ${ITEM_DUPLICATE_SCOPE_TABLE}(hash);
`;
export const DROP_ITEM_DUPLICATE_SCOPE_HASH_INDEX_SQL = `
  DROP INDEX IF EXISTS ${ITEM_DUPLICATE_SCOPE_HASH_INDEX};
`;

/** 范围表只保存协调状态成员，读取时仍以完整重复身份确认候选。 */
export type ItemDuplicateScopeEntry = ProjectItemDuplicateIdentity &
  Readonly<{
    item_id: number;
    status: ItemStatus;
  }>;

/** 存储层用固定长度哈希缩小候选；命中后必须比较完整键防碰撞。 */
export function build_project_item_duplicate_hash(item: ProjectItemDuplicateIdentity): Buffer {
  return hash_bytes("sha256", build_project_item_duplicate_key(item), "buffer");
}

/**
 * 用条目集合重建范围表；调用方负责事务与连接。
 * 索引在回填期间移除，避免逐行维护；完成后立即重建。
 * 集合可能是与本次调用同作用域的惰性迭代器，必须在同步写入期间消费完，
 * 不能保存到事务外或跨异步等待。
 */
export function replace_item_duplicate_scope(
  db: DatabaseSync,
  items: Iterable<ItemDuplicateScopeEntry>,
): void {
  db.exec(DROP_ITEM_DUPLICATE_SCOPE_HASH_INDEX_SQL);
  db.prepare(`DELETE FROM ${ITEM_DUPLICATE_SCOPE_TABLE}`).run();
  const insert = db.prepare(
    `INSERT INTO ${ITEM_DUPLICATE_SCOPE_TABLE} (item_id, hash) VALUES (?, ?)`,
  );
  // 写入失败时 `for...of` 会调用迭代器的 return，触发流式读取方在 finally 中关闭游标。
  for (const item of items) {
    if (!is_project_item_coordinator_status(item.status)) continue;
    insert.run(item.item_id, build_project_item_duplicate_hash(item));
  }
  db.exec(CREATE_ITEM_DUPLICATE_SCOPE_HASH_INDEX_SQL);
}

/** 批量写入前复用预处理语句，避免逐条探测范围表结构。 */
export type ItemDuplicateScopeWriter = Readonly<{
  clear: () => void;
  write: (item: ItemDuplicateScopeEntry) => void;
}>;

/**
 * 范围表只在 schema 已建立时维护；历史迁移测试只构造 items 表时保持原写入次数。
 * 调用方负责事务提交与回滚，writer 本身不改变事务边界。
 */
export function create_item_duplicate_scope_writer(
  db: DatabaseSync,
): ItemDuplicateScopeWriter | null {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(ITEM_DUPLICATE_SCOPE_TABLE);
  if (table === undefined) {
    return null;
  }
  const clear_statement = db.prepare(`DELETE FROM ${ITEM_DUPLICATE_SCOPE_TABLE}`);
  const insert_statement = db.prepare(
    `INSERT OR REPLACE INTO ${ITEM_DUPLICATE_SCOPE_TABLE} (item_id, hash) VALUES (?, ?)`,
  );
  const delete_statement = db.prepare(
    `DELETE FROM ${ITEM_DUPLICATE_SCOPE_TABLE} WHERE item_id = ?`,
  );
  return {
    clear: () => clear_statement.run(),
    write: (item) => {
      if (is_project_item_coordinator_status(item.status)) {
        insert_statement.run(item.item_id, build_project_item_duplicate_hash(item));
      } else {
        delete_statement.run(item.item_id);
      }
    },
  };
}
