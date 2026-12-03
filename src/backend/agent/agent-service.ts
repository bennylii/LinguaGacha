import type { AgentChatData } from "./agent-chat-data";
import { AgentCompactionError } from "./agent-compaction";
import { randomUUID } from "node:crypto";
import type { ProjectDatabase } from "../database/database-operations";
import type { AgentChatStorage } from "../database/agent-chat-storage";
import {
  create_agent_workspace_apply_tool,
  type AgentWorkspaceApprovalPort,
} from "./tools/workspace-apply";
import type { AgentFile, AgentDocument } from "../../shared/agent-workspace-file";
import { normalize_agent_approval_mode } from "../../domain/setting";
import type { AgentSkillsService } from "./agent-skills-service";
import type { AgentFilesResponse } from "../../shared/agent-reference";
import type { AgentImageService } from "./agent-image-service";
import type { AgentFileAttachment } from "../../shared/agent";
import { prepare_agent_message, type PreparedAgentMessage } from "./agent-message-input";
import { BatchTranslationCompletionError } from "../batch-translation/batch-translation-runtime";
import type { Model } from "../../domain/model";
import { create_agent_batch_item_translation_tool } from "./tools/batch-item-translation";
import { type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { isDeepStrictEqual } from "node:util";
import { AgentChat, type AgentExecution, type AgentSubmitOptions } from "./agent-chat";
import {
  AGENT_TIMELINE_PAGE_SIZE,
  AgentTimelineCursorExpiredError,
  is_round_header,
  to_public_entry,
  type AgentChatView,
} from "./agent-chat-view";
import { AgentModelError, describe_run_failure } from "./agent-run-failure";
import {
  AGENT_COMPACTION_RESUME_MAX_ATTEMPTS,
  auto_resume_delay_ms,
  read_agent_auto_resume_policy,
} from "./agent-auto-resume";
import {
  is_agent_auto_continue_exhausted,
  read_agent_auto_continue_policy,
} from "./agent-auto-continue";
import {
  build_agent_completion_judge_input,
  detect_agent_completion_user_abort,
  format_auto_continue_model_text,
  judge_agent_task_completion,
  type AgentCompletionJudgeInput,
  type AgentCompletionVerdict,
} from "./agent-completion-judge";

import { resolve_app_locale } from "../../domain/app-language";
import { is_json_record, type JsonRecord, type JsonSnapshot } from "../../domain/json";
import {
  AGENT_CHAT_EVENT_TOPIC,
  AGENT_INPUT_COMMAND_ID_LIMIT,
  normalize_agent_message_input,
  normalize_agent_revision_request,
  type AgentWorkspaceLinkResult,
  type AgentCommandAck,
  type AgentInputCommandKind,
  type AgentInputCommandAck,
  type AgentTokenSpeedSnapshot,
  type AgentMessageInput,
  type AgentQueuedInput,
  type AgentChatChange,
  type AgentChatSnapshot,
  type AgentEntry,
  type AgentAutoResumeSnapshot,
  type AgentAutoContinueSnapshot,
  type AgentTimelineEntryResponse,
  type AgentTimelinePage,
  type AgentTimelineWindow,
} from "../../shared/agent";
import * as AppErrors from "../../shared/error";
import { format_i18n_message } from "../../shared/i18n";
import type { AppPathService } from "../app/app-path-service";
import type { AppSettingService } from "../app/app-setting-service";
import type { LogManager } from "../log/log-manager";
import type { ProjectSessionState } from "../project/project-session-state";
import type { RuntimeOperationGate } from "../runtime-operation-gate";
import { AgentDecisionCoordinator } from "./agent-decision";
import { register_agent_model, resolve_agent_batch_translation_model } from "./agent-model";
import type { ChatGPTAuthService } from "../auth/chatgpt-auth-service";
import type { AcpService } from "../acp/acp-service";
import type { PiModelCatalogReader } from "../llm/pi-model-catalog";
import { load_agent_chat_seed, type AgentChatSeed } from "./agent-chat-seed";
import { create_agent_read_skill_tool } from "./tools/read-skill";
import { create_agent_ask_user_tool } from "./tools/ask-user";
import { AgentInputQueue } from "./agent-input-queue";
import { create_agent_web_search_tool, type AgentWebSearchPort } from "./tools/web-search";
import { create_agent_lookup_term_tool, type AgentTermLookupPort } from "./tools/lookup-term";
import type { ProjectLanguageSettings } from "../../domain/project-settings";
import {
  create_agent_novel_chapters_tool,
  type AgentNovelChaptersPort,
} from "./tools/novel-chapters";
import {
  create_agent_novel_metadata_read_tool,
  type AgentNovelMetadataReadPort,
} from "./tools/novel-metadata-read";
import {
  create_agent_novel_chapter_titles_update_tool,
  type AgentNovelChapterTitlesUpdatePort,
} from "./tools/novel-chapter-titles-update";
import {
  create_agent_novel_toc_order_update_tool,
  type AgentNovelTocOrderUpdatePort,
} from "./tools/novel-toc-order-update";
import {
  create_agent_novel_volumes_update_tool,
  type AgentNovelVolumesUpdatePort,
} from "./tools/novel-volumes-update";
import {
  create_agent_novel_chapter_import_tool,
  type AgentNovelChapterImportPort,
} from "./tools/novel-chapter-import";
import {
  create_agent_novel_chapter_read_tool,
  type AgentNovelChapterReadPort,
} from "./tools/novel-chapter-read";
import {
  create_agent_novel_chapter_sync_tool,
  type AgentNovelChapterSyncPort,
} from "./tools/novel-chapter-sync";
import {
  create_agent_novel_source_rebind_tool,
  type AgentNovelSourceRebindPort,
} from "./tools/novel-source-rebind";
import {
  create_agent_novel_chapter_upload_tool,
  type AgentNovelChapterUploadPort,
} from "./tools/novel-chapter-upload";
import {
  create_agent_novel_chapter_line_upload_tool,
  type AgentNovelChapterLineUploadPort,
} from "./tools/novel-chapter-line-upload";
import {
  create_agent_novel_sync_preview_tool,
  type AgentNovelSyncPreviewPort,
} from "./tools/novel-sync-preview";
import {
  create_agent_novel_sync_apply_tool,
  type AgentNovelSyncApplyPort,
} from "./tools/novel-sync-apply";
import type { AgentWorkspacePort } from "./workspace/service";
import { create_agent_workspace_run_tool } from "./tools/workspace-run";
import { format_agent_skills_for_system_prompt } from "./agent-skills";
import {
  insert_agent_personality,
  load_agent_completion_judge_prompt,
  load_agent_personality,
  load_agent_system_prompt,
} from "./agent-system-prompt";
import { AgentToolError, is_agent_cancellation } from "./tool-definition";

import { AgentTokenSpeed } from "./agent-token-speed";
import { AgentRuntimeLog, type AgentStopReason, type AgentLogStatus } from "./agent-runtime-log";

const AGENT_TOKEN_SPEED_PUBLISH_INTERVAL_MS = 250;
const AGENT_TOKEN_SPEED_DECIMAL_PLACES = 2;
const EMPTY_AGENT_CONTEXT = Object.freeze({ tokens: null, compactable: false, limits: null });
const EMPTY_AGENT_USAGE = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

type AgentServicePaths = Pick<
  AppPathService,
  | "get_app_root"
  | "get_agent_builtin_skill_dir"
  | "get_agent_user_skill_dir"
  | "get_agent_system_prompt_path"
  | "get_agent_chat_seed_path"
  | "get_agent_completion_judge_prompt_path"
>;

type AgentServiceOptions = {
  database: Pick<ProjectDatabase, "open_agent_store">;
  auth?: ChatGPTAuthService;
  acp?: AcpService;
  skills: Pick<AgentSkillsService, "get_current" | "subscribe" | "refresh">;
  catalog: PiModelCatalogReader;
  batchTranslation: Pick<
    import("../batch-translation/batch-translation-service").BatchTranslationService,
    "run_under_agent"
  >;
  paths: AgentServicePaths;
  settings: Pick<AppSettingService, "read_setting">;
  userAgent: string;
  sessionState: ProjectSessionState;
  runtimeGate: RuntimeOperationGate;
  webSearch: AgentWebSearchPort | undefined;
  termLookup?: AgentTermLookupPort | undefined;
  readLanguages?: () => ProjectLanguageSettings;
  novelChapters: AgentNovelChaptersPort | undefined;
  novelMetadataRead: AgentNovelMetadataReadPort | undefined;
  novelChapterTitlesUpdate: AgentNovelChapterTitlesUpdatePort | undefined;
  novelTocOrderUpdate: AgentNovelTocOrderUpdatePort | undefined;
  novelVolumesUpdate: AgentNovelVolumesUpdatePort | undefined;
  novelChapterImport: AgentNovelChapterImportPort | undefined;
  novelChapterRead: AgentNovelChapterReadPort | undefined;
  novelChapterSync: AgentNovelChapterSyncPort | undefined;
  novelSourceRebind: AgentNovelSourceRebindPort | undefined;
  novelChapterUpload: AgentNovelChapterUploadPort | undefined;
  novelChapterLineUpload: AgentNovelChapterLineUploadPort | undefined;
  novelSyncPreview: AgentNovelSyncPreviewPort | undefined;
  novelSyncApply: AgentNovelSyncApplyPort | undefined;
  workspace: AgentWorkspacePort;
  images: Pick<AgentImageService, "prepare" | "clear">;
  logManager: Pick<LogManager, "append">;
  publish: (topic: string, payload: Readonly<Record<string, JsonSnapshot>>) => void; // SSE 同步序列化，只读消费该值。
};

type AgentChatFields = Pick<
  AgentChatSnapshot,
  | "chatId"
  | "state"
  | "pendingDecision"
  | "skills"
  | "inputQueue"
  | "doing"
  | "context"
  | "usage"
  | "tokenSpeed"
  | "autoResume"
  | "autoContinue"
>;

/** 占用完成后才能取消，命令则等待新轮次受理。 */
type QueuedInterrupt = {
  reservation: Promise<AgentQueuedInput>;
  commandId: string | undefined;
  accepted: PromiseWithResolvers<void>;
};

type AgentWork = () => Promise<void>;

/** 调度循环持有租约，轮次各自持有取消信号。 */
type AgentRun = {
  execution: AgentExecution;
  settlement: Promise<void> | null;
  interrupt: QueuedInterrupt | null;
};

/** 失败轮次的身份与终态是自动续跑恢复前的唯一校验依据。 */
type FailedAgentRound = Extract<
  AgentEntry,
  { kind: "user_message"; delivery: "round" | "auto_continue" }
>;

/** 启动时加载的基础提示词和会话种子。 */
type LoadedAgentResources = Readonly<{
  baseSystemPrompt: string;
  defaultPersonality: string;
  chatSeed: AgentChatSeed;
  completionJudgePrompt: string | null; // 缺失时自动继续不可用，不影响其它功能。
}>;

/** 产品命令协调唯一会话与运行租约。历史和公开条目来自 durable 提交。 */
export class AgentService {
  private readonly auth: ChatGPTAuthService | undefined;
  private readonly acp: AcpService | undefined;
  private readonly catalog: PiModelCatalogReader;
  private readonly batch_translation: AgentServiceOptions["batchTranslation"];
  private readonly paths: AgentServiceOptions["paths"];
  private readonly settings: AgentServiceOptions["settings"];
  private readonly skills: AgentServiceOptions["skills"];
  private readonly user_agent: string;
  private readonly session_state: ProjectSessionState;
  private readonly runtime_gate: RuntimeOperationGate;
  private readonly web_search: AgentWebSearchPort | undefined;
  private readonly term_lookup: AgentTermLookupPort | undefined;
  private readonly read_languages: (() => ProjectLanguageSettings) | undefined;
  private readonly novel_chapters: AgentNovelChaptersPort | undefined;
  private readonly novel_metadata_read: AgentNovelMetadataReadPort | undefined;
  private readonly novel_chapter_titles_update: AgentNovelChapterTitlesUpdatePort | undefined;
  private readonly novel_toc_order_update: AgentNovelTocOrderUpdatePort | undefined;
  private readonly novel_volumes_update: AgentNovelVolumesUpdatePort | undefined;
  private readonly novel_chapter_import: AgentNovelChapterImportPort | undefined;
  private readonly novel_chapter_read: AgentNovelChapterReadPort | undefined;
  private readonly novel_chapter_sync: AgentNovelChapterSyncPort | undefined;
  private readonly novel_source_rebind: AgentNovelSourceRebindPort | undefined;
  private readonly novel_chapter_upload: AgentNovelChapterUploadPort | undefined;
  private readonly novel_chapter_line_upload: AgentNovelChapterLineUploadPort | undefined;
  private readonly novel_sync_preview: AgentNovelSyncPreviewPort | undefined;
  private readonly novel_sync_apply: AgentNovelSyncApplyPort | undefined;
  private readonly workspace: AgentWorkspacePort;
  private readonly images: AgentServiceOptions["images"];
  private readonly log_manager: AgentServiceOptions["logManager"];
  private readonly publish: AgentServiceOptions["publish"];
  private readonly unsubscribe_skills: () => void;
  private readonly unsubscribe_project_session: () => void;
  private readonly decisions: AgentDecisionCoordinator;
  private readonly token_speed = new AgentTokenSpeed();
  private token_speed_snapshot: AgentTokenSpeedSnapshot = null;
  private token_speed_updated_at: number | null = null;
  private auto_resume_timer: ReturnType<typeof setTimeout> | null = null; // 只存在于当前进程，工程切换或退出即失效
  private auto_resume_snapshot: AgentAutoResumeSnapshot | null = null;
  private auto_continue_snapshot: AgentAutoContinueSnapshot | null = null;
  private chat_id = "inactive"; // 无工程时的快照身份，激活后采用持久化身份
  private readonly database: AgentServiceOptions["database"];
  private store: AgentChatStorage | null = null; // 工程连接的使用权覆盖 SDK 与上传收尾
  private chat: AgentChat | null = null;
  private model_config: Model | null = null; // 当前主模型配置供批量翻译跟随解析
  private run: AgentRun | null = null;
  private readonly input_commands = new Map<
    string,
    { kind: AgentInputCommandKind; request: JsonRecord; work: Promise<AgentInputCommandAck> }
  >(); // 同一命令的并发回包共用受理过程
  private chat_reset: Promise<void> | null = null; // 关闭与重置共用串行屏障，资源切换等待旧会话收尾
  private resources: LoadedAgentResources | null = null;
  private revision = 0;
  private disposed = false;
  private publishedFields: AgentChatFields | null = null; // 上一批已发布的控制字段，用于抑制重复通知
  private skill_snapshot: AgentChatFields["skills"]; // 随技能目录的变更通知更新。
  private queueSnapshot?: {
    source: AgentChat["state"]["queue"] | undefined;
    canSendNow: boolean;
    value: AgentChatFields["inputQueue"];
  };
  private deferred_publish_depth = 0; // 失败轮次恢复期间只发布最终状态，避免先露出失败与无等待的中间态

  private get execution(): AgentExecution | null {
    return this.run?.execution ?? null;
  }

  /** 连接工程生命周期、技能变更与决定协调器，会话事实统一提交后发布。 */
  public constructor(options: AgentServiceOptions) {
    this.database = options.database;
    this.auth = options.auth;
    this.acp = options.acp;
    this.catalog = options.catalog;
    this.batch_translation = options.batchTranslation;
    this.paths = options.paths;
    this.settings = options.settings;
    this.skills = options.skills;
    this.skill_snapshot = this.read_skill_snapshot();
    this.unsubscribe_skills = this.skills.subscribe(() => {
      this.skill_snapshot = this.read_skill_snapshot();
      if (!this.disposed && this.resources !== null && this.chat_reset === null) {
        this.publish_snapshot();
      }
    });
    this.user_agent = options.userAgent;
    this.session_state = options.sessionState;
    this.runtime_gate = options.runtimeGate;
    this.web_search = options.webSearch;
    this.term_lookup = options.termLookup;
    this.read_languages = options.readLanguages;
    this.novel_chapters = options.novelChapters;
    this.novel_metadata_read = options.novelMetadataRead;
    this.novel_chapter_titles_update = options.novelChapterTitlesUpdate;
    this.novel_toc_order_update = options.novelTocOrderUpdate;
    this.novel_volumes_update = options.novelVolumesUpdate;
    this.novel_chapter_import = options.novelChapterImport;
    this.novel_chapter_read = options.novelChapterRead;
    this.novel_chapter_sync = options.novelChapterSync;
    this.novel_source_rebind = options.novelSourceRebind;
    this.novel_chapter_upload = options.novelChapterUpload;
    this.novel_chapter_line_upload = options.novelChapterLineUpload;
    this.novel_sync_preview = options.novelSyncPreview;
    this.novel_sync_apply = options.novelSyncApply;
    this.workspace = options.workspace;
    this.images = options.images;
    this.log_manager = options.logManager;
    this.publish = options.publish;
    // 决定随当前工具等待存活，直接发布协调器事实，重开时由 SDK 取消遗留任务。
    this.decisions = new AgentDecisionCoordinator(() => this.publish_snapshot());
    this.unsubscribe_project_session = this.session_state.subscribe_change((change) =>
      this.activate_project(change.loaded ? change.projectPath : null),
    );
  }

  /** 会话清理期间拒绝激活工作区链接。 */
  public async activate_workspace_path(request: JsonRecord): Promise<AgentWorkspaceLinkResult> {
    this.assert_not_disposed();
    if (this.chat_reset !== null) throw new AppErrors.AppError("runtime.busy");
    return this.workspace.activate_path(is_json_record(request) ? request["path"] : undefined);
  }

  /** 文件描述绑定当前会话，菜单无法复用旧会话的同名工作文件。 */
  public describe_workspace_file(request: JsonRecord): AgentFile {
    this.assert_workspace_preview_chat(request["chatId"]);
    return this.workspace.describe_file(request["path"]);
  }

  /** 请求和响应都绑定对话身份，防止旧页面读取重建后的同名文件。 */
  public async read_workspace_document(request: JsonRecord): Promise<AgentDocument> {
    this.assert_workspace_preview_chat(request["chatId"]);
    const document = await this.workspace.read_document(request["path"]);
    this.assert_workspace_preview_chat(request["chatId"]);
    return { chatId: this.chat_id, ...document };
  }

  /** 配图与正文共用会话边界，旧会话的图片响应同样失效。 */
  public async read_workspace_image(
    href: string | null,
    chat_id: string | null,
  ): Promise<{ bytes: Uint8Array; mime: string }> {
    this.assert_workspace_preview_chat(chat_id);
    const image = await this.workspace.read_document_image(href);
    this.assert_workspace_preview_chat(chat_id);
    return image;
  }

  /** 清理期间拒绝读取，清理后按对话身份拒绝迟到请求。 */
  private assert_workspace_preview_chat(chat_id: unknown): void {
    this.assert_not_disposed();
    if (this.chat_reset !== null) throw new AppErrors.AppError("runtime.busy");
    if (chat_id !== this.chat_id) throw new AppErrors.AppError("file.not_found");
  }

  /** 上传不占用模型或脚本互斥，文件身份仍属于当前工程会话。 */
  public async upload_file(
    name: string,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): Promise<AgentFileAttachment> {
    this.assert_not_disposed();
    if (this.chat_reset !== null) throw new AppErrors.AppError("runtime.busy");
    this.session_state.require_loaded_project_path();
    return this.workspace.uploads.upload(name, body, signal);
  }

  /** Gateway 关闭前取消请求体读取，让在途上传及时退出。 */
  public cancel_uploads(): void {
    this.workspace.cancel_uploads();
  }

  /** 文件下载遵守会话关闭屏障，存储层拥有定位与流的创建。 */
  public read_upload(id: string): ReturnType<AgentWorkspacePort["uploads"]["open"]> {
    this.assert_not_disposed();
    if (this.chat_reset !== null) throw new AppErrors.AppError("runtime.busy");
    return this.workspace.uploads.open(id);
  }

  /** 请求附件只提交身份，完整元数据取自当前上传记录。 */
  private readonly resolve_file = (id: string): AgentFileAttachment =>
    this.workspace.uploads.get(id);

  /** 附件转换后先复核执行归属，已取消的旧执行沿取消回执收尾。 */
  private async prepare_message(message: AgentMessageInput): Promise<PreparedAgentMessage> {
    const execution = this.execution;
    const prepared = await prepare_agent_message(message, this.workspace.uploads, this.images);
    if (execution !== this.execution || execution?.controller.signal.aborted)
      throw new AppErrors.AppError("runtime.cancelled");
    this.assert_not_disposed();
    return prepared;
  }

  /** 菜单读取当前会话可用的轻量文件事实。 */
  public async list_files(): Promise<AgentFilesResponse> {
    this.assert_not_disposed();
    if (this.chat_reset !== null) throw new AppErrors.AppError("runtime.busy");
    return { chatId: this.chat_id, files: await this.workspace.list_files() };
  }

  /** 只投影界面可见技能，模型请求直接读取技能目录。 */
  private read_skill_snapshot(): AgentChatFields["skills"] {
    return this.skills
      .get_current()
      .filter(({ visible }) => visible)
      .map(({ name, displayDescriptions }) => ({ name, displayDescriptions }));
  }

  /** 队列内容由提交快照替换，即时发送资格也可能随运行状态独立变化。 */
  private get_queue_snapshot(): AgentChatFields["inputQueue"] {
    const source = this.chat?.state.queue;
    const canSendNow = this.can_send_now();
    if (this.queueSnapshot?.source !== source || this.queueSnapshot?.canSendNow !== canSendNow)
      this.queueSnapshot = {
        source,
        canSendNow,
        value: new AgentInputQueue(source).read_snapshot(canSendNow),
      };
    return this.queueSnapshot.value;
  }

  /** 快照由相同的提交事实投影，调用者只能取得独立值。 */
  public get_snapshot(): AgentChatSnapshot {
    const timeline = this.read_timeline_window();
    return structuredClone({
      ...this.read_fields(),
      revision: this.revision,
      entries: flatten_timeline_window(timeline),
      timeline: {
        hasEarlier: timeline.hasEarlier,
        nextCursor: timeline.nextCursor,
        rounds: timeline.rounds,
      },
    });
  }
  /** 读取最新窗口，供快照、替换事件与分页共用同一投影。 */
  private read_timeline_window(): ReturnType<AgentChatView["timeline_window"]> {
    return (
      this.chat?.view.timeline_window(null, AGENT_TIMELINE_PAGE_SIZE) ?? {
        entries: [],
        headers: [],
        rounds: [],
        hasEarlier: false,
        nextCursor: null,
      }
    );
  }
  /** 读取完整历史中某个位置之前的窗口。 */
  public async get_timeline_page(request: JsonRecord): Promise<AgentTimelinePage> {
    const chat = await this.command_chat(request["chatId"]);
    this.assert_available();
    if (request["chatId"] !== this.chat_id)
      throw agent_queue_validation_error("agent_input_command_invalid");
    const before = request["before"];
    if (before !== null && typeof before !== "string") throw agent_timeline_cursor_error();
    const limit = request["limit"] ?? AGENT_TIMELINE_PAGE_SIZE;
    if (
      typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      limit > AGENT_TIMELINE_PAGE_SIZE
    )
      throw agent_queue_validation_error("agent_timeline_page_invalid");
    let window;
    try {
      window = chat.view.timeline_window(before, limit);
    } catch (error) {
      if (error instanceof AgentTimelineCursorExpiredError) throw agent_timeline_cursor_error();
      throw error;
    }
    return { ...window, revision: this.revision, chatId: this.chat_id };
  }

  /** 工具详情按需读取完整条目，时间线只公开预览。 */
  public async get_timeline_entry(request: JsonRecord): Promise<AgentTimelineEntryResponse> {
    const chat = await this.command_chat(request["chatId"]);
    this.assert_available();
    if (request["chatId"] !== this.chat_id)
      throw agent_queue_validation_error("agent_input_command_invalid");
    const id = request["id"];
    if (typeof id !== "string" || id === "")
      throw agent_queue_validation_error("agent_timeline_entry_unavailable");
    // 时间线只持有预览，详情弹窗按条目身份从存储读回完整工具输出。
    const entry = await chat.view.read_full_entry(id);
    if (entry === undefined) throw agent_queue_validation_error("agent_timeline_entry_unavailable");
    return { revision: this.revision, chatId: this.chat_id, entry };
  }

  /** 读取会话控制字段，用于事件比较和完整快照组装。 */
  private read_fields(): AgentChatFields {
    const chat = this.chat;
    const execution = this.execution;
    const state =
      execution === null || chat === null
        ? "idle"
        : execution.controller.signal.aborted
          ? "stopping"
          : "running";
    return {
      chatId: this.chat_id,
      state,
      pendingDecision: this.decisions.read_pending(),
      skills: this.skill_snapshot,
      inputQueue: this.get_queue_snapshot(),
      doing: chat?.state.doing ?? null,
      context: chat?.context ?? EMPTY_AGENT_CONTEXT,
      usage: chat?.usage ?? EMPTY_AGENT_USAGE,
      tokenSpeed: this.token_speed_snapshot,
      autoResume: this.auto_resume_snapshot,
      autoContinue: this.auto_continue_snapshot,
    };
  }
  /** 协调器同步清除决定并发布事件，回执指向浮层关闭后的修订。 */
  public async resolve_question(request: JsonRecord): Promise<AgentCommandAck> {
    this.assert_available();
    this.decisions.resolve_question(request);
    return this.ack();
  }
  /** 工程授权与问题回答共用决定提交边界。 */
  public async resolve_write_approval(request: JsonRecord): Promise<AgentCommandAck> {
    this.assert_available();
    this.decisions.resolve_write_approval(request);
    return this.ack();
  }

  /** 启动期加载必需基础资源，并通过技能服务准备空白对话的候选。 */
  public async load_resources(): Promise<void> {
    const base_system_prompt = load_agent_system_prompt(this.paths);
    const default_personality = load_agent_personality(this.paths);
    const chat_seed = load_agent_chat_seed(this.paths);
    const completion_judge_prompt = load_agent_completion_judge_prompt(this.paths);
    if (completion_judge_prompt === null) {
      this.log_manager.append({
        level: "warning",
        source: "agent",
        content: "完成度判定指令缺失，自动继续不会生效。",
      });
    }
    await this.skills.refresh();
    this.resources = {
      baseSystemPrompt: base_system_prompt,
      defaultPersonality: default_personality,
      chatSeed: chat_seed,
      completionJudgePrompt: completion_judge_prompt,
    };
    this.publishedFields = this.read_fields();
    const project = this.session_state.snapshot();
    if (project.loaded) await this.activate_project(project.projectPath);
  }

  /** 所有公开输入命令先按产品身份去重，再进入原有租约与队列规则。 */
  public async input_command(
    kind: AgentInputCommandKind,
    request: JsonRecord,
  ): Promise<AgentInputCommandAck> {
    const chat = await this.command_chat(request["chatId"]);
    this.assert_available();
    const { chatId, commandId, ...body } = request;
    if (
      chatId !== this.chat_id ||
      typeof commandId !== "string" ||
      commandId.length === 0 ||
      commandId.length > AGENT_INPUT_COMMAND_ID_LIMIT
    )
      throw agent_queue_validation_error("agent_input_command_invalid");
    const saved = chat.state.commands[commandId];
    const key = `${this.chat_id}:${commandId}`;
    const running = this.input_commands.get(key);
    const previous = saved ?? running;
    if (
      previous !== undefined &&
      (previous.kind !== kind || !isDeepStrictEqual(previous.request, body))
    )
      throw agent_queue_validation_error("agent_input_command_conflict");
    if (running !== undefined) return running.work;
    if (saved !== undefined) return Promise.resolve({ ...this.ack(), status: saved.status });
    // 持久化期间的重复命令共用 Promise，并在内存边界核对冻结参数。
    const requestBody = structuredClone(body); // 受理过程和并发查重共用固定的参数副本
    const work = this.accept_input_command(chat, kind, commandId, requestBody);
    this.input_commands.set(key, { kind, request: requestBody, work });
    void work
      .finally(() => {
        if (this.input_commands.get(key)?.work === work) this.input_commands.delete(key);
      })
      .catch(() => undefined); // 原始 Promise 将受理错误返回命令调用方。
    return work;
  }

  /** 重连只查询受理结果，不产生新的输入或模型请求。 */
  public async input_command_status(request: JsonRecord): Promise<AgentInputCommandAck> {
    const chat = await this.command_chat(request["chatId"]);
    this.assert_available();
    if (request["chatId"] !== this.chat_id || typeof request["commandId"] !== "string")
      throw agent_queue_validation_error("agent_input_command_invalid");
    const commandId = request["commandId"];
    const running = this.input_commands.has(this.chat_id + ":" + commandId);
    await chat.flush();
    chat.assert_usable();
    this.assert_available();
    if (this.chat !== chat) throw agent_queue_validation_error("agent_input_command_invalid");
    return {
      ...this.ack(),
      status: chat.state.commands[commandId]?.status ?? (running ? "pending" : "unknown"),
    };
  }

  /** 先保存受理意图，业务失败时取消尚未受理的待决命令并保留原始错误。 */
  private async accept_input_command(
    chat: AgentChat,
    kind: AgentInputCommandKind,
    commandId: string,
    body: JsonRecord,
  ): Promise<AgentInputCommandAck> {
    await chat.change((state) => {
      state.commands[commandId] = {
        kind,
        request: body,
        status: "pending",
      };
    });
    try {
      if (this.chat !== chat) throw new AppErrors.AppError("runtime.cancelled");
      chat.assert_usable(); // 登记后实例失效时由状态核对结算，旧命令不能借公开入口重开并重发。
      const request = { ...body, commandId, chatId: this.chat_id };
      switch (kind) {
        case "send":
          await this.send_message(request);
          break;
        case "queue_send":
          await this.send_queued_message(request);
          break;
        case "queue_resume":
          await this.resume_input_queue(request);
          break;
        case "fork":
          await this.fork_round(request);
          break;
        case "revise":
          await this.revise_round(request);
          break;
        case "continue":
          await this.continue_chat(request);
          break;
      }
    } catch (error) {
      if (!chat.sealed)
        await chat.cancel_pending_command(commandId).catch((failure) => {
          chat.log.report_failure("cleanup", failure);
          chat.log.flush();
        });
      throw error;
    }
    await chat.cancel_pending_command(commandId);
    return { ...this.ack(), status: chat.state.commands[commandId]!.status };
  }

  /** 运行中入队，空闲时占用租约并完成模型与附件预检。 */
  public async send_message(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_queue_available();
    this.session_state.require_loaded_project_path();
    const message = this.read_message(request);
    const execution = this.execution;
    if (
      execution !== null &&
      execution.phase !== "preparing" &&
      execution.phase !== "settling" &&
      !execution.controller.signal.aborted
    ) {
      await chat.change_queue((queue) => queue.enqueue(message), read_input_command_id(request));
      return this.ack();
    }
    if (chat.queue.is_paused) throw agent_queue_validation_error("agent_continue_required");
    this.require_resources();
    const run = this.begin_run(read_input_command_id(request));
    return this.accept(run, () => this.prepare_run(chat, run, message));
  }
  /** 编辑只作用于尚未发送的草稿，附件身份在服务边界解析。 */
  public async update_queued_message(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_queue_available();
    const { id, message } = read_queue_message_request(request, this.resolve_file);
    await chat.change_queue((queue) => queue.update(id, message));
    return this.ack();
  }
  /** 删除草稿经队列事务校验发送状态并同步暂停态。 */
  public async delete_queued_message(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_queue_available();
    await chat.change_queue((queue) => queue.delete(read_queue_id(request)));
    return this.ack();
  }
  /** 重排校验完整身份排列，`sending` 项仍属于队列。 */
  public async reorder_queued_messages(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_queue_available();
    const ids = request["ids"];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
      throw agent_queue_validation_error("agent_input_queue_invalid_order");
    await chat.change_queue((queue) => queue.reorder(ids as string[]));
    return this.ack();
  }
  /** 显式暂停待发送队列，仅阻止后续 FIFO 自动续取，不打断当前轮次。 */
  public async pause_input_queue(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_queue_available();
    await chat.change_queue((queue) => queue.pause());
    return this.ack();
  }
  /** 显式继续待发送队列：运行中仅解除暂停，空闲态直接从队首启动执行并解除暂停。 */
  public async resume_input_queue(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_queue_available();
    const commandId = read_input_command_id(request);
    const execution = this.execution;
    if (
      execution !== null &&
      execution.roundId !== null &&
      execution.phase !== "preparing" &&
      execution.phase !== "settling" &&
      !execution.controller.signal.aborted
    ) {
      await chat.change_queue((queue) => queue.resume(), commandId);
      return this.ack();
    }
    if (execution !== null) throw new AppErrors.AppError("runtime.busy");
    if (!chat.queue.has_items) {
      await chat.change_queue((queue) => queue.resume(), commandId);
      return this.ack();
    }
    this.session_state.require_loaded_project_path();
    const run = this.begin_run(commandId);
    return this.accept(run, async () => {
      const next = await chat.change_queue((queue) => queue.begin_next(true));
      if (next === null) throw agent_queue_validation_error("agent_continue_unavailable");
      return this.prepare_run(chat, run, next, {
        queuedId: next.id,
        change: (state) => {
          new AgentInputQueue(state.queue).resume();
        },
      });
    });
  }
  /** 运行中占用选中的草稿并请求停止，由当前调度循环接续。 */
  public async send_queued_message(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_queue_available();
    this.session_state.require_loaded_project_path();
    const id = read_queue_id(request);
    const commandId = read_input_command_id(request);
    const run = this.run;
    if (run === null) {
      const started = this.begin_run(commandId);
      return this.accept(started, async () => {
        const item = await chat.change_queue((queue) => queue.begin_send(id));
        return this.prepare_run(chat, started, item, { queuedId: id });
      });
    }
    if (!this.can_send_now()) throw new AppErrors.AppError("runtime.busy");
    const execution = run.execution;
    const interrupt: QueuedInterrupt = {
      commandId,
      accepted: Promise.withResolvers<void>(),
      reservation: chat
        .change_queue((queue) => queue.begin_send(id))
        .then(async (item) => {
          // 事务期间轮次可能自然结束或进入不可停止的工具。
          if (this.chat !== chat || execution.controller.signal.aborted)
            throw new AppErrors.AppError("runtime.cancelled");
          if (execution.phase === "settling") return item;
          if (!chat.can_stop || this.decisions.has_pending) {
            await chat.change_queue((queue) => queue.cancel_send());
            throw new AppErrors.AppError("runtime.busy");
          }
          this.cancel_execution(chat, execution, "queue_send");
          return item;
        }),
    };
    run.interrupt = interrupt;
    try {
      await Promise.all([interrupt.reservation, interrupt.accepted.promise]);
      return this.ack();
    } finally {
      if (run.interrupt === interrupt) {
        run.interrupt = null;
        this.publish_snapshot();
      }
    }
  }
  /** 继续优先发送队首，空队列才恢复原失败轮次。 */
  public async continue_chat(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_queue_available();
    this.session_state.require_loaded_project_path();
    const round = chat.entries.findLast(
      (entry) =>
        entry.kind === "user_message" &&
        (entry.delivery === "round" || entry.delivery === "auto_continue"),
    );
    const failed_round =
      round?.kind === "user_message" && is_round_header(round) && round.status === "error"
        ? round
        : null;
    const message = read_agent_continue_message(request, this.resolve_file);
    const has_items = chat.queue.has_items;
    if (!has_items && failed_round === null)
      throw agent_queue_validation_error("agent_continue_unavailable");
    if (message !== null && !has_items)
      throw agent_queue_validation_error("agent_continue_message_without_queue");
    const run = this.begin_run(read_input_command_id(request));
    return this.accept(run, async () => {
      if (has_items) {
        const next = await chat.change_queue((queue) => queue.begin_next(true));
        if (next === null) throw agent_queue_validation_error("agent_continue_unavailable");
        return this.prepare_run(chat, run, next, {
          queuedId: next.id,
          change: (state) => {
            const queue = new AgentInputQueue(state.queue);
            if (message !== null) queue.enqueue(message);
            queue.resume();
          },
        });
      }
      // 手动继续保持隐藏且不重置计数；恢复队列与回到运行合并发布。
      return this.merge_publish(() =>
        this.resume_failed_round(chat, run, failed_round!, "manual_continue"),
      );
    });
  }

  /** 手动继续与自动重试共用失败轮次恢复，避免两套隐藏输入语义。 */
  private async resume_failed_round(
    chat: AgentChat,
    run: AgentRun,
    round: FailedAgentRound,
    delivery: "auto_resume" | "manual_continue",
    change?: (state: AgentChatData) => void,
  ): Promise<AgentWork> {
    const execution = run.execution;
    await this.update_model(chat, execution);
    execution.roundId = round.id;
    execution.phase = "running";
    this.token_speed_snapshot =
      round.averageTokensPerSecond === null
        ? null
        : {
            roundId: round.id,
            tokensPerSecond: Number(
              round.averageTokensPerSecond.toFixed(AGENT_TOKEN_SPEED_DECIMAL_PLACES),
            ),
          };
    const reset_round = (state: AgentChatData): void => {
      change?.(state);
      const previous = state.rounds[round.id]!;
      previous.status = "running";
      previous.endedAt = null;
      previous.averageTokensPerSecond = null;
      // 回到运行中即退出失败展示；再次失败会写入新的失败原因。
      previous.failure = null;
    };
    const text = this.read_continue_text();
    const accepted =
      delivery === "manual_continue"
        ? await chat.continue_round(execution, reset_round, "manual_continue")
        : await chat.submit(
            { text, attachments: [] },
            { text, images: [] },
            execution,
            "auto_resume",
            { change: reset_round },
          );
    chat.log.begin_run(round.id, "continue");
    return () => this.drive(chat, run, accepted);
  }
  /** 完整轮次分叉共用输入命令幂等与运行租约。 */
  public async fork_round(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    this.assert_available();
    if (this.execution !== null) throw new AppErrors.AppError("runtime.busy");
    const roundId = request["roundId"];
    if (typeof roundId !== "string")
      throw agent_queue_validation_error("agent_revision_unavailable");
    const run = this.begin_run(read_input_command_id(request));
    return this.accept(run, () => chat.fork_round(roundId, read_input_command_id(request)));
  }

  /** 用户输入按轮次修订，助手回复仅限最新轮次末条。预检完成后才创建分支。 */
  public async revise_round(request: JsonRecord): Promise<AgentCommandAck> {
    const chat = await this.command_chat(request["chatId"] ?? this.chat_id);
    const commandId = read_input_command_id(request);
    // 直接调用与 HTTP 入口共用命令登记、失败结算和恢复事实。
    if (commandId === undefined)
      return this.input_command("revise", {
        ...request,
        chatId: request["chatId"] ?? this.chat_id,
        commandId: randomUUID(),
      });
    this.assert_available();
    if (this.execution !== null) throw new AppErrors.AppError("runtime.busy");
    const revision = normalize_agent_revision_request(request, this.resolve_file);
    if (revision === null) throw agent_queue_validation_error("agent_revision_unavailable");
    const entries = chat.entries;
    const index = entries.findIndex((entry) => entry.id === revision.entryId);
    const target = entries[index];
    // 日志记录目标所属轮次，历史修订不能误记为最新轮次。
    const round = entries.findLast(
      (entry, position) =>
        position <= index && entry.kind === "user_message" && is_round_header(entry),
    );
    const valid =
      target?.kind === "user_message"
        ? is_round_header(target) && target.status !== "running"
        : target?.kind === "assistant_message" &&
          target.status !== "running" &&
          revision.message.text !== "" &&
          revision.message.attachments.length === 0 &&
          !entries.some(
            (entry, position) =>
              position > index &&
              (entry.kind === "assistant_message" ||
                (entry.kind === "user_message" && is_round_header(entry))),
          );
    if (!valid || target === undefined || round === undefined)
      throw agent_queue_validation_error("agent_revision_unavailable");
    this.session_state.require_loaded_project_path();
    const run = this.begin_run(read_input_command_id(request));
    const execution = run.execution;
    return this.accept(run, async () => {
      if (target.kind === "assistant_message") {
        chat.log.revise(round.id, "assistant", revision.message.text);
        await chat.revise_assistant(target, revision.message.text, read_input_command_id(request));
        return;
      }
      const resolved = await this.prepare_model(chat, execution);
      const prepared = await this.prepare_message(revision.message);
      this.assert_execution(execution);
      chat.log.revise(round.id, "user", revision.message.text);
      const conversation = await chat.fork_user_revision(
        target,
        resolved.model,
        resolved.thinkingLevel,
      );
      const accepted = await this.submit_round(chat, execution, revision.message, prepared, {
        conversation,
      });
      return () => this.drive(chat, run, accepted);
    });
  }
  /** 手动压缩返回受理回执，摘要结算由后台持有租约。 */
  public async compact_context(): Promise<AgentCommandAck> {
    const chat = await this.command_chat();
    this.assert_queue_available();
    if (this.execution !== null) throw new AppErrors.AppError("runtime.busy");
    if (!chat.context.compactable)
      throw agent_queue_validation_error("agent_context_not_compactable");
    this.session_state.require_loaded_project_path();
    const run = this.begin_run();
    const execution = run.execution;
    return this.accept(run, async () => {
      await this.update_model(chat, execution);
      this.assert_execution(execution);
      return async () => {
        try {
          execution.phase = "compacting";
          const result = await chat.compact("manual", execution);
          if (result.status === "error") throw result.error;
          if (result.status === "running") throw new Error("Compaction summary did not settle");
        } catch (error) {
          if (
            !(error instanceof AgentCompactionError) &&
            !is_agent_cancellation(error, execution.controller.signal)
          )
            chat.log.report_failure("compaction", error);
        }
      };
    });
  }
  /** 工程提交保持原子边界，其余执行公开停止请求并等待 SDK 结算。 */
  public async stop(): Promise<AgentCommandAck> {
    this.assert_not_disposed();
    const chat = this.chat;
    const execution = this.execution;
    if (chat?.can_stop === false) throw new AppErrors.AppError("runtime.busy");
    if (execution === null) {
      // 等待自动续跑时没有活动执行，停止语义是取消等待并立即清除前端倒计时。
      this.cancel_auto_resume();
      return this.ack();
    }
    if (execution.cancellation !== undefined) return this.ack();
    this.cancel_execution(chat, execution, "user");
    return this.ack();
  }
  /** 空闲重置也占用 Agent 租约，防止清理与其他运行重叠。 */
  public async reset(): Promise<AgentCommandAck> {
    this.assert_not_disposed();
    const resetLease = this.execution === null ? this.runtime_gate.begin_runtime("agent") : null;
    try {
      const project = this.session_state.snapshot();
      if (project.loaded) {
        await this.transition(async () => {
          const id = this.store === null ? null : this.chat_id;
          this.chat?.log.reset("workspace");
          await this.close_chat("reset");
          const store = this.database.open_agent_store(project.projectPath);
          try {
            await store.reset();
          } finally {
            await store.close();
          }
          if (id !== null) await this.workspace.delete_chat(id);
          await this.open_project(project.projectPath);
        });
      } else {
        await this.skills.refresh();
      }
    } finally {
      if (resetLease !== null) this.runtime_gate.finish_runtime(resetLease);
    }
    return this.ack();
  }
  /** 旧工程回写前落盘 SDK 写入并关闭入口；公开工程尚未切换，不提前广播 inactive 以免清空输入草稿。 */
  public suspend_project_chat(options: { remove_workspace?: boolean } = {}): Promise<void> {
    return this.transition(
      async () => {
        this.chat?.log.reset("project");
        await this.close_chat("project_change", options);
      },
      { publish: false },
    );
  }

  /** 回写失败时恢复同一持久化对话，不重放已结算的操作。 */
  public resume_project_chat(project_path: string): Promise<void> {
    return this.transition(() => this.open_project(project_path));
  }

  /** 先解除外部订阅，再等待当前清理与执行退出。 */
  public async dispose(options: { remove_workspace?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel_auto_resume(false);
    this.cancel_auto_continue(false);
    this.unsubscribe_project_session();
    this.unsubscribe_skills();
    if (this.chat_reset !== null) await this.chat_reset;
    await this.transition(() => this.close_chat("shutdown", options));
  }

  /** 一次运行持有全局租约，队列接续只替换轮次执行身份。 */
  private begin_run(commandId?: string): AgentRun {
    this.cancel_auto_resume(false);
    this.cancel_auto_continue(false);
    const chat = this.require_chat();
    chat.assert_usable();
    const lease = this.runtime_gate.begin_runtime("agent");
    const run: AgentRun = {
      execution: chat.begin_execution(lease, commandId),
      settlement: null,
      interrupt: null,
    };
    this.run = run;
    return run;
  }
  /** 命令在受理后返回，运行结算覆盖预检、后台执行和清理。 */
  private async accept(
    run: AgentRun,
    prepare: () => Promise<AgentWork | void>,
  ): Promise<AgentCommandAck> {
    const chat = this.require_chat();
    const execution = run.execution;
    const acceptance = prepare();
    execution.acceptance = acceptance;
    // 关闭入口从预检起就等待同一次结算，避免与预检失败同时清理会话。
    const settlement = acceptance.then(
      (work) => {
        execution.acceptance = null;
        return work === undefined ? this.finish_run(chat, run, []) : this.run_work(chat, run, work);
      },
      () => {
        execution.acceptance = null;
        return this.finish_run(chat, run, [], true);
      },
    );
    run.settlement = settlement;
    void settlement.catch(() => undefined); // 命令或后台运行负责报告对应阶段的故障。

    let work: AgentWork | void;
    try {
      work = await acceptance;
    } catch (error) {
      try {
        await settlement;
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Agent input preparation and cleanup failed", {
          cause: error,
        });
      }
      throw error;
    }
    if (work === undefined) await settlement;
    await chat.flush();
    chat.assert_usable();
    return this.ack();
  }
  /** 后台执行与取消共用收尾，清理故障由拥有者记录。 */
  private async run_work(chat: AgentChat, run: AgentRun, work: AgentWork): Promise<void> {
    const errors: unknown[] = [];
    try {
      await work();
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.finish_run(chat, run, errors);
    } catch (error) {
      const cancellation = await run.execution.cancellation?.catch((cause: unknown) => cause);
      if (cancellation !== error) {
        chat.log.report_failure("cleanup", error);
        chat.log.flush();
      }
      throw error;
    }
  }
  /** 受理和后台执行共用退出边界，清理错误附加到首个故障，副作用退出后才释放租约。 */
  private async finish_run(
    chat: AgentChat,
    run: AgentRun,
    errors: unknown[],
    pause = errors.length > 0,
  ): Promise<void> {
    const execution = run.execution;
    try {
      await run.interrupt?.reservation.catch(() => undefined); // 等待占用事务退出，避免迟到提交。
      await execution.cancellation?.catch((error) => errors.push(error));
      try {
        if (!chat.sealed) {
          if (execution.controller.signal.aborted || pause) await this.pause_queue(chat);
          else await chat.flush();
        }
      } catch (error) {
        errors.push(error);
      }
      if (chat.sealed) await chat.close().catch((error) => errors.push(error));
    } finally {
      run.interrupt?.accepted.reject(errors[0] ?? new AppErrors.AppError("runtime.cancelled"));
      this.release(run);
    }
    const failures = [...new Set(errors)];
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Agent execution and cleanup failed", {
        cause: failures[0],
      });
  }

  /** 首条输入受理后返回调度循环，由运行拥有者负责启动。 */
  private async prepare_run(
    chat: AgentChat,
    run: AgentRun,
    message: AgentMessageInput,
    options?: AgentSubmitOptions,
  ): Promise<AgentWork> {
    const accepted = await this.prepare_round(chat, run.execution, message, options);
    return () => this.drive(chat, run, accepted);
  }

  /** 显式发送与队列接续共用附件、模型准备和 SDK 受理。 */
  private async prepare_round(
    chat: AgentChat,
    execution: AgentExecution,
    message: AgentMessageInput,
    options?: AgentSubmitOptions,
  ): ReturnType<AgentChat["submit"]> {
    this.require_resources();
    await this.skills.refresh();
    const prepared = await this.prepare_message(message);
    this.assert_execution(execution);
    await this.update_model(chat, execution);
    return this.submit_round(chat, execution, message, prepared, options);
  }

  /** 显式发送、修订与 FIFO 共用轮次初始化，速度与恢复额度随新轮次重置。 */
  private async submit_round(
    chat: AgentChat,
    execution: AgentExecution,
    message: AgentMessageInput,
    prepared: PreparedAgentMessage,
    options: AgentSubmitOptions = {},
  ): ReturnType<AgentChat["submit"]> {
    execution.phase = "running";
    this.token_speed.reset();
    this.token_speed_updated_at = null;
    this.token_speed_snapshot = null;
    return chat.submit(message, prepared, execution, "round", options);
  }
  /** 结算当前轮次后才安排下一轮，连续失败只自动接续一次。 */
  private async drive(
    chat: AgentChat,
    run: AgentRun,
    initial: Awaited<ReturnType<AgentChat["submit"]>>,
  ): Promise<void> {
    let accepted = initial;
    let following_failure = false;
    for (;;) {
      const execution = run.execution;
      let status: AgentLogStatus = "success";
      let failure: unknown;
      try {
        await chat.run(accepted, execution);
        if (execution.controller.signal.aborted) status = "stopped";
      } catch (error) {
        status = is_agent_cancellation(error, execution.controller.signal) ? "stopped" : "error";
        if (status === "error") failure = error;
      }
      chat.log.finish_run(status, {
        ...(status === "stopped" && execution.stop_reason !== null
          ? { stop_reason: execution.stop_reason }
          : {}),
        ...(failure instanceof AgentCompactionError
          ? { failure: { operation: "compaction" as const, task_id: failure.task_id } }
          : failure === undefined
            ? {}
            : { error: failure }),
      });
      if (chat.sealed) {
        this.cancel_auto_resume();
        this.cancel_auto_continue();
        return;
      }
      // 失败摘要随轮次持久化，供失败入口行内展示。
      const run_failure = failure === undefined ? null : describe_run_failure(failure);
      await chat.finish_round(
        execution,
        status,
        this.token_speed.finish_round(performance.now()),
        run_failure,
      );
      this.token_speed_snapshot = null;

      const interrupt = run.interrupt;
      const selected = interrupt === null ? null : await interrupt.reservation.catch(() => null);
      await execution.cancellation;
      if (this.chat !== chat) return;

      if (status === "stopped") {
        this.cancel_auto_resume();
        this.cancel_auto_continue();
      } else if (status === "error") {
        this.cancel_auto_continue();
        if (selected !== null) {
          this.cancel_auto_resume();
        } else {
          // 可重试故障在允许自动续跑时优先重试当前轮次，暂不抢跑活动队列。
          const resumed =
            !execution.controller.signal.aborted &&
            (failure instanceof AgentModelError && failure.retryable
              ? this.schedule_auto_resume(chat, execution.roundId)
              : failure instanceof AgentCompactionError
                ? this.schedule_auto_resume(
                    chat,
                    execution.roundId,
                    AGENT_COMPACTION_RESUME_MAX_ATTEMPTS,
                  )
                : (this.cancel_auto_resume(), false));
          if (resumed) {
            await this.pause_queue(chat);
            return;
          }
          if (following_failure) {
            await this.pause_queue(chat);
            return;
          }
        }
      } else {
        this.cancel_auto_resume();
      }

      const next =
        selected ??
        (!execution.controller.signal.aborted && chat.queue.has_items && !chat.queue.is_paused
          ? await chat.change_queue((queue) => queue.begin_next())
          : null);
      if (next === null) {
        if (status === "success" && !execution.controller.signal.aborted && this.chat === chat) {
          // 轮次成功收口且没有排队输入时，判定任务是否真的做完；未做完由后端发出继续。
          const continued = await this.auto_continue_after_round(chat, run);
          if (continued !== null) {
            accepted = continued;
            following_failure = false;
            continue;
          }
        }
        return;
      }
      if (
        this.chat !== chat ||
        (execution.controller.signal.aborted && execution.stop_reason !== "queue_send")
      )
        return;

      this.cancel_auto_continue();
      const following = chat.begin_execution(
        execution.lease,
        selected === null ? undefined : interrupt?.commandId,
      );
      run.execution = following;
      this.publish_snapshot();
      const acceptance = this.prepare_round(chat, following, next, { queuedId: next.id });
      following.acceptance = acceptance;
      try {
        accepted = await acceptance;
        if (selected !== null) {
          run.interrupt = null;
          interrupt?.accepted.resolve();
        }
      } catch (error) {
        if (is_agent_cancellation(error, following.controller.signal)) return;
        if (!chat.sealed) await this.pause_queue(chat);
        if (selected !== null) interrupt?.accepted.reject(error);
        else chat.log.report_failure("input_prepare", error);
        return;
      } finally {
        following.acceptance = null;
      }
      this.publish_snapshot();
      following_failure = selected === null && status === "error";
    }
  }

  /** 一次提交归还占用并暂停队列，保证重连读取同一份清理结果。 */
  private pause_queue(chat: AgentChat): Promise<void> {
    return chat.change_queue((queue) => {
      queue.cancel_send();
      queue.pause();
    });
  }
  /**
   * 只对可重试的模型故障与上下文压缩失败安排外层自动重试，并按轮次累计次数。
   * `retry_cap` 由压缩失败传入：有效上限取用户设置与该上限的较小值，用户设置的更小上限仍然生效。
   */
  private schedule_auto_resume(
    chat: AgentChat,
    round_id: string | null,
    retry_cap?: number,
  ): boolean {
    if (round_id === null || this.disposed || chat.sealed) return false;
    const policy = read_agent_auto_resume_policy(this.settings.read_setting());
    const had_snapshot = this.auto_resume_snapshot !== null;
    this.cancel_auto_resume(false);
    const used = chat.view.count_inputs(round_id, "auto_resume");
    const attempt = used + 1;
    const max_attempts =
      retry_cap === undefined
        ? policy.maxAttempts
        : policy.maxAttempts > 0
          ? Math.min(policy.maxAttempts, retry_cap)
          : retry_cap;
    if (!policy.enabled || (max_attempts > 0 && used >= max_attempts)) {
      if (had_snapshot) this.publish_snapshot();
      return false;
    }
    const delay = auto_resume_delay_ms(attempt, policy);
    this.auto_resume_snapshot = {
      roundId: round_id,
      attempt,
      maxAttempts: max_attempts > 0 ? max_attempts : null,
      phase: "waiting",
      retryAt: Date.now() + delay,
    };
    this.auto_resume_timer = setTimeout(() => {
      void this.run_auto_resume(round_id, attempt).catch((error: unknown) => {
        chat.log.report_failure("cleanup", error);
        chat.log.flush();
      });
    }, delay);
    this.publish_snapshot();
    return true;
  }

  /** 定时器触发前重新核对会话、最新轮次和运行占用，迟到等待不得启动新执行。 */
  private async run_auto_resume(round_id: string, attempt: number): Promise<void> {
    const waiting = this.auto_resume_snapshot;
    if (
      this.auto_resume_timer === null ||
      waiting === null ||
      waiting.roundId !== round_id ||
      waiting.attempt !== attempt
    )
      return;
    this.auto_resume_timer = null;
    // 等待期间关闭开关或调低次数上限时，本次等待直接失效；快照内的压缩上限不随后续设置放宽。
    const policy = read_agent_auto_resume_policy(this.settings.read_setting());
    if (
      !policy.enabled ||
      (policy.maxAttempts > 0 && attempt > policy.maxAttempts) ||
      (waiting.maxAttempts !== null && attempt > waiting.maxAttempts)
    ) {
      this.cancel_auto_resume();
      return;
    }
    if (
      this.disposed ||
      this.chat_reset !== null ||
      this.execution !== null ||
      this.decisions.has_pending
    ) {
      this.cancel_auto_resume();
      return;
    }
    const chat = this.chat;
    if (chat === null || chat.sealed) {
      this.cancel_auto_resume();
      return;
    }
    const round = chat.entries.findLast(
      (entry) =>
        entry.kind === "user_message" &&
        (entry.delivery === "round" || entry.delivery === "auto_continue"),
    );
    if (
      round?.kind !== "user_message" ||
      !is_round_header(round) ||
      round.id !== round_id ||
      round.status !== "error" ||
      round.failure === null
    ) {
      this.cancel_auto_resume();
      return;
    }
    let run: AgentRun;
    try {
      run = this.begin_run();
    } catch (error) {
      // 另一个运行先取得租约时，等待失效即可，不把正常的占用冲突记为清理故障。
      this.publish_snapshot();
      if (AppErrors.is_app_error(error) && error.code === "runtime.busy") return;
      throw error;
    }
    try {
      // 重试一开始就进入续跑状态：快照保留并切换相位，队列恢复与轮次回到运行合并为一次发布。
      this.auto_resume_snapshot = {
        roundId: waiting.roundId,
        attempt: waiting.attempt,
        maxAttempts: waiting.maxAttempts,
        phase: "continuing",
        retryAt: null,
      };
      await this.accept(run, () =>
        this.merge_publish(() =>
          this.resume_failed_round(chat, run, round, "auto_resume", (state) => {
            new AgentInputQueue(state.queue).resume();
          }),
        ),
      );
    } catch (error) {
      // 受理失败时快照由 begin_run 清除，只保留本次结算后的轮次状态。
      this.cancel_auto_resume();
      throw error;
    }
  }

  /** 取消等待只清计时器与公开快照；尝试计数由新轮次或用户主动继续重置。 */
  private cancel_auto_resume(publish = true): void {
    if (this.auto_resume_timer !== null) {
      clearTimeout(this.auto_resume_timer);
      this.auto_resume_timer = null;
    }
    if (this.auto_resume_snapshot === null) return;
    this.auto_resume_snapshot = null;
    if (publish) this.publish_snapshot();
  }

  /**
   * 轮次成功收口且队列已空时判定任务是否真的做完。
   * 判定为未完成时新建可见的自动继续轮次；判定不可用时按已完成处理。
   */
  private async auto_continue_after_round(
    chat: AgentChat,
    run: AgentRun,
  ): Promise<Awaited<ReturnType<AgentChat["submit"]>> | null> {
    const execution = run.execution;
    const round_id = execution.roundId;
    if (round_id === null || this.disposed || chat.sealed) return null;
    if (execution.controller.signal.aborted) return null;
    const policy = read_agent_auto_continue_policy(this.settings.read_setting());
    const root_id = chat.view.find_round_root(round_id) ?? round_id;
    const used = chat.view.count_chain_inputs(root_id, "auto_continue");
    if (!policy.enabled || is_agent_auto_continue_exhausted(policy, used)) {
      // 不再判定时清掉上一轮留下的“正在继续”状态。
      this.cancel_auto_continue();
      return null;
    }
    // 判定指令缺失时该功能不可用，按已完成收口。
    const judge_prompt = this.require_resources().completionJudgePrompt;
    if (judge_prompt === null) {
      this.cancel_auto_continue();
      return null;
    }
    const attempt = used + 1;
    // 用户在当前轮次明确拒绝审批、取消提问或手动停止批量翻译时直接收口，不额外发起判定请求。
    const user_abort = detect_agent_completion_user_abort(chat.entries, round_id);
    if (user_abort !== null) {
      this.log_auto_continue_judge(round_id, attempt, user_abort, { shortCircuited: true });
      this.cancel_auto_continue();
      return null;
    }
    const input = build_agent_completion_judge_input({
      entries: chat.entries,
      rootId: root_id,
      roundId: round_id,
      attempt,
      maxContinues: policy.maxContinues,
    });
    if (
      input.task === "" &&
      input.attachments.length === 0 &&
      input.steerInputs.length === 0 &&
      input.answer === ""
    ) {
      this.cancel_auto_continue();
      return null;
    }
    this.auto_continue_snapshot = { roundId: round_id, attempt, phase: "judging" };
    this.publish_snapshot();
    const verdict = await this.run_completion_judge(
      execution,
      round_id,
      attempt,
      judge_prompt,
      input,
    );
    if (verdict.completed || execution.controller.signal.aborted || this.chat !== chat) {
      this.cancel_auto_continue();
      return null;
    }
    // 判定为未完成：公开时间线保持简洁的“继续”，模型输入附带判定依据避免丢失断点或重复汇报。
    const following = chat.begin_execution(execution.lease);
    following.phase = "running";
    run.execution = following;
    this.token_speed.reset();
    this.token_speed_updated_at = null;
    this.token_speed_snapshot = null;
    try {
      const visible_text = this.read_continue_text();
      const model_text = format_auto_continue_model_text(visible_text, verdict.reason);
      const accepted = await chat.submit(
        { text: visible_text, attachments: [] },
        { text: model_text, images: [] },
        following,
        "auto_continue",
      );
      this.auto_continue_snapshot = {
        roundId: following.roundId!,
        attempt,
        phase: "continuing",
      };
      this.publish_snapshot();
      return accepted;
    } catch (error) {
      // 提交失败不消耗次数，当前轮次保持成功。
      this.cancel_auto_continue();
      if (!is_agent_cancellation(error, following.controller.signal))
        chat.log.report_failure("cleanup", error);
      return null;
    }
  }

  /** 判定线程独立于公开时间线：独立模型集合、内存存储与只读工具集。 */
  private async run_completion_judge(
    execution: AgentExecution,
    round_id: string,
    attempt: number,
    judge_prompt: string,
    input: AgentCompletionJudgeInput,
  ): Promise<AgentCompletionVerdict> {
    const judge_chat_id = `${this.chat_id}:judge:${round_id}:${attempt}`;
    const judge_boundary = Symbol();
    try {
      const models = createModels();
      const resolved = register_agent_model(
        models,
        this.settings.read_setting(),
        { user_agent: this.user_agent },
        this.catalog,
        this.auth,
        this.acp === undefined
          ? undefined
          : {
              service: this.acp,
              chat_id: judge_chat_id,
              read_history_boundary: () => judge_boundary,
            },
      );
      const verdict = await judge_agent_task_completion({
        models,
        model: resolved.model,
        thinkingLevel: resolved.thinkingLevel,
        lease: execution.lease,
        tools: this.create_judge_tools(),
        systemPrompt: judge_prompt,
        skillsPrompt: format_agent_skills_for_system_prompt(this.skills.get_current()),
        log: new AgentRuntimeLog(this.log_manager, `${this.chat_id}:judge`),
        cwd: this.paths.get_app_root(),
        input,
        signal: execution.controller.signal,
      });
      this.log_auto_continue_judge(round_id, attempt, verdict, { shortCircuited: false });
      return verdict;
    } catch (error) {
      // 判定失败退化为已完成，判定不得让轮次停不下来。
      const fallback: AgentCompletionVerdict = {
        completed: true,
        reason: "判定线程失败，按已完成处理。",
        parsed: false,
      };
      this.log_auto_continue_judge(round_id, attempt, fallback, {
        shortCircuited: false,
        error,
      });
      return fallback;
    } finally {
      // 判定使用独立工具会话；结束后立即释放本机 ACP 进程，不占用主对话暖槽。
      await this.acp?.streams.close_session(judge_chat_id);
    }
  }

  /** 记录每次自动继续判定的结论、依据与是否回退，便于复盘误判与漏判。 */
  private log_auto_continue_judge(
    round_id: string,
    attempt: number,
    verdict: AgentCompletionVerdict,
    options: { shortCircuited: boolean; error?: unknown },
  ): void {
    this.log_manager.append({
      level: verdict.parsed ? "info" : "warning",
      source: "agent",
      content: {
        kind: "agent",
        event: "auto_continue_judge",
        chat_id: this.chat_id,
        round_id,
        attempt,
        short_circuited: options.shortCircuited,
        completed: verdict.completed,
        parsed: verdict.parsed,
        reason: verdict.reason,
      },
      ...(options.error === undefined ? {} : { error: options.error }),
    });
  }

  /** 判定线程只读工程事实：不提供提交、提问与批量翻译工具。 */
  private create_judge_tools() {
    return [
      create_agent_workspace_run_tool({
        run: (script, signal) => this.workspace.run(script, signal),
        refresh_skills: () => this.skills.refresh(),
      }),
      create_agent_read_skill_tool(() => this.skills.get_current(), this.paths),
    ];
  }

  /** 取消判定只清公开快照；判定线程随主执行中止。 */
  private cancel_auto_continue(publish = true): void {
    if (this.auto_continue_snapshot === null) return;
    this.auto_continue_snapshot = null;
    if (publish) this.publish_snapshot();
  }

  /** 已存在的会话在配置前检查认证，失败保留原有历史。 */
  private async update_model(chat: AgentChat, execution: AgentExecution): Promise<void> {
    const resolved = await this.prepare_model(chat, execution);
    await chat.configure(resolved.model, resolved.thinkingLevel);
  }

  /** 预检只固定请求配置，调用者选择写入当前分支或候选分支。 */
  private async prepare_model(
    chat: AgentChat,
    execution: AgentExecution,
  ): Promise<ReturnType<typeof register_agent_model>> {
    const resolved = register_agent_model(
      chat.models,
      this.settings.read_setting(),
      { user_agent: this.user_agent },
      this.catalog,
      this.auth,
      this.acp === undefined
        ? undefined
        : {
            service: this.acp,
            chat_id: this.chat_id,
            read_history_boundary: chat.read_history_boundary,
          },
    );
    if (chat.state.seeded) {
      const available = await chat.models.getAvailable(resolved.model.provider);
      this.assert_execution(execution);
      if (!available.some((model) => model.id === resolved.model.id))
        throw new AppErrors.AppError("model.auth_required");
    }
    this.assert_execution(execution);
    this.model_config = resolved.model_config;
    return resolved;
  }
  /** 会话创建时绑定宿主能力，动态提示在真实请求准备完成后读取。 */
  private async create_chat(store: AgentChatStorage): Promise<AgentChat> {
    const resources = this.require_resources();
    const models = createModels();
    const log = new AgentRuntimeLog(this.log_manager, this.chat_id);
    const chat = await AgentChat.open({
      chatId: this.chat_id,
      storage: await store.open_storage(),
      readBatch: (callback) => store.read_batch(callback),
      cwd: this.paths.get_app_root(),
      models,
      seed: resources.chatSeed,
      tools: this.create_tools(),
      continueText: () => this.read_continue_text(),
      systemPrompt: () => {
        const override = this.settings.read_setting().agent_personality;
        return insert_agent_personality(
          resources.baseSystemPrompt,
          typeof override === "string" ? override : resources.defaultPersonality,
        );
      },
      skillsPrompt: () => format_agent_skills_for_system_prompt(this.skills.get_current()),
      log,
      onChange: () => this.publish_snapshot(),
      onModelEvent: (event) => this.observe_model(event),
      onClosing: (closing) => {
        if (this.chat === closing) this.decisions.reset();
      },
    });
    return chat;
  }
  /** 产品工具复用后端服务与当前租约，统一经过错误和参数边界。 */
  private create_tools() {
    return [
      create_agent_batch_item_translation_tool(async (request, thinking_downgrade, signal) => {
        const execution = this.require_execution();
        // 用户停止后本轮不再启动翻译，明确拒绝以免把上次运行的事实当作本次结果。
        if (execution.translationStopped)
          throw new AgentToolError({ code: "batch_translation.stopped", stop_source: "user" });
        this.session_state.require_loaded_project_path();
        signal.throwIfAborted();
        this.runtime_gate.assert_current_runtime(execution.lease, "agent");
        const model = resolve_agent_batch_translation_model(
          this.settings.read_setting(),
          this.model_config!,
          this.catalog.read(),
          thinking_downgrade,
          this.acp,
        );
        try {
          const result = await this.batch_translation.run_under_agent(
            execution.lease,
            signal,
            model,
            request,
          );
          if (this.execution === execution && result.stop_source === "user")
            execution.translationStopped = true;
          return result;
        } catch (error) {
          if (
            error instanceof BatchTranslationCompletionError &&
            this.execution === execution &&
            error.result.stop_source === "user"
          )
            execution.translationStopped = true;
          throw error;
        }
      }),
      create_agent_ask_user_tool({
        wait_for_answer: (id, question, signal) =>
          this.decisions.wait_for_question(id, question, signal),
      }),
      create_agent_workspace_run_tool({
        run: (script, signal) => {
          const execution = this.require_execution();
          return this.workspace.run(script, signal, async (text) => {
            signal.throwIfAborted();
            this.assert_execution(execution);
            await this.require_chat().change((state) => {
              signal.throwIfAborted();
              this.assert_execution(execution);
              state.doing = text;
            });
          });
        },
        refresh_skills: () => this.skills.refresh(),
      }),
      create_agent_workspace_apply_tool({
        workspace: this.workspace,
        approval: this.workspace_approval_port(),
      }),
      create_agent_read_skill_tool(() => this.skills.get_current(), this.paths),
      ...(this.web_search === undefined ? [] : [create_agent_web_search_tool(this.web_search)]),
      ...(this.term_lookup === undefined ||
      this.settings.read_setting().agent_term_lookup_enabled !== true
        ? []
        : [
            create_agent_lookup_term_tool(async (request, signal) => {
              // 设置可在会话存活期间关闭；执行前复核，拒绝路径绝不触达查询服务或网络。
              if (this.settings.read_setting().agent_term_lookup_enabled !== true)
                throw new AgentToolError({ code: "term_lookup.disabled" });
              const configured = this.read_languages?.();
              const languages =
                configured === undefined
                  ? { source: "JA", target: "ZH", isDefault: true }
                  : {
                      source: configured.source_language,
                      target: configured.target_language,
                      isDefault: false,
                    };
              return this.term_lookup!({ ...request, languages }, signal);
            }),
          ]),
      ...(this.novel_chapters === undefined
        ? []
        : [
            create_agent_novel_chapters_tool((request, signal) => {
              this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              return this.novel_chapters!(request, signal);
            }),
          ]),
      ...(this.novel_metadata_read === undefined
        ? []
        : [
            create_agent_novel_metadata_read_tool((request, signal) => {
              // 完整元数据读取只访问站点：只需要当前执行与已加载工程，不需要写租约。
              this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              return this.novel_metadata_read!(request, signal);
            }),
          ]),
      ...(this.novel_chapter_titles_update === undefined
        ? []
        : [
            create_agent_novel_chapter_titles_update_tool((request, signal) => {
              const execution = this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              // 站点写入复用当前 Agent 回合的写串行。
              this.runtime_gate.assert_current_runtime(execution.lease, "agent");
              return this.novel_chapter_titles_update!(request, signal);
            }),
          ]),
      ...(this.novel_toc_order_update === undefined
        ? []
        : [
            create_agent_novel_toc_order_update_tool((request, signal) => {
              const execution = this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              // 全量 PUT 会暂停站点自动更新，必须仍持有当前 Agent 回合的写租约。
              this.runtime_gate.assert_current_runtime(execution.lease, "agent");
              return this.novel_toc_order_update!(request, signal);
            }),
          ]),
      ...(this.novel_volumes_update === undefined
        ? []
        : [
            create_agent_novel_volumes_update_tool((request, signal) => {
              const execution = this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              // 文库全量 PUT 复用当前 Agent 回合的写串行。
              this.runtime_gate.assert_current_runtime(execution.lease, "agent");
              return this.novel_volumes_update!(request, signal);
            }),
          ]),
      ...(this.novel_chapter_import === undefined
        ? []
        : [
            create_agent_novel_chapter_import_tool((request, signal) => {
              const execution = this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              // 站点读取无需租约；导入使用 Agent 写串行，必须仍然持有当前执行。
              this.runtime_gate.assert_current_runtime(execution.lease, "agent");
              return this.novel_chapter_import!(request, signal);
            }),
          ]),
      ...(this.novel_chapter_read === undefined
        ? []
        : [
            create_agent_novel_chapter_read_tool((request, signal) => {
              // 纯读取不写工程：只需要当前执行与已加载工程，不需要写租约或审批。
              this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              return this.novel_chapter_read!(request, signal);
            }),
          ]),
      ...(this.novel_chapter_sync === undefined
        ? []
        : [
            create_agent_novel_chapter_sync_tool((request, signal) => {
              // 站点抓取不写工程，但消耗站点资源：与纯读取一致只要求当前执行与已加载工程。
              this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              return this.novel_chapter_sync!(request, signal);
            }),
          ]),
      ...(this.novel_source_rebind === undefined
        ? []
        : [
            create_agent_novel_source_rebind_tool((request, signal) => {
              const execution = this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              // 换源写本地绑定，必须复用当前 Agent 回合的写串行。
              this.runtime_gate.assert_current_runtime(execution.lease, "agent");
              return this.novel_source_rebind!(request, signal);
            }),
          ]),
      ...(this.novel_chapter_upload === undefined
        ? []
        : [
            create_agent_novel_chapter_upload_tool((request, signal) => {
              const execution = this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              // 站点写入与整本同步相同：先确认当前 Agent 仍持有运行租约。
              this.runtime_gate.assert_current_runtime(execution.lease, "agent");
              return this.novel_chapter_upload!(request, signal);
            }),
          ]),
      ...(this.novel_chapter_line_upload === undefined
        ? []
        : [
            create_agent_novel_chapter_line_upload_tool((request, signal) => {
              const execution = this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              this.runtime_gate.assert_current_runtime(execution.lease, "agent");
              return this.novel_chapter_line_upload!(request, signal);
            }),
          ]),
      ...(this.novel_sync_preview === undefined
        ? []
        : [
            create_agent_novel_sync_preview_tool((signal) => {
              // 预览只下载远端并写内存暂存，不需要写租约。
              this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              return this.novel_sync_preview!(signal);
            }),
          ]),
      ...(this.novel_sync_apply === undefined
        ? []
        : [
            create_agent_novel_sync_apply_tool((request, signal) => {
              const execution = this.require_execution();
              this.session_state.require_loaded_project_path();
              signal.throwIfAborted();
              // 提交会替换资产并重建条目，必须仍然持有当前 Agent 执行租约。
              this.runtime_gate.assert_current_runtime(execution.lease, "agent");
              return this.novel_sync_apply!(request, signal);
            }),
          ]),
    ];
  }
  /** 每个可见增量参与速度统计，公开速度按时间窗口合并。 */
  private observe_model(event: AssistantMessageEvent): void {
    const execution = this.execution;
    if (execution === null || execution.controller.signal.aborted || execution.roundId === null)
      return;
    if (
      event.type === "text_delta" ||
      event.type === "thinking_delta" ||
      event.type === "toolcall_delta"
    ) {
      const content = event.partial.content[event.contentIndex];
      if (event.delta !== "" && !(content?.type === "thinking" && content.redacted))
        this.token_speed.record(event.delta, event.contentIndex, performance.now());
      const now = performance.now();
      if (
        this.token_speed_updated_at === null ||
        now - this.token_speed_updated_at >= AGENT_TOKEN_SPEED_PUBLISH_INTERVAL_MS
      ) {
        this.token_speed_updated_at = now;
        const speed = this.token_speed.measure(now);
        if (speed !== null)
          this.token_speed_snapshot = {
            roundId: execution.roundId,
            tokensPerSecond: Number(speed.toFixed(AGENT_TOKEN_SPEED_DECIMAL_PLACES)),
          };
        this.publish_snapshot();
      }
    } else if (event.type === "done" || event.type === "error") {
      const message = event.type === "done" ? event.message : event.error;
      this.token_speed.finish_response(performance.now(), message.usage.output);
      this.token_speed_updated_at = null;
    }
  }
  /** 失败轮次恢复期间合并发布：队列恢复与轮次回到运行只对外呈现最终状态。 */
  private async merge_publish<T>(operation: () => Promise<T>): Promise<T> {
    this.deferred_publish_depth++;
    try {
      return await operation();
    } finally {
      this.deferred_publish_depth--;
      if (this.deferred_publish_depth === 0) this.publish_snapshot();
    }
  }

  /** 投影直接提供条目变化。这里只比较会话控制字段。 */
  private publish_snapshot(force = false): void {
    if (this.deferred_publish_depth > 0 && !force) return;
    if (this.disposed || (this.chat_reset !== null && !force)) return;
    const fields = this.read_fields();
    const previous = this.publishedFields;
    const timeline = this.chat?.view.take_change();
    if (force || previous === null || previous.chatId !== fields.chatId || timeline?.replace) {
      this.revision++;
      const window = this.read_timeline_window();
      this.publish(AGENT_CHAT_EVENT_TOPIC, {
        type: "snapshot_seed",
        revision: this.revision,
        snapshot: {
          ...fields,
          revision: this.revision,
          entries: flatten_timeline_window(window),
          timeline: {
            hasEarlier: window.hasEarlier,
            nextCursor: window.nextCursor,
            rounds: window.rounds,
          },
        },
      });
    } else {
      const changes: AgentChatChange[] = [];
      if (!isDeepStrictEqual(fields.tokenSpeed, previous.tokenSpeed))
        changes.push({ type: "token_speed", tokenSpeed: fields.tokenSpeed });
      if (!isDeepStrictEqual(fields.autoResume, previous.autoResume))
        changes.push({ type: "auto_resume", autoResume: fields.autoResume });
      if (!isDeepStrictEqual(fields.autoContinue, previous.autoContinue))
        changes.push({ type: "auto_continue", autoContinue: fields.autoContinue });
      for (const entry of timeline?.entries ?? [])
        changes.push({ type: "entry_upsert", entry: to_public_entry(entry) });
      if (fields.state !== previous.state)
        changes.push({ type: "chat_status", state: fields.state });
      if (!isDeepStrictEqual(fields.pendingDecision, previous.pendingDecision))
        changes.push({ type: "pending_decision", pendingDecision: fields.pendingDecision });
      if (!isDeepStrictEqual(fields.inputQueue, previous.inputQueue))
        changes.push({ type: "input_queue", inputQueue: fields.inputQueue });
      if (fields.doing !== previous.doing) changes.push({ type: "doing", doing: fields.doing });
      if (!isDeepStrictEqual(fields.context, previous.context))
        changes.push({ type: "context", context: fields.context });
      if (!isDeepStrictEqual(fields.usage, previous.usage))
        changes.push({ type: "usage", usage: fields.usage });
      if (!isDeepStrictEqual(fields.skills, previous.skills))
        changes.push({ type: "skills_changed", skills: fields.skills });
      if (changes.length > 0) {
        this.revision++;
        this.publish(AGENT_CHAT_EVENT_TOPIC, {
          type: "chat_update",
          revision: this.revision,
          changes,
        });
      }
    }
    this.publishedFields = fields;
  }
  /** 回执指向已发布的最新修订，前端以事件更新会话事实。 */
  private ack(): AgentCommandAck {
    this.publish_snapshot();
    return { revision: this.revision };
  }
  /** 只有可停止的产品轮次接受插队，空闲时发送仍受全局租约约束。 */
  private can_send_now(): boolean {
    const chat = this.chat;
    if (chat === null || chat.sealed || this.decisions.has_pending) return false;
    const run = this.run;
    if (run === null) return this.runtime_gate.get_snapshot().owner === null;
    const execution = run.execution;
    return (
      chat.can_stop &&
      run.interrupt === null &&
      execution.roundId !== null &&
      execution.acceptance === null &&
      !execution.controller.signal.aborted &&
      execution.phase !== "preparing" &&
      execution.phase !== "settling"
    );
  }
  /** 只有当前调度循环可以释放租约，迟到的清理不能影响下一次运行。 */
  private release(run: AgentRun): void {
    if (this.run !== run) return;
    this.run = null;
    if (this.chat?.execution === run.execution) this.chat.execution = null;
    this.runtime_gate.finish_runtime(run.execution.lease);
    this.publish_snapshot();
  }
  /** 命令和工程生命周期共用关闭屏障。所有权切换只在旧使用者收尾后发生。 */
  private transition(
    operation: () => Promise<void>,
    options: { publish?: boolean } = {},
  ): Promise<void> {
    this.cancel_auto_resume(false);
    this.cancel_auto_continue(false);
    if (this.chat_reset !== null)
      return this.chat_reset.then(
        () => this.transition(operation, options),
        () => this.transition(operation, options),
      ); // 前一次失败由原调用方接收，后续生命周期仍须执行。
    const pending = operation();
    this.chat_reset = pending;
    return pending.finally(() => {
      if (this.chat_reset === pending) this.chat_reset = null;
      if (options.publish !== false) this.publish_snapshot(true);
    });
  }

  /** 查询与提交共用恢复屏障，等待期间仍绑定原请求的工程和产品会话。 */
  private async command_chat(chatId: unknown = this.chat_id): Promise<AgentChat> {
    this.assert_not_disposed();
    this.require_resources();
    const project = this.session_state.snapshot();
    const current = (): AgentChat => {
      this.assert_not_disposed();
      const active = this.session_state.snapshot();
      if (
        !project.loaded ||
        !active.loaded ||
        active.projectPath !== project.projectPath ||
        chatId !== this.chat_id
      )
        throw agent_queue_validation_error("agent_input_command_invalid");
      return this.require_chat();
    };
    while (this.chat_reset !== null) await this.chat_reset;
    let chat = current();
    if (chat.sealed) {
      await this.transition(async () => {
        const previous = current();
        if (!previous.sealed) return; // 并发命令排入屏障后可能已由前一个命令完成恢复。
        await this.run?.settlement?.catch(() => undefined); // 后台结算已记录诊断。
        current();
        await previous.close();
        current();
        if (this.store === null) throw new AppErrors.AppError("runtime.internal_invariant");
        this.chat = await this.create_chat(this.store);
      });
      while (this.chat_reset !== null) await this.chat_reset;
      chat = current();
    }
    chat.assert_usable();
    return chat;
  }

  /** 串行关闭旧工程执行，再恢复目标工程的持久化对话。 */
  private activate_project(project: string | null): Promise<void> {
    return this.transition(async () => {
      this.chat?.log.reset("project");
      await this.close_chat("project_change");
      if (project !== null) await this.open_project(project);
    });
  }

  /** 产品身份与上传先于模型请求可用，首次打开空工程也不需要模型配置。 */
  private async open_project(project: string): Promise<void> {
    this.require_resources();
    const store = this.database.open_agent_store(project);
    this.store = store;
    try {
      const record =
        (await store.read()) ?? (await store.create(await this.workspace.create_chat()));
      this.chat_id = record.id;
      await this.workspace.activate_chat(record.id, record.data.uploads, (file) =>
        store.save_upload(record.id, file),
      );
      this.chat = await this.create_chat(store);
    } catch (error) {
      await this.close_chat("project_change");
      throw error;
    }
  }

  /** 关闭保存事实并释放资源。目录删除只由显式重置、丢弃未转正临时工程和数量清理负责。 */
  private async close_chat(
    reason: AgentStopReason,
    options: { remove_workspace?: boolean } = {},
  ): Promise<void> {
    this.cancel_auto_resume(false);
    this.cancel_auto_continue(false);
    const chat = this.chat;
    const run = this.run;
    const execution = run?.execution;
    const store = this.store;
    const closing_chat_id = this.chat_id;
    const removed_chat_id =
      options.remove_workspace === true && store !== null && closing_chat_id !== "inactive"
        ? closing_chat_id
        : null;
    if (execution !== undefined) this.cancel_execution(chat, execution, reason);
    this.chat = null;
    this.images.clear();
    this.workspace.cancel_uploads();
    this.workspace.invalidate_links();
    this.decisions.reset();
    this.token_speed.reset();
    this.token_speed_snapshot = null;
    try {
      try {
        await run?.settlement;
      } finally {
        try {
          await chat?.close();
        } finally {
          try {
            if (closing_chat_id !== "inactive") {
              await this.acp?.streams.close_session(closing_chat_id);
            }
          } finally {
            await this.workspace.close();
          }
        }
      }
    } finally {
      this.store = null;
      this.chat_id = "inactive";
      await store?.close();
      if (removed_chat_id !== null) {
        try {
          await this.workspace.delete_chat(removed_chat_id);
        } catch (error) {
          this.log_manager.append({
            level: "warning",
            source: "agent",
            content: `清理未转正临时工程的 Agent 工作区失败 (${removed_chat_id}): ${String(error)}`,
          });
        }
      }
    }
  }

  /** 异步准备结束后复核执行身份与取消状态，阻断迟到写入。 */
  private assert_execution(execution: AgentExecution): void {
    if (this.execution !== execution || execution.controller.signal.aborted)
      throw new AppErrors.AppError("request.validation_failed", {
        diagnostic_context: { reason: "agent_message_invalidated" },
      });
    this.assert_not_disposed();
  }
  /** 工具只能使用当前有效执行持有的租约。 */
  private require_execution(): AgentExecution {
    const execution = this.execution;
    if (execution === null) throw new AppErrors.AppError("runtime.internal_invariant");
    this.assert_execution(execution);
    return execution;
  }
  /** 需要历史的命令在空白会话中按请求错误拒绝。 */
  private require_chat(): AgentChat {
    if (this.chat === null) throw new AppErrors.AppError("request.validation_failed");
    return this.chat;
  }
  /** 启动资源属于组合根前置条件，缺失表示内部生命周期错误。 */
  private require_resources(): LoadedAgentResources {
    if (this.resources === null) throw new AppErrors.AppError("runtime.internal_invariant");
    return this.resources;
  }
  /** 统一解析用户消息与附件引用，非法输入在入队前拒绝。 */
  private read_message(value: unknown): AgentMessageInput {
    const message = normalize_agent_message_input(value, this.resolve_file);
    if (message === null) throw new AppErrors.AppError("request.validation_failed");
    return message;
  }
  /** 关闭后的命令统一返回生命周期错误。 */
  private assert_not_disposed(): void {
    if (this.disposed) throw new AppErrors.AppError("runtime.disposed");
  }
  /** 会话清理期间阻止命令进入即将失效的状态。 */
  private assert_available(): void {
    this.assert_not_disposed();
    if (this.chat_reset !== null) throw new AppErrors.AppError("runtime.busy");
  }
  /** 等待用户决定时暂停队列命令，保留当前审批上下文。 */
  private assert_queue_available(): void {
    this.assert_available();
    if (this.decisions.has_pending) throw new AppErrors.AppError("runtime.busy");
  }
  /** 所有停止入口固定首次来源，并等待同一次 SDK 取消。 */
  private cancel_execution(
    chat: AgentChat | null,
    execution: AgentExecution,
    reason: AgentStopReason,
  ): void {
    if (execution.stop_reason !== null) return;
    execution.stop_reason = reason;
    chat?.log.request_stop(reason);
    this.token_speed.finish_round(performance.now());
    this.token_speed_snapshot = null;
    execution.controller.abort();
    this.decisions.reset();
    if (chat !== null) {
      execution.cancellation = chat.stop();
      void execution.cancellation.catch((error) => {
        chat.log.report_failure("cleanup", error);
        chat.log.flush();
      });
    }
    this.publish_snapshot();
  }
  /** 隐藏继续消息采用当前应用语言。 */
  private read_continue_text(): string {
    return format_i18n_message(
      resolve_app_locale(this.settings.read_setting()["app_language"]),
      "agent_runtime.message.continue",
    );
  }
  /** 每批读取审批偏好，拒绝决定作为安全工具错误交回模型。 */
  private workspace_approval_port(): AgentWorkspaceApprovalPort {
    return {
      read_mode: () =>
        normalize_agent_approval_mode(this.settings.read_setting()["agent_approval_mode"]),
      wait_for_decision: async (id, summary, signal) => {
        if ((await this.decisions.wait_for_write_approval(id, summary, signal)) === "reject")
          throw new AgentToolError({ code: "approval_denied", action: "await_user" });
      },
    };
  }
}

