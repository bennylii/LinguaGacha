import type { ModelAgentLimits } from "../domain/model-agent";
import type { JsonRecord } from "../domain/json";
import type { Locale } from "../domain/app-language";
/** AgentService 与 renderer 共享的唯一 SSE topic。 */
export const AGENT_CHAT_EVENT_TOPIC = "agent.chat_event";
/** 时间线每页内容条目预算；轮次头额外附带且不占预算。 */
export const AGENT_TIMELINE_PAGE_SIZE = 40;

/** 一次工作区链接激活的完成结果。取消是正常交互。 */
export type AgentWorkspaceLinkResult = Readonly<{ status: "saved" | "opened" | "cancelled" }>;

/** skill 展示描述是按应用支持语言补全的 UI 值，不参与模型能力判断。 */
export type AgentSkillDisplayDescriptions = JsonRecord & Record<Locale, string>;

/** 启动期 skill 清单只公开能力选择所需的稳定名称与 UI 描述。 */
export type AgentSkillSnapshot = JsonRecord & {
  name: string;
  displayDescriptions: AgentSkillDisplayDescriptions;
};

/** Assistant 可见正文保持供应商确认的 text / thinking 顺序，不公开思考签名。 */
export type AgentAssistantMessagePart = JsonRecord &
  ({ kind: "text"; text: string } | { kind: "thinking"; text: string });

/** 公开 assistant 条目使用非空元组。内容可见性由共享归一化入口保证。 */
export type AgentAssistantMessageParts = [
  AgentAssistantMessagePart,
  ...AgentAssistantMessagePart[],
];

/** 会话只表达当前是否占用运行时。每轮与每个条目的结果由自身 status 持有。 */
export type AgentChatStatus = "idle" | "running" | "stopping";

/** 当前模型可见历史及其是否存在可压缩的旧段。 */
export type AgentContextSnapshot = JsonRecord & {
  tokens: number | null; // 尚未建立模型历史时为 null
  limits: ModelAgentLimits | null; // 当前会话实际容量，独立于下一轮模型选择
  compactable: boolean; // 后端按动态保留预算预判，实际合法切点由 SDK 决定
};

/** 每个时间线条目独立持有结果。会话 state 不再复制轮次终态。 */
export type AgentEntryStatus = "running" | "success" | "error" | "stopped";

/** 失败轮次的原因摘要；没拿到 HTTP 响应时状态码为空，`detail` 保留原始说明。 */
export type AgentRunFailure = JsonRecord & {
  status: number | null;
  detail: string;
};

/** 技能文件与工程知识共用编辑体积上限。 */
export const AGENT_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;

/** 待审批写入的结构化变更摘要。按业务种类统计受影响对象数量。 */
export type AgentPendingWriteSummary = Readonly<{
  pages: number; // 本批实际变化的 PDF 原页数
  items: number;
  glossary: number;
  textPreserve: number;
  preReplacement: number;
  postReplacement: number;
  knowledge: number;
  prompts: number;
}>;

/** ask_user 的固定选项，按推荐顺序排列。 */
export type AgentQuestionOption = JsonRecord & {
  id: string;
  label: string;
};

/** 单题固定选项与自定义入口共同保持在四个可见选择以内。 */
export const AGENT_QUESTION_OPTION_MIN = 1;
export const AGENT_QUESTION_OPTION_MAX = 3;
/** 问题文本限制同时约束模型载荷与决定页布局，后端和 renderer 共用。 */
export const AGENT_QUESTION_PROMPT_LIMIT = 64;
export const AGENT_QUESTION_DESCRIPTION_LIMIT = 96;
export const AGENT_QUESTION_LABEL_LIMIT = 40;

/** 单次工具调用提出一个问题和一至三个固定选项，自定义答案由 renderer 提供。 */
export type AgentQuestion = JsonRecord & {
  prompt: string;
  description?: string;
  options:
    | [AgentQuestionOption]
    | [AgentQuestionOption, AgentQuestionOption]
    | [AgentQuestionOption, AgentQuestionOption, AgentQuestionOption];
};

/** Renderer 对当前问题的一次性决定。固定选项、自定义文本与取消互斥。 */
export type AgentQuestionResponse = JsonRecord &
  ({ kind: "option"; optionId: string } | { kind: "custom"; text: string } | { kind: "cancel" });

/** 写入授权只裁决当前批次，不改变应用审批偏好。 */
export type AgentWriteApprovalDecision = "reject" | "allow_once";

/** 当前 Agent 回合至多持有一个需要用户介入的决定。 */
export type AgentPendingDecision = JsonRecord &
  (
    | {
        kind: "question";
        id: string;
        question: AgentQuestion;
      }
    | {
        kind: "write_approval";
        id: string;
        summary: AgentPendingWriteSummary;
      }
  );

