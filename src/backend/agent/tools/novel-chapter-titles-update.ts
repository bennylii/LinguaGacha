import { Type } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import type {
  RemoteChapterTitleUpdate,
  RemoteChapterTitlesUpdateResult,
} from "../../remote/remote-metadata-service";
import { agent_tool_result, define_agent_tool } from "../tool-definition";

/** 章节标题写入端口只改网页站点的中文标题；版本与重复标题校验由服务边界负责。 */
export type AgentNovelChapterTitlesUpdatePort = (
  request: { updates: RemoteChapterTitleUpdate[]; expected_revision: string },
  signal: AbortSignal,
) => Promise<RemoteChapterTitlesUpdateResult>;

const MAX_CHAPTER_TITLE_UPDATES = 200;

/** 批量更新网页章节中文标题；不写日文标题、目录顺序或本地工程。 */
export function create_agent_novel_chapter_titles_update_tool(
  update_chapter_titles: AgentNovelChapterTitlesUpdatePort,
): ToolRegistration {
  return define_agent_tool({
    name: "novel_chapter_titles_update",
    description: [
      "批量更新当前绑定网页小说在 n.novelia.cc 的章节中文标题（`titleZh`）。",
      "",
      "### 前置条件",
      "",
      "- 只支持网页小说；文库作品返回 `remote.metadata_unsupported`。",
      "- 工程必须已有 `remote_source` 绑定；未绑定返回 `remote.source_not_bound`。",
      "- 程序已登录 n.novelia.cc；未登录返回 `remote.auth_missing`，请提示用户在「远程」页登录。",
      "- 先用 `novel_metadata_read` 读取完整目录与 `revision`，从 `toc.entries` 取得 `chapter_id`；分隔项没有 `chapter_id`，不能作为目标。",
      "",
      "### 执行",
      "",
      "- `updates` 一次 1 到 200 项，同一 `chapter_id` 不得重复。",
      "- `title_zh` 必须非空；站点没有清空章节中文标题的接口，空值或纯空白返回 `remote.metadata_unsupported`。",
      "- 站点按日文标题 `titleJp` 更新；目标 `titleJp` 在目录中出现多次时返回 `remote.metadata_invalid`，不要猜测要改哪一项。",
      "- `expected_revision` 传 `novel_metadata_read` 返回的 `revision`；写入前会重读比对，变化返回 `remote.metadata_changed`。",
      "- 所有目标标题都已相同时返回 `updated: false` 与 `unchanged: true`，不写站点。",
      "- 只改站点中文标题，不改日文标题、目录顺序、正文或本地工程；本地同步另用 `novel_sync_preview` 与 `novel_sync_apply`。",
      "- 批量覆盖非空中文标题前，先向用户说明目标章节和旧、新标题。",
      "",
      "### 返回",
      "",
      "- `updated` 表示是否实际写入；`revision` 是写入后重读的版本指纹，重读失败时为 `null`。",
      "- `chapters` 列出每个目标的 `chapter_id`、`title_jp` 和最终 `title_zh`。",
    ].join("\n"),
    executionMode: "sequential",
    parameters: Type.Object(
      {
        updates: Type.Array(
          Type.Object(
            {
              chapter_id: Type.String({ minLength: 1, description: "站点章节 ID，来自完整目录。" }),
              title_zh: Type.String({ minLength: 1, description: "新的中文标题，必须非空。" }),
            },
            { additionalProperties: false },
          ),
          {
            minItems: 1,
            maxItems: MAX_CHAPTER_TITLE_UPDATES,
            description: "要更新的章节中文标题。",
          },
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
      const result = await update_chapter_titles(
        {
          updates: params.updates.map((update) => ({
            chapter_id: update.chapter_id,
            title_zh: update.title_zh,
          })),
          expected_revision: params.expected_revision,
        },
        signal,
      );
      return agent_tool_result({
        updated: result.updated,
        ...(result.unchanged === true ? { unchanged: result.unchanged } : {}),
        revision: result.revision,
        chapters: result.chapters,
      });
    },
  });
}
