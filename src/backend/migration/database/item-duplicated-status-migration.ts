import type { DatabaseSync } from "node:sqlite";
import { normalize_batch_translation_progress } from "../../../domain/batch-translation";
import {
  normalize_item_name_field,
  normalize_item_status,
  type ItemNameField,
} from "../../../domain/item";
import { read_optional_item_name_text } from "../../../shared/item-name";
import { JsonTool } from "../../../shared/utils/json-tool";
import { read_migration_items, type ItemMigrationPayload } from "./item-migration";

/**
 * 迁移背景：
 * 旧版导出时为 `DUPLICATED` 条目借用译文。移除该状态后，每条记录需要保存自己的译文。
 *
 * 生效场景：
 * 同文件、同原文、同可见原名的已完成项中，取主键最小者的译文和译名，并将目标标为 `PROCESSED`。
 * 代表可能排在目标之后，因此扫描结束后再回填。
 * 若工程已保存 `meta.translation_extras`，同步重建其进度计数，避免新转入的条目缺失于进度统计。
 *
 * 不处理范围：
 * 缺少已完成代表时只将状态改为 `NONE`，保留原有译文和译名。其他状态的条目保持原样。
 */
export function run_item_duplicated_status_migration(db: DatabaseSync): void {
  const representatives = new Map<string, { dst: string; name_dst: ItemNameField }>();
  const pending: { id: number; data: ItemMigrationPayload; key: string }[] = [];
  let processed_line = 0;
  let error_line = 0;
  let total_line = 0;
  for (const { id, data } of read_migration_items(db)) {
    const raw_status = data["status"];
    if (raw_status === "DUPLICATED") {
      const key = JSON.stringify([
        String(data["file_path"] ?? ""),
        String(data["src"] ?? ""),
        read_optional_item_name_text(data["name_src"]),
      ]);
      pending.push({ id, data, key });
      continue;
    }
    const status = normalize_item_status(raw_status);
    if (status === "PROCESSED") {
      processed_line += 1;
      total_line += 1;
      const key = JSON.stringify([
        String(data["file_path"] ?? ""),
        String(data["src"] ?? ""),
        read_optional_item_name_text(data["name_src"]),
      ]);
      if (!representatives.has(key)) {
        representatives.set(key, {
          dst: String(data["dst"] ?? ""),
          name_dst: normalize_item_name_field(data["name_dst"]),
        });
      }
    } else if (status === "ERROR") {
      error_line += 1;
      total_line += 1;
    } else if (status === "NONE") {
      total_line += 1;
    }
  }
  if (pending.length === 0) return;
  const update = db.prepare("UPDATE items SET data = ? WHERE id = ?");
  for (const { id, data, key } of pending) {
    const translation = representatives.get(key);
    total_line += 1;
    if (translation === undefined) data["status"] = "NONE";
    else {
      processed_line += 1;
      Object.assign(data, {
        dst: translation.dst,
        name_dst: normalize_item_name_field(translation.name_dst),
        status: "PROCESSED",
      });
    }
    update.run(JsonTool.stringifyStrict(data), id);
  }
  const extras_row = db.prepare("SELECT value FROM meta WHERE key = 'translation_extras'").get();
  if (extras_row !== undefined && typeof extras_row["value"] === "string") {
    let parsed_extras: unknown;
    try {
      parsed_extras = JsonTool.parseStrict<unknown>(extras_row["value"]);
    } catch {
      parsed_extras = undefined;
    }
    const progress = normalize_batch_translation_progress(parsed_extras);
    const next_extras = {
      ...progress,
      processed_line,
      error_line,
      total_line,
      line: processed_line + error_line,
    };
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('translation_extras', ?)").run(
      JsonTool.stringifyStrict(next_extras),
    );
  }
}
