import type { JsonRecord } from "../../domain/json";

// 记录全量重复协调完成时的 items revision；后续条目写入会推进 revision，旧标记随之失效。
export const ITEM_DUPLICATE_COORDINATION_ITEMS_REVISION_META_KEY =
  "migration.item_duplicate_coordination_items_revision";

/**
 * 全量重复协调标记必须绑定当前 items revision。
 *
 * 缺失、非法或来自旧 revision 时继续协调；写入路径推进 items revision 后自然使标记失效，
 * 避免把“范围表已建好”误当成“条目状态已按同文件规则协调”。
 */
export function has_current_duplicate_coordination(
  meta: JsonRecord,
  items_revision: number,
): boolean {
  const marker = meta[ITEM_DUPLICATE_COORDINATION_ITEMS_REVISION_META_KEY];
  return (
    typeof marker === "number" &&
    Number.isSafeInteger(marker) &&
    marker >= 0 &&
    marker === items_revision
  );
}
