import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, afterEach, it, expect } from "vitest";
import { ProjectDatabase } from "./database-operations";
import {
  build_project_item_duplicate_hash,
  ITEM_DUPLICATE_SCOPE_HASH_INDEX,
  ITEM_DUPLICATE_SCOPE_TABLE,
} from "./item-duplicate-scope";
import { ZstdTool } from "./zstd-tool";
import { build_project_item_public_record, create_item } from "../../domain/item";
import { plan_project_item_changes } from "../../shared/project/project-item-write-planner";
import { read_pdf_document } from "../file/pdf/pdf-document";
import { create_pdf_fixture } from "../file/pdf/test-support";
import { PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY } from "../migration/database-migrations";
import { ITEM_DUPLICATE_SCOPE_MIGRATION_ID } from "../migration/database/project-item-duplicate-scope-migration";
import { JsonTool } from "../../shared/utils/json-tool";

let temp_dir: string;
let database: ProjectDatabase;
beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-database-access-"));
  database = new ProjectDatabase("1.0.0");
});
afterEach(async () => {
  await database.close();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

/** 真实临时工程同时验证作用域读写与持久化格式。 */
async function create_database_project(name: string) {
  const lg_path = project_path(name + ".lg");
  await database.create_project(lg_path, name);
  return { database, lg_path };
}
/** 所有资产与工程均限制在本例目录。 */
function project_path(name: string): string {
  return path.join(temp_dir, name);
}

it("只推进受支持的section revision，并忽略重复 section", async () => {
  const { database, lg_path } = await create_database_project("section-revision");

  expect(
    await database.transaction(lg_path, (writer) =>
      writer.bump_section_revisions(lg_path, ["items", "files", "items", "project"]),
    ),
  ).toEqual({ items: 1, files: 1 });
  expect(
    await database.transaction(lg_path, (writer) =>
      writer.bump_section_revisions(lg_path, ["items"]),
    ),
  ).toEqual({ items: 2 });
  expect(await database.get_all_meta(lg_path)).toMatchObject({
    "project_runtime_revision.items": 2,
    "project_runtime_revision.files": 1,
  });
});

it("数据库从历史小数修订的整数基线推进", async () => {
  const { database, lg_path } = await create_database_project("revision-baseline");
  await database.transaction(lg_path, (writer) =>
    writer.set_meta(lg_path, "project_runtime_revision.items", "1.8"),
  );
  expect(
    await database.transaction(lg_path, (writer) =>
      writer.bump_section_revisions(lg_path, ["items"]),
    ),
  ).toEqual({ items: 2 });
  expect((await database.get_all_meta(lg_path))["project_runtime_revision.items"]).toBe(2);
});

it("按排序快照维护 asset，并可更新和读取内容", async () => {
  const { database, lg_path } = await create_database_project("asset-list");

  await database.transaction(lg_path, (writer) =>
    writer.add_asset(lg_path, "chapter-b.txt", Buffer.from("beta"), "TXT", null, 10),
  );
  await database.transaction(lg_path, (writer) =>
    writer.add_asset(lg_path, "chapter-a.txt", Buffer.from("alpha"), "TXT", null),
  );
  await database.transaction(lg_path, (writer) =>
    writer.add_asset(lg_path, "cover.bin", Buffer.from("cover"), "NONE", null, 0),
  );
  await database.transaction(lg_path, (writer) =>
    writer.update_asset_sort_orders(lg_path, ["chapter-a.txt", "cover.bin", "chapter-b.txt"]),
  );
  await database.transaction(lg_path, (writer) =>
    writer.update_asset(lg_path, "chapter-b.txt", Buffer.from("updated-beta"), "TXT", null),
  );

  expect(await database.get_asset_count(lg_path)).toBe(3);
  expect(await database.get_all_asset_records(lg_path)).toEqual([
    { path: "chapter-a.txt", sort_order: 0, file_type: "TXT" },
    { path: "cover.bin", sort_order: 1, file_type: "NONE" },
    { path: "chapter-b.txt", sort_order: 2, file_type: "TXT" },
  ]);
  expect(
    (await database.read_asset_content(lg_path, "chapter-b.txt"))!.equals(
      Buffer.from("updated-beta"),
    ),
  ).toBe(true);
});

it("打开期协调严格校验条目，普通项目读取仍保留历史形态", async () => {
  const { database, lg_path } = await create_database_project("coordination-items");
  const ids = await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "script.txt", Buffer.from("text"), "TXT", null);
    return writer.set_items(lg_path, [
      // 旧工程可能缺少 status，读取时与 `create_item` 一致按 NONE 参与协调。
      { src: "legacy", file_path: "script.txt" },
      create_item({ src: "none", file_path: "script.txt", status: "NONE" }),
      create_item({ src: "rule", file_path: "script.txt", status: "RULE_SKIPPED" }),
      create_item({ src: "processed", file_path: "script.txt", status: "PROCESSED" }),
      create_item({ src: "excluded", file_path: "script.txt", status: "EXCLUDED" }),
      create_item({ src: "duplicated", file_path: "script.txt", status: "DUPLICATED" }),
      create_item({ src: "error", file_path: "script.txt", status: "ERROR" }),
      create_item({ src: "language", file_path: "script.txt", status: "LANGUAGE_SKIPPED" }),
      // 未知状态归一为 NONE，仍属于协调成员。
      { src: "unknown", file_path: "script.txt", status: "LEGACY_STATUS" },
    ]);
  });
  await database.close_project(lg_path);
  let deep_extra: unknown = "deep";
  for (let depth = 0; depth < 1_024; depth += 1) deep_extra = [deep_extra];
  {
    using raw = new DatabaseSync(lg_path);
    const insert_raw = raw.prepare("INSERT INTO items (id, data) VALUES (?, ?)");
    // SQLite JSON 函数不认 BOM、按首键取值且拒绝深嵌套；项目解析器都按 JS 语义读取。
    insert_raw.run(
      20,
      `\uFEFF${JSON.stringify({ src: "bom", file_path: "script.txt", status: "PROCESSED" })}`,
    );
    insert_raw.run(
      21,
      '{"src":"duplicate-status","file_path":"script.txt","status":"EXCLUDED","status":"PROCESSED"}',
    );
    insert_raw.run(
      22,
      JsonTool.stringifyStrict({
        src: "deep",
        file_path: "script.txt",
        status: "PROCESSED",
        extra_field: deep_extra,
      }),
    );
    // 载荷里的历史 `item_id` 不能覆盖物理主键。
    insert_raw.run(
      23,
      '{"src":"payload-id","item_id":999,"file_path":"script.txt","status":"PROCESSED"}',
    );
  }

  expect(
    (await database.get_all_items(lg_path)).filter((item) =>
      [ids[0], ids[8], 20, 21, 22, 23].includes(Number(item["id"])),
    ),
  ).toHaveLength(6);
  // 打开协调不能用项目解析器的缺省字段掩盖不完整公开 DTO；失败时由打开事务回滚。
  await expect(database.get_duplicate_coordination_items(lg_path)).rejects.toMatchObject({
    code: "file.invalid_structure",
    diagnostic_context: { reason: "item_payload_incomplete" },
  });

  expect(
    await database.read(lg_path, (reader) => reader.get_item_duplicate_scope_entries(lg_path)),
  ).toEqual([
    { item_id: ids[0], file_path: "script.txt", src: "legacy", name_src: null, status: "NONE" },
    { item_id: ids[1], file_path: "script.txt", src: "none", name_src: null, status: "NONE" },
    {
      item_id: ids[3],
      file_path: "script.txt",
      src: "processed",
      name_src: null,
      status: "PROCESSED",
    },
    {
      item_id: ids[5],
      file_path: "script.txt",
      src: "duplicated",
      name_src: null,
      status: "DUPLICATED",
    },
    { item_id: ids[6], file_path: "script.txt", src: "error", name_src: null, status: "ERROR" },
    { item_id: ids[8], file_path: "script.txt", src: "unknown", name_src: null, status: "NONE" },
    { item_id: 20, file_path: "script.txt", src: "bom", name_src: null, status: "PROCESSED" },
    {
      item_id: 21,
      file_path: "script.txt",
      src: "duplicate-status",
      name_src: null,
      status: "PROCESSED",
    },
    { item_id: 22, file_path: "script.txt", src: "deep", name_src: null, status: "PROCESSED" },
    {
      item_id: 23,
      file_path: "script.txt",
      src: "payload-id",
      name_src: null,
      status: "PROCESSED",
    },
  ]);
});

