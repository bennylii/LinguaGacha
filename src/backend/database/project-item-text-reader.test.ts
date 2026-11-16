import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { create_item } from "../../domain/item";
import { NativeFs } from "../../native/native-fs";
import { ProjectDatabase } from "./database-operations";
import {
  ProjectItemTextReader,
  type ProjectItemTextReaderOptions,
} from "./project-item-text-reader";

let temp_dir: string;
let database: ProjectDatabase;
const readers: ProjectItemTextReader[] = [];

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-item-text-reader-"));
  database = new ProjectDatabase("1.0.0");
});

afterEach(async () => {
  for (const reader of readers.splice(0)) reader.close();
  await database.close();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

/** 真实临时工程提供已提交条目，读取器使用独立的只读连接。 */
async function create_project_with_items(): Promise<string> {
  const lg_path = path.join(temp_dir, "project.lg");
  await database.create_project(lg_path, "test");
  await database.transaction(lg_path, (writer) =>
    writer.set_items(lg_path, [
      create_item({
        id: 1,
        src: "一",
        dst: "译一",
        name_src: "甲",
        name_dst: ["译名"],
        file_path: "a.txt",
      }),
      create_item({ id: 2, src: "二", dst: "译二", file_path: "a.txt" }),
      create_item({ id: 3, src: "三", dst: "译三", file_path: "a.txt" }),
    ]),
  );
  return lg_path;
}

function create_reader(
  project_path: string,
  options: ProjectItemTextReaderOptions = {},
): ProjectItemTextReader {
  const reader = new ProjectItemTextReader(project_path, options);
  readers.push(reader);
  return reader;
}

describe("ProjectItemTextReader", () => {
  it("非法 id 不打开连接，正文记录只携带窄字段", async () => {
    const native_fs = new NativeFs();
    const to_native_path = vi.spyOn(native_fs, "to_native_path");
    const unopened = create_reader(path.join(temp_dir, "missing.lg"), { nativeFs: native_fs });
    expect(unopened.readItemText(0)).toBeNull();
    expect(unopened.readItemText(Number.NaN)).toBeNull();
    expect(to_native_path).not.toHaveBeenCalled();

    const lg_path = await create_project_with_items();
    const reader = create_reader(lg_path);
    expect(reader.readItemText(1)).toEqual({
      src: "一",
      dst: "译一",
      name_src: "甲",
      name_dst: ["译名"],
    });
    expect(reader.readItemText(99)).toBeNull();
  });

  it("按 id 区间缓存分块，超过上限时淘汰最旧分块并重新读取数据库", async () => {
    const lg_path = await create_project_with_items();
    const reader = create_reader(lg_path, { chunkRows: 2, maxChunks: 1 });
    expect(reader.readItemText(1)?.dst).toBe("译一");

    await database.transaction(lg_path, (writer) =>
      writer.patch_item_translation_fields(lg_path, [
        { item_id: 1, next: { dst: "新译一", name_dst: null, status: "NONE" } },
      ]),
    );
    expect(reader.readItemText(1)?.dst).toBe("译一"); // 同分块命中缓存，不重复查询。

    expect(reader.readItemText(3)?.dst).toBe("译三"); // 读取下一分块时淘汰第 0 块。
    expect(reader.readItemText(1)?.dst).toBe("新译一");
  });

  it("失效、关闭后重新读取最新事实，关闭空闲读取器不报错", async () => {
    const lg_path = await create_project_with_items();
    const reader = create_reader(lg_path);
    expect(reader.readItemText(1)?.dst).toBe("译一");

    await database.transaction(lg_path, (writer) =>
      writer.patch_item_translation_fields(lg_path, [
        { item_id: 1, next: { dst: "二次译一", name_dst: null, status: "NONE" } },
      ]),
    );
    reader.invalidate();
    expect(reader.readItemText(1)?.dst).toBe("二次译一");

    await database.transaction(lg_path, (writer) =>
      writer.patch_item_translation_fields(lg_path, [
        { item_id: 1, next: { dst: "三次译一", name_dst: null, status: "NONE" } },
      ]),
    );
    reader.close();
    expect(reader.readItemText(1)?.dst).toBe("三次译一"); // 关闭后按需重开只读连接。

    const idle = create_reader(lg_path);
    idle.close();
    idle.close();
  });
});
