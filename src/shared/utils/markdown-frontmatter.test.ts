import { describe, expect, it } from "vitest";
import { read_markdown_frontmatter } from "./markdown-frontmatter";

describe("read_markdown_frontmatter", () => {
  it("无 frontmatter 时返回 null，有 BOM 与 CRLF 时保留原始 header 与 body", () => {
    expect(read_markdown_frontmatter("# 普通文档\n\n正文")).toBeNull();

    const raw = "\uFEFF---\r\nname: demo\r\ndescription: test\r\n---\r\n正文第一行\r\n";
    const parsed = read_markdown_frontmatter(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.yaml.get("name")).toBe("demo");
    expect(parsed?.yaml.get("description")).toBe("test");
    expect(parsed?.header).toBe("\uFEFF---\r\nname: demo\r\ndescription: test\r\n---\r\n");
    expect(parsed?.body).toBe("正文第一行\r\n");
  });

  it("未闭合或非映射 frontmatter 抛出 file.invalid_structure", () => {
    expect(() => read_markdown_frontmatter("---\nname: unclosed\n")).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );
    expect(() => read_markdown_frontmatter("---\n- item1\n- item2\n---\nbody")).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );
  });

  it("启用 repair_scalars 时修复含冒号的未引用散文标量并保留块字符串", () => {
    const raw = [
      "---",
      "name: lg-note",
      "description: 处理规则: 保留原文格式 # 注释",
      "multiline: |",
      "  line 1: untouched",
      "---",
      "body",
    ].join("\n");

    expect(() => read_markdown_frontmatter(raw, false)).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );
    const repaired = read_markdown_frontmatter(raw, true);
    expect(repaired?.yaml.get("description")).toBe("处理规则: 保留原文格式");
    expect(repaired?.yaml.get("multiline")).toBe("line 1: untouched\n");
    expect(repaired?.body).toBe("body");
  });
});