it("打开协调遇损坏或非对象载荷失败，范围回填仍跳过该行", async () => {
  const { database, lg_path } = await create_database_project("coordination-corrupt");
  await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "script.txt", Buffer.from("text"), "TXT", null);
    writer.set_items(lg_path, [
      create_item({ id: 1, src: "ok", file_path: "script.txt", status: "PROCESSED" }),
    ]);
  });
  await database.close_project(lg_path);
  {
    using raw = new DatabaseSync(lg_path);
    raw.prepare("INSERT INTO items (id, data) VALUES (?, ?)").run(2, "{broken");
    // 顶层 JSON 不是对象时不能像空对象那样默认化成 NONE 协调成员。
    raw.prepare("INSERT INTO items (id, data) VALUES (?, ?)").run(3, "null");
    raw.prepare("INSERT INTO items (id, data) VALUES (?, ?)").run(4, "[]");
  }

  // 打开协调需要完整集合，坏行阻断打开并让调用方回滚整个事务和完成标记。
  await expect(database.get_duplicate_coordination_items(lg_path)).rejects.toMatchObject({
    code: "file.invalid_structure",
  });

  // 延迟范围回填保留逐行容错；损坏与非对象载荷都不成为范围成员。
  await database.transaction(lg_path, (writer) => {
    writer.complete_item_duplicate_scope_migration(lg_path, null);
  });
  const reopened = new DatabaseSync(lg_path, { readOnly: true });
  try {
    expect(
      reopened.prepare(`SELECT item_id FROM ${ITEM_DUPLICATE_SCOPE_TABLE} ORDER BY item_id`).all(),
    ).toEqual([{ item_id: 1 }]);
  } finally {
    reopened.close();
  }
});

