import { describe, expect, it } from "vitest";
import {
  is_portable_file_name,
  is_portable_relative_path,
  validate_file_name,
} from "./file-name";

describe("validate_file_name", () => {
  it("接受常规跨平台文件名", () => {
    for (const name of ["notes.md", "project-knowledge.md", "术语_v1.2.txt", "中文文件"]) {
      expect(is_portable_file_name(name)).toBe(true);
      expect(() => validate_file_name(name)).not.toThrow();
    }
  });

  it.each([
    "",
    ".",
    "..",
    "a/b.md",
    "a\\b.md",
    "a:b.md",
    'bad"name.md',
    "bad<name>.md",
    "bad|name?.md",
    "bad*.md",
    "ctrl\u0007.md",
    "trailing-dot.",
    "trailing-space ",
    "CON",
    "nul.txt",
    "com1",
    "LPT9.md",
  ])("拒绝非法或保留文件名：%j", (name) => {
    expect(is_portable_file_name(name)).toBe(false);
    expect(() => validate_file_name(name, { field: "new_name" })).toThrow(
      expect.objectContaining({
        code: "request.validation_failed",
        public_details: { field: "new_name" },
      }),
    );
  });
});

describe("is_portable_relative_path", () => {
  it("逐段校验正斜杠相对路径", () => {
    expect(is_portable_relative_path("chapter/scene-01.txt")).toBe(true);
    expect(is_portable_relative_path("nested/中文目录/demo.lg")).toBe(true);
    expect(is_portable_relative_path("")).toBe(false);
    expect(is_portable_relative_path("a//b.txt")).toBe(false);
    expect(is_portable_relative_path("../escape.txt")).toBe(false);
    expect(is_portable_relative_path("dir/CON.txt")).toBe(false);
  });
});
