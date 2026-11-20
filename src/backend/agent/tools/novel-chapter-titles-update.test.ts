import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { agent_tool_call } from "../../../test/agent-tool-fixture";
import type { RemoteChapterTitlesUpdateResult } from "../../remote/remote-metadata-service";
import {
  create_agent_novel_chapter_titles_update_tool,
  type AgentNovelChapterTitlesUpdatePort,
} from "./novel-chapter-titles-update";

function update_result(): RemoteChapterTitlesUpdateResult {
  return {
    updated: true,
    revision: "b71d3c9e5a0f2468",
    chapters: [{ chapter_id: "c1", title_jp: "一", title_zh: "一 新中文" }],
  };
}

type UpdateToolResult = {
  output: Array<{ type: "text"; text: string }>;
  details: {
    updated: boolean;
    unchanged?: true;
    revision: string | null;
    chapters: Array<{ chapter_id: string; title_jp: string; title_zh: string }>;
  };
};

describe("Agent novel_chapter_titles_update 工具", () => {
  it("要求至少一项更新、非空标题与版本指纹，并拒绝额外字段", () => {
    const tool = create_agent_novel_chapter_titles_update_tool(vi.fn());
    for (const args of [
      { updates: [], expected_revision: "r1" },
      { updates: [{ chapter_id: "c1", title_zh: "" }], expected_revision: "r1" },
      { updates: [{ chapter_id: "", title_zh: "标题" }], expected_revision: "r1" },
      { updates: [{ chapter_id: "c1", title_zh: "标题" }], expected_revision: "" },
      {
        updates: [{ chapter_id: "c1", title_zh: "标题", extra: true }],
        expected_revision: "r1",
      },
    ]) {
      expect(() =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "titles-update",
          name: tool.name,
          arguments: args,
        } as ToolCall),
      ).toThrow();
    }
  });

  it("调用写入端口并返回最终标题与重读指纹", async () => {
    const update_chapter_titles = vi.fn<AgentNovelChapterTitlesUpdatePort>(async () =>
      update_result(),
    );
    const tool = create_agent_novel_chapter_titles_update_tool(update_chapter_titles);
    const signal = new AbortController().signal;

    const result = (await tool.execute(
      {
        updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
        expected_revision: "9f2c1a7b4e6d8c0a",
      },
      ...agent_tool_call("titles-update", signal),
    )) as UpdateToolResult;

    expect(update_chapter_titles).toHaveBeenCalledWith(
      {
        updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
        expected_revision: "9f2c1a7b4e6d8c0a",
      },
      signal,
    );
    expect(result.details).toEqual({
      updated: true,
      revision: "b71d3c9e5a0f2468",
      chapters: [{ chapter_id: "c1", title_jp: "一", title_zh: "一 新中文" }],
    });
    expect(result.output[0]?.text).toContain("b71d3c9e5a0f2468");
  });

  it("无变化时保留 unchanged 回执", async () => {
    const update_chapter_titles = vi.fn<AgentNovelChapterTitlesUpdatePort>(async () => ({
      updated: false,
      unchanged: true,
      revision: "9f2c1a7b4e6d8c0a",
      chapters: [{ chapter_id: "c1", title_jp: "一", title_zh: "一中文" }],
    }));
    const tool = create_agent_novel_chapter_titles_update_tool(update_chapter_titles);

    const result = (await tool.execute(
      {
        updates: [{ chapter_id: "c1", title_zh: "一中文" }],
        expected_revision: "9f2c1a7b4e6d8c0a",
      },
      ...agent_tool_call("titles-update"),
    )) as UpdateToolResult;

    expect(result.details).toMatchObject({ updated: false, unchanged: true });
  });

  it("调用前已取消时不触达端口", async () => {
    const update_chapter_titles = vi.fn<AgentNovelChapterTitlesUpdatePort>();
    const controller = new AbortController();
    controller.abort(new Error("提前取消"));

    await expect(
      create_agent_novel_chapter_titles_update_tool(update_chapter_titles).execute(
        {
          updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
          expected_revision: "r1",
        },
        ...agent_tool_call("titles-update", controller.signal),
      ),
    ).rejects.toThrow("提前取消");
    expect(update_chapter_titles).not.toHaveBeenCalled();
  });
});