it("事务内流式回填重复范围表并跳过损坏条目", async () => {
  const { database, lg_path } = await create_database_project("stream-scope");
  const long_src = "长".repeat(20_000);
  await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "script.txt", Buffer.from("text"), "TXT", null);
    writer.set_items(lg_path, [
      create_item({ id: 7, file_path: "script.txt", row: 0, src: "甲", status: "PROCESSED" }),
      create_item({ id: 40, file_path: "script.txt", row: 1, src: long_src, status: "NONE" }),
      create_item({ id: 900, file_path: "script.txt", row: 2, src: "排除", status: "EXCLUDED" }),
      create_item({
        id: 901,
        file_path: "script.txt",
        row: 3,
        src: "跳过",
        status: "RULE_SKIPPED",
      }),
    ]);
  });
  await database.close_project(lg_path);
  {
    using raw = new DatabaseSync(lg_path);
    raw.prepare("INSERT INTO items (data) VALUES (?)").run("{broken");
    raw
      .prepare(`INSERT INTO ${ITEM_DUPLICATE_SCOPE_TABLE} (item_id, hash) VALUES (900, x'00')`)
      .run();
  }

  await database.transaction(lg_path, (writer) => {
    writer.complete_item_duplicate_scope_migration(lg_path, null);
  });

  const reopened = new DatabaseSync(lg_path, { readOnly: true });
  try {
    const scope = reopened
      .prepare(`SELECT item_id, hash FROM ${ITEM_DUPLICATE_SCOPE_TABLE} ORDER BY item_id`)
      .all();
    expect(scope.map((row) => row["item_id"])).toEqual([7, 40]);
    expect(Buffer.from(scope[0]!["hash"] as Uint8Array)).toEqual(
      build_project_item_duplicate_hash({
        file_path: "script.txt",
        src: "甲",
        name_src: null,
      }),
    );
    expect(Buffer.from(scope[1]!["hash"] as Uint8Array)).toEqual(
      build_project_item_duplicate_hash({
        file_path: "script.txt",
        src: long_src,
        name_src: null,
      }),
    );
    expect(
      reopened
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(ITEM_DUPLICATE_SCOPE_HASH_INDEX),
    ).toBeDefined();
  } finally {
    reopened.close();
  }
});

it("空工程流式回填写入空范围表并建立索引", async () => {
  const { database, lg_path } = await create_database_project("stream-scope-empty");

  await database.transaction(lg_path, (writer) => {
    writer.complete_item_duplicate_scope_migration(lg_path, null);
  });

  const reopened = new DatabaseSync(lg_path, { readOnly: true });
  try {
    expect(
      reopened.prepare(`SELECT COUNT(*) AS count FROM ${ITEM_DUPLICATE_SCOPE_TABLE}`).get(),
    ).toEqual({ count: 0 });
    expect(
      reopened
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(ITEM_DUPLICATE_SCOPE_HASH_INDEX),
    ).toBeDefined();
  } finally {
    reopened.close();
  }
});

it("流式回填失败回滚范围与标记，移除故障后可重试", async () => {
  const { database, lg_path } = await create_database_project("stream-scope-failure");
  await database.transaction(lg_path, (writer) => {
    writer.set_items(lg_path, [
      create_item({ id: 1, file_path: "a.txt", row: 0, src: "甲", status: "PROCESSED" }),
      create_item({ id: 2, file_path: "a.txt", row: 1, src: "乙", status: "NONE" }),
    ]);
  });
  await database.close_project(lg_path);
  {
    using legacy = new DatabaseSync(lg_path);
    legacy.prepare(`DELETE FROM ${ITEM_DUPLICATE_SCOPE_TABLE}`).run();
    const applied = JsonTool.parseStrict(
      String(
        legacy
          .prepare("SELECT value FROM meta WHERE key = ?")
          .get(PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)?.["value"],
      ),
    ) as string[];
    legacy
      .prepare("UPDATE meta SET value = ? WHERE key = ?")
      .run(
        JSON.stringify(applied.filter((id) => id !== ITEM_DUPLICATE_SCOPE_MIGRATION_ID)),
        PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY,
      );
    legacy.exec(`
      CREATE TRIGGER reject_scope_insert BEFORE INSERT ON ${ITEM_DUPLICATE_SCOPE_TABLE}
      BEGIN SELECT RAISE(ABORT, 'scope write failed'); END;
    `);
  }

  await expect(
    database.transaction(lg_path, (writer) => {
      writer.complete_item_duplicate_scope_migration(lg_path, null);
    }),
  ).rejects.toThrow();

  {
    using failed = new DatabaseSync(lg_path);
    try {
      expect(
        failed.prepare(`SELECT COUNT(*) AS count FROM ${ITEM_DUPLICATE_SCOPE_TABLE}`).get(),
      ).toEqual({ count: 0 });
      expect(
        (
          JsonTool.parseStrict(
            String(
              failed
                .prepare("SELECT value FROM meta WHERE key = ?")
                .get(PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)?.["value"],
            ),
          ) as string[]
        ).includes(ITEM_DUPLICATE_SCOPE_MIGRATION_ID),
      ).toBe(false);
      failed.exec("DROP TRIGGER reject_scope_insert");
    } finally {
      failed.close();
    }
  }

  await database.transaction(lg_path, (writer) => {
    writer.complete_item_duplicate_scope_migration(lg_path, null);
  });
  const reopened = new DatabaseSync(lg_path, { readOnly: true });
  try {
    expect(
      reopened.prepare(`SELECT item_id FROM ${ITEM_DUPLICATE_SCOPE_TABLE} ORDER BY item_id`).all(),
    ).toEqual([{ item_id: 1 }, { item_id: 2 }]);
    expect(
      (
        JsonTool.parseStrict(
          String(
            reopened
              .prepare("SELECT value FROM meta WHERE key = ?")
              .get(PROJECT_DATABASE_APPLIED_WRITEBACK_MIGRATIONS_META_KEY)?.["value"],
          ),
        ) as string[]
      ).includes(ITEM_DUPLICATE_SCOPE_MIGRATION_ID),
    ).toBe(true);
  } finally {
    reopened.close();
  }
});