/** 单条用户消息最多发送到视觉通道的图片数。 */
export const AGENT_MESSAGE_IMAGE_LIMIT = 10;
/** 当前会话最多保留的待发送输入数。renderer 与 AgentService 共用同一产品上限。 */
export const AGENT_INPUT_QUEUE_LIMIT = 5;
/** 上传成功后的不可变文件记录，路径只由后端生成。 */
export type AgentFileAttachment = JsonRecord & {
  kind: "file";
  uploadId: string; // 后端生成的会话内身份，提交请求只携带此字段
  name: string; // 用户选择时的原名称，用于展示
  path: string; // 工作区相对路径，保存名已规范化
  size: number; // 实际写入的字节数
  imageMimeType: string | null; // 文件头识别出的受支持图片类型，其余文件为 null
};

/** 图片和普通文件共用引用协议，图片字节只在模型发送边界生成。 */
export type AgentMessageAttachment = JsonRecord &
  (AgentFileAttachment | { kind: "response_annotation"; selectedText: string; comment: string });

export type AgentResponseAnnotationAttachment = Extract<
  AgentMessageAttachment,
  { kind: "response_annotation" }
>;

/** Renderer 与公开 message API 共用的完整用户消息。附件数组同时拥有展示顺序。 */
export type AgentMessageInput = JsonRecord & {
  text: string;
  attachments: AgentMessageAttachment[];
};

/** 提交只携带上传身份，展示元数据由后端重新取得。 */
export function agent_message_request(message: AgentMessageInput): JsonRecord {
  return {
    text: message.text,
    attachments: message.attachments.map((attachment) =>
      attachment.kind === "file" ? { kind: "file", uploadId: attachment.uploadId } : attachment,
    ),
  };
}

/** 队列随当前会话提交，重开时清空。`sending` 表示正在准备或等待 SDK 确认消费。 */
export type AgentQueuedInput = AgentMessageInput & {
  id: string;
  status: "queued" | "sending";
  createdAt: number;
};

/** paused 阻止自动续取，canSendNow 表示当前允许直接发送或停止当前轮次后发送。 */
export type AgentInputQueueSnapshot = JsonRecord & {
  paused: boolean;
  canSendNow: boolean;
  items: AgentQueuedInput[];
};

/** 轮次修订同时携带目标身份与完整替换内容。 */
export type AgentRevisionRequest = JsonRecord & {
  entryId: string;
  message: AgentMessageInput;
};

type AgentToolEntryBase = JsonRecord & {
  kind: "tool_call";
  id: string;
  roundId: string; // 所属轮次，窗口外更新和分页前插据此归属
  toolName: string;
  input: string;
  createdAt: number; // 工具实际开始执行的时间，终态由回执时间和耗时推回。
};

/**
 * 工具终帧按顺序保留文本块原文。数组为空表示没有文本输出，块间排版由前端负责。
 * `output` 只承载预览；完整内容通过时间线条目读取接口按 `id` 获取。
 */
export type AgentToolEntry = AgentToolEntryBase &
  (
    | { status: "running"; output: null; outputTruncated: false }
    | { status: "stopped"; output: string[] | null; outputTruncated: boolean }
    | { status: "success" | "error"; output: string[]; outputTruncated: boolean }
  );

/** 仅公开已进入摘要流程的任务和失败，用户取消公开 stopped。 */
export type AgentContextCompactionEntry = JsonRecord & {
  kind: "context_compaction";
  id: string;
  roundId: string;
  status: AgentEntryStatus;
  createdAt: number | null; // 旧压缩任务没有可恢复的起始时间。
};

/** `round`、`auto_continue` 与 `steer` 共用的不可变用户消息字段。 */
type AgentUserEntryBase = AgentMessageInput & {
  kind: "user_message";
  id: string;
  roundId: string; // 轮次头等于自身 id
  createdAt: number;
};

/** 后端按真实事件顺序追加，renderer 直接按数组渲染的单一时间线条目。 */
export type AgentEntry = JsonRecord &
  (
    | (AgentUserEntryBase &
        (
          | {
              delivery: "round" | "auto_continue";
              status: AgentEntryStatus;
              endedAt: number | null;
              averageTokensPerSecond: number | null; // 终态生成均速，运行中或没有有效统计时为空。
              failure: AgentRunFailure | null; // 最近一次失败原因；成功、停止或开始自动重试后清空。
            }
          | { delivery: "steer"; status: "success"; endedAt: number }
        ))
    | {
        kind: "assistant_message";
        id: string;
        roundId: string;
        parts: AgentAssistantMessageParts;
        status: AgentEntryStatus;
        createdAt: number;
      }
    | AgentToolEntry
    | AgentContextCompactionEntry
  );

