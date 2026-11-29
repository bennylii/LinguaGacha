import { uuidv7 } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Model,
  ModelThinkingLevel,
  MutableModels,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";

import { AgentChat } from "./agent-chat";
import { project_assistant_message_parts } from "./agent-message";
import type { AgentRuntimeLog } from "./agent-runtime-log";
import type { RuntimeLease } from "../runtime-operation-gate";

/** null 是无法判定，不等于已完成，也不会触发续跑。 */
export type AgentCompletionVerdict = {
  completed: boolean | null;
  reason: string;
};

/** 判定输入的长度上限，任务与答复各截断到这个长度，避免挤占判定请求。 */
const JUDGE_INPUT_MAX_CHARS = 4_000;

/** 判定结论的固定格式，只有这一种形式会被采信。 */
const JUDGE_VERDICT_PATTERN = /^VERDICT\s*[:：]\s*(DONE|CONTINUE|UNKNOWN)$/iu;

/** 判定请求的取消期限；仍须等待 SDK 收尾释放占用。 */
const JUDGE_TIMEOUT_MS = 120_000;
const JUDGE_TRUNCATION = "\n…（已截断）\n";

/** 优先保留任务开头与答复结尾，另一端仍保留一段以便判断上下文。 */
function truncate_judge_input(value: string, prefer_end: boolean): string {
  if (value.length <= JUDGE_INPUT_MAX_CHARS) return value;
  const budget = JUDGE_INPUT_MAX_CHARS - JUDGE_TRUNCATION.length;
  const head = Math.floor(budget * (prefer_end ? 0.25 : 0.75));
  return `${value.slice(0, head)}${JUDGE_TRUNCATION}${value.slice(-(budget - head))}`;
}

/** 组装判定线程的输入文本；任务与答复都进入判定依据。 */
export function format_agent_completion_judge_prompt(task: string, answer: string): string {
  return [
    "请判定下面这个 Agent 任务是否已经真正完成。",
    "",
    "## 本轮任务",
    truncate_judge_input(task, false),
    "",
    "## 上一轮助手答复",
    truncate_judge_input(answer, true),
    "",
    "## 输出要求",
    "只输出两行：",
    "第一行是 `VERDICT: DONE`、`VERDICT: CONTINUE` 或 `VERDICT: UNKNOWN`。",
    "CONTINUE 的第二行必须原样摘录上一轮助手答复中明确说明仍有可执行工作的片段，不加引号或前缀。其他结论的第二行写一句简短依据。",
  ].join("\n");
}

/** 只接受唯一结论；CONTINUE 必须引用实际给到判定器的答复，不能以自编理由续跑。 */
export function parse_agent_completion_verdict(text: string, answer = ""): AgentCompletionVerdict {
  const [verdict, reason, ...extra] = text
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const matched = JUDGE_VERDICT_PATTERN.exec(verdict ?? "");
  if (matched === null || !reason || extra.length > 0 || /^VERDICT\s*[:：]/iu.test(reason)) {
    return { completed: null, reason: "判定结论缺少唯一结论行或依据。" };
  }
  const result = matched[1]!.toUpperCase();
  if (result === "CONTINUE") {
    const visible_answer = truncate_judge_input(answer, true);
    if (!visible_answer.split(JUDGE_TRUNCATION).some((part) => part.includes(reason))) {
      return { completed: null, reason: "继续依据不是上一轮答复的可见原文。" };
    }
    return { completed: false, reason };
  }
  return { completed: result === "DONE" ? true : null, reason };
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
  systemPrompt: string;
  log: AgentRuntimeLog;
  cwd: string;
  task: string;
  answer: string;
  signal: AbortSignal;
};

/**
 * 判定线程独立于公开时间线：内存存储不写工程，独立模型集合不污染主会话测速。
 * 判定没有工具权限；取消后等待 SDK 实际收尾，不转交迟到结论。
 */
export async function judge_agent_task_completion(
  options: AgentCompletionJudgeOptions,
): Promise<AgentCompletionVerdict> {
  options.signal.throwIfAborted();
  const messages: AssistantMessage[] = [];
  const chat = await AgentChat.open({
    chatId: `auto-continue-judge-${uuidv7()}`,
    storage: new MemoryStorage(),
    cwd: options.cwd,
    models: options.models,
    seed: [],
    tools: [],
    systemPrompt: () => options.systemPrompt,
    skillsPrompt: () => "",
    continueText: () => "",
    log: options.log,
    onChange: () => {},
    onModelEvent: (event) => {
      if (event.type === "done") messages.push(event.message);
    },
    onReport: () => {},
  });
  const execution = chat.begin_execution(options.lease);
  let cancellation: Promise<void> | undefined;
  const abort = (): void => {
    if (execution.controller.signal.aborted) return;
    execution.controller.abort();
    cancellation = chat.stop(execution, null).catch((error: unknown) => {
      options.log.report_failure("cleanup", error);
      options.log.flush();
    });
  };
  const timeout = setTimeout(abort, JUDGE_TIMEOUT_MS);
  try {
    // 用户停止主执行时判定线程一并中止，迟到的判定不得再触发继续。
    if (options.signal.aborted) abort();
    else options.signal.addEventListener("abort", abort, { once: true });
    execution.controller.signal.throwIfAborted();
    await chat.configure(options.model, options.thinkingLevel);
    const text = format_agent_completion_judge_prompt(options.task, options.answer);
    const accepted = await chat.submit(
      { text, attachments: [] },
      { text, images: [] },
      execution,
      "round",
    );
    await chat.run(accepted, execution);
    if (execution.controller.signal.aborted)
      return { completed: null, reason: "判定已取消或超时。" };
    return parse_agent_completion_verdict(read_judge_answer(messages), options.answer);
  } finally {
    clearTimeout(timeout);
    options.signal.removeEventListener("abort", abort);
    await cancellation;
    await chat.close();
  }
}
