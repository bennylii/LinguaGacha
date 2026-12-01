import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { open_immutable, verify_saved_rows } from "./fixture.mjs";

it("仅在已退出的副本上允许空 WAL，并从主文件验证保存值", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "q6-db-"));
  const file = path.join(dir, "fixture.lg");
  try {
    {
      using db = new DatabaseSync(file);
      db.exec(
        `CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT); INSERT INTO items VALUES (1, '{"dst":"saved"}');`,
      );
    }
    await writeFile(file + "-wal", "");
    await writeFile(file + "-shm", "read-mark only");
    expect(() => open_immutable(file)).toThrow("-wal");
    {
      using db = open_immutable(file, { after_exit: true });
      verify_saved_rows(db, [{ item_id: 1, dst: "saved" }]);
      expect(() => verify_saved_rows(db, [{ item_id: 1, dst: "missing" }])).toThrow();
    }
    await writeFile(file + "-wal", "not safe to ignore");
    expect(() => open_immutable(file, { after_exit: true })).toThrow("-wal");
    await writeFile(file + "-wal", "");
    await writeFile(file + "-journal", "");
    expect(() => open_immutable(file, { after_exit: true })).toThrow("-journal");
  } finally {
    await rm(dir, { recursive: true });
  }
});
