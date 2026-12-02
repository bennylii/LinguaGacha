import { describe, expect, it } from "vitest";
import { validate_file_name } from "./file-name";

describe("validate_file_name", () => {
  it("接受常规跨平台文件名", () => {
    for (const name of ["notes.md", "project-knowledge.md", "术语_v1.2.txt", "中文文件"]) {
      expect(() => validate_file_name(name)).not.toThrow();
    }
  });

  it.each([
    "",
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
    expect(() => validate_file_name(name)).toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  });
});
