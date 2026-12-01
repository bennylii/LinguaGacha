import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { JsonTool } from "../../shared/utils/json-tool";
import {
  ITEM_DUPLICATE_SCOPE_HASH_INDEX,
  ITEM_DUPLICATE_SCOPE_TABLE,
} from "../database/item-duplicate-scope";
import type { DatabaseWritebackMigration } from "./migration-types";
import {
  mark_project_writeback_migration_applied,
  run_project_database_migrations,
  PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
} from "./database-migrations";
import { ITEM_DUPLICATE_SCOPE_MIGRATION_ID } from "./database/project-item-duplicate-scope-migration";
/** 按持久化 JSON 读取迁移完成标记。 */
function read_meta(db: DatabaseSync, key: string): unknown {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row === undefined ? null : JsonTool.parseStrict(String(row["value"]));
}

it("schema 幂等创建重复范围表和哈希索引", () => {
  using db = new DatabaseSync(":memory:");
  run_project_database_migrations(db, "1.0.0", []);
  const read_schema_names = () =>
    db
      .prepare("SELECT type, name FROM sqlite_master WHERE name IN (?, ?) ORDER BY type, name")
      .all(ITEM_DUPLICATE_SCOPE_TABLE, ITEM_DUPLICATE_SCOPE_HASH_INDEX);
  const expected = [
    { type: "index", name: ITEM_DUPLICATE_SCOPE_HASH_INDEX },
    { type: "table", name: ITEM_DUPLICATE_SCOPE_TABLE },
  ];
  expect(read_schema_names()).toEqual(expected);
  run_project_database_migrations(db, "1.0.0", []);
  expect(read_schema_names()).toEqual(expected);
});

it("打开流程可延迟重复范围回填并由调用方补记完成", () => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
  db.prepare("INSERT INTO items VALUES (1, ?)").run(
    JSON.stringify({ src: "正文", file_path: "a.txt", status: "NONE" }),
  );
  expect(
    run_project_database_migrations(db, "1.0.0", undefined, {
      defer_duplicate_scope_migration: true,
    }),
  ).toEqual({ duplicate_scope_migration_pending: true });
  expect(read_meta(db, PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)).not.toContain(
    ITEM_DUPLICATE_SCOPE_MIGRATION_ID,
  );

  mark_project_writeback_migration_applied(db, ITEM_DUPLICATE_SCOPE_MIGRATION_ID);
  expect(read_meta(db, PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)).toContain(
    ITEM_DUPLICATE_SCOPE_MIGRATION_ID,
  );
  expect(
    run_project_database_migrations(db, "1.0.0", undefined, {
      defer_duplicate_scope_migration: true,
    }),
  ).toEqual({ duplicate_scope_migration_pending: false });
});

it("按顺序建库和写回，失败原子回滚，重试及重复打开保留完成记录", () => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE records (name TEXT)");
  const failure = new Error("writeback failed");
  let fail = true;
  const migrations: DatabaseWritebackMigration[] = [
    {
      id: "first",
      run: (db) => {
        db.prepare("INSERT INTO records VALUES (?)").run("first");
      },
    },
    {
      id: "second",
      run: (db) => {
        db.prepare("INSERT INTO records VALUES (?)").run("second");
        if (fail) throw failure;
      },
    },
  ];
  expect(() => run_project_database_migrations(db, "1.0.0", migrations)).toThrow(failure);
  expect(db.prepare("SELECT name FROM records").all()).toEqual([{ name: "first" }]);
  expect(read_meta(db, PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)).toEqual(["first"]);
  expect(read_meta(db, "target_app_version")).toBe("1.0.0");
  fail = false;
  run_project_database_migrations(db, "1.0.0", migrations);
  run_project_database_migrations(db, "1.0.0", migrations);
  expect(db.prepare("SELECT name FROM records").all()).toEqual([
    { name: "first" },
    { name: "second" },
  ]);
  expect(read_meta(db, PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)).toEqual([
    "first",
    "second",
  ]);
});

