import { uuidv7 } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Model,
  ModelThinkingLevel,
  MutableModels,
} from "@earendil-works/pi-ai";
import { MemoryStorage, type ToolRegistration } from "@earendil-works/pi-durable";

import { is_json_record, type JsonRecord } from "../../domain/json";
import type { AgentEntry, AgentMessageAttachment, AgentToolEntry } from "../../shared/agent";
import { AgentChat } from "./agent-chat";
import { is_round_header } from "./agent-chat-view";
import { project_assistant_message_parts } from "./agent-message";
import type { AgentRuntimeLog } from "./agent-runtime-log";
import type { RuntimeLease } from "../runtime-operation-gate";

/** 判定线程给出的结论；判定不可用或无法解析时按已完成处理。 */
export type AgentCompletionVerdict = {
  completed: boolean;
  reason: string;
  parsed: boolean; // false 表示输出格式不合规或判定异常，按已完成回退
};

/** 判定输入中的近期对话摘要，用于补齐“按刚才说的开始”这类指代背景。 */
export type AgentCompletionRecentTurn = Readonly<{
  task: string;
  answer: string;
}>;

/** 当前轮次及任务链的结构化执行事实，零额外 IO 从会话历史提取。 */
export type AgentCompletionExecutionSummary = Readonly<{
  attempt: number; // 本次判定是任务链内第几次自动继续检查（从 1 开始）
  maxContinues: number; // 0 表示不限次数
  taskStartedAt: string | null; // 任务链根的起始 ISO 时间，用于比对 work/ 账本归属
  loadedSkills: readonly string[]; // 任务链内通过 read_skill 成功加载的技能与参考路径（去重）
  workspaceRunCount: number; // 本轮 workspace_run 调用次数
  workspaceWorkPaths: readonly string[]; // 本轮脚本或输出中出现过的 work/ 路径线索（去重）
  workspaceApplyCount: number; // 本轮 workspace_apply 调用次数
  lastWorkspaceApplyStatus: string | null; // 末次 workspace_apply 结果或错误码
  askUserCount: number; // 本轮 ask_user 调用次数
  lastAskUserOutcome: string | null; // 末次 ask_user 结果（selected / custom / cancelled）
  batchTranslationSummary: string | null; // 末次 batch_item_translation 状态与统计摘要
}>;

/** 判定线程消费的完整结构化输入。 */
export type AgentCompletionJudgeInput = Readonly<{
  task: string; // 任务链根的用户任务原文
  attachments: readonly string[]; // 任务链根的附件说明
  steerInputs: readonly string[]; // 任务链内中途补充的 steer 指令
  recentTurns: readonly AgentCompletionRecentTurn[]; // 任务链根之前最近 1–2 轮的精简摘要
  execution: AgentCompletionExecutionSummary; // 当前轮次与任务链执行事实
  answer: string; // 当前轮次最后一条助手答复正文
}>;

/** 任务原文偏开头保留，答复正文偏结尾保留以兼顾开篇范围与末尾收口统计。 */
const JUDGE_TASK_HEAD_CHARS = 3_000;
const JUDGE_TASK_TAIL_CHARS = 1_000;
const JUDGE_ANSWER_HEAD_CHARS = 1_200;
const JUDGE_ANSWER_TAIL_CHARS = 2_800;
const JUDGE_STEER_HEAD_CHARS = 600;
const JUDGE_STEER_TAIL_CHARS = 200;
const JUDGE_RECENT_TASK_HEAD_CHARS = 300;
const JUDGE_RECENT_TASK_TAIL_CHARS = 150;
const JUDGE_RECENT_ANSWER_HEAD_CHARS = 150;
const JUDGE_RECENT_ANSWER_TAIL_CHARS = 350;
const JUDGE_RECENT_TURNS_LIMIT = 2;
const JUDGE_WORK_PATH_LIMIT = 8;
const JUDGE_ANNOTATION_MAX_CHARS = 120;
const AUTO_CONTINUE_REASON_MAX_CHARS = 500;

/** 剥离 Markdown 装饰后的结论行格式。 */
const JUDGE_VERDICT_PATTERN = /^VERDICT\s*[:：]\s*(DONE|CONTINUE)$/i;

/** 提取脚本或输出中出现的 `work/` 相对路径线索。 */
const WORK_PATH_PATTERN = /\bwork\/[A-Za-z0-9._/-]+/g;