/** 队列命令只接受非空稳定身份。 */
function read_queue_id(request: JsonRecord): string {
  const id = request["id"];
  if (typeof id !== "string" || id === "") {
    throw agent_queue_validation_error("agent_input_queue_invalid_id");
  }
  return id;
}

/** 修改请求在服务边界拆出身份与待归一化消息。 */
function read_queue_message_request(
  request: JsonRecord,
  resolve_file: (id: string) => AgentFileAttachment,
): {
  id: string;
  message: AgentMessageInput;
} {
  const message = normalize_agent_message_input(request["message"], resolve_file);
  if (message === null) throw agent_queue_validation_error("agent_input_queue_invalid_message");
  return { id: read_queue_id(request), message };
}

/** 空 continue 不制造消息。携带 message 时仍复用完整用户消息边界。 */
function read_agent_continue_message(
  request: JsonRecord,
  resolve_file: (id: string) => AgentFileAttachment,
): AgentMessageInput | null {
  if (!Object.hasOwn(request, "message")) return null;
  const message = normalize_agent_message_input(request["message"], resolve_file);
  if (message === null) throw agent_queue_validation_error("agent_continue_invalid_message");
  return message;
}

/** 快照按轮次展开：轮次头在前，随后是该轮次已加载内容；未归属条目保持原顺序。 */
function flatten_timeline_window(window: AgentTimelineWindow): AgentEntry[] {
  const by_round = new Map<string, AgentEntry[]>();
  for (const entry of window.entries) {
    const list = by_round.get(entry.roundId);
    if (list === undefined) by_round.set(entry.roundId, [entry]);
    else list.push(entry);
  }
  const result: AgentEntry[] = [];
  const header_ids = new Set<string>();
  for (const header of window.headers) {
    header_ids.add(header.id);
    result.push(header);
    result.push(...(by_round.get(header.id) ?? []));
  }
  for (const entry of window.entries) {
    if (!header_ids.has(entry.roundId)) result.push(entry);
  }
  return result;
}

/** 队列校验错误复用公开 validation code，并把细分原因留给诊断。 */
function agent_queue_validation_error(reason: string): AppErrors.AppError {
  return new AppErrors.AppError("request.validation_failed", { diagnostic_context: { reason } });
}

/** 游标失效是前端可恢复的分页状态，因此公开细分原因。 */
function agent_timeline_cursor_error(): AppErrors.AppError {
  return new AppErrors.AppError("request.validation_failed", {
    public_details: { reason: "agent_timeline_cursor_expired" },
    diagnostic_context: { reason: "agent_timeline_cursor_expired" },
  });
}

/** 仅公开输入入口加入命令身份，内部 FIFO 和恢复输入直接使用 SDK 尝试身份。 */
function read_input_command_id(request: JsonRecord): string | undefined {
  return typeof request["commandId"] === "string" ? request["commandId"] : undefined;
}
