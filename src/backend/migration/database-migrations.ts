import { update_project_file_version } from "../database/project-file-version";
import { run_asset_file_type_migration } from "./database/asset-file-type-migration";
import { run_renpy_rpy_file_type_migration } from "./database/renpy-rpy-file-type-migration";
import type { DatabaseSync } from "node:sqlite";
import type { DatabaseWritebackMigration } from "./migration-types";
import { JsonTool } from "../../shared/utils/json-tool";
import { row_text } from "./migration-row";
import { run_project_schema_migration } from "./database/project-schema-migration";
import {
  ITEM_DUPLICATE_SCOPE_MIGRATION_ID,
  run_project_item_duplicate_scope_migration,
} from "./database/project-item-duplicate-scope-migration";
import { run_project_item_public_contract_migration } from "./database/project-item-public-contract-migration";
import { run_project_item_stable_metadata_migration } from "./database/project-item-stable-metadata-migration";
import { run_project_rule_storage_migration } from "./database/project-rule-storage-migration";
import { run_quality_rule_entry_identity_migration } from "./database/quality-rule-entry-identity-migration";
import { run_trans_item_metadata_migration } from "./database/trans-item-metadata-migration";

// 顺序属于升级契约：先补齐条目，再将文件身份移交资产，最后重命名旧 Ren’Py 格式。
const DATABASE_WRITEBACK_MIGRATIONS: readonly DatabaseWritebackMigration[] = [
  { id: "project-rule-storage", run: run_project_rule_storage_migration },
  { id: "quality-rule-entry-identity", run: run_quality_rule_entry_identity_migration },
  { id: "project-item-stable-metadata", run: run_project_item_stable_metadata_migration },
  { id: "trans-item-metadata", run: run_trans_item_metadata_migration },
  { id: "project-item-public-contract", run: run_project_item_public_contract_migration },
  { id: "asset-file-type", run: run_asset_file_type_migration },
  { id: "renpy-rpy-file-type", run: run_renpy_rpy_file_type_migration },
  { id: ITEM_DUPLICATE_SCOPE_MIGRATION_ID, run: run_project_item_duplicate_scope_migration },
];
export const PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY =
  "applied_writeback_migrations";

export type ProjectDatabaseMigrationResult = Readonly<{
  duplicate_scope_migration_pending: boolean; // 调用方用已读取条目在打开事务内补建。
}>;

/**
 * 创建或打开准备先补结构，再执行逐项原子写回。完成标记与数据在同一事务保存。
 * 打开流程可延迟重复范围回填，避免先全量解析条目再在打开事务内重复解析一次。
 */
export function run_project_database_migrations(
  db: DatabaseSync,
  current_app_version: string,
  writeback_migrations: readonly DatabaseWritebackMigration[] = DATABASE_WRITEBACK_MIGRATIONS,
  options: Readonly<{ defer_duplicate_scope_migration?: boolean }> = {},
): ProjectDatabaseMigrationResult {
  run_in_transaction(db, () => {
    run_project_schema_migration(db);
    update_project_file_version(db, current_app_version);
  });
  const writeback_ids = writeback_migrations.map(({ id }) => id);
  const applied_ids = read_applied_writeback_migration_ids(db);
  const defer_duplicate_scope =
    options.defer_duplicate_scope_migration === true &&
    writeback_migrations.some(({ id }) => id === ITEM_DUPLICATE_SCOPE_MIGRATION_ID) &&
    !applied_ids.has(ITEM_DUPLICATE_SCOPE_MIGRATION_ID);
  for (const migration of writeback_migrations) {
    if (applied_ids.has(migration.id)) continue;
    if (defer_duplicate_scope && migration.id === ITEM_DUPLICATE_SCOPE_MIGRATION_ID) continue;
    run_in_transaction(db, () => {
      migration.run(db);
      update_project_file_version(db, current_app_version);
      applied_ids.add(migration.id);
      write_applied_writeback_migration_ids(db, applied_ids, writeback_ids);
    });
  }
  return { duplicate_scope_migration_pending: defer_duplicate_scope };
}

/** 延迟迁移在调用方事务内完成后补记，顺序与其他写回迁移一致。 */
export function mark_project_writeback_migration_applied(
  db: DatabaseSync,
  migration_id: string,
): void {
  const applied_ids = read_applied_writeback_migration_ids(db);
  applied_ids.add(migration_id);
  write_applied_writeback_migration_ids(
    db,
    applied_ids,
    DATABASE_WRITEBACK_MIGRATIONS.map(({ id }) => id),
  );
}

/**
 * 读取已完成迁移 id。损坏或旧格式值视为未执行，让幂等迁移重新修正项目事实。
 */
function read_applied_writeback_migration_ids(db: DatabaseSync): Set<string> {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY);
  if (row === undefined) {
    return new Set<string>();
  }
  try {
    const value = JsonTool.parseStrict<unknown>(row_text(row, "value"));
    return Array.isArray(value)
      ? new Set(value.filter((entry): entry is string => typeof entry === "string"))
      : new Set<string>();
  } catch {
    return new Set<string>();
  }
}

/**
 * 按执行顺序保存迁移 ID，便于核对持久化标记。
 */
function write_applied_writeback_migration_ids(
  db: DatabaseSync,
  applied_ids: Set<string>,
  writeback_ids: readonly string[],
): void {
  const ordered_ids = writeback_ids.filter((id) => applied_ids.has(id));
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
    JsonTool.stringifyStrict(ordered_ids),
  );
}

/**
 * 单项结构迁移或数据写回原子提交，失败时回滚并保留原始异常。
 */
function run_in_transaction(db: DatabaseSync, callback: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    callback();
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 回滚失败时保留原始异常，避免掩盖真正的迁移错误
    }
    throw error;
  }
}