/** 判定线程的等待上限；超时按中止处理，没有结论时回落为已完成。 */
const JUDGE_TIMEOUT_MS = 120_000;

/** 缺省依据文案，用于判断是否需要向主模型透传依据。 */
const DEFAULT_MISSING_REASON = "判定线程未给出依据。";

/** 首尾保留截断：确保同时看到开头目标/定调与末尾结论/统计。 */
function truncate_head_tail(value: string, head_chars: number, tail_chars: number): string {
  const limit = head_chars + tail_chars;
  if (value.length <= limit) return value;
  const omitted = value.length - limit;
  return `${value.slice(0, head_chars)}\n…（已截断，中间省略 ${omitted} 字符）…\n${value.slice(value.length - tail_chars)}`;
}

/** 尝试将工具输入或输出文本解析为普通 JSON 对象。 */
function parse_json_record(text: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return is_json_record(parsed) ? parsed : null;
  } catch {
    // 非 JSON 文本属于预期情况（例如工具输出普通日志文本），忽略即可。
    return null;
  }
}

/** 从工具结果文本块中读取首个合法 JSON 对象。 */
function parse_tool_output_record(entry: AgentToolEntry): JsonRecord | null {
  if (entry.output === null) return null;
  for (const chunk of entry.output) {
    const record = parse_json_record(chunk);
    if (record !== null) return record;
  }
  return null;
}

/** 读取助手消息中的纯文本正文，跳过思考段。 */
function read_assistant_text(entry: Extract<AgentEntry, { kind: "assistant_message" }>): string {
  return entry.parts
    .filter((part) => part.kind === "text")
    .map((part) => part.text)
    .join("\n");
}

/** 将用户消息附件投影为简短可读标签。 */
function format_attachment_labels(attachments: readonly AgentMessageAttachment[]): string[] {
  const labels: string[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === "file") {
      if (attachment.name.trim() !== "") labels.push(attachment.name.trim());
    } else {
      const comment = attachment.comment.trim();
      const selected = attachment.selectedText.trim();
      const raw = comment !== "" ? `批注：${comment}` : selected !== "" ? `批注片段：${selected}` : "";
      if (raw !== "") {
        labels.push(
          raw.length > JUDGE_ANNOTATION_MAX_CHARS
            ? `${raw.slice(0, JUDGE_ANNOTATION_MAX_CHARS)}…`
            : raw,
        );
      }
    }
  }
  return labels;
}

/** 将用户消息（文本与附件）压缩为背景摘要行。 */
function describe_user_entry(entry: Extract<AgentEntry, { kind: "user_message" }>): string {
  const text = entry.text.trim();
  const attachments = format_attachment_labels(entry.attachments);
  if (text !== "" && attachments.length === 0) return text;
  if (text === "" && attachments.length > 0) return `[附件：${attachments.join("、")}]`;
  if (text !== "" && attachments.length > 0) return `${text} [附件：${attachments.join("、")}]`;
  return "";
}

/** 从文本中抽取去重后的 `work/` 路径线索。 */
function collect_work_paths(text: string, target: string[]): void {
  for (const match of text.matchAll(WORK_PATH_PATTERN)) {
    const candidate = match[0].replace(/[.,;:]+$/, "");
    if (candidate === "work/" || candidate === "") continue;
    const existing = target.indexOf(candidate);
    if (existing >= 0) target.splice(existing, 1);
    target.push(candidate);
  }
}

/** 从 `workspace_apply` 工具条目提取末次状态或错误码。 */
function read_workspace_apply_status(entry: AgentToolEntry): string {
  const record = parse_tool_output_record(entry);
  if (entry.status === "error") {
    return typeof record?.["code"] === "string" ? record["code"] : "error";
  }
  if (entry.status === "success") {
    return typeof record?.["status"] === "string" ? record["status"] : "success";
  }
  return entry.status;
}

/** 从 `ask_user` 工具条目提取结果类型。 */
function read_ask_user_outcome(entry: AgentToolEntry): string {
  const record = parse_tool_output_record(entry);
  return typeof record?.["outcome"] === "string" ? record["outcome"] : entry.status;
}