it("按 id 游标有界读取 item 窗口并保留超长单条", async () => {
  const { database, lg_path } = await create_database_project("item-window");
  await database.transaction(lg_path, (writer) =>
    writer.add_asset(lg_path, "window.txt", Buffer.from("text"), "TXT", null),
  );
  const first = { src: "a", file_path: "window.txt", row: 0 };
  const second = { src: "b".repeat(500), file_path: "window.txt", row: 1 };
  const third = { src: "c", file_path: "window.txt", row: 2 };
  const ids = await database.transaction(lg_path, (writer) =>
    writer.set_items(lg_path, [first, second, third]),
  );
  const first_bytes = JSON.stringify(first).length * 2;
  const second_bytes = JSON.stringify(second).length * 2;

  const byte_bounded = await database.read_items_window(lg_path, 0, {
    max_items: 10,
    max_bytes: first_bytes + second_bytes - 1,
  });
  expect(byte_bounded.items.map((item) => item["id"])).toEqual([ids[0]]);
  expect(byte_bounded.next_item_id).toBe(ids[0]);

  const count_bounded = await database.read_items_window(lg_path, 0, {
    max_items: 2,
    max_bytes: 1024 * 1024,
  });
  expect(count_bounded.items.map((item) => item["id"])).toEqual(ids.slice(0, 2));
  expect(count_bounded.next_item_id).toBe(ids[1]);

  const oversized_second = await database.read_items_window(lg_path, ids[0]!, {
    max_items: 10,
    max_bytes: 1,
  });
  expect(oversized_second.items.map((item) => item["id"])).toEqual([ids[1]]);
  expect(oversized_second.next_item_id).toBe(ids[1]);

  const empty = await database.read_items_window(lg_path, ids[2]!, {
    max_items: 10,
    max_bytes: 1024 * 1024,
  });
  expect(empty).toEqual({ items: [], next_item_id: ids[2] });
});

it("批量替换 item 后保持回查顺序并支持字段补丁", async () => {
  const { database, lg_path } = await create_database_project("items");
  await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "script-a.txt", Buffer.from("おはよう"), "TXT", null);
    writer.add_asset(lg_path, "script-b.txt", Buffer.from("こんばんは"), "TXT", null);
  });

  expect(
    await database.transaction(lg_path, (writer) =>
      writer.set_items(lg_path, [
        { id: 10, file_path: "script-a.txt", file_type: "TXT", src: "おはよう", status: "NONE" },
        { file_path: "script-b.txt", file_type: "TXT", src: "こんばんは", status: "PROCESSED" },
      ]),
    ),
  ).toEqual([10, 11]);
  expect(await database.get_item_count(lg_path)).toBe(2);
  await database.transaction(lg_path, (writer) =>
    writer.patch_item_translation_fields(lg_path, [
      { item_id: 10, next: { dst: "", name_dst: null, status: "PROCESSED" } },
    ]),
  );
  expect(await database.get_items_by_ids(lg_path, [11, 10, 11, 999])).toEqual([
    { id: 11, file_path: "script-b.txt", file_type: "TXT", src: "こんばんは", status: "PROCESSED" },
    {
      id: 10,
      file_path: "script-a.txt",
      file_type: "TXT",
      src: "おはよう",
      dst: "",
      name_dst: null,
      status: "PROCESSED",
    },
  ]);
});