it("版本维护失败回滚本项数据和迁移标记，保留前项已提交事实", () => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE records (name TEXT)");
  expect(() =>
    run_project_database_migrations(db, "2.0.0", [
      {
        id: "first",
        run: (db) => {
          db.exec("INSERT INTO records VALUES ('first')");
        },
      },
      {
        id: "second",
        run: (db) => {
          db.exec(`
        INSERT INTO records VALUES ('second');
        UPDATE meta SET value = '"1.0.0"' WHERE key = 'target_app_version';
        CREATE TRIGGER reject_version BEFORE INSERT ON meta WHEN NEW.key = 'target_app_version'
          BEGIN SELECT RAISE(ABORT, 'version write failed'); END;
      `);
        },
      },
    ]),
  ).toThrow("version write failed");
  expect(db.prepare("SELECT name FROM records").all()).toEqual([{ name: "first" }]);
  expect(read_meta(db, "target_app_version")).toBe("2.0.0");
  expect(read_meta(db, PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)).toEqual(["first"]);
});

it("无数据迁移仍升级版本，结构事务失败时版本与结构一起回滚", () => {
  using db = new DatabaseSync(":memory:");
  run_project_database_migrations(db, "1.0.0", []);
  db.exec(`
    ALTER TABLE assets DROP COLUMN sort_order;
    CREATE TRIGGER reject_version BEFORE INSERT ON meta WHEN NEW.key = 'target_app_version'
      BEGIN SELECT RAISE(ABORT, 'version write failed'); END;
  `);
  expect(() => run_project_database_migrations(db, "2.0.0", [])).toThrow("version write failed");
  expect(read_meta(db, "target_app_version")).toBe("1.0.0");
  expect(
    db
      .prepare("PRAGMA table_info(assets)")
      .all()
      .some((row) => row.name === "sort_order"),
  ).toBe(false);
  db.exec("DROP TRIGGER reject_version");
  run_project_database_migrations(db, "2.0.0", []);
  expect(read_meta(db, "target_app_version")).toBe("2.0.0");
  expect(
    db
      .prepare("PRAGMA table_info(assets)")
      .all()
      .some((row) => row.name === "sort_order"),
  ).toBe(true);
});

