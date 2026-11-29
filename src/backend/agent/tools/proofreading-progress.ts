import { Type } from "@earendil-works/pi-ai";
import type { JsonRecord } from "../../../domain/json";
import {
  AGENT_PROOFREADING_SCOPE_LIMIT,
  type ProofreadingVerdict,
} from "../agent-proofreading-progress";
import { agent_tool_result, define_agent_tool } from "../tool-definition";

export const PROOFREADING_PROGRESS_TOOL = "proofreading_progress";
const ITEM_ID = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

export function create_agent_proofreading_progress_tool(port: {
  start: (ids: number[], call_id: string, signal: AbortSignal | undefined) => Promise<JsonRecord>;
  read: (action: "next" | "status", signal: AbortSignal | undefined) => Promise<JsonRecord>;
  record: (
    id: number,
    verdict: ProofreadingVerdict,
    signal: AbortSignal | undefined,
  ) => Promise<JsonRecord>;
}) {
  const describe = (action: string, description: string) =>
    `${PROOFREADING_PROGRESS_TOOL}_${action}：${description}`;
  return [
    define_agent_tool({
      name: `${PROOFREADING_PROGRESS_TOOL}_start`,
      description: describe(
        "start",
        "仅在用户明确要求对列出的条目启用校对自动继续时调用。应用另行确认全部 ID，不接受文件名或旧进度文件。",
      ),
      executionMode: "sequential",
      parameters: Type.Object(
        {
          item_ids: Type.Array(ITEM_ID, {
            minItems: 1,
            maxItems: AGENT_PROOFREADING_SCOPE_LIMIT,
            uniqueItems: true,
          }),
        },
        { additionalProperties: false },
      ),
      execute: async ({ item_ids }, api, context) =>
        agent_tool_result(await port.start(item_ids, api.callId, context.abortSignal)),
    }),
    define_agent_tool({
      name: PROOFREADING_PROGRESS_TOOL,
      description:
        "读取已确认的校对任务。next 发一个条目，未结算时重复调用 next 会消耗尝试（最多 2 次）；只读查询请用 status，不消耗尝试。exhausted 只能报未决，confirm_change 表示已写入，须结算而不是重写。covered 只表示覆盖完成，仍须给用户交付报告。",
      executionMode: "sequential",
      parameters: Type.Object(
        { action: Type.Union([Type.Literal("next"), Type.Literal("status")]) },
        { additionalProperties: false },
      ),
      execute: async ({ action }, _api, context) =>
        agent_tool_result(await port.read(action, context.abortSignal)),
    }),
    define_agent_tool({
      name: `${PROOFREADING_PROGRESS_TOOL}_record`,
      description: describe(
        "record",
        "结算本次发出的校对条目：keep 不修改，unresolved 缺事实，change 必须有本任务 workspace_apply 的实际译文写入回执。",
      ),
      executionMode: "sequential",
      parameters: Type.Object(
        {
          item_id: ITEM_ID,
          verdict: Type.Union([
            Type.Literal("keep"),
            Type.Literal("change"),
            Type.Literal("unresolved"),
          ]),
        },
        { additionalProperties: false },
      ),
      execute: async ({ item_id, verdict }, _api, context) =>
        agent_tool_result(await port.record(item_id, verdict, context.abortSignal)),
    }),
  ];
}