it("按资产路径只读取该文件的条目，精确匹配路径并保留 id 顺序", async () => {
  const { database, lg_path } = await create_database_project("items-by-file");
  const special_path = "特別/『引用』'\\path.txt";
  await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "a.txt", Buffer.from("a"), "TXT", null);
    writer.add_asset(lg_path, "b.epub", Buffer.from("b"), "EPUB", null);
    writer.add_asset(lg_path, special_path, Buffer.from("c"), "TXT", null);
    writer.set_items(lg_path, [
      { id: 10, file_path: "a.txt", row: 1, src: "甲一" },
      { id: 11, file_path: "b.epub", row: 1, src: "乙一" },
      { id: 12, file_path: "a.txt", row: 0, src: "甲零" },
      { id: 13, row: 0, src: "无路径" },
      { id: 14, file_path: null, row: 0, src: "空路径" },
      { id: 15, file_path: special_path, row: 0, src: "特殊路径" },
      { id: 16, file_path: "a.txt.bak", row: 0, src: "相似路径" },
    ]);
  });

  expect(await database.get_items_by_file_path(lg_path, "a.txt")).toEqual([
    { id: 10, file_path: "a.txt", row: 1, src: "甲一", file_type: "TXT" },
    { id: 12, file_path: "a.txt", row: 0, src: "甲零", file_type: "TXT" },
  ]);
  expect(await database.get_items_by_file_path(lg_path, "b.epub")).toEqual([
    { id: 11, file_path: "b.epub", row: 1, src: "乙一", file_type: "EPUB" },
  ]);
  expect(await database.get_items_by_file_path(lg_path, special_path)).toEqual([
    { id: 15, file_path: special_path, row: 0, src: "特殊路径", file_type: "TXT" },
  ]);
  expect(await database.get_items_by_file_path(lg_path, "missing.txt")).toEqual([]);
  expect(await database.get_items_by_file_path(lg_path, "")).toEqual([]);
});

it("按资产顺序流式读取条目，同级资产按 id 排序并保留未知路径首组", async () => {
  const { database, lg_path } = await create_database_project("asset-ordered-items");
  await database.transaction(lg_path, (writer) => {
    // 同级资产按资产 id 决定文件序，未知路径沿用首组而不丢条目。
    writer.add_asset(lg_path, "b.txt", Buffer.from("b"), "TXT", null, 5);
    writer.add_asset(lg_path, "a.txt", Buffer.from("a"), "TXT", null, 5);
    writer.add_asset(lg_path, "c.txt", Buffer.from("c"), "TXT", null, 9);
    writer.set_items(lg_path, [
      { id: 10, file_path: "c.txt", row: 0, src: "三" },
      { id: 11, file_path: "a.txt", row: 1, src: "甲" },
      { id: 12, file_path: "b.txt", row: 2, src: "乙二" },
      { id: 13, file_path: "missing.txt", row: 0, src: "未知零" },
      { id: 14, file_path: "b.txt", row: 1, src: "乙一" },
      { id: 15, file_path: "b.txt", row: 1, src: "乙一后" },
      { id: 16, file_path: "b.txt", row_number: 0, src: "乙零" },
      { id: 17, file_path: "b.txt", src: "乙缺省" },
      { id: 18, file_path: "unknown.txt", row: 1, src: "未知一" },
    ]);
  });

  const items = await database.read_items_in_asset_order(lg_path, (rows) => [...rows]);
  expect(items.map((item) => item["id"])).toEqual([13, 16, 17, 14, 15, 18, 12, 11, 10]);
  expect(items.find((item) => item["id"] === 12)).toMatchObject({ file_type: "TXT" });
});

it("资产序读取只取首条时也先按权威 SQL 顺序定位", async () => {
  const { database, lg_path } = await create_database_project("asset-first-row");
  await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "b.txt", Buffer.from("b"), "TXT", null);
    writer.add_asset(lg_path, "a.txt", Buffer.from("a"), "TXT", null);
    writer.set_items(lg_path, [
      { id: 1, file_path: "b.txt", row: 1, src: "乙一" },
      { id: 2, file_path: "a.txt", row: 0, src: "甲零" },
      { id: 3, file_path: "b.txt", row: 0, src: "乙零" },
    ]);
  });

  expect(
    await database.read_items_in_asset_order(lg_path, (rows) => rows.next().value),
  ).toMatchObject({ id: 3 });
});

it("资产序读取以 SQLite 的重复键语义排序，不受 JavaScript 后值覆盖影响", async () => {
  const { database, lg_path } = await create_database_project("asset-duplicate-row-key");
  await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "a.txt", Buffer.from("a"), "TXT", null);
    writer.set_items(lg_path, [
      { id: 1, file_path: "a.txt", row: 3, src: "先写" },
      { id: 2, file_path: "a.txt", row: 2, src: "后写" },
    ]);
  });
  await database.close_project(lg_path);
  {
    using raw = new DatabaseSync(lg_path);
    // SQLite 取首个 row（3），JavaScript 解析取末个 row（1）；权威顺序应由前者决定。
    raw
      .prepare("UPDATE items SET data = ? WHERE id = 1")
      .run('{"file_path":"a.txt","row":3,"row":1,"src":"先写"}');
  }

  const items = await database.read_items_in_asset_order(lg_path, (rows) => [...rows]);
  expect(items.map((item) => item["id"])).toEqual([2, 1]);
});

