import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { statSync } from "node:fs";

export function open_immutable(file, { after_exit = false } = {}) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = statSync(file + suffix, { throwIfNoEntry: false });
    const harmless =
      after_exit && (suffix === "-shm" || (suffix === "-wal" && sidecar?.size === 0));
    assert(!sidecar || harmless, `不可忽略仍存在的事务副文件: ${suffix}`);
  }
  const url = pathToFileURL(file);
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url, { readOnly: true });
}

export function verify_saved_rows(db, changes) {
  const read = db.prepare("SELECT data FROM items WHERE id = ?");
  for (const { item_id, dst } of changes) assert.equal(JSON.parse(read.get(item_id).data).dst, dst);
  assert.equal(db.prepare("PRAGMA integrity_check(1)").get().integrity_check, "ok");
}

export function workspace_expected(file, metadata) {
  using db = open_immutable(file);
  return {
    count: db.prepare("SELECT COUNT(*) AS n FROM items").get().n,
    metadata,
    *rows() {
      using source = open_immutable(file);
      for (const { id, data } of source
        .prepare("SELECT id,data FROM items ORDER BY id")
        .iterate()) {
        const item = JSON.parse(data);
        yield {
          item_id: id,
          src: item.src ?? "",
          dst: item.dst ?? "",
          name_src: item.name_src,
          name_dst: item.name_dst,
          file_path: item.file_path ?? "",
          row_number: item.row ?? 0,
          status: item.status ?? "NONE",
          extra_field: item.extra_field,
        };
      }
    },
  };
}