/** 将末次 `batch_item_translation` 工具结果投影为单行摘要。 */
function format_batch_translation_summary(entry: AgentToolEntry): string {
  const record = parse_tool_output_record(entry);
  const parts: string[] = [];
  if (entry.status === "error") {
    const code = typeof record?.["code"] === "string" ? record["code"] : "";
    parts.push(code !== "" ? `status=error (${code})` : "status=error");
  } else {
    const status = typeof record?.["status"] === "string" ? record["status"] : entry.status;
    parts.push(`status=${status}`);
  }
  if (typeof record?.["stop_source"] === "string") {
    parts.push(`stop_source=${record["stop_source"]}`);
  }
  if (is_json_record(record?.["items"])) {
    const items = record["items"];
    const fields: Array<[string, unknown]> = [
      ["total", items["total"]],
      ["succeeded", items["succeeded"]],
      ["failed", items["failed"]],
      ["unfinished", items["unfinished"]],
    ];
    for (const [key, value] of fields) {
      if (typeof value === "number" && Number.isFinite(value)) parts.push(`${key}=${value}`);
    }
  }
  return parts.join(", ");
}

/**
 * 确定性用户中止短路保护：仅在当前轮次出现明确的用户主动拒绝/取消/停止且后续无继续推进时触发。
 * 命中时直接按已完成收口，跳过判定模型请求。
 */
export function detect_agent_completion_user_abort(
  entries: readonly AgentEntry[],
  roundId: string,
): AgentCompletionVerdict | null {
  const round_tools = entries.filter(
    (entry): entry is AgentToolEntry => entry.kind === "tool_call" && entry.roundId === roundId,
  );
  if (round_tools.length === 0) return null;

  const last_apply = round_tools.findLast((tool) => tool.toolName === "workspace_apply");
  if (last_apply !== undefined && read_workspace_apply_status(last_apply) === "approval_denied") {
    return {
      completed: true,
      reason: "用户拒绝了写入审批，按已完成收口。",
      parsed: true,
    };
  }

  const last_batch = round_tools.findLast((tool) => tool.toolName === "batch_item_translation");
  if (last_batch !== undefined) {
    const record = parse_tool_output_record(last_batch);
    if (record?.["status"] === "stopped" && record?.["stop_source"] === "user") {
      return {
        completed: true,
        reason: "用户手动停止了批量翻译，按已完成收口。",
        parsed: true,
      };
    }
  }

  const last_ask_index = round_tools.findLastIndex((tool) => tool.toolName === "ask_user");
  if (
    last_ask_index >= 0 &&
    read_ask_user_outcome(round_tools[last_ask_index]!) === "cancelled"
  ) {
    const progressed_after_cancel = round_tools.slice(last_ask_index + 1).some((tool) => {
      if (tool.toolName === "workspace_apply" && tool.status === "success") return true;
      if (tool.toolName === "batch_item_translation" && tool.status === "success") {
        const record = parse_tool_output_record(tool);
        return record?.["status"] !== "stopped";
      }
      return false;
    });
    if (!progressed_after_cancel) {
      return {
        completed: true,
        reason: "用户取消了交互确认，按已完成收口。",
        parsed: true,
      };
    }
  }

  return null;
}