it("写入范围保留显式目标并补入同文协调成员", async () => {
  const { database, lg_path } = await create_database_project("write-scope");
  await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "a.txt", Buffer.from("source"), "TXT", null);
    writer.set_items(lg_path, [
      { id: 1, file_path: "a.txt", src: "同文", name_src: "Alice", status: "NONE" },
      { id: 2, file_path: "a.txt", src: "同文", name_src: "Alice", status: "DUPLICATED" },
      { id: 3, file_path: "a.txt", src: "同文", name_src: "Alice", status: "PROCESSED" },
      { id: 4, file_path: "a.txt", src: "同文", name_src: "Alice", status: "RULE_SKIPPED" },
      { id: 5, file_path: "a.txt", src: "同文", name_src: "Alice", status: "EXCLUDED" },
      { id: 6, file_path: "a.txt", src: "其它", name_src: "Alice", status: "NONE" },
      { id: 7, file_path: "a.txt", src: "同文", name_src: "Bob", status: "NONE" },
      { id: 8, file_path: "a.txt", src: "同文", name_src: ["Alice", "格式"], status: "NONE" },
      { id: 9, file_path: "b.txt", src: "同文", name_src: "Alice", status: "NONE" },
    ]);
  });
  const read_scope = (item_ids: number[]) =>
    database.read(lg_path, (reader) => reader.read_item_write_scope(lg_path, item_ids));
  const ids = async (item_ids: number[]) => (await read_scope(item_ids)).map((item) => item["id"]);

  expect(await ids([5])).toEqual([1, 2, 3, 5, 8]);
  expect(await ids([4])).toEqual([1, 2, 3, 4, 8]);
  expect(await ids([8, 1, 8])).toEqual([1, 2, 3, 8]);
  expect(await ids([999])).toEqual([]);
  expect(await read_scope([9])).toEqual([
    expect.objectContaining({ id: 9, file_type: "NONE", src: "同文" }),
  ]);

  await database.transaction(lg_path, (writer) =>
    writer.patch_item_translation_fields(lg_path, [
      { item_id: 1, next: { dst: "", name_dst: null, status: "EXCLUDED" } },
      { item_id: 4, next: { dst: "", name_dst: null, status: "NONE" } },
      { item_id: 2, next: { dst: "", name_dst: null, status: "RULE_SKIPPED" } },
    ]),
  );
  expect(await ids([3])).toEqual([3, 4, 8]);
  expect(await ids([1])).toEqual([1, 3, 4, 8]);
});

it("写入范围按完整重复身份和协调状态过滤哈希候选", async () => {
  const { database, lg_path } = await create_database_project("write-scope-guard");
  await database.transaction(lg_path, (writer) => {
    writer.set_items(lg_path, [
      { id: 1, file_path: "a.txt", src: "同文", name_src: "Alice", status: "NONE" },
      { id: 2, file_path: "a.txt", src: "其它", name_src: "Alice", status: "NONE" },
      { id: 3, file_path: "a.txt", src: "同文", name_src: "Alice", status: "RULE_SKIPPED" },
    ]);
  });
  const shared_hash = build_project_item_duplicate_hash(
    create_item({ file_path: "a.txt", src: "同文", name_src: "Alice" }),
  );
  await database.close_project(lg_path);
  using raw = new DatabaseSync(lg_path);
  // 人为制造候选哈希命中：一个身份不同，一个状态不参与协调。
  raw.prepare("UPDATE item_duplicate_scope SET hash = ? WHERE item_id = 2").run(shared_hash);
  raw.prepare("INSERT INTO item_duplicate_scope (item_id, hash) VALUES (?, ?)").run(3, shared_hash);

  const scope = await database.read(lg_path, (reader) =>
    reader.read_item_write_scope(lg_path, [1]),
  );
  expect(scope.map((item) => item["id"])).toEqual([1]);
});

it("局部写入范围与全量重复协调结果等价", async () => {
  const { database, lg_path } = await create_database_project("scope-equivalence");
  await database.transaction(lg_path, (writer) =>
    writer.set_items(lg_path, [
      { id: 1, src: "同文", status: "NONE", name_src: ["甲", "乙"] },
      { id: 2, src: "同文", status: "DUPLICATED", name_src: ["甲", "乙"] },
      { id: 3, src: "同文", status: "ERROR", name_src: ["甲", "乙"] },
      { id: 4, src: "同文", status: "RULE_SKIPPED", name_src: ["甲", "乙"] },
      { id: 5, src: "同文", status: "NONE", name_src: ["丙"] },
      { id: 6, src: "同文", status: "NONE", name_src: ["甲", "乙"], file_path: "other.txt" },
    ]),
  );
  const items = await database.read(lg_path, (reader) =>
    reader
      .get_all_items(lg_path)
      .map((record) => build_project_item_public_record(create_item(record))),
  );
  const read_scope_ids = async (item_id: number): Promise<Set<number>> =>
    new Set(
      (
        await database.read(lg_path, (reader) => reader.read_item_write_scope(lg_path, [item_id]))
      ).map((record) => Number(record["id"])),
    );
  expect([...(await read_scope_ids(1))].sort((left, right) => left - right)).toEqual([1, 2, 3]);
  expect([...(await read_scope_ids(4))].sort((left, right) => left - right)).toEqual([1, 2, 3, 4]);

  for (const target of items) {
    const scope_ids = await read_scope_ids(target.item_id);
    const scoped_items = items.filter((item) => scope_ids.has(item.item_id));
    for (const status of ["NONE", "DUPLICATED", "PROCESSED", "ERROR", "EXCLUDED"] as const) {
      for (const enabled of [false, true]) {
        const explicit_changes = [
          { item_id: target.item_id, current: target, next: { ...target, status } },
        ];
        expect(
          plan_project_item_changes({
            items: scoped_items,
            explicit_changes,
            duplicate_filter_enabled: enabled,
          }),
        ).toEqual(
          plan_project_item_changes({
            items,
            explicit_changes,
            duplicate_filter_enabled: enabled,
          }),
        );
      }
    }
  }
});