/** 当前回合最近的生成速度。等待期间保留，失败继续先展示已有均速，`null` 表示无数据。 */
export type AgentTokenSpeedSnapshot =
  | (JsonRecord & { roundId: string; tokensPerSecond: number })
  | null;

/**
 * 可重试失败后的自动重试状态，覆盖等待与续跑两个阶段。
 * `waiting` 表示尚未发出续跑请求，`retryAt` 为后端时钟绝对毫秒；
 * `continuing` 表示隐藏的「继续」输入已受理，`retryAt` 必须为空。
 */
export type AgentAutoResumeSnapshot = JsonRecord & {
  roundId: string;
  attempt: number; // 从 1 开始
  maxAttempts: number | null; // 空表示不限次数
  phase: "waiting" | "continuing";
  retryAt: number | null; // 后端时钟绝对毫秒，仅 `waiting` 阶段有效
};

/** 轮次成功结束后的完成度判定状态；`judging` 表示正在判定，`continuing` 表示判定后已发出继续。 */
export type AgentAutoContinueSnapshot = JsonRecord & {
  roundId: string;
  attempt: number; // 从 1 开始
  phase: "judging" | "continuing";
};

/** 当前产品对话累计的模型用量，历史修订后仍保留已发生的消耗。 */
export type AgentUsageSnapshot = JsonRecord & {
  input: number; // 普通输入，缓存读取和写入分别计数
  output: number; // 包含供应商计入的思考用量
  cacheRead: number; // 命中缓存的输入
  cacheWrite: number; // 写入缓存的输入
};

/** 时间线中一个轮次的加载状态；`hasEarlier` 表示该轮次内部还有更早内容。 */
export type AgentTimelineRound = JsonRecord & {
  id: string;
  hasEarlier: boolean;
};

/** 时间线窗口按内容条目计数，轮次头额外附带且不计入条目预算。 */
export type AgentTimelineWindow = JsonRecord & {
  entries: AgentEntry[]; // 不含轮次头的内容条目
  headers: AgentEntry[]; // 本窗口涉及的轮次头，顺序与 `rounds` 一致
  rounds: AgentTimelineRound[];
  hasEarlier: boolean;
  nextCursor: string | null; // 下一条更早内容条目的 id
};

/** 分页响应携带会话身份与修订，便于前端丢弃迟到结果。 */
export type AgentTimelinePage = AgentTimelineWindow & {
  revision: number;
  chatId: string;
};

/** 工具详情按需读取完整条目。 */
export type AgentTimelineEntryResponse = JsonRecord & {
  revision: number;
  chatId: string;
  entry: AgentEntry;
};

/** 快照只暴露当前窗口的加载状态，完整历史仍由后端持有。 */
export type AgentTimelineSnapshot = JsonRecord & {
  hasEarlier: boolean;
  nextCursor: string | null;
  rounds: AgentTimelineRound[];
};

/** GET `snapshot` 与 `snapshot_seed` 共用的完整会话形状。 */
export type AgentChatSnapshot = JsonRecord & {
  chatId: string; // 对话重置与工程切换后改变，草稿据此清理旧文件引用。
  revision: number;
  state: AgentChatStatus;
  pendingDecision: AgentPendingDecision | null;
  entries: AgentEntry[]; // 最近窗口的轮次头与内容条目，按轮次展开
  timeline: AgentTimelineSnapshot;
  skills: AgentSkillSnapshot[];
  inputQueue: AgentInputQueueSnapshot;
  doing: string | null; // 模型正在处理的任务阶段，跨回合保留
  context: AgentContextSnapshot;
  usage: AgentUsageSnapshot;
  tokenSpeed: AgentTokenSpeedSnapshot;
  autoResume: AgentAutoResumeSnapshot | null;
  autoContinue: AgentAutoContinueSnapshot | null;
};

/** 写命令只确认后端受理到的事件边界，公开事实继续由事件同步。 */
export type AgentCommandAck = Readonly<{
  revision: number;
}>;

/** 产品输入操作与 SDK 输入尝试分别拥有身份，传输重试只能复用同一操作。 */
export const AGENT_INPUT_COMMAND_ID_LIMIT = 128;
export type AgentInputCommandKind =
  | "send"
  | "queue_send"
  | "queue_resume"
  | "revise"
  | "fork"
  | "continue";
export type AgentInputCommandStatus = "pending" | "accepted" | "cancelled";
export type AgentInputCommandAck = AgentCommandAck & {
  status: AgentInputCommandStatus | "unknown";
};