/** 从内存会话时间线零额外 IO 构建结构化判定输入。 */
export function build_agent_completion_judge_input(params: {
  entries: readonly AgentEntry[];
  rootId: string;
  roundId: string;
  attempt: number;
  maxContinues: number;
}): AgentCompletionJudgeInput {
  const { entries, rootId, roundId, attempt, maxContinues } = params;
  const root_index = entries.findLastIndex(
    (entry) => entry.kind === "user_message" && is_round_header(entry) && entry.id === rootId,
  );
  const root_entry =
    root_index >= 0 && entries[root_index]?.kind === "user_message"
      ? (entries[root_index] as Extract<AgentEntry, { kind: "user_message" }>)
      : null;

  // 近期对话背景按任务链聚合，避免被旧任务的“继续”刷屏。
  const recent_turns: AgentCompletionRecentTurn[] = [];
  if (root_index > 0) {
    const prior_chains: Array<{ task: string; answer: string }> = [];
    for (const entry of entries.slice(0, root_index)) {
      if (entry.kind === "user_message" && entry.delivery === "round") {
        prior_chains.push({ task: describe_user_entry(entry), answer: "" });
      } else if (entry.kind === "assistant_message" && prior_chains.length > 0) {
        const text = read_assistant_text(entry).trim();
        if (text !== "") prior_chains[prior_chains.length - 1]!.answer = text;
      }
    }
    for (const chain of prior_chains
      .filter((item) => item.task !== "" || item.answer !== "")
      .slice(-JUDGE_RECENT_TURNS_LIMIT)) {
      recent_turns.push({ task: chain.task, answer: chain.answer });
    }
  }

  const chain_entries =
    root_index >= 0 ? entries.slice(root_index) : entries.filter((entry) => entry.roundId === roundId);

  const steer_inputs: string[] = [];
  const loaded_skills = new Set<string>();
  for (const entry of chain_entries) {
    if (entry.kind === "user_message" && entry.delivery === "steer") {
      const description = describe_user_entry(entry);
      if (description !== "") steer_inputs.push(description);
    } else if (
      entry.kind === "tool_call" &&
      entry.toolName === "read_skill" &&
      entry.status === "success"
    ) {
      const args = parse_json_record(entry.input);
      const name = typeof args?.["name"] === "string" ? args["name"].trim() : "";
      const resource = typeof args?.["path"] === "string" ? args["path"].trim() : "";
      if (name !== "") {
        loaded_skills.add(resource !== "" && resource !== "SKILL.md" ? `${name}/${resource}` : name);
      }
    }
  }

  const round_tools = entries.filter(
    (entry): entry is AgentToolEntry => entry.kind === "tool_call" && entry.roundId === roundId,
  );
  let workspace_run_count = 0;
  const work_paths: string[] = [];
  let workspace_apply_count = 0;
  let last_workspace_apply: AgentToolEntry | null = null;
  let ask_user_count = 0;
  let last_ask_user: AgentToolEntry | null = null;
  let last_batch_translation: AgentToolEntry | null = null;

  for (const tool of round_tools) {
    if (tool.toolName === "workspace_run") {
      workspace_run_count += 1;
      const args = parse_json_record(tool.input);
      const script = typeof args?.["script"] === "string" ? args["script"] : tool.input;
      collect_work_paths(script, work_paths);
      if (tool.output !== null) collect_work_paths(tool.output.join("\n"), work_paths);
    } else if (tool.toolName === "workspace_apply") {
      workspace_apply_count += 1;
      last_workspace_apply = tool;
    } else if (tool.toolName === "ask_user") {
      ask_user_count += 1;
      last_ask_user = tool;
    } else if (tool.toolName === "batch_item_translation") {
      last_batch_translation = tool;
    }
  }

  // 只取当前轮次的最后一条助手正文，避免边界情况读到上一轮答复。
  const last_answer_entry = entries.findLast(
    (entry): entry is Extract<AgentEntry, { kind: "assistant_message" }> =>
      entry.kind === "assistant_message" && entry.roundId === roundId,
  );
  const answer = last_answer_entry === undefined ? "" : read_assistant_text(last_answer_entry);

  return {
    task: root_entry?.text ?? "",
    attachments: root_entry === null ? [] : format_attachment_labels(root_entry.attachments),
    steerInputs: steer_inputs,
    recentTurns: recent_turns,
    execution: {
      attempt,
      maxContinues,
      taskStartedAt:
        root_entry !== null && Number.isFinite(root_entry.createdAt)
          ? new Date(root_entry.createdAt).toISOString()
          : null,
      loadedSkills: [...loaded_skills],
      workspaceRunCount: workspace_run_count,
      workspaceWorkPaths: work_paths.slice(-JUDGE_WORK_PATH_LIMIT),
      workspaceApplyCount: workspace_apply_count,
      lastWorkspaceApplyStatus:
        last_workspace_apply === null ? null : read_workspace_apply_status(last_workspace_apply),
      askUserCount: ask_user_count,
      lastAskUserOutcome: last_ask_user === null ? null : read_ask_user_outcome(last_ask_user),
      batchTranslationSummary:
        last_batch_translation === null
          ? null
          : format_batch_translation_summary(last_batch_translation),
    },
    answer,
  };
}

