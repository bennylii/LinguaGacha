import { Type } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import type {
  RemoteTocOrderUpdateRequest,
  RemoteTocOrderUpdateResult,
} from "../../remote/remote-metadata-service";
import { agent_tool_result, define_agent_tool } from "../tool-definition";

/** 目录顺序写入端口只移动单个完整目录位置；版本与全量 PUT 校验由服务边界负责。 */
export type AgentNovelTocOrderUpdatePort = (
  request: RemoteTocOrderUpdateRequest,
  signal: AbortSignal,
) => Promise<RemoteTocOrderUpdateResult>;

/** 移动网页目录中的一个章节或分隔项；会触发站点暂停自动更新。 */
export function create_agent_novel_toc_order_update_tool(
  update_toc_order: AgentNovelTocOrderUpdatePort,
): ToolRegistration {
  return define_agent_tool({
    name: "novel_toc_order_update",
    description: [
      "移动当前绑定网页小说目录中的一个条目（章节或分隔项）到新位置。",
      "",
      "### 前置条件",
      "",
      "- 只支持网页小说；文库作品返回 `remote.metadata_unsupported`。",
      "- 先用 `novel_metadata_read` 读取完整目录与 `revision`；`from`/`to` 是从 1 开始的绝对位置，包含分隔项。",
      "- 站点要求 Member 且账号满 30 天；权限不足返回 `remote.metadata_forbidden`。",
      "",
      "### 副作用与确认",
      "",
      "- **站点会设置 `pauseUpdate=true`，暂停该作品后续自动更新。**",
      "- 调用前必须向用户说明目录位置、移动方向和这个副作用，并取得确认。",
      "- 全量 PUT 可能更新站点 `changeAt`/`updateAt` 和收藏排序；不改章节正文或本地工程。",
      "",
      "### 执行",
      "",
      "- `from` 与 `to` 都是完整目录位置；相邻位置可直接移动。",
      "- 语义是先移除原位置条目，再插入到结果目录的 `to` 位置；一次只移动一个条目。",
      "- `from === to` 返回 `changed: false` 与 `unchanged: true`，不写站点。",
      "- `expected_revision` 传 `novel_metadata_read` 返回的 `revision`；写入前会重读比对，变化返回 `remote.metadata_changed`。",
      "- 站点按 `titleJp` 预合并中文标题；重复标题涉及分隔项且译文不同时返回 `remote.metadata_invalid`。",
      "- 缺少 `type`、`totalCharacters` 等全量 PUT 必需字段时拒绝，不猜默认值。",
      "",
      "### 返回",
      "",
      "- `changed` 表示是否实际写入；`revision` 是写入后重读的版本指纹，重读失败时为 `null`。",
      "- `total` 是写入后的完整目录条目数。",
    ].join("\n"),
    executionMode: "sequential",
    parameters: Type.Object(
      {
        from: Type.Integer({ minimum: 1, description: "要移动的完整目录位置，从 1 开始。" }),
        to: Type.Integer({ minimum: 1, description: "移动后的完整目录位置，从 1 开始。" }),
        expected_revision: Type.String({
          minLength: 1,
          description: "`novel_metadata_read` 返回的版本指纹。",
        }),
      },
      { additionalProperties: false },
    ),
    execute: async (params, _api, context) => {
      const signal = context.abortSignal ?? new AbortController().signal;
      signal.throwIfAborted();
      const result = await update_toc_order(
        {
          from: params.from,
          to: params.to,
          expected_revision: params.expected_revision,
        },
        signal,
      );
      return agent_tool_result({
        changed: result.changed,
        ...(result.unchanged === true ? { unchanged: result.unchanged } : {}),
        from: result.from,
        to: result.to,
        total: result.total,
        revision: result.revision,
      });
    },
  });
}
