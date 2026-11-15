import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { create_item } from "../../../domain/item";
import { build_project_item_duplicate_hash } from "../../database/item-duplicate-scope";
import { normalize_migration_file_type, write_item_migration } from "./item-migration";

it("已发布条目类型保持原值，MD 留给打开期重建", () => {
  const published_types = [
    "NONE",
    "MD",
    "MD_V2",
    "TXT",
    "SRT",
    "ASS",
    "VTT",
    "LRC",
    "EPUB",
    "XLSX",
    "WOLFXLSX",
    "RENPY",
    "TRANS",
    "KVJSON",
    "MESSAGEJSON",
  ];
  expect(published_types.map(normalize_migration_file_type)).toEqual(published_types);
});

it("未发布条目类型和非法值不进入历史迁移值域", () => {
  for (const value of [
    "RPGMAKER_MV_MZ",
    "RPGMAKER_RGSS",
    "PDF",
    "unknown",
    "txt",
    null,
    undefined,
    1,
  ]) {
    expect(normalize_migration_file_type(value)).toBe("NONE");
  }
});

it("逐行跳过损坏及非对象载荷，只写回发生变化的对象", () => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
  const originals = ["broken-json", "[]", "null", '{"src":"keep"}', '{"src":"old","private":true}'];
  const insert = db.prepare("INSERT INTO items VALUES (?, ?)");
  originals.forEach((data, index) => insert.run(index + 1, data));
  const changes_before = db.prepare("SELECT total_changes() AS count").get()!["count"] as number;

  write_item_migration(db, (item) => ({
    data: { ...item, src: item["src"] === "old" ? "new" : item["src"] },
    changed: item["src"] === "old",
  }));

  expect(
    db
      .prepare("SELECT data FROM items ORDER BY id")
      .all()
      .map((row) => row["data"]),
  ).toEqual([...originals.slice(0, -1), '{"src":"new","private":true}']);
  // SQL 实际写入次数证明未变化行没有重写，独立于归一函数的 changed 返回值。
  expect(db.prepare("SELECT total_changes() AS count").get()!["count"]).toBe(changes_before + 1);
});

it("范围表存在时按写回后的状态维护成员和哈希", () => {
  using db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE item_duplicate_scope (item_id INTEGER PRIMARY KEY, hash BLOB NOT NULL);
  `);
  const insert = db.prepare("INSERT INTO items VALUES (?, ?)");
  insert.run(1, JSON.stringify({ marker: 1, src: "old", file_path: "a", status: "NONE" }));
  insert.run(2, JSON.stringify({ marker: 2, src: "keep", file_path: "a", status: "RULE_SKIPPED" }));
  insert.run(3, JSON.stringify({ marker: 3, src: "keep", file_path: "a", status: "NONE" }));
  insert.run(4, JSON.stringify({ marker: 4, src: "keep", file_path: "a", status: "NONE" }));
  const stale_hash = Buffer.from("stale");
  db.prepare("INSERT INTO item_duplicate_scope VALUES (1, ?)").run(stale_hash);
  db.prepare("INSERT INTO item_duplicate_scope VALUES (3, ?)").run(stale_hash);

  write_item_migration(db, (item) => {
    if (item["marker"] === 1) return { data: { ...item, src: "new" }, changed: true };
    if (item["marker"] === 2) return { data: { ...item, status: "NONE" }, changed: true };
    if (item["marker"] === 3) return { data: { ...item, status: "EXCLUDED" }, changed: true };
    return { data: item, changed: false };
  });

  const rows = db.prepare("SELECT item_id, hash FROM item_duplicate_scope ORDER BY item_id").all();
  expect(rows.map((row) => row["item_id"])).toEqual([1, 2]);
  expect(
    Buffer.from(rows[0]!["hash"] as Uint8Array).equals(
      build_project_item_duplicate_hash(create_item({ src: "new", file_path: "a" })),
    ),
  ).toBe(true);
  expect(
    Buffer.from(rows[1]!["hash"] as Uint8Array).equals(
      build_project_item_duplicate_hash(create_item({ src: "keep", file_path: "a" })),
    ),
  ).toBe(true);
});