it.each([false, true])("真实旧工程完整升级及早期步骤已完成：%s", (partial) => {
  using db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE rules (id INTEGER PRIMARY KEY, type TEXT, data TEXT);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, path TEXT UNIQUE, data BLOB, original_size INTEGER, compressed_size INTEGER);
  `);
  const original = Buffer.from(
    JSON.stringify({
      project: {
        files: {
          first: { data: [["first"], ["second"]] },
          next: { data: [["原文"]] },
        },
      },
    }),
  );
  const compressed = zstdCompressSync(original);
  db.prepare("INSERT INTO assets VALUES (1, ?, ?, ?, ?)").run(
    "story.TRANS",
    compressed,
    original.length,
    compressed.length,
  );
  db.prepare("INSERT INTO assets VALUES (2, ?, ?, ?, ?)").run(
    "old.md",
    compressed,
    original.length,
    compressed.length,
  );
  const item = {
    src: "原文",
    dst: "译文",
    file_path: "story.TRANS",
    file_type: "TRANS",
    tag: "next",
    status: partial ? "PROCESSED" : "PROCESSED_IN_PAST",
    ...(partial ? { row: 2, text_type: "NONE", skip_internal_filter: true } : { row_number: "2" }),
    extra_field: {
      tag: ["aqua"],
      private: true,
      ...(partial ? { trans_ref: { file_key: "next", row_index: 0 } } : {}),
    },
    legacy_private: { keep: true },
  };
  db.prepare("INSERT INTO items VALUES (1, ?)").run(JSON.stringify(item));
  db.prepare("INSERT INTO items VALUES (2, ?)").run(
    JSON.stringify({ src: "# 旧正文", file_path: "old.md", file_type: "MD", row: 0 }),
  );
  db.prepare("INSERT INTO items VALUES (3, ?)").run("broken-json");
  db.prepare("INSERT INTO assets VALUES (3, ?, ?, ?, ?)").run(
    "script.rpy",
    compressed,
    original.length,
    compressed.length,
  );
  db.prepare("INSERT INTO items VALUES (4, ?)").run(
    JSON.stringify({
      file_path: "script.rpy",
      file_type: "RENPY",
      dst: "译文",
      extra_field: { renpy: { v: 1 } },
    }),
  );
  const early_ids = [
    "project-rule-storage",
    "quality-rule-entry-identity",
    "project-item-stable-metadata",
    "trans-item-metadata",
  ];
  if (partial)
    db.prepare("INSERT INTO meta VALUES (?, ?)").run(
      PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
      JSON.stringify(early_ids),
    );

  run_project_database_migrations(db, "1.0.0");

  const rows = db.prepare("SELECT data FROM items ORDER BY id").all();
  expect(JSON.parse(String(rows[0]!["data"]))).toMatchObject({
    src: "原文",
    dst: "译文",
    row: 2,
    status: "PROCESSED",
    skip_internal_filter: true,
    name_src: null,
    name_dst: null,
    extra_field: { tag: ["aqua"], private: true, trans_ref: { file_key: "next", row_index: 0 } },
    legacy_private: { keep: true },
  });
  expect(JSON.parse(String(rows[0]!["data"]))).not.toHaveProperty("row_number");
  expect(JSON.parse(String(rows[1]!["data"]))).not.toHaveProperty("file_type");
  expect(JSON.parse(String(rows[0]!["data"]))).not.toHaveProperty("text_type");
  expect(
    db.prepare("SELECT file_type FROM assets WHERE path = ?").get("old.md")?.["file_type"],
  ).toBe("MD");
  expect(rows[2]!["data"]).toBe("broken-json");
  expect(
    db.prepare("SELECT file_type FROM assets WHERE path = 'script.rpy'").get()?.["file_type"],
  ).toBe("RENPY_RPY");
  expect(JSON.parse(String(rows[3]!["data"]))).toMatchObject({
    dst: "译文",
    extra_field: { renpy_rpy: { v: 1 } },
  });
  expect(
    db.prepare(`SELECT item_id FROM ${ITEM_DUPLICATE_SCOPE_TABLE} ORDER BY item_id`).all(),
  ).toEqual([{ item_id: 1 }, { item_id: 2 }, { item_id: 4 }]);
  expect(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(ITEM_DUPLICATE_SCOPE_HASH_INDEX),
  ).toBeDefined();
  expect(read_meta(db, PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)).toEqual([
    ...early_ids,
    "project-item-public-contract",
    "asset-file-type",
    "renpy-rpy-file-type",
    "project-item-duplicate-scope",
  ]);
  expect(db.prepare("SELECT sort_order FROM assets").get()?.["sort_order"]).toBe(0);
  const meta = db.prepare("SELECT * FROM meta ORDER BY key").all();
  run_project_database_migrations(db, "1.0.0");
  expect(db.prepare("SELECT data FROM items ORDER BY id").all()).toEqual(rows);
  expect(db.prepare("SELECT * FROM meta ORDER BY key").all()).toEqual(meta);
});

it("空库完成迁移后新增的原生 Ren’Py 资产在重新打开时保留身份", () => {
  using db = new DatabaseSync(":memory:");
  run_project_database_migrations(db, "1.0.0");
  db.exec(
    "INSERT INTO assets (path, file_type, data, original_size, compressed_size) VALUES ('game.renpy', 'RENPY', X'', 0, 0)",
  );
  const item = { file_path: "game.renpy", extra_field: { renpy: { key: "say:1" } } };
  db.prepare("INSERT INTO items(data) VALUES (?)").run(JSON.stringify(item));
  run_project_database_migrations(db, "1.0.0");
  expect(db.prepare("SELECT file_type FROM assets").get()?.["file_type"]).toBe("RENPY");
  expect(JSON.parse(String(db.prepare("SELECT data FROM items").get()?.["data"]))).toEqual(item);
});
