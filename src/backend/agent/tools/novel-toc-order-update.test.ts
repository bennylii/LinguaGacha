import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { agent_tool_call } from "../../../test/agent-tool-fixture";
import type { RemoteTocOrderUpdateResult } from "../../remote/remote-metadata-service";
import {
  create_agent_novel_toc_order_update_tool,
  type AgentNovelTocOrderUpdatePort,
} from "./novel-toc-order-update";

function update_result(): RemoteTocOrderUpdateResult {
  return {
    changed: true,
    from: 2,
    to: 10,
    total: 124,
    revision: "c02f8d4a6e1b7359",
  };
}

type UpdateToolResult = {
  output: Array<{ type: "text"; text: string }>;
  details: {
    changed: boolean;
    unchanged?: true;
    from: number;
    to: number;
    total: number;
    revision: string | null;
  };
};

describe("Agent novel_toc_order_update 工具", () => {
  it("要求从 1 开始的位置与版本指纹，并拒绝额外字段", () => {
    const tool = create_agent_novel_toc_order_update_tool(vi.fn());
    for (const args of [
      { from: 0, to: 1, expected_revision: "r1" },
      { from: 1, to: 0, expected_revision: "r1" },
      { from: 1, to: 2, expected_revision: "" },
      { from: 1, to: 2 },
      { from: 1, to: 2, expected_revision: "r1", extra: true },
    ]) {
      expect(() =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "toc-order-update",
          name: tool.name,
          arguments: args,
        } as ToolCall),
      ).toThrow();
    }
  });

  it("调用目录移动端口并返回新位置、总数与重读指纹", async () => {
    const update_toc_order = vi.fn<AgentNovelTocOrderUpdatePort>(async () => update_result());
    const tool = create_agent_novel_toc_order_update_tool(update_toc_order);
    const signal = new AbortController().signal;

    const result = (await tool.execute(
      { from: 2, to: 10, expected_revision: "9f2c1a7b4e6d8c0a" },
      ...agent_tool_call("toc-order-update", signal),
    )) as UpdateToolResult;

    expect(update_toc_order).toHaveBeenCalledWith(
      { from: 2, to: 10, expected_revision: "9f2c1a7b4e6d8c0a" },
      signal,
    );
    expect(result.details).toEqual({
      changed: true,
      from: 2,
      to: 10,
      total: 124,
      revision: "c02f8d4a6e1b7359",
    });
    expect(result.output[0]?.text).toContain("c02f8d4a6e1b7359");
  });

  it("无变化时保留 unchanged 回执", async () => {
    const update_toc_order = vi.fn<AgentNovelTocOrderUpdatePort>(async () => ({
      changed: false,
      unchanged: true,
      from: 3,
      to: 3,
      total: 4,
      revision: "9f2c1a7b4e6d8c0a",
    }));
    const tool = create_agent_novel_toc_order_update_tool(update_toc_order);

    const result = (await tool.execute(
      { from: 3, to: 3, expected_revision: "9f2c1a7b4e6d8c0a" },
      ...agent_tool_call("toc-order-update"),
    )) as UpdateToolResult;

    expect(result.details).toMatchObject({ changed: false, unchanged: true, total: 4 });
  });

  it("调用前已取消时不触达端口", async () => {
    const update_toc_order = vi.fn<AgentNovelTocOrderUpdatePort>();
    const controller = new AbortController();
    controller.abort(new Error("提前取消"));

    await expect(
      create_agent_novel_toc_order_update_tool(update_toc_order).execute(
        { from: 1, to: 2, expected_revision: "r1" },
        ...agent_tool_call("toc-order-update", controller.signal),
      ),
    ).rejects.toThrow("提前取消");
    expect(update_toc_order).not.toHaveBeenCalled();
  });
});
