import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { agent_tool_call } from "../../../test/agent-tool-fixture";
import type { RemoteVolumesUpdateResult } from "../../remote/remote-metadata-service";
import {
  create_agent_novel_volumes_update_tool,
  type AgentNovelVolumesUpdatePort,
} from "./novel-volumes-update";

function update_result(): RemoteVolumesUpdateResult {
  return {
    changed: true,
    revision: "e5a19c7d2b4f8061",
    volumes: [
      { position: 1, asin: "B01", title: "第一卷", title_zh: "第一卷 中文" },
      { position: 2, asin: "B02", title: "第二卷", title_zh: null },
    ],
  };
}

type UpdateToolResult = {
  output: Array<{ type: "text"; text: string }>;
  details: {
    changed: boolean;
    unchanged?: true;
    revision: string | null;
    volumes: Array<{
      position: number;
      asin: string;
      title: string;
      title_zh: string | null;
    }>;
  };
};

describe("Agent novel_volumes_update 工具", () => {
  it("要求非空 asin 与标题、版本指纹，并拒绝额外字段", () => {
    const tool = create_agent_novel_volumes_update_tool(vi.fn());
    for (const args of [
      { volumes: [{ asin: "" }], expected_revision: "r1" },
      { volumes: [{ asin: "B01", title: "" }], expected_revision: "r1" },
      { volumes: [{ asin: "B01", extra: true }], expected_revision: "r1" },
      { volumes: [], expected_revision: "" },
      { volumes: [] },
    ]) {
      expect(
        () =>
          validateToolArguments(tool, {
            type: "toolCall",
            id: "volumes-update",
            name: tool.name,
            arguments: args,
          } as ToolCall),
        JSON.stringify(args),
      ).toThrow();
    }
  });

  it("调用卷更新端口并保留省略字段与显式 null 的区别", async () => {
    const update_volumes = vi.fn<AgentNovelVolumesUpdatePort>(async () => update_result());
    const tool = create_agent_novel_volumes_update_tool(update_volumes);
    const signal = new AbortController().signal;

    const result = (await tool.execute(
      {
        volumes: [
          { asin: "B01", title: "第一卷 新", title_zh: "第一卷 中文" },
          { asin: "B02", title_zh: null },
        ],
        expected_revision: "4a8e2d0c6b1f9a73",
      },
      ...agent_tool_call("volumes-update", signal),
    )) as UpdateToolResult;

    expect(update_volumes).toHaveBeenCalledWith(
      {
        volumes: [
          { asin: "B01", title: "第一卷 新", title_zh: "第一卷 中文" },
          { asin: "B02", title_zh: null },
        ],
        expected_revision: "4a8e2d0c6b1f9a73",
      },
      signal,
    );
    expect(result.details).toEqual(update_result());
    expect(result.output[0]?.text).toContain("e5a19c7d2b4f8061");
  });

  it("只有 asin 时不发送未提供的字段", async () => {
    const update_volumes = vi.fn<AgentNovelVolumesUpdatePort>(async () => ({
      changed: false,
      unchanged: true,
      revision: "4a8e2d0c6b1f9a73",
      volumes: [{ position: 1, asin: "B01", title: "第一卷", title_zh: "第一卷 中文" }],
    }));
    const tool = create_agent_novel_volumes_update_tool(update_volumes);

    await tool.execute(
      { volumes: [{ asin: "B01" }], expected_revision: "4a8e2d0c6b1f9a73" },
      ...agent_tool_call("volumes-update"),
    );

    expect(update_volumes).toHaveBeenCalledWith(
      { volumes: [{ asin: "B01" }], expected_revision: "4a8e2d0c6b1f9a73" },
      expect.any(AbortSignal),
    );
  });

  it("调用前已取消时不触达端口", async () => {
    const update_volumes = vi.fn<AgentNovelVolumesUpdatePort>();
    const controller = new AbortController();
    controller.abort(new Error("提前取消"));

    await expect(
      create_agent_novel_volumes_update_tool(update_volumes).execute(
        { volumes: [{ asin: "B01" }], expected_revision: "r1" },
        ...agent_tool_call("volumes-update", controller.signal),
      ),
    ).rejects.toThrow("提前取消");
    expect(update_volumes).not.toHaveBeenCalled();
  });
});