/** 组装判定线程的结构化输入文本。 */
export function format_agent_completion_judge_prompt(input: AgentCompletionJudgeInput): string {
  const sections: string[] = ["请判定下面这个 Agent 任务是否已经真正完成。"];

  if (input.recentTurns.length > 0) {
    sections.push("", "## 近期对话背景（仅用于理解指代，非本轮必做范围）");
    for (const [index, turn] of input.recentTurns.entries()) {
      sections.push(
        `### 近期第 ${index + 1} 轮`,
        `- 用户：${turn.task === "" ? "（无文本）" : truncate_head_tail(turn.task, JUDGE_RECENT_TASK_HEAD_CHARS, JUDGE_RECENT_TASK_TAIL_CHARS)}`,
        `- 助手：${turn.answer === "" ? "（无文本）" : truncate_head_tail(turn.answer, JUDGE_RECENT_ANSWER_HEAD_CHARS, JUDGE_RECENT_ANSWER_TAIL_CHARS)}`,
      );
    }
  }

  sections.push(
    "",
    "## 本轮任务",
    input.task === ""
      ? "（无文本输入）"
      : truncate_head_tail(input.task, JUDGE_TASK_HEAD_CHARS, JUDGE_TASK_TAIL_CHARS),
  );
  if (input.attachments.length > 0) {
    sections.push(`附件：${input.attachments.join("、")}`);
  }
  if (input.steerInputs.length > 0) {
    sections.push("", "### 任务中途补充指令");
    for (const steer of input.steerInputs) {
      sections.push(`- ${truncate_head_tail(steer, JUDGE_STEER_HEAD_CHARS, JUDGE_STEER_TAIL_CHARS)}`);
    }
  }

  const { execution } = input;
  const max_label = execution.maxContinues === 0 ? "不限" : `${execution.maxContinues} 次`;
  const summary_lines = [
    `- 自动继续检查：第 ${execution.attempt} 次（上限：${max_label}）`,
    ...(execution.taskStartedAt === null ? [] : [`- taskStartedAt：${execution.taskStartedAt}`]),
    `- 已加载技能与参考：${execution.loadedSkills.length > 0 ? execution.loadedSkills.join("、") : "无"}`,
    `- workspace_run 调用：${execution.workspaceRunCount} 次${execution.workspaceWorkPaths.length > 0 ? `；涉及 work/ 路径线索：${execution.workspaceWorkPaths.join("、")}` : ""}`,
  ];
  if (execution.workspaceApplyCount > 0) {
    summary_lines.push(
      `- workspace_apply 调用：${execution.workspaceApplyCount} 次；末次结果：${execution.lastWorkspaceApplyStatus ?? "未知"}`,
    );
  }
  if (execution.askUserCount > 0) {
    summary_lines.push(
      `- ask_user 调用：${execution.askUserCount} 次；末次结果：${execution.lastAskUserOutcome ?? "未知"}`,
    );
  }
  if (execution.batchTranslationSummary !== null) {
    summary_lines.push(`- batch_item_translation 末次结果：${execution.batchTranslationSummary}`);
  }
  sections.push("", "## 本轮执行事实摘要", ...summary_lines);

  sections.push(
    "",
    "## 本轮助手最终答复",
    input.answer === ""
      ? "（无文本答复）"
      : truncate_head_tail(input.answer, JUDGE_ANSWER_HEAD_CHARS, JUDGE_ANSWER_TAIL_CHARS),
  );

  sections.push(
    "",
    "## 输出要求",
    "只输出纯文本两行，不要使用 Markdown 粗体、反引号、代码块、引用符或列表符号：",
    "第一行是 VERDICT: DONE 或 VERDICT: CONTINUE",
    "第二行是一句话依据，必须引用具体数字、工具结果或文件事实。",
  );

  return sections.join("\n");
}

/** 构造自动继续轮次发送给主模型的文本：界面保留简短“继续”，模型端附带判定依据。 */
export function format_auto_continue_model_text(visibleText: string, reason: string): string {
  const trimmed = reason.trim();
  if (trimmed === "" || trimmed === DEFAULT_MISSING_REASON) return visibleText;
  const bounded =
    trimmed.length > AUTO_CONTINUE_REASON_MAX_CHARS
      ? `${trimmed.slice(0, AUTO_CONTINUE_REASON_MAX_CHARS)}…`
      : trimmed;
  return `${visibleText}\n\n（自动继续判定依据：${bounded} 请基于当前进度继续完成剩余部分，不要重复已完成的工作。）`;
}

