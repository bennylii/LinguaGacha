import { Type } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import type { RemoteMetadataReadResult } from "../../remote/remote-metadata-service";
import { agent_tool_result, define_agent_tool } from "../tool-definition";

/** 元数据读取端口返回完整目录或卷元数据；绑定与登录前置条件由服务边界校验。 */
export type AgentNovelMetadataReadPort = (
  request: { offset: number; limit: number },
  signal: AbortSignal,
) => Promise<RemoteMetadataReadResult>;

const NOVEL_METADATA_DEFAULT_LIMIT = 100;
const NOVEL_METADATA_MAX_LIMIT = 200;

/** 读取站点完整元数据，为章节标题写入和目录定位提供版本指纹。 */
export function create_agent_novel_metadata_read_tool(
  read_metadata: AgentNovelMetadataReadPort,
): ToolRegistration {
  return define_agent_tool({
    name: "novel_metadata_read",
    description: [
      "读取当前工程绑定的 n.novelia.cc 作品的完整站点元数据，不下载正文。",
      "",
      "### 与 `novel_chapters` 的区别",
      "",
      "- `novel_chapters` 只返回可提交章节，`index` 是过滤后的章节序号。",
      "- 本工具返回网页小说的完整目录，包含 `chapter_id` 为 `null` 的分隔项、`title_zh` 与从 1 开始的绝对位置 `position`。",
      "- 文库作品返回卷元数据 `volumes` 与已上传卷文件 `volume_files`；两套事实没有可靠的一一对应键，不要按下标强行配对。",
      "",
      "### 前置条件",
      "",
      "- 工程由 n.novelia.cc 链接创建；未绑定时返回 `remote.source_not_bound`。",
      "- 网页公开元数据可匿名读取；文库 R18 作品可能要求 NSFW 权限。",
      "",
      "### 参数",
      "",
      "- `offset` 从 0 开始，默认 0。",
      "- `limit` 默认 100、最大 200；网页作用于完整目录，文库作用于 `volumes`。",
      "- 文库用 `novel.volume_count` 判断卷元数据是否还有后续页，用 `novel.volume_file_count` 判断卷文件总数。",
      "",
      "### 返回",
      "",
      "- `revision` 是当前元数据的版本指纹，写入工具要求传回 `expected_revision`；任何可编辑字段变化都会使旧指纹失效。",
      "- 网页 `toc.entries[].create_at` 与文库 `volumes[].publish_at` 是 epoch 秒。",
      "- 读取只写站点访问统计，不写本地工程。",
    ].join("\n"),
    executionMode: "sequential",
    parameters: Type.Object(
      {
        offset: Type.Optional(Type.Number({ minimum: 0, description: "分页起点，默认 0。" })),
        limit: Type.Optional(
          Type.Number({
            minimum: 1,
            maximum: NOVEL_METADATA_MAX_LIMIT,
            description: "单页条数，默认 100。",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, _api, context) => {
      const signal = context.abortSignal ?? new AbortController().signal;
      signal.throwIfAborted();
      const result = await read_metadata(
        {
          offset: params.offset ?? 0,
          limit: params.limit ?? NOVEL_METADATA_DEFAULT_LIMIT,
        },
        signal,
      );
      return agent_tool_result({
        origin: result.origin,
        host: result.host,
        kind: result.kind,
        revision: result.revision,
        novel: result.novel,
        toc: result.toc,
        volumes: result.volumes,
        volume_files: result.volume_files,
      });
    },
  });
}