it("事务同步写入 item、规则和 meta，并让工程摘要反映当前事实", async () => {
  const { database, lg_path } = await create_database_project("summary");

  await database.transaction(lg_path, (writer) =>
    writer.add_asset(lg_path, "chapter.txt", Buffer.from("chapter"), "TXT", null, 0),
  );
  await database.transaction(lg_path, (writer) =>
    writer.set_items(lg_path, [
      { id: 1, src: "完成", status: "PROCESSED" },
      { id: 2, src: "失败后修复", status: "ERROR" },
      { id: 3, src: "待处理", status: "NONE" },
      { id: 4, src: "跳过", status: "RULE_SKIPPED" },
    ]),
  );
  await database.transaction(lg_path, (writer) =>
    writer.set_rule_text(lg_path, "prompt.translation", "请保持语气"),
  );
  await database.transaction(lg_path, (database) => {
    database.patch_item_translation_fields(lg_path, [
      { item_id: 2, next: { dst: "", name_dst: null, status: "PROCESSED" } },
    ]);
    database.set_rules(lg_path, "glossary", [{ src: "姫", dst: "公主" }]);
    database.upsert_meta_entries(lg_path, {
      source_language: "JA",
      target_language: "ZH_CN",
      updated_at: "2026-05-16T00:00:00.000Z",
    });
  });

  expect(await database.get_rule_text(lg_path, "prompt.translation")).toBe("请保持语气");
  expect(await database.get_rules(lg_path, "glossary")).toEqual([{ src: "姫", dst: "公主" }]);
  expect(await database.read_project_preview(lg_path)).toEqual(
    expect.objectContaining({
      file_paths: ["chapter.txt"],
      updated_at: "2026-05-16T00:00:00.000Z",
      translation_stats: {
        total_items: 4,
        completed_count: 2,
        failed_count: 0,
        pending_count: 1,
        skipped_count: 1,
        completion_percent: 75,
      },
    }),
  );
});

it("工程预览按稳定 id 返回文件集合，不依赖工作台重排", async () => {
  const { database, lg_path } = await create_database_project("preview-order");
  for (const file_path of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) {
    await database.transaction(lg_path, (writer) =>
      writer.add_asset(lg_path, file_path, Buffer.from("source"), "TXT", null),
    );
  }
  await database.transaction(lg_path, (writer) =>
    writer.update_asset_sort_orders(lg_path, ["e.txt", "c.txt", "a.txt", "d.txt", "b.txt"]),
  );
  await database.close_project(lg_path);
  expect(await database.read_project_preview(lg_path)).toMatchObject({
    file_paths: ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"],
  });
});

it("patchItemTranslationFields 只更新译文字段并保留条目持久事实", async () => {
  const { database, lg_path } = await create_database_project("translation-patch");
  await database.transaction(lg_path, (writer) =>
    writer.add_asset(lg_path, "demo.txt", Buffer.from("原文"), "TXT", null),
  );

  await database.transaction(lg_path, (writer) =>
    writer.set_items(lg_path, [
      {
        id: 1,
        src: "原文",
        dst: "",
        name_src: "原名",
        name_dst: null,
        status: "NONE",
        file_path: "demo.txt",
        file_type: "TXT",
        row: 7,
        extra_field: { speaker: "春" },
      },
    ]),
  );

  await database.transaction(lg_path, (writer) =>
    writer.patch_item_translation_fields(lg_path, [
      {
        item_id: 1,
        next: {
          dst: "译文",
          name_dst: ["译名"],
          status: "PROCESSED",
        },
      },
    ]),
  );

  expect(await database.get_all_items(lg_path)).toEqual([
    {
      id: 1,
      src: "原文",
      dst: "译文",
      name_src: "原名",
      name_dst: ["译名"],
      status: "PROCESSED",
      file_path: "demo.txt",
      file_type: "TXT",
      row: 7,
      extra_field: { speaker: "春" },
    },
  ]);
});

