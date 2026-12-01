import type { DatabaseSync } from "node:sqlite";

import { create_item } from "../../../domain/item";
import { is_json_record } from "../../../domain/json";
import { is_project_item_coordinator_status } from "../../../shared/project/project-item-duplicates";
import { JsonTool } from "../../../shared/utils/json-tool";
import {
  CREATE_ITEM_DUPLICATE_SCOPE_HASH_INDEX_SQL,
  DROP_ITEM_DUPLICATE_SCOPE_HASH_INDEX_SQL,
  ITEM_DUPLICATE_SCOPE_TABLE,
  build_project_item_duplicate_hash,
} from "../../database/item-duplicate-scope";
import { row_number, row_text } from "../migration-row";

export const ITEM_DUPLICATE_SCOPE_MIGRATION_ID = "project-item-duplicate-scope";

/**
 * 迁移背景：
 * 写入范围需要按真实重复身份在事务内读取目标及同组协调成员。逐条记录完整重复键会扩大项目文件，
 * 全量哈希列又会重写全部 items；范围表只保存会参与协调的状态，并用哈希缩小候选。
 *
 * 生效场景：
 * schema 建立范围表后，打开旧工程时按最终 item 事实一次性回填。哈希索引在回填后重建，
 * 保留大批量插入的磁盘与耗时收益；迁移标记与数据在同一事务提交。
 *
 * 不处理范围：
 * 哈希只作候选，读取仍比较完整重复身份防碰撞。损坏 JSON 保留原文并跳过范围成员，
 * 不因单行历史数据阻断工程打开。
 */
export function run_project_item_duplicate_scope_migration(db: DatabaseSync): void {
  db.exec(DROP_ITEM_DUPLICATE_SCOPE_HASH_INDEX_SQL);
  db.prepare(`DELETE FROM ${ITEM_DUPLICATE_SCOPE_TABLE}`).run();
  const insert = db.prepare(
    `INSERT INTO ${ITEM_DUPLICATE_SCOPE_TABLE} (item_id, hash) VALUES (?, ?)`,
  );
  for (const row of db.prepare("SELECT id, data FROM items ORDER BY id").iterate()) {
    try {
      const parsed = JsonTool.parseStrict<unknown>(row_text(row, "data"));
      if (!is_json_record(parsed)) continue;
      const item = create_item(parsed);
      if (!is_project_item_coordinator_status(item.status)) continue;
      insert.run(row_number(row, "id"), build_project_item_duplicate_hash(item));
    } catch {
      // 保留历史逐行容错边界：损坏行原文留存，不作为范围成员。
    }
  }
  db.exec(CREATE_ITEM_DUPLICATE_SCOPE_HASH_INDEX_SQL);
}
