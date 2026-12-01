import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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

  it("稀疏 id 批量读取只返回命中行，并直接读取已提交事实", async () => {
    const lg_path = await create_project_with_items();
    const reader = create_reader(lg_path, { chunkRows: 2, maxChunks: 1 });
    const batch = reader.readItemTexts([3, 1, 1, 99, 0, Number.NaN]);
    expect([...batch.keys()]).toEqual([1, 3]);
    expect(batch.get(1)?.dst).toBe("译一");
    expect(batch.get(3)?.dst).toBe("译三");
    expect(reader.readItemTexts([]).size).toBe(0);

    await database.transaction(lg_path, (writer) =>
      writer.patch_item_translation_fields(lg_path, [
        { item_id: 1, next: { dst: "批量新译一", name_dst: null, status: "NONE" } },
      ]),
    );
    expect(reader.readItemTexts([1]).get(1)?.dst).toBe("批量新译一"); // 批量读取不经过分块缓存。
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

  it("字面量搜索预过滤跳过确定不命中行，对含 \\u 转义与非 NFKC 行保守解析，并按输入序上报缺失 id", async () => {
    const lg_path = await create_project_with_items();
    await database.close_project(lg_path);
    {
      using raw = new DatabaseSync(lg_path);
      // 条目 1 写入 \u 转义，条目 2 写入全角字符，条目 3 保持普通文本。
      raw
        .prepare("UPDATE items SET data = ? WHERE id = 1")
        .run('{"src":"\\u0061lpha","dst":"译一","name_src":null,"name_dst":null}');
      raw
        .prepare("UPDATE items SET data = ? WHERE id = 2")
        .run('{"src":"ＡＬＰＨＡ","dst":"译二","name_src":null,"name_dst":null}');
    }

    const reader = create_reader(lg_path);
    const insensitive = reader.readItemTextsForLiteralSearch([3, 2, 1], {
      keywords: ["alpha"],
      case_sensitive: false,
    });
    expect(insensitive.missing_item_id).toBeNull();
    expect(insensitive.candidates.has(3)).toBe(false); // 纯文本且不含 alpha，安全跳过解析。
    expect(insensitive.candidates.get(1)?.src).toBe("alpha");
    expect(insensitive.candidates.get(2)?.src).toBe("ＡＬＰＨＡ");

    const sensitive = reader.readItemTextsForLiteralSearch([1, 2, 3], {
      keywords: ["Alpha"],
      case_sensitive: true,
    });
    expect(sensitive.missing_item_id).toBeNull();
    expect(sensitive.candidates.has(3)).toBe(false);
    expect(sensitive.candidates.has(1)).toBe(true); // 含 \u 保守解析，由上层按大小写精确过滤。
    expect(sensitive.candidates.has(2)).toBe(true); // 含全角非 NFKC 安全字符，保守解析。

    const missing = reader.readItemTextsForLiteralSearch([3, 99, 0], {
      keywords: ["译三"],
      case_sensitive: false,
    });
    expect(missing.missing_item_id).toBe(99);
    expect(missing.candidates.get(3)?.dst).toBe("译三");
  });
});
