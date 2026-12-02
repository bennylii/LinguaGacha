import {
  defineDocFamily,
  type EntryId,
  type ConversationId,
  type EntryRecord,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import type { JsonRecord, JsonValue } from "../../domain/json";
import { is_json_record } from "../../domain/json";
import type { AgentInputCommandKind, AgentInputCommandStatus } from "../../shared/agent";
import type { AgentEntryStatus, AgentMessageInput, AgentRunFailure } from "../../shared/agent";
import type { AgentInputQueueState } from "./agent-input-queue";
import { AppError } from "../../shared/error";
import { normalize_agent_message_input } from "../../shared/agent";

export const AGENT_INPUT_ENTRY_KIND = "linguagacha.input";

/** 新条目拥有输入事实，旧历史只通过原提交回执关联兼容资料。 */
export function read_agent_input(
  entry: EntryRecord | undefined,
  submission: SubmissionRecord | undefined,
  state: Readonly<AgentChatData>,
): AgentInputRecord | undefined {
  if (entry?.kind !== AGENT_INPUT_ENTRY_KIND)
    return submission?.requestId === undefined ? undefined : state.inputs[submission.requestId];
  const data = entry.data;
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new AppError("file.invalid_structure");
  const { roundId, message, delivery, queuedId } = data;
  if (
    typeof roundId !== "string" ||
    roundId === "" ||
    (delivery !== "round" &&
      delivery !== "steer" &&
      delivery !== "auto_continue" &&
      delivery !== "auto_resume" &&
      delivery !== "manual_continue" &&
      delivery !== "hidden") ||
    (queuedId !== null && (typeof queuedId !== "string" || queuedId === "")) ||
    normalize_agent_message_input(message) === null
  )
    throw new AppError("file.invalid_structure");
  return data as AgentInputRecord;
}

/** 产品输入关联 SDK 提交；隐藏输入仍属于当前轮次。 */
export type AgentInputDelivery =
  | "round"
  | "steer"
  | "auto_continue"
  | "auto_resume"
  | "manual_continue"
  | "hidden"; // 仅旧历史

/** 产品输入关联 SDK 提交，隐藏继续输入仍属于原轮次。 */
export type AgentInputRecord = {
  roundId: string;
  message: AgentMessageInput;
  delivery: AgentInputDelivery;
  queuedId: string | null;
};
/** 一轮用户意图可跨多次 SDK 生成，统一保存终态与修订切点。 */
export type AgentRoundRecord = {
  status: AgentEntryStatus;
  checkpoint: EntryId;
  endedAt: number | null;
  averageTokensPerSecond: number | null;
  failure: AgentRunFailure | null; // 只有失败终态携带原因摘要，供轮次行内展示
};

/** 产品命令记录受理事实，SDK submission 持有执行终态。 */
export type AgentInputCommandRecord = {
  kind: AgentInputCommandKind;
  request: JsonRecord;
  status: AgentInputCommandStatus;
  conversationId?: ConversationId | null; // 1.3.0 遗留 pending 命令的回执归属
  requestId?: string | null; // 与 conversationId 配对，新版改为与 SDK 一并提交
};

/** 产品事实跨分叉保留，输入关联按不可变身份筛选。 */
export type AgentChatData = {
  activeConversationId: ConversationId | null; // 与 SDK 分叉在同一事务中更新
  commands: Record<string, AgentInputCommandRecord>; // 命令回包丢失后仍可查询受理事实
  seeded: boolean; // 首次配置模型时写入种子，重开沿用已有历史
  queue: AgentInputQueueState;
  doing: string | null;
  inputs: Record<string, AgentInputRecord>;
  rounds: Record<string, AgentRoundRecord>;
  compactionStartedAt: Record<string, number>; // SDK 任务创建包含切点选择，产品仅在确认摘要范围后保存公开起点。
};

/** 产品事实按 `chatId` 保存，SDK 历史分叉共享队列和命令受理记录。 */
export const AgentChatDoc = defineDocFamily<AgentChatData, null>({
  kind: "linguagacha.chat",
  version: 3,
  scope: "session",
  family: true,
  // 业务文档只靠变更日志保留即可，不额外写检查点。
  checkpointWhen: () => false,
  initial: () => ({
    activeConversationId: null,
    commands: {},
    seeded: false,
    queue: { items: [], paused: false },
    doing: null,
    inputs: {},
    rounds: {},
    compactionStartedAt: {},
  }),
  migrate: (value, fromVersion) => {
    if (fromVersion !== 1 && fromVersion !== 2) throw new AppError("file.invalid_structure");
    // 旧任务没有起始时间事实，迁移只建立空索引。
    const previous: JsonRecord = fromVersion === 1 ? { ...value, compactionStartedAt: {} } : value;
    return {
      ...previous,
      rounds: with_round_failures(previous["rounds"] ?? {}),
    } as AgentChatData;
  },
});

/** 旧轮次没有失败摘要，迁移补齐空值使投影与当前形状一致。 */
function with_round_failures(rounds: JsonValue): JsonValue {
  if (!is_json_record(rounds)) return rounds;
  return Object.fromEntries(
    Object.entries(rounds).map(([id, round]) => [
      id,
      is_json_record(round) ? { ...round, failure: round["failure"] ?? null } : round,
    ]),
  );
}
