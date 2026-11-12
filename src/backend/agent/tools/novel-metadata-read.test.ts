import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { agent_tool_call } from "../../../test/agent-tool-fixture";
import type { RemoteMetadataReadResult } from "../../remote/remote-metadata-service";
import {
  create_agent_novel_metadata_read_tool,
  type AgentNovelMetadataReadPort,
} from "./novel-metadata-read";

function web_result(): RemoteMetadataReadResult {
  return {
    origin: "https://n.novelia.cc",
    host: "n.novelia.cc",
    kind: "web",
    revision: "9f2c1a7b4e6d8c0a",
    novel: {
      title_jp: "作品",
      title_zh: "作品中文",
      type: "连载中",
      total_characters: 100,
      chapter_count: 1,
      separator_count: 1,
    },
    toc: {
      total: 2,
      offset: 0,
      limit: 100,
      entries: [
        {
          position: 1,
          title_jp: "一",
          title_zh: "一中文",
          chapter_id: "c1",
          create_at: 1710000000,
        },
        { position: 2, title_jp: "分卷", title_zh: null, chapter_id: null, create_at: null },
      ],
      next_offset: null,
      truncated: false,
    },
    volumes: null,
    volume_files: null,
  };
}

type ReadToolResult = {
  output: Array<{ type: "text"; text: string }>;
  details: RemoteMetadataReadResult;
};

describe("Agent novel_metadata_read 工具", () => {
  it("拒绝超出上限的分页与额外字段", () => {
    const tool = create_agent_novel_metadata_read_tool(vi.fn());
    for (const args of [{ limit: 201 }, { offset: -1 }, { extra: true }]) {
      expect(() =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "metadata-read",
          name: tool.name,
          arguments: args,
        } as ToolCall),
      ).toThrow();
    }
  });

  it("调用读取端口并返回完整目录事实", async () => {
    const read_metadata = vi.fn<AgentNovelMetadataReadPort>(async () => web_result());
    const tool = create_agent_novel_metadata_read_tool(read_metadata);
    const signal = new AbortController().signal;

    const result = (await tool.execute(
      { offset: 0, limit: 50 },
      ...agent_tool_call("metadata-read", signal),
    )) as ReadToolResult;

    expect(read_metadata).toHaveBeenCalledWith({ offset: 0, limit: 50 }, signal);
    expect(result.details).toMatchObject({
      kind: "web",
      revision: "9f2c1a7b4e6d8c0a",
      novel: { chapter_count: 1, separator_count: 1 },
      toc: { total: 2 },
      volumes: null,
      volume_files: null,
    });
    expect(result.details.toc?.entries[1]).toMatchObject({
      position: 2,
      chapter_id: null,
    });
    expect(result.output[0]?.text).toContain("9f2c1a7b4e6d8c0a");
  });

  it("省略分页参数时使用默认值", async () => {
    const read_metadata = vi.fn<AgentNovelMetadataReadPort>(async () => web_result());
    const tool = create_agent_novel_metadata_read_tool(read_metadata);

    await tool.execute({}, ...agent_tool_call("metadata-read"));

    expect(read_metadata).toHaveBeenCalledWith({ offset: 0, limit: 100 }, expect.anything());
  });

  it("调用前已取消时不触达端口", async () => {
    const read_metadata = vi.fn<AgentNovelMetadataReadPort>();
    const controller = new AbortController();
    controller.abort(new Error("提前取消"));

    await expect(
      create_agent_novel_metadata_read_tool(read_metadata).execute(
        {},
        ...agent_tool_call("metadata-read", controller.signal),
      ),
    ).rejects.toThrow("提前取消");
    expect(read_metadata).not.toHaveBeenCalled();
  });
});
