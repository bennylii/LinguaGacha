import { Type } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import type {
  RemoteVolumesUpdateRequest,
  RemoteVolumesUpdateResult,
} from "../../remote/remote-metadata-service";
import { agent_tool_result, define_agent_tool } from "../tool-definition";

/** 文库卷写入端口只改卷标题与顺序；`asin` 覆盖、字段保留与版本校验由服务边界负责。 */
export type AgentNovelVolumesUpdatePort = (
  request: RemoteVolumesUpdateRequest,
  signal: AbortSignal,
) => Promise<RemoteVolumesUpdateResult>;

/** 更新文库卷标题、中文标题与顺序；不能增删卷或改出版信息。 */
export function create_agent_novel_volumes_update_tool(
  update_volumes: AgentNovelVolumesUpdatePort,
): ToolRegistration {
  return define_agent_tool({
    name: "novel_volumes_update",
    description: [
      "更新当前绑定文库作品的卷标题、中文标题与卷顺序。",
      "",
      "### 前置条件",
      "",
      "- 只支持文库作品；网页小说返回 `remote.metadata_unsupported`。",
      "- 先用 `novel_metadata_read` 读取全部卷元数据与 `revision`。",
      "- 站点要求 Member 且账号满 30 天；权限不足返回 `remote.metadata_forbidden`。",
      "",
      "### 执行",
      "",
      "- `volumes` 必须按目标顺序列出全部现有 `asin`；遗漏、未知或重复都在本地拒绝，不能借这个工具增删卷。",
      "- 每项至少包含 `asin`；省略 `title` 或 `title_zh` 时保留原值。",
      "- `title` 提供时必须非空；`title_zh` 提供字符串时必须非空，提供 `null` 时清空中文标题。",
      "- 不能修改封面、`coverHires`、`publisher`、`imprint`、`publishAt`，也不能修改已上传卷文件或卷内章节顺序。",
      "- 站点会用新顺序中第一个非空 `publisher`/`imprint` 更新顶层展示，重排可能改变页面上的出版社/文库。",
      "- 重排或改标题前，先向用户说明卷位置、旧值与新值，以及上述展示影响。",
      "- `expected_revision` 传 `novel_metadata_read` 返回的 `revision`；写入前会重读比对，变化返回 `remote.metadata_changed`。",
      "- 所有卷的标题与顺序都未变化时返回 `changed: false` 与 `unchanged: true`，不写站点。",
      "",
      "### 返回",
      "",
      "- `changed` 表示是否实际写入；`revision` 是写入后重读的版本指纹，重读失败时为 `null`。",
      "- `volumes` 列出目标顺序中每个卷的 `position`、`asin`、`title` 与最终 `title_zh`。",
    ].join("\n"),
    executionMode: "sequential",
    parameters: Type.Object(
      {
        volumes: Type.Array(
          Type.Object(
            {
              asin: Type.String({ minLength: 1, description: "站点卷标识，来自完整卷元数据。" }),
              title: Type.Optional(
                Type.String({ minLength: 1, description: "新的日文卷标题；省略时保留原值。" }),
              ),
              title_zh: Type.Optional(
                Type.Union([Type.String({ minLength: 1 }), Type.Null()], {
                  description: "新的中文卷标题；省略时保留，`null` 清空。",
                }),
              ),
            },
            { additionalProperties: false },
          ),
          { description: "按目标顺序列出的全部卷。" },
        ),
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
      const result = await update_volumes(
        {
          volumes: params.volumes.map((volume) => ({
            asin: volume.asin,
            ...(volume.title === undefined ? {} : { title: volume.title }),
            ...(volume.title_zh === undefined ? {} : { title_zh: volume.title_zh }),
          })),
          expected_revision: params.expected_revision,
        },
        signal,
      );
      return agent_tool_result({
        changed: result.changed,
        ...(result.unchanged === true ? { unchanged: result.unchanged } : {}),
        revision: result.revision,
        volumes: result.volumes,
      });
    },
  });
}
