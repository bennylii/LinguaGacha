import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { run_project_database_migrations } from "../database-migrations";
import { run_item_duplicated_status_migration } from "./item-duplicated-status-migration";

it.each(["译文", ""])(
  "完整升级按文件、原文和可见原名取最小主键的已完成译文，保留未匹配条目的历史字段（%j）",
  (dst) => {
    using db = new DatabaseSync(":memory:");
    run_project_database_migrations(db, "1.0.0", []);
    const insert = db.prepare("INSERT INTO items VALUES (?, ?)");
    const duplicate = {
      file_path: "a",
      src: "同文",
      name_src: "",
      status: "DUPLICATED",
      dst: "旧译文",
      name_dst: "旧译名",
      private: 7,
    };
    const representative = {
      ...duplicate,
      name_src: null,
      status: "PROCESSED",
      dst,
      name_dst: "甲",
    };
    const array_name_duplicate = {
      ...duplicate,
      name_src: ["角色A", "extra"],
    };
    const array_name_representative = {
      ...duplicate,
      name_src: "角色A",
      status: "PROCESSED",
      dst: "数组译文",
      name_dst: ["译名A", "extra"],
    };
    const inputs = [
      duplicate,
      representative,
      { ...representative, dst: "另一译文", name_dst: "乙" },
      { ...duplicate, file_path: "b" },
      { ...duplicate, name_src: "角色" },
      { ...duplicate, src: "别的原文" },
      { ...duplicate, status: "EXCLUDED", src: "别的原文" },
      array_name_duplicate,
      array_name_representative,
    ];
    inputs.forEach((data, index) => insert.run(index + 1, JSON.stringify(data)));
    insert.run(10, "broken-json");
    insert.run(11, "42");

    run_project_database_migrations(db, "1.0.0");
    const rows = db.prepare("SELECT data FROM items ORDER BY id").all();
    expect(rows.slice(0, 9).map((row) => JSON.parse(String(row["data"])))).toMatchObject([
      { ...duplicate, status: "PROCESSED", dst, name_dst: "甲" },
      representative,
      inputs[2],
      ...inputs.slice(3, 6).map((item) => ({ ...item, status: "NONE" })),
      inputs[6],
      {
        ...array_name_duplicate,
        status: "PROCESSED",
        dst: "数组译文",
        name_dst: ["译名A", "extra"],
      },
      array_name_representative,
    ]);
    expect(rows.slice(9).map((row) => row["data"])).toEqual(["broken-json", "42"]);
    db.exec(
      "CREATE TRIGGER reject_update BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'unexpected write'); END",
    );
    run_item_duplicated_status_migration(db);
  },
);

it("迁移 DUPLICATED 条目时同步更新已有的 translation_extras 进度计数并保留累计耗时与 token", () => {
  using db = new DatabaseSync(":memory:");
  run_project_database_migrations(db, "1.0.0", []);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('translation_extras', ?)").run(
    JSON.stringify({
      start_time: 100,
      time: 25,
      total_line: 2,
      line: 2,
      processed_line: 1,
      error_line: 1,
      total_tokens: 900,
      total_input_tokens: 500,
      total_reasoning_tokens: 100,
      total_output_tokens: 300,
    }),
  );
  const insert = db.prepare("INSERT INTO items VALUES (?, ?)");
  insert.run(1, JSON.stringify({ file_path: "a", src: "同文", status: "PROCESSED", dst: "译文" }));
  insert.run(2, JSON.stringify({ file_path: "a", src: "同文", status: "DUPLICATED", dst: "" }));
  insert.run(3, JSON.stringify({ file_path: "a", src: "孤立", status: "DUPLICATED", dst: "" }));
  insert.run(4, JSON.stringify({ file_path: "a", src: "报错", status: "ERROR", dst: "" }));
  insert.run(5, JSON.stringify({ file_path: "a", src: "排除", status: "EXCLUDED", dst: "" }));

  run_project_database_migrations(db, "1.0.0");
  const extras = JSON.parse(
    String(db.prepare("SELECT value FROM meta WHERE key = 'translation_extras'").get()?.["value"]),
  );
  expect(extras).toEqual({
    start_time: 100,
    time: 25,
    total_line: 4,
    line: 3,
    processed_line: 2,
    error_line: 1,
    total_tokens: 900,
    total_input_tokens: 500,
    total_reasoning_tokens: 100,
    total_output_tokens: 300,
  });
});