/** AgentService 发布前的事件事实。单调 `revision` 只由统一发布入口分配。 */
export type AgentChatChange = JsonRecord &
  (
    | { type: "entry_upsert"; entry: AgentEntry }
    | { type: "chat_status"; state: AgentChatStatus }
    | { type: "skills_changed"; skills: AgentSkillSnapshot[] }
    | { type: "pending_decision"; pendingDecision: AgentPendingDecision | null }
    | { type: "input_queue"; inputQueue: AgentInputQueueSnapshot }
    | { type: "doing"; doing: string | null }
    | { type: "token_speed"; tokenSpeed: AgentTokenSpeedSnapshot }
    | { type: "auto_resume"; autoResume: AgentAutoResumeSnapshot | null }
    | { type: "auto_continue"; autoContinue: AgentAutoContinueSnapshot | null }
    | { type: "context"; context: AgentContextSnapshot }
    | { type: "usage"; usage: AgentUsageSnapshot }
  );

/** 一批变化共享修订号，前端先全部应用再通知订阅者。 */
export type AgentChatEventPayload =
  | { type: "snapshot_seed"; snapshot: AgentChatSnapshot }
  | { type: "chat_update"; changes: AgentChatChange[] };

/** SSE 以单调 `revision` 排序。重复、旧帧与缺口由 renderer 显式处理。 */
export type AgentChatEvent = AgentChatEventPayload & { revision: number };

/** 校验公开 assistant parts，删除纯空白并合并相邻同类，同时保留可见正文原值。 */
export function normalize_agent_assistant_message_parts(
  value: unknown,
): AgentAssistantMessageParts | null {
  if (!Array.isArray(value)) return null;
  const parts: AgentAssistantMessagePart[] = [];
  for (const value_part of value) {
    if (typeof value_part !== "object" || value_part === null || Array.isArray(value_part)) {
      return null;
    }
    const record = value_part as Record<string, unknown>;
    const kind = record["kind"];
    const text = record["text"];
    if ((kind !== "text" && kind !== "thinking") || typeof text !== "string") return null;
    if (text.trim() === "") continue;
    const previous = parts.at(-1);
    if (previous?.kind === kind) previous.text += text;
    else parts.push({ kind, text });
  }
  const [first, ...rest] = parts;
  return first === undefined ? null : [first, ...rest];
}

/** API、SSE 与 renderer 存储共用的用户正文边界，只裁剪整条消息外缘。 */
export function normalize_agent_user_message_text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text === "" ? null : text;
}

/** 请求通过上传身份解析文件，快照边界校验后端返回的完整记录。 */
export function normalize_agent_message_input(
  value: unknown,
  resolve_file?: (id: string) => AgentFileAttachment,
): AgentMessageInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record["text"] !== "string" || !Array.isArray(record["attachments"])) return null;
  const text = record["text"].trim();
  const attachments: AgentMessageAttachment[] = [];
  for (const attachment of record["attachments"]) {
    if (typeof attachment !== "object" || attachment === null || Array.isArray(attachment)) {
      return null;
    }
    const attachment_record = attachment as Record<string, unknown>;
    if (attachment_record["kind"] === "file") {
      const id = attachment_record["uploadId"];
      if (typeof id !== "string" || id === "") return null;
      if (resolve_file !== undefined) attachments.push(resolve_file(id));
      else {
        const { name, path, size, imageMimeType } = attachment_record;
        if (
          typeof name !== "string" ||
          typeof path !== "string" ||
          typeof size !== "number" ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          (imageMimeType !== null && typeof imageMimeType !== "string")
        )
          return null;
        attachments.push({ kind: "file", uploadId: id, name, path, size, imageMimeType });
      }
      continue;
    }
    if (attachment_record["kind"] === "response_annotation") {
      if (
        typeof attachment_record["selectedText"] !== "string" ||
        typeof attachment_record["comment"] !== "string"
      ) {
        return null;
      }
      const selected_text = attachment_record["selectedText"].trim();
      const comment = attachment_record["comment"].trim();
      if (selected_text === "") return null;
      attachments.push({ kind: "response_annotation", selectedText: selected_text, comment });
      continue;
    }
    return null;
  }
  return text === "" && attachments.length === 0 ? null : { text, attachments };
}

/** 修订请求复用完整消息边界，assistant 的纯文本限制由拥有角色事实的后端校验。 */
export function normalize_agent_revision_request(
  value: unknown,
  resolve_file?: (id: string) => AgentFileAttachment,
): AgentRevisionRequest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const entry_id = record["entryId"];
  const message = normalize_agent_message_input(record["message"], resolve_file);
  return typeof entry_id !== "string" || entry_id === "" || message === null
    ? null
    : { entryId: entry_id, message };
}