/** 剥离行首 Markdown 引用/列表前缀与强调/反引号装饰，不放行夹在正文中的普通文字。 */
function normalize_verdict_line(line: string): string {
  let current = line.trim();
  while (/^(?:>|[-*+]\s)/.test(current)) {
    current = current.replace(/^(?:>\s*|[-*+]\s+)/, "").trim();
  }
  return current.replace(/[`*_]+/g, "").trim();
}

/** 解析判定线程的最终答复；允许多见 Markdown 装饰，多处命中取最后一条，无法识别时回退为已完成。 */
export function parse_agent_completion_verdict(text: string): AgentCompletionVerdict {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("```"));

  let matched_index = -1;
  let matched_verdict: "DONE" | "CONTINUE" | null = null;
  for (const [index, line] of lines.entries()) {
    const matched = JUDGE_VERDICT_PATTERN.exec(normalize_verdict_line(line));
    if (matched !== null) {
      matched_index = index;
      matched_verdict = matched[1]!.toUpperCase() as "DONE" | "CONTINUE";
    }
  }
  if (matched_verdict === null) {
    return {
      completed: true,
      reason: "判定结论无法解析，按已完成处理。",
      parsed: false,
    };
  }
  const reason = lines[matched_index + 1] ?? "";
  return {
    completed: matched_verdict === "DONE",
    reason: reason === "" ? DEFAULT_MISSING_REASON : reason,
    parsed: true,
  };
}

/** 从模型事件里取最后一条助手正文；工具调用后的最终答复覆盖前一次文本。 */
function read_judge_answer(messages: AssistantMessage[]): string {
  const last = messages[messages.length - 1];
  if (last === undefined) return "";
  const parts = project_assistant_message_parts(last);
  if (parts === null) return "";
  return parts
    .filter((part) => part.kind === "text")
    .map((part) => part.text)
    .join("\n");
}

/** 判定线程的可装配部件，由调用方提供，避免本模块依赖会话与工程设施。 */
export type AgentCompletionJudgeOptions = {
  models: MutableModels; // 判定线程独占的模型集合，不与主会话共享事件观测。
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
  lease: RuntimeLease; // 判定线程借用主执行的租约，不另行占用运行时。
  tools: ToolRegistration[];
  systemPrompt: string;
  skillsPrompt: string;
  log: AgentRuntimeLog;
  cwd: string;
  input: AgentCompletionJudgeInput;
  signal: AbortSignal;
};

/**
 * 判定线程独立于公开时间线：内存存储不写工程，独立模型集合不污染主会话测速。
 * 任何失败都退化为“已完成”，判定不会让轮次停不下来。
 */
export async function judge_agent_task_completion(
  options: AgentCompletionJudgeOptions,
): Promise<AgentCompletionVerdict> {
  const messages: AssistantMessage[] = [];
  const chat = await AgentChat.open({
    chatId: `auto-continue-judge-${uuidv7()}`,
    storage: new MemoryStorage(),
    cwd: options.cwd,
    models: options.models,
    seed: [],
    tools: options.tools,
    systemPrompt: () => options.systemPrompt,
    skillsPrompt: () => options.skillsPrompt,
    continueText: () => "",
    log: options.log,
    onChange: () => {},
    onModelEvent: (event) => {
      if (event.type === "done") messages.push(event.message);
    },
  });
  const execution = chat.begin_execution(options.lease);
  // 判定线程持有主执行的租约，超时必须自行收口，避免挂起的判定阻塞后续轮次。
  const timeout = setTimeout(() => execution.controller.abort(), JUDGE_TIMEOUT_MS);
  const abort = (): void => execution.controller.abort();
  try {
    // 用户停止主执行时判定线程一并中止，迟到的判定不得再触发继续。
    if (options.signal.aborted) abort();
    else options.signal.addEventListener("abort", abort, { once: true });
    await chat.configure(options.model, options.thinkingLevel);
    const text = format_agent_completion_judge_prompt(options.input);
    const accepted = await chat.submit(
      { text, attachments: [] },
      { text, images: [] },
      execution,
      "round",
    );
    await chat.run(accepted, execution);
    return parse_agent_completion_verdict(read_judge_answer(messages));
  } finally {
    options.signal.removeEventListener("abort", abort);
    clearTimeout(timeout);
    await chat.close();
  }
}