it("兼容读取旧压缩 asset bytes", async () => {
  const lg_path = project_path("legacy-asset.lg");
  const db = new DatabaseSync(lg_path);
  const compressed = ZstdTool.compress(Buffer.from("legacy"));
  db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        data BLOB NOT NULL,
        original_size INTEGER NOT NULL,
        compressed_size INTEGER NOT NULL
      );
    `);
  db.prepare(
    "INSERT INTO assets (path, data, original_size, compressed_size) VALUES (?, ?, ?, ?)",
  ).run("legacy.txt", compressed, 6, compressed.byteLength);
  db.close();

  expect(
    (await database.read_asset_content(lg_path, "legacy.txt"))!.equals(Buffer.from("legacy")),
  ).toBe(true);
});

it("PDF 源文件在解析后变化时导入事务保留旧资产和译稿", async () => {
  const { database, lg_path } = await create_database_project("pdf-source-conflict");
  const bytes = create_pdf_fixture();
  const document = read_pdf_document(bytes);
  await database.transaction(lg_path, (database) =>
    database.add_asset(lg_path, "book.pdf", bytes, "PDF", document, 0),
  );
  await expect(
    database.transaction(lg_path, (database) =>
      database.update_asset(
        lg_path,
        "book.pdf",
        create_pdf_fixture(["changed after parse"]),
        "PDF",
        document,
      ),
    ),
  ).rejects.toThrow(expect.objectContaining({ code: "file.parse_failed" }));
  expect((await database.read_asset_content(lg_path, "book.pdf"))!.equals(Buffer.from(bytes))).toBe(
    true,
  );
  expect(await database.read_pdf_document(lg_path, "book.pdf")).toEqual(document);
});

it("PDF 摘要区分译稿覆盖、确认保留和省略，核对标记独立于处置", async () => {
  const { database, lg_path } = await create_database_project("pdf-summary");
  const bytes = create_pdf_fixture(["Text", null, null, null, "Pending"]);
  const document = read_pdf_document(bytes);
  document.pages[0]!.translation = { kind: "translate", markdown: "正文" };
  document.pages[1]!.translation = { kind: "omit", reason: "装饰页" };
  document.pages[2]!.translation = { kind: "keep", reason: "纯图页无需翻译" };
  document.pages[3]!.translation = { kind: "translate", markdown: "" };
  for (const page of document.pages) page.reviewed = true;
  await database.transaction(lg_path, (database) =>
    database.add_asset(lg_path, "summary.pdf", bytes, "PDF", document, 0),
  );
  expect((await database.read_pdf_summaries(lg_path))["summary.pdf"]).toEqual({
    pages: 5,
    translated_pages: 2,
    kept_pages: 1,
    omitted_pages: 1,
  });
});

it("文件候选按外层路径统计全部条目", async () => {
  const { database, lg_path } = await create_database_project("file-counts");
  await database.transaction(lg_path, (writer) =>
    writer.set_items(lg_path, [
      { file_path: "目录/书.epub", src: "一", status: "NONE" },
      { file_path: "目录/书.epub", src: "二", status: "EXCLUDED" },
      { file_path: "规则.xlsx", src: "三", status: "PROCESSED" },
    ]),
  );
  expect(await database.read_file_counts(lg_path)).toEqual(
    new Map([
      ["目录/书.epub", 2],
      ["规则.xlsx", 1],
    ]),
  );
});

it("按文件聚合条目状态计数，并保留空路径与未匹配资产的条目", async () => {
  const { database, lg_path } = await create_database_project("item-status-counts");
  await database.transaction(lg_path, (writer) => {
    writer.add_asset(lg_path, "a.txt", Buffer.from("source"), "TXT", null);
    writer.add_asset(lg_path, "empty.txt", Buffer.from("source"), "TXT", null);
    writer.set_items(lg_path, [
      { file_path: "a.txt", src: "完成", status: "PROCESSED" },
      { file_path: "a.txt", src: "失败", status: "ERROR" },
      { file_path: "a.txt", src: "排除", status: "EXCLUDED" },
      { file_path: "a.txt", src: "规则跳过", status: "RULE_SKIPPED" },
      { file_path: "a.txt", src: "语言跳过", status: "LANGUAGE_SKIPPED" },
      { file_path: "a.txt", src: "重复", status: "DUPLICATED" },
      { file_path: "a.txt", src: "待处理", status: "NONE" },
      { file_path: "orphan.txt", src: "无资产", status: "PROCESSED" },
      { file_path: "", src: "无路径", status: "PROCESSED" },
    ]);
  });

  const counts = await database.read_item_status_counts(lg_path);
  expect(counts.size).toBe(3);
  expect(counts.get("a.txt")).toEqual({
    total_count: 7,
    completed_count: 1,
    failed_count: 1,
    skipped_count: 4,
    pending_count: 1,
  });
  expect(counts.get("orphan.txt")).toEqual({
    total_count: 1,
    completed_count: 1,
    failed_count: 0,
    skipped_count: 0,
    pending_count: 0,
  });
  expect(counts.get("")).toEqual({
    total_count: 1,
    completed_count: 1,
    failed_count: 0,
    skipped_count: 0,
    pending_count: 0,
  });
  expect((await database.get_all_asset_records(lg_path)).map((asset) => asset.path)).toEqual([
    "a.txt",
    "empty.txt",
  ]);
});
