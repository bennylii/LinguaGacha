import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_DOCUMENT_MAX_BYTES } from "../../shared/agent";
import { ProjectDatabase } from "../database/database-operations";
import { RuntimeOperationGate } from "../runtime-operation-gate";
import { ProjectSessionState } from "./project-session-state";
import { ProjectWriteStore } from "./project-write-store";
import { ProjectKnowledgeService } from "./project-knowledge-service";
import {
  project_knowledge_file,
  project_knowledge_fingerprint,
  project_knowledge_template,
  project_knowledge_text_too_large,
  record_source_paths,
} from "./project-knowledge";

describe("project-knowledge helpers", () => {
  it("不同界面语言生成三节默认模板，未保存时指纹绑定空基线", () => {
    const zh = project_knowledge_file(null, "zh-CN");
    const en = project_knowledge_file(null, "en-US");
    expect(zh.text).toBe(project_knowledge_template("zh-CN"));
    expect(en.text).toBe(project_knowledge_template("en-US"));
    expect(zh.text).not.toBe(en.text);
    // 切换界面语言不改变未保存基线的指纹，避免触发误冲突。
    expect(zh.fp).toBe(en.fp);
    expect(zh.fp).toBe(project_knowledge_fingerprint(null));
    expect(project_knowledge_fingerprint("")).not.toBe(project_knowledge_fingerprint(null));
  });

  it("record_source_paths 首次记录补齐模板并按行去重，重复或超上限返回 null", () => {
    const first = record_source_paths(null, {
      paths: ["  C:/novel/ch1.txt ", "", "C:/novel/ch1.txt", "C:/novel/ch2.txt"],
      locale: "zh-CN",
    });
    expect(first).not.toBeNull();
    expect(first).toContain(project_knowledge_template("zh-CN"));
    expect(first).toContain("- C:/novel/ch1.txt\n- C:/novel/ch2.txt\n");

    // 全部已出现时不再写入，避免无意义推进修订号。
    expect(
      record_source_paths(first, {
        paths: ["C:/novel/ch1.txt", "C:/novel/ch2.txt"],
        locale: "zh-CN",
      }),
    ).toBeNull();

    // 增量追加保留原有内容并补齐换行分隔。
    const without_newline = first!.trimEnd();
    const second = record_source_paths(without_newline, {
      paths: ["C:/novel/ch2.txt", "C:/novel/ch3.txt"],
      locale: "zh-CN",
    });
    expect(second).toBe(`${without_newline}\n- C:/novel/ch3.txt\n`);

    // 超过正文字节上限时静默跳过，不阻断导入。
    const huge = "a".repeat(AGENT_DOCUMENT_MAX_BYTES - 4);
    expect(project_knowledge_text_too_large("a".repeat(AGENT_DOCUMENT_MAX_BYTES + 1))).toBe(true);
    expect(
      record_source_paths(huge, {
        paths: ["C:/novel/overflow.txt"],
        locale: "en-US",
      }),
    ).toBeNull();
  });
});

describe("ProjectKnowledgeService", () => {
  const cleanup_paths: string[] = [];

  afterEach(() => {
    while (cleanup_paths.length > 0) {
      fs.rmSync(cleanup_paths.pop()!, { recursive: true, force: true });
    }
  });

  async function create_fixture(app_language = "ZH") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-knowledge-"));
    cleanup_paths.push(dir);
    const project_path = path.join(dir, "demo.lg");
    const database = new ProjectDatabase("1.0.0");
    await database.create_project(project_path, "demo");
    const session = new ProjectSessionState();
    session.mark_loaded(project_path);
    const published = vi.fn();
    const writes = new ProjectWriteStore(database, published, null);
    const gate = new RuntimeOperationGate();
    let language = app_language;
    const service = new ProjectKnowledgeService(database, session, writes, gate, {
      read_app_language: () => language,
    });
    return {
      database,
      project_path,
      service,
      published,
      set_language: (next: string) => {
        language = next;
      },
    };
  }

  it("读取未保存工程返回当前语言模板，保存与重置推进 knowledge 修订并校验指纹冲突", async () => {
    const fixture = await create_fixture("ZH");
    try {
      const initial = await fixture.service.read();
      expect(initial.text).toBe(project_knowledge_template("zh-CN"));
      expect(initial.fp).toBe(project_knowledge_fingerprint(null));

      // 保存新正文
      const saved = await fixture.service.save({
        fp: initial.fp,
        text: "# 约定\n\n主角统一译为林。\n",
      });
      expect(saved.document.text).toBe("# 约定\n\n主角统一译为林。\n");
      expect(saved.document.fp).toBe(project_knowledge_fingerprint("# 约定\n\n主角统一译为林。\n"));
      expect(await fixture.database.read_knowledge(fixture.project_path)).toBe(
        "# 约定\n\n主角统一译为林。\n",
      );
      expect(fixture.published).toHaveBeenLastCalledWith(
        expect.objectContaining({
          updatedSections: ["knowledge"],
          sectionRevisions: expect.objectContaining({ knowledge: 1 }),
        }),
      );

      // 过期指纹触发冲突，不覆盖已有正文
      await expect(
        fixture.service.save({ fp: initial.fp, text: "stale overwrite" }),
      ).rejects.toMatchObject({ code: "data.revision_conflict" });
      expect(await fixture.database.read_knowledge(fixture.project_path)).toBe(
        "# 约定\n\n主角统一译为林。\n",
      );

      // 超出大小限制拒绝保存
      await expect(
        fixture.service.save({
          fp: saved.document.fp,
          text: "x".repeat(AGENT_DOCUMENT_MAX_BYTES + 1),
        }),
      ).rejects.toMatchObject({ code: "request.validation_failed" });

      // 重置（text: null）清除覆盖并按当前界面语言返回默认模板
      fixture.set_language("EN");
      const reset = await fixture.service.save({ fp: saved.document.fp, text: null });
      expect(reset.document.text).toBe(project_knowledge_template("en-US"));
      expect(reset.document.fp).toBe(project_knowledge_fingerprint(null));
      expect(await fixture.database.read_knowledge(fixture.project_path)).toBeNull();
      expect(fixture.published).toHaveBeenLastCalledWith(
        expect.objectContaining({
          updatedSections: ["knowledge"],
          sectionRevisions: expect.objectContaining({ knowledge: 2 }),
        }),
      );
    } finally {
      await fixture.database.close();
    }
  });
});
