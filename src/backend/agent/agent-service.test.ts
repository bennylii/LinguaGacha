import { AgentDatabaseAccess } from "../database/agent-database-access";
import { DatabaseSync } from "node:sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { AgentChatStorage } from "../database/agent-chat-storage";
import { randomUUID } from "node:crypto";
import type { AgentApprovalMode } from "../../domain/setting";
import { AgentTokenSpeed } from "./agent-token-speed";
import { AgentChat } from "./agent-chat";
import type { AgentLogContent } from "./agent-runtime-log";
import { once } from "node:events";
import { AgentToolError } from "./tool-definition";
import { AppError } from "../../shared/error";
import type { LogAppendPayload } from "../../shared/log";
import { uploaded_file } from "../../test/agent-upload-fixture";
import { workspace_execution } from "../../test/agent-workspace-fixture";
import { Model as AppModel } from "../../domain/model";
import { normalize_batch_translation_progress } from "../../domain/batch-translation";
import { resolve_model_for_usage } from "../model/model-config-resolver";
import { BatchTranslationCompletionError } from "../batch-translation/batch-translation-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type TranscriptContext,
  type FauxResponseStep,
  type Model,
  type ProviderStreams,
  type StreamOptions,
  type TextContent,
  type ImageContent,
} from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { AppLanguage } from "../../domain/app-language";
import type { JsonRecord } from "../../domain/json";
import type { AgentChatChange, AgentChatEvent, AgentEntry } from "../../shared/agent";
import type { AgentWebSearchPort } from "./tools/web-search";
import type { AgentTermLookupPort } from "./tools/lookup-term";
import type { AgentNovelChaptersPort } from "./tools/novel-chapters";
import type { AgentNovelMetadataReadPort } from "./tools/novel-metadata-read";
import type { AgentNovelChapterTitlesUpdatePort } from "./tools/novel-chapter-titles-update";
import type { AgentNovelTocOrderUpdatePort } from "./tools/novel-toc-order-update";
import type { AgentNovelVolumesUpdatePort } from "./tools/novel-volumes-update";
import type { AgentNovelChapterImportPort } from "./tools/novel-chapter-import";
import type { AgentNovelChapterReadPort } from "./tools/novel-chapter-read";
import type { AgentNovelChapterSyncPort } from "./tools/novel-chapter-sync";
import type { AgentNovelSourceRebindPort } from "./tools/novel-source-rebind";
import type { AgentNovelChapterUploadPort } from "./tools/novel-chapter-upload";
import type { AgentNovelChapterLineUploadPort } from "./tools/novel-chapter-line-upload";
import type { AgentNovelSyncPreviewPort } from "./tools/novel-sync-preview";
import type { AgentNovelSyncApplyPort } from "./tools/novel-sync-apply";
import * as workspace_tools from "./tools/workspace-run";
import { ProjectSessionState } from "../project/project-session-state";
import { RuntimeOperationGate } from "../runtime-operation-gate";
import { read_builtin_pi_models, type PiModelCatalogReader } from "../llm/pi-model-catalog";

/** 集中保存模型定义与公开快照的共同 skill 身份，避免协议断言复制语言矩阵。 */
const skill_test_fixture = vi.hoisted(() => {
  const app_root = "E:/linguagacha-agent-service-test";
  const skill_root = `${app_root}/builtin-skills`;
  const corpus_search_snapshot = {
    name: "corpus-search",
    displayDescriptions: {
      "zh-CN": "检索语料",
      "en-US": "Search corpus",
      "de-DE": "Korpus durchsuchen",
    },
  };
  const glossary_audit_snapshot = {
    name: "glossary-audit",
    displayDescriptions: {
      "zh-CN": "审校术语",
      "en-US": "Review glossary",
      "de-DE": "Glossar prüfen",
    },
  };
  const glossary_audit_content = `${glossary_audit_snapshot.name}:fixture`;
  const snapshots = [glossary_audit_snapshot, corpus_search_snapshot];
  const skills = [
    {
      ...glossary_audit_snapshot,
      visible: true,
      description: "审校术语",
      content: glossary_audit_content,
      filePath: `${skill_root}/glossary-audit/SKILL.md`,
      disableModelInvocation: false,
    },
    {
      ...corpus_search_snapshot,
      visible: true,
      order: Number.MAX_SAFE_INTEGER,
      description: "检索语料",
      content: `${corpus_search_snapshot.name}:fixture`,
      filePath: `${skill_root}/corpus-search/SKILL.md`,
      disableModelInvocation: true,
    },
    {
      name: "internal-guidance",
      visible: false,
      order: 0,
      displayDescriptions: {
        "zh-CN": "内部指导",
        "en-US": "Internal guidance",
        "de-DE": "Interne Anleitung",
      },
      description: "内部指导",
      content: "internal-guidance:fixture",
      filePath: `${skill_root}/internal-guidance/SKILL.md`,
      disableModelInvocation: false,
    },
  ];
  return {
    app_root,
    fixture_contents: { glossary_audit: glossary_audit_content },
    skill_root,
    snapshots,
    skills,
    loader: vi.fn(() => skills),
  };
});
const agent_resource_fixture = vi.hoisted(() => {
  const system_prompt = "system-prompt-fixture";
  const chat_seed = [
    { role: "user", content: "seed-user-1" },
    { role: "assistant", content: "seed-assistant-1" },
    { role: "user", content: "seed-user-2" },
    { role: "assistant", content: "seed-assistant-2" },
  ] as const;
  return {
    system_prompt,
    chat_seed,
    system_prompt_loader: vi.fn(
      () => `${system_prompt}\n\n{{agent_personality}}\n\nfixed-after-personality-fixture`,
    ),
    chat_seed_loader: vi.fn(() => chat_seed),
    completion_judge_prompt_loader: vi.fn(() => "completion-judge-prompt-fixture"),
  };
});
const agent_model_registrar = vi.hoisted(() => vi.fn());
// 判定线程的结论由测试直接给定，避免真的再发起一次模型请求。
const agent_completion_judge_fixture = vi.hoisted(() => ({
  judge: vi.fn(
    async (_options: {
      task: string;
      answer: string;
    }): Promise<{ completed: boolean; reason: string }> => ({
      completed: true,
      reason: "fixture",
    }),
  ),
}));
// 该窗口刚好容纳固定保留量与输出预留，用于稳定触发自动压缩边界。
const TEST_COMPACTION_CONTEXT_WINDOW = 65_001;
const FAKE_WORKSPACE_SCRIPT = "console.log(JSON.stringify({ items: [] }));";

const fake_agent_state = vi.hoisted(() => ({
  mode: "success" as
    | "success"
    | "question"
    | "write"
    | "error"
    | "tools_error"
    | "pending"
    | "pending_then_error"
    | "retry"
    | "retry_exhausted"
    | "streaming"
    | "thinking"
    | "tool_only"
    | "invalid_tool"
    | "tool_compaction"
    | "novel_sync"
    | "novel_upload"
    | "novel_metadata"
    | "novel_metadata_write"
    | "overflow"
    | "length"
    | "length_pending"
    | "tools",
  length_responses_remaining: 0,
  batch_mode: false,
  batch_retries: 0,
  abort_count: 0,
  system_prompts: [] as string[],
  prompts: [] as string[],
  model_ids: [] as string[],
  request_model_limits: [] as Array<{ contextWindow: number; maxTokens: number }>,
  tool_names: [] as string[][],
  release_pending: null as (() => void) | null,
  hold_idle: false,
  hold_tool_execution: false,
  release_tool_execution: null as (() => void) | null,
  context_window: 288_000,
  max_tokens: 32_000,
  model_call_count: 0,
  summary_failures_remaining: 0,
  hold_next_summary: false,
  release_summary: null as (() => void) | null,
  request_kinds: [] as Array<"model" | "summary">,
  model_contexts: [] as TranscriptContext["messages"][],
  summary_contexts: [] as TranscriptContext["messages"][],
  auth_configured: true,
  hold_auth: false,
  auth_wait: null as Promise<void> | null,
  release_auth: null as (() => void) | null,
  stream_token_size: 10_000,
  stream_tokens_per_second: undefined as number | undefined,
  scripted_responses: [] as FauxResponseStep[],
}));

vi.mock("./agent-skills", async (import_original) => ({
  ...(await import_original<typeof import("./agent-skills")>()),
  load_agent_skills: skill_test_fixture.loader,
}));
vi.mock("./agent-chat-seed", async (import_original) => ({
  ...(await import_original<typeof import("./agent-chat-seed")>()),
  load_agent_chat_seed: agent_resource_fixture.chat_seed_loader,
}));
vi.mock("./agent-system-prompt", async (original) => ({
  ...(await original<typeof import("./agent-system-prompt")>()),
  load_agent_system_prompt: agent_resource_fixture.system_prompt_loader,
  load_agent_personality: () => "default-personality-fixture",
  load_agent_completion_judge_prompt: agent_resource_fixture.completion_judge_prompt_loader,
}));
vi.mock("./agent-completion-judge", async (original) => ({
  ...(await original<typeof import("./agent-completion-judge")>()),
  judge_agent_task_completion: agent_completion_judge_fixture.judge,
}));
vi.mock("./agent-model", async (original) => ({
  ...(await original<typeof import("./agent-model")>()),
  register_agent_model: agent_model_registrar,
}));

import { AgentService } from "./agent-service";
import { AgentSkillsService } from "./agent-skills-service";
import type { AgentWorkspacePort } from "./workspace/service";

/** 测试只替换远程流边界，Agent 的事件、工具执行、abort 与收尾均使用真实实现。 */
const fake_provider_streams: ProviderStreams = {
  stream: (model, context, options) => create_fake_agent_stream(model, context, options),
  streamSimple: (model, context, options) => create_fake_agent_stream(model, context, options),
};

/** 记录每次模型或摘要请求，并按当前测试剧本创建可控远程响应。 */
function create_fake_agent_stream(
  model: Model<string>,
  context: TranscriptContext,
  options: StreamOptions | undefined,
) {
  const is_summary =
    getCurrentSystemPrompt(context.messages)?.includes("context summarization assistant") === true;
  fake_agent_state.request_kinds.push(is_summary ? "summary" : "model");
  if (!is_summary) {
    fake_agent_state.model_call_count += 1;
    fake_agent_state.model_contexts.push(structuredClone(context.messages));
  } else {
    fake_agent_state.summary_contexts.push(structuredClone(context.messages));
  }
  fake_agent_state.system_prompts.push(getCurrentSystemPrompt(context.messages) ?? "");
  fake_agent_state.prompts.push(read_last_user_text(context));
  fake_agent_state.model_ids.push(model.id);
  fake_agent_state.request_model_limits.push({
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  });
  fake_agent_state.tool_names.push(
    getCurrentTools(context.messages).map((tool) => tool.name) ?? [],
  );
  const hold_summary = is_summary && fake_agent_state.hold_next_summary;
  if (hold_summary) fake_agent_state.hold_next_summary = false;
  const faux = createFauxCore({
    api: model.api,
    provider: model.provider,
    tokenSize: {
      min: fake_agent_state.stream_token_size,
      max: fake_agent_state.stream_token_size,
    },
    ...(fake_agent_state.stream_tokens_per_second === undefined
      ? {}
      : { tokensPerSecond: fake_agent_state.stream_tokens_per_second }),
  });
  const response = hold_summary
    ? async (_context: TranscriptContext, stream_options: StreamOptions | undefined) =>
        await wait_for_summary_release(stream_options?.signal)
    : is_summary
      ? create_fake_summary_response()
      : create_fake_response(context);
  faux.setResponses([response]);
  return faux.streamSimple(model, context, options);
}

/** 根据测试配置选择模型身份，远程行为统一交给同一个可控流边界。 */
function register_fake_agent_model(model_runtime: MutableModels, config: JsonRecord) {
  const selection = config["model_selection"];
  const selected =
    typeof selection === "object" && selection !== null && !Array.isArray(selection)
      ? Reflect.get(selection, "agent")
      : undefined;
  const model_id = selected === "next" ? "next-model" : "test-model";
  const limits = {
    contextWindow: fake_agent_state.context_window,
    maxTokens: fake_agent_state.max_tokens,
  };
  const model = {
    id: model_id,
    name: model_id,
    api: "faux",
    provider: "faux",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text" as const, "image" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
  };
  model_runtime.setProvider(
    createProvider({
      id: "faux",
      auth: {
        apiKey: {
          name: "测试 Provider",
          resolve: async () => {
            if (fake_agent_state.hold_auth) {
              if (fake_agent_state.auth_wait === null) {
                fake_agent_state.auth_wait = new Promise<void>((resolve) => {
                  fake_agent_state.release_auth = () => {
                    fake_agent_state.hold_auth = false;
                    fake_agent_state.auth_wait = null;
                    fake_agent_state.release_auth = null;
                    resolve();
                  };
                });
              }
              await fake_agent_state.auth_wait;
            }
            return fake_agent_state.auth_configured
              ? { auth: { headers: {} }, source: "测试 Provider" }
              : undefined;
          },
        },
      },
      models: [model],
      api: fake_provider_streams,
    }),
  );
  return {
    model,
    thinkingLevel: "off" as const,
    model_config: AppModel.from_json(resolve_model_for_usage(config, "agent"), String(selected)),
  };
}

/** 只描述模型响应，不复制 Agent 的事件协议、工具执行或生命周期。 */
function create_fake_response(context: TranscriptContext): FauxResponseStep {
  const scripted = fake_agent_state.scripted_responses.shift();
  if (scripted !== undefined) return scripted;
  if (fake_agent_state.mode === "length_pending") {
    fake_agent_state.mode = "success";
    return async (_context, options) =>
      wait_for_pending_release(
        options?.signal,
        fauxAssistantMessage("废弃的恢复尝试", { stopReason: "length" }),
      );
  }
  if (fake_agent_state.length_responses_remaining > 0) {
    fake_agent_state.length_responses_remaining--;
    return fauxAssistantMessage("废弃的恢复尝试", { stopReason: "length" });
  }
  if (fake_agent_state.mode === "overflow" || fake_agent_state.mode === "length") {
    const stop_reason = fake_agent_state.mode === "overflow" ? "error" : "length";
    fake_agent_state.mode = "success";
    return fauxAssistantMessage("废弃的恢复尝试", {
      stopReason: stop_reason,
      ...(stop_reason === "error" ? { errorMessage: "context_length_exceeded" } : {}),
    });
  }
  if (fake_agent_state.mode === "pending") {
    return async (_context, options) => await wait_for_pending_release(options?.signal);
  }
  if (fake_agent_state.mode === "pending_then_error") {
    // 首个请求由测试决定何时释放并按 503 失败；后续内层重试快速耗尽。
    fake_agent_state.mode = "retry_exhausted";
    return async (_context, options) =>
      await wait_for_pending_release(
        options?.signal,
        fauxAssistantMessage([], {
          stopReason: "error",
          errorMessage: "503: Service Unavailable",
        }),
      );
  }
  const after_tool_call =
    context.messages.findLast((message) => message.role !== "system")?.role === "toolResult";
  if (fake_agent_state.mode === "novel_metadata") {
    const tool_results = context.messages.filter((message) => message.role === "toolResult").length;
    if (tool_results === 0) {
      return fauxAssistantMessage(
        fauxToolCall("novel_metadata_read", { offset: 0, limit: 100 }, { id: "metadata-read" }),
        { stopReason: "toolUse" },
      );
    }
    if (tool_results === 1) {
      return fauxAssistantMessage(
        fauxToolCall(
          "novel_chapter_titles_update",
          {
            updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
            expected_revision: "rev-1",
          },
          { id: "titles-update" },
        ),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("元数据更新完成");
  }
  if (fake_agent_state.mode === "novel_metadata_write") {
    const tool_results = context.messages.filter((message) => message.role === "toolResult").length;
    if (tool_results === 0) {
      return fauxAssistantMessage(
        fauxToolCall(
          "novel_toc_order_update",
          { from: 1, to: 3, expected_revision: "rev-1" },
          { id: "toc-order-update" },
        ),
        { stopReason: "toolUse" },
      );
    }
    if (tool_results === 1) {
      return fauxAssistantMessage(
        fauxToolCall(
          "novel_volumes_update",
          {
            volumes: [
              { asin: "B02", title: "第二卷 新" },
              { asin: "B01", title_zh: null },
            ],
            expected_revision: "rev-1",
          },
          { id: "volumes-update" },
        ),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("元数据写入完成");
  }
  if (fake_agent_state.mode === "novel_sync") {
    // 同一轮先预览再提交；端口夹具固定返回 stash-1，模型不需要解析预览文本。
    const tool_results = context.messages.filter((message) => message.role === "toolResult").length;
    if (tool_results === 0) {
      return fauxAssistantMessage(fauxToolCall("novel_sync_preview", {}, { id: "sync-preview" }), {
        stopReason: "toolUse",
      });
    }
    if (tool_results === 1) {
      return fauxAssistantMessage(
        fauxToolCall(
          "novel_sync_apply",
          { stash_id: "stash-1", mode: "auto" },
          { id: "sync-apply" },
        ),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("同步完成");
  }
  if (fake_agent_state.mode === "novel_upload") {
    const tool_results = context.messages.filter((message) => message.role === "toolResult").length;
    if (tool_results === 0) {
      return fauxAssistantMessage(
        fauxToolCall(
          "novel_source_rebind",
          { url: "https://n.novelia.cc/novel/kakuyomu/67890" },
          {
            id: "source-rebind",
          },
        ),
        { stopReason: "toolUse" },
      );
    }
    if (tool_results === 1) {
      return fauxAssistantMessage(
        fauxToolCall(
          "novel_chapter_upload",
          { chapter_id: "c2", text: "第一段译文\n第二段译文" },
          { id: "chapter-upload" },
        ),
        { stopReason: "toolUse" },
      );
    }
    if (tool_results === 2) {
      return fauxAssistantMessage(
        fauxToolCall(
          "novel_chapter_line_upload",
          { chapter_id: "c2", line: 1, text: "补传译文" },
          { id: "chapter-line-upload" },
        ),
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage("上传完成");
  }
  if (fake_agent_state.batch_mode) {
    const retry = after_tool_call && fake_agent_state.batch_retries-- > 0;
    return after_tool_call && !retry
      ? fauxAssistantMessage("翻译完成")
      : fauxAssistantMessage(
          fauxToolCall(
            "batch_item_translation",
            { item_statuses: ["NONE"] },
            { id: "batch-translation" },
          ),
          { stopReason: "toolUse" },
        );
  }
  if (fake_agent_state.mode === "tool_compaction") {
    if (after_tool_call) {
      return fauxAssistantMessage(
        JSON.stringify(context.messages).includes("压缩摘要") ? "压缩后完成" : "未压缩继续",
      );
    }
    return fauxAssistantMessage(
      fauxToolCall(
        "workspace_run",
        { script: FAKE_WORKSPACE_SCRIPT },
        { id: "tool-compaction-query" },
      ),
      { stopReason: "toolUse" },
    );
  }
  if (after_tool_call) {
    if (fake_agent_state.mode === "tools") return fauxAssistantMessage("查询完成");
    if (fake_agent_state.mode === "tools_error") {
      return fauxAssistantMessage("部分结果", {
        stopReason: "error",
        errorMessage: "request failed",
      });
    }
    return fauxAssistantMessage([]);
  }
  if (fake_agent_state.mode === "error") {
    return fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "request failed",
    });
  }
  if (fake_agent_state.mode === "retry") {
    // 一次容量不足后恢复，覆盖自动重试及等待期间取消。
    fake_agent_state.mode = "success";
    return fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "Selected model is at capacity",
    });
  }
  if (fake_agent_state.mode === "retry_exhausted") {
    // 持续瞬时失败耗尽 SDK 内层重试，交给运行时外层自动续跑。
    return fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "503: Service Unavailable",
    });
  }
  if (fake_agent_state.mode === "thinking") {
    return fauxAssistantMessage([
      {
        type: "thinking",
        thinking: "检查术语\n",
        thinkingSignature: "private-visible",
      },
      { type: "thinking", thinking: "    " },
      { type: "thinking", thinking: "逐项核对" },
      {
        type: "thinking",
        thinking: "",
        thinkingSignature: "private-redacted",
        redacted: true,
      },
      fauxText(" \n "),
      fauxText("已完成"),
    ]);
  }
  if (fake_agent_state.mode === "streaming") {
    return fauxAssistantMessage("abcdefghijklmnopqrstuvwxabcdefghijklmnopqrstuvwx");
  }
  if (fake_agent_state.mode === "write") {
    return fauxAssistantMessage(fauxToolCall("workspace_apply", {}, { id: "write-1" }), {
      stopReason: "toolUse",
    });
  }
  if (fake_agent_state.mode === "question") {
    return fauxAssistantMessage(
      fauxToolCall(
        "ask_user",
        {
          prompt: "选择处理范围",
          description: "选择接下来处理的内容",
          options: [
            { id: "safe", label: "安全范围" },
            { id: "complete", label: "完整范围" },
          ],
        },
        { id: "question-1" },
      ),
      { stopReason: "toolUse" },
    );
  }
  if (fake_agent_state.mode === "tool_only") {
    return fauxAssistantMessage(
      fauxToolCall("workspace_run", { script: FAKE_WORKSPACE_SCRIPT }, { id: "tool-only" }),
      { stopReason: "toolUse" },
    );
  }
  if (fake_agent_state.mode === "invalid_tool") {
    return fauxAssistantMessage(
      fauxToolCall("workspace_run", { script: "" }, { id: "schema-invalid" }),
      { stopReason: "toolUse" },
    );
  }
  if (fake_agent_state.mode === "tools" || fake_agent_state.mode === "tools_error") {
    return fauxAssistantMessage(
      [
        fauxText("准备查询"),
        fauxToolCall("workspace_run", { script: FAKE_WORKSPACE_SCRIPT }, { id: "tool-1" }),
      ],
      { stopReason: "toolUse" },
    );
  }
  return fauxAssistantMessage("已完成");
}

/** 同步预览与提交夹具共用同一份绑定和章节差异，避免两处漂移。 */
function novel_sync_binding(): Awaited<ReturnType<AgentNovelSyncPreviewPort>>["binding"] {
  return {
    origin: "https://n.novelia.cc",
    host: "n.novelia.cc",
    kind: "web",
    provider_id: "novelia",
    novel_id: "n1",
    url: "https://n.novelia.cc/novel/n1",
    title: "测试小说",
    asset_path: "测试小说.txt",
    remote_hash: "hash",
    chapter_count: 2,
    synced_at: "2026-11-01T00:00:00.000Z",
  };
}

function novel_sync_chapters(): Awaited<ReturnType<AgentNovelSyncPreviewPort>>["chapters"] {
  return [
    {
      index: 1,
      kind: "chapter",
      title: "新增章",
      status: "added",
      old_index: null,
      start_row: 0,
      end_row: 2,
      added: 2,
      modified: 0,
      removed: 0,
      inherited: 0,
      would_lose: 0,
      removed_lines: [],
    },
  ];
}

function novel_sync_preview_result(): Awaited<ReturnType<AgentNovelSyncPreviewPort>> {
  return {
    stash_id: "stash-1",
    created_at: "2026-11-03T00:00:00.000Z",
    expires_at: "2026-11-03T00:10:00.000Z",
    binding: novel_sync_binding(),
    filename: "测试小说.txt",
    remote_hash: "hash",
    previous_source: "snapshot",
    snapshot_available: true,
    current_asset_changed: false,
    stats: {
      added: 2,
      modified: 0,
      removed: 0,
      inherited: 0,
      remote_inherited: 0,
      would_lose: 0,
      diverged: false,
      requires_alignment: false,
    },
    chapters: novel_sync_chapters(),
    files_revision: 0,
    items_revision: 0,
  };
}

function novel_sync_apply_result(): Awaited<ReturnType<AgentNovelSyncApplyPort>> {
  return {
    mode: "auto",
    write: {
      accepted: true,
      changes: [
        {
          type: "project.changed",
          eventId: "sync-event",
          source: "remote_sync",
          projectPath: "test.lg",
          projectRevision: 1,
          sectionRevisions: { files: 1, items: 1 },
          updatedSections: ["files", "items"],
          qualityStatisticsScope: "none",
        },
      ],
    },
    binding: novel_sync_binding(),
    stats: {
      added: 2,
      modified: 0,
      removed: 0,
      inherited: 0,
      remote_inherited: 0,
      would_lose: 0,
      diverged: false,
      requires_alignment: false,
    },
    chapters: novel_sync_chapters(),
    skipped_chapters: [],
  };
}

/** 从模型实际收到的上下文读取最近 user 文本，兼容字符串与 text block。 */
function read_last_user_text(context: TranscriptContext): string {
  const message = context.messages.findLast((candidate) => candidate.role === "user");
  if (message?.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content
    .flatMap((content) => (content.type === "text" ? [content.text] : []))
    .join("");
}

/** pending 响应可选择在 abort 后继续占住，用于验证 reset/dispose 的真实收尾屏障。 */
function wait_for_pending_release(
  signal: AbortSignal | undefined,
  response = fauxAssistantMessage("已完成"),
): Promise<AssistantMessage> {
  return new Promise((resolve) => {
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", handle_abort);
      if (fake_agent_state.release_pending === release) {
        fake_agent_state.release_pending = null;
      }
      resolve(response);
    };
    const handle_abort = () => {
      fake_agent_state.abort_count += 1;
      if (!fake_agent_state.hold_idle) release();
    };
    fake_agent_state.release_pending = release;
    if (signal?.aborted === true) handle_abort();
    else signal?.addEventListener("abort", handle_abort, { once: true });
  });
}

/** 摘要与普通模型响应独立配置，失败次数由实际摘要请求消费。 */
function create_fake_summary_response(): AssistantMessage {
  if (fake_agent_state.summary_failures_remaining > 0) {
    fake_agent_state.summary_failures_remaining -= 1;
    return fauxAssistantMessage([], { stopReason: "error", errorMessage: "摘要生成失败" });
  }
  return fauxAssistantMessage("压缩摘要");
}

/** 摘要挂起后仍按释放时的剧本结算，允许在恢复期间提交队列输入。 */
function wait_for_summary_release(signal: AbortSignal | undefined): Promise<AssistantMessage> {
  return new Promise((resolve) => {
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", handle_abort);
      if (fake_agent_state.release_summary === release) {
        fake_agent_state.release_summary = null;
      }
      resolve(create_fake_summary_response());
    };
    const handle_abort = () => {
      if (!fake_agent_state.hold_idle) release();
    };
    fake_agent_state.release_summary = release;
    if (signal?.aborted === true) handle_abort();
    else signal?.addEventListener("abort", handle_abort, { once: true });
  });
}

describe("AgentService", () => {
  const services: AgentService[] = [];
  const databases: DatabaseSync[] = [];

  beforeEach(() => {
    fake_agent_state.batch_mode = false;
    fake_agent_state.batch_retries = 0;
    fake_agent_state.mode = "success";
    fake_agent_state.abort_count = 0;
    fake_agent_state.system_prompts = [];
    fake_agent_state.prompts = [];
    fake_agent_state.model_ids = [];
    fake_agent_state.request_model_limits = [];
    fake_agent_state.tool_names = [];
    fake_agent_state.release_pending = null;
    fake_agent_state.hold_idle = false;
    fake_agent_state.hold_tool_execution = false;
    fake_agent_state.release_tool_execution = null;
    fake_agent_state.context_window = 288_000;
    fake_agent_state.max_tokens = 32_000;
    fake_agent_state.model_call_count = 0;
    fake_agent_state.summary_failures_remaining = 0;
    fake_agent_state.hold_next_summary = false;
    fake_agent_state.release_summary = null;
    fake_agent_state.request_kinds = [];
    fake_agent_state.model_contexts = [];
    fake_agent_state.summary_contexts = [];
    fake_agent_state.auth_configured = true;
    fake_agent_state.hold_auth = false;
    fake_agent_state.auth_wait = null;
    fake_agent_state.release_auth = null;
    fake_agent_state.stream_token_size = 10_000;
    fake_agent_state.stream_tokens_per_second = undefined;
    fake_agent_state.scripted_responses = [];
    agent_model_registrar.mockReset();
    agent_model_registrar.mockImplementation(register_fake_agent_model);
    agent_completion_judge_fixture.judge.mockReset();
    agent_completion_judge_fixture.judge.mockResolvedValue({ completed: true, reason: "fixture" });
    skill_test_fixture.loader.mockReset().mockReturnValue(skill_test_fixture.skills);
    agent_resource_fixture.system_prompt_loader.mockClear();
    agent_resource_fixture.chat_seed_loader.mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    fake_agent_state.hold_idle = false;
    fake_agent_state.release_auth?.();
    fake_agent_state.release_tool_execution?.();
    fake_agent_state.release_pending?.();
    fake_agent_state.release_summary?.();
    await Promise.all(services.splice(0).map(async (service) => await service.dispose()));
    for (const database of databases.splice(0)) await database.close();
  });

  it("输入命令并发及回包丢失重试只受理一次，同文新命令仍执行", async () => {
    const { service } = await create_service();
    const request = {
      chatId: service.get_snapshot().chatId,
      commandId: "send-1",
      text: "一次输入",
      attachments: [],
    };
    const send = service.send_message.bind(service);
    vi.spyOn(service, "send_message").mockImplementationOnce(async (body) => {
      await send(body);
      throw new Error("reply lost");
    });
    const first = service.input_command("send", request);
    const duplicate = service.input_command("send", request);
    await expect(service.input_command("send", { ...request, text: "冲突内容" })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    await expect(first).rejects.toThrow("reply lost");
    await expect(duplicate).rejects.toThrow("reply lost");
    await wait_for_idle(service);
    expect(await service.input_command_status(request)).toMatchObject({ status: "accepted" });
    await expect(service.input_command("send", request)).resolves.toMatchObject({
      status: "accepted",
    });
    expect(fake_agent_state.prompts).toEqual(["一次输入"]);
    await service.input_command("send", { ...request, commandId: "send-2" });
    await wait_for_idle(service);
    expect(fake_agent_state.prompts).toEqual(["一次输入", "一次输入"]);
  });

  it("受理故障后先查询结算旧命令，修改草稿再发送只执行一次", async () => {
    const { service, runtime_gate } = await create_service();
    const request = {
      chatId: service.get_snapshot().chatId,
      commandId: "fault",
      text: "输入",
      attachments: [],
    };
    const commit = SqliteStorage.prototype.commit;
    let writes = 0;
    const fault = new Error("storage admission failed");
    const spy = vi.spyOn(SqliteStorage.prototype, "commit").mockImplementation(function (
      this: SqliteStorage,
      ...args
    ) {
      if (++writes === 2) return Promise.reject(fault);
      return commit.apply(this, args);
    });
    await expect(service.input_command("send", request)).rejects.toThrow();
    spy.mockRestore();
    expect(runtime_gate.get_snapshot().owner).toBeNull();
    expect(fake_agent_state.prompts).toEqual([]);
    const unavailable = vi
      .spyOn(SqliteStorage.prototype, "scanConversations")
      .mockRejectedValueOnce(new Error("still unavailable"));
    await expect(service.input_command_status(request)).rejects.toThrow();
    unavailable.mockRestore();
    expect(await service.input_command_status(request)).toMatchObject({ status: "cancelled" });
    await expect(service.input_command("send", request)).resolves.toMatchObject({
      status: "cancelled",
    });
    expect(fake_agent_state.prompts).toEqual([]);
    await service.input_command("send", { ...request, commandId: "retry", text: "修改后的输入" });
    await wait_for_idle(service);
    expect(fake_agent_state.prompts).toEqual(["修改后的输入"]);
  });

  it.each([false, true])(
    "并发查询与提交等待同一故障执行退出，切换工程=%s",
    async (switchProject) => {
      const { service, session_state, runtime_gate } = await create_service();
      fake_agent_state.mode = "tool_only";
      fake_agent_state.hold_tool_execution = true;
      await service.send_message({ text: "旧工程工具", attachments: [] });
      await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
      const request = {
        chatId: service.get_snapshot().chatId,
        commandId: "pending",
        text: "故障输入",
        attachments: [],
      };
      const commit = SqliteStorage.prototype.commit;
      let writes = 0;
      const failure = vi.spyOn(SqliteStorage.prototype, "commit").mockImplementation(function (
        this: SqliteStorage,
        ...args
      ) {
        if (++writes === 2) return Promise.reject(new Error("queue commit failed"));
        return commit.apply(this, args);
      });
      await expect(service.input_command("send", request)).rejects.toThrow();
      failure.mockRestore();
      const next = { ...request, commandId: "new", text: "修改后重试" };
      const results = Promise.allSettled([
        service.input_command_status(request),
        service.input_command_status(request),
        service.input_command("send", next),
        service.input_command("send", next),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runtime_gate.get_snapshot().owner).toBe("agent");
      const switched = switchProject ? session_state.mark_loaded("next.lg") : Promise.resolve();
      fake_agent_state.mode = "success";
      fake_agent_state.release_tool_execution?.();
      const settled = await results;
      await switched;
      await wait_for_idle(service);
      if (switchProject) {
        expect(settled.every((result) => result.status === "rejected")).toBe(true);
        expect(service.get_snapshot().chatId).not.toBe(request.chatId);
        expect(service.get_snapshot().entries).toEqual([]);
        expect(fake_agent_state.prompts).toEqual(["旧工程工具"]);
      } else {
        expect(settled).toMatchObject([
          { status: "fulfilled", value: { status: "cancelled" } },
          { status: "fulfilled", value: { status: "cancelled" } },
          { status: "fulfilled", value: { status: "accepted" } },
          { status: "fulfilled", value: { status: "accepted" } },
        ]);
        expect(fake_agent_state.prompts).toEqual(["旧工程工具", "修改后重试"]);
      }
      expect(runtime_gate.get_snapshot().owner).toBeNull();
    },
  );

  it("正常受理中的状态查询保持 pending，没有记录时返回 unknown", async () => {
    const { service, skills } = await create_service();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const refresh = skills.refresh.bind(skills);
    vi.spyOn(skills, "refresh").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return refresh();
    });
    const request = {
      chatId: service.get_snapshot().chatId,
      commandId: "accepting",
      text: "正常输入",
      attachments: [],
    };
    const sending = service.input_command("send", request);
    try {
      await entered.promise;
      expect(await service.input_command_status(request)).toMatchObject({ status: "pending" });
      expect(
        await service.input_command_status({ ...request, commandId: "missing" }),
      ).toMatchObject({ status: "unknown" });
      expect(fake_agent_state.prompts).toEqual([]);
    } finally {
      release.resolve();
      await sending;
    }
    await wait_for_idle(service);
    expect(fake_agent_state.prompts).toEqual(["正常输入"]);
  });

  it("登记后失效的在途命令不能在状态查询恢复后自行重发", async () => {
    const { service } = await create_service();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const change = AgentChat.prototype.change;
    let held = false;
    vi.spyOn(AgentChat.prototype, "change").mockImplementation(async function (
      this: AgentChat,
      update,
    ) {
      await change.call(this, update);
      if (!held && this.state.commands["registered"]?.status === "pending") {
        held = true;
        entered.resolve();
        await release.promise;
      }
    });
    const request = {
      chatId: service.get_snapshot().chatId,
      commandId: "registered",
      text: "禁止重发",
      attachments: [],
    };
    const rejected = expect(service.input_command("send", request)).rejects.toThrow();
    try {
      await entered.promise;
      const failure = vi
        .spyOn(SqliteStorage.prototype, "commit")
        .mockRejectedValueOnce(new Error("session failed after registration"));
      await expect(service.send_message({ text: "故障触发", attachments: [] })).rejects.toThrow();
      failure.mockRestore();
      expect(await service.input_command_status(request)).toMatchObject({ status: "cancelled" });
      expect(fake_agent_state.prompts).toEqual([]);
    } finally {
      release.resolve();
      await rejected;
    }
    expect(fake_agent_state.prompts).toEqual([]);
  });

  it("后台存储故障等待真实工具退出后释放租约，保留历史并允许显式重开", async () => {
    const { service, runtime_gate } = await create_service();
    fake_agent_state.mode = "tool_only";
    fake_agent_state.hold_tool_execution = true;
    await service.send_message({ text: "执行工具", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
    const spy = vi
      .spyOn(SqliteStorage.prototype, "commit")
      .mockRejectedValueOnce(new Error("background storage failed"));
    await expect(service.send_message({ text: "未提交", attachments: [] })).rejects.toThrow();
    spy.mockRestore();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime_gate.get_snapshot().owner).toBe("agent");
    fake_agent_state.release_tool_execution?.();
    await wait_for_idle(service);
    expect(runtime_gate.get_snapshot().owner).toBeNull();
    expect(service.get_snapshot().entries[0]).toMatchObject({
      text: "执行工具",
      status: "error",
      failure: { status: null, detail: "background storage failed" },
    });
    fake_agent_state.mode = "success";
    await service.send_message({ text: "重开", attachments: [] });
    await wait_for_idle(service);
    expect(fake_agent_state.prompts).toEqual(["执行工具", "重开"]);
  });

  it("重复入队与重复修订按产品命令去重，旧 chat 命令被拒绝", async () => {
    const { service } = await create_service();
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "运行中", attachments: [] });
    const chatId = service.get_snapshot().chatId;
    const request = { chatId, commandId: "queue-1", text: "排队输入", attachments: [] };
    await service.input_command("send", request);
    await service.input_command("send", request);
    expect(service.get_snapshot().inputQueue.items).toHaveLength(1);
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    fake_agent_state.mode = "success";
    fake_agent_state.release_pending?.();
    await wait_for_idle(service);
    const entry = service
      .get_snapshot()
      .entries.findLast((entry) => entry.kind === "assistant_message")!;
    const revision = {
      chatId,
      commandId: "revise-1",
      entryId: entry.id,
      message: { text: "离线修订", attachments: [] },
    };
    await service.input_command("revise", revision);
    const revised = service.get_snapshot().entries;
    await service.input_command("revise", revision);
    expect(service.get_snapshot().entries).toEqual(revised);
    await service.reset();
    await expect(service.input_command("send", request)).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
  });

  it("用户修订受理后的重复请求和状态查询保留新入队内容", async () => {
    const { service } = await create_service();
    await service.send_message({ text: "原输入", attachments: [] });
    await wait_for_idle(service);
    const before = service.get_snapshot();
    const user = before.entries.find((entry) => entry.kind === "user_message")!;
    const request = {
      chatId: before.chatId,
      commandId: "user-revision",
      entryId: user.id,
      message: { text: "修订输入", attachments: [] },
    };
    fake_agent_state.mode = "pending";
    try {
      await service.input_command("revise", request);
      await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
      await service.send_message({ text: "新排队意图", attachments: [] });
      const queue = service.get_snapshot().inputQueue;
      expect(queue.items.map((item) => item.text)).toEqual(["新排队意图"]);
      const calls = fake_agent_state.model_call_count;
      expect(await service.input_command("revise", request)).toMatchObject({ status: "accepted" });
      expect(await service.input_command_status(request)).toMatchObject({ status: "accepted" });
      expect(service.get_snapshot().inputQueue).toEqual(queue);
      expect(fake_agent_state.model_call_count).toBe(calls);
    } finally {
      fake_agent_state.mode = "success";
      fake_agent_state.release_pending?.();
      await wait_for_idle(service);
    }
  });

  it("快照沿用技能加载结果的展示顺序，并在变更状态前拒绝非法消息", async () => {
    const fixture = await create_service();

    expect(fixture.service.get_snapshot().skills).toEqual(skill_test_fixture.snapshots);
    await expect(fixture.service.send_message({ message: "旧协议" })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    await expect(fixture.service.send_message({ text: 1, attachments: [] })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    await expect(fixture.service.send_message({ text: "正文" })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    await expect(fixture.service.send_message({ text: "正文", attachments: [1] })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    await expect(fixture.service.send_message({ text: " \n ", attachments: [] })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    expect(fixture.service.get_snapshot()).toMatchObject({ state: "idle", entries: [] });
  });

  it("已有会话的每次请求使用当前角色覆盖值，空正文和重置分别生效", async () => {
    const f = await create_service();
    for (const value of [null, "custom-personality-fixture", "", null]) {
      f.set_personality(value);
      await f.service.send_message({ text: "继续任务", attachments: [] });
      await wait_for_idle(f.service);
      const prompt = fake_agent_state.system_prompts.at(-1)!;
      expect(prompt).toContain(agent_resource_fixture.system_prompt);
      const body = value ?? "default-personality-fixture";
      expect(prompt).toContain(
        `${agent_resource_fixture.system_prompt}\n\n${body}\n\nfixed-after-personality-fixture`,
      );
      expect(prompt).not.toContain("{{agent_personality}}");
      if (value === null) expect(prompt).toContain("default-personality-fixture");
      else {
        expect(prompt).not.toContain("default-personality-fixture");
        if (value) expect(prompt).toContain(value);
        else expect(prompt).not.toContain("custom-personality-fixture");
      }
    }
  });

  it("命令只回执最后事件 revision，且公开事件 revision 严格递增", async () => {
    const { service, publish } = await create_service();

    const acknowledgement = await service.send_message({ text: "开始", attachments: [] });
    const revisions = publish.mock.calls.map(([, event]) => event["revision"]);
    expect(
      publish.mock.calls.every(
        ([, event]) => event["type"] === "snapshot_seed" || event["type"] === "chat_update",
      ),
    ).toBe(true);
    expect(
      publish.mock.calls.some(
        ([, event]) =>
          event["type"] === "chat_update" &&
          Array.isArray(event["changes"]) &&
          event["changes"].length > 0,
      ),
    ).toBe(true);

    expect(revisions).toEqual(revisions.map((_, index) => Number(revisions[0]) + index));
    expect(acknowledgement).toEqual({ revision: revisions.at(-1) });
    expect(acknowledgement).not.toHaveProperty("entries");
    expect(service.get_snapshot().revision).toBe(revisions.at(-1));
  });

  it("允许本次写入受理后清除浮层并提交", async () => {
    const fixture = await create_service();
    fake_agent_state.mode = "write";
    fake_agent_state.hold_tool_execution = true;

    await fixture.service.send_message({ text: "写入", attachments: [] });
    await vi.waitFor(() =>
      expect(fixture.service.get_snapshot().pendingDecision).toMatchObject({
        kind: "write_approval",
        summary: {
          pages: 0,
          items: 1,
          glossary: 0,
          textPreserve: 0,
          preReplacement: 0,
          postReplacement: 0,
          prompts: 0,
        },
      }),
    );
    const pending = fixture.service.get_snapshot().pendingDecision;
    if (pending?.kind !== "write_approval") throw new Error("缺少待审批写入");
    expect(fixture.service.get_snapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "tool_call",
          toolName: "workspace_apply",
          status: "running",
        }),
      ]),
    );

    const approval_ack = await fixture.service.resolve_write_approval({
      id: pending.id,
      decision: "allow_once",
    });
    await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(approval_ack).toEqual({ revision: expect.any(Number) });
      expect(fixture.service.get_snapshot().pendingDecision).toBeNull();
    } finally {
      fake_agent_state.release_tool_execution?.();
    }
    await wait_for_idle(fixture.service);
    expect(fixture.service.get_snapshot().pendingDecision).toBeNull();
    expect(fixture.service.get_snapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "tool_call",
          toolName: "workspace_apply",
          status: "success",
        }),
      ]),
    );
  });

  it.each(["reset", "project"] as const)("自动审批偏好跨 %s 保留", async (boundary) => {
    const { service, set_approval_mode, session_state } = await create_service();
    set_approval_mode("auto");
    fake_agent_state.mode = "write";
    await service.send_message({ text: "首次写入", attachments: [] });
    await wait_for_idle(service);
    if (boundary === "reset") await service.reset();
    else await session_state.mark_loaded("next.lg");
    await service.send_message({ text: "再次写入", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().pendingDecision).toBeNull();
    expect(service.get_snapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "tool_call",
          toolName: "workspace_apply",
          status: "success",
        }),
      ]),
    );
  });

  it("等待审批时修改偏好保留当前决定，并作用于下一批", async () => {
    const { service, set_approval_mode } = await create_service();
    fake_agent_state.mode = "write";
    await service.send_message({ text: "写入", attachments: [] });
    await vi.waitFor(() => expect(service.get_snapshot().pendingDecision).not.toBeNull());
    const pending = service.get_snapshot().pendingDecision!;
    set_approval_mode("auto");
    expect(service.get_snapshot().pendingDecision?.id).toBe(pending.id);
    await service.resolve_write_approval({ id: pending.id, decision: "allow_once" });
    await wait_for_idle(service);
    await service.send_message({ text: "后续写入", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().pendingDecision).toBeNull();
    expect(
      service.get_snapshot().entries.findLast((entry) => entry.kind === "tool_call"),
    ).toMatchObject({
      toolName: "workspace_apply",
      status: "success",
    });
  });

  it("拒绝手动写入后以工具失败结束", async () => {
    const fixture = await create_service();
    fake_agent_state.mode = "write";

    await fixture.service.send_message({ text: "拒绝写入", attachments: [] });
    await vi.waitFor(() => expect(fixture.service.get_snapshot().pendingDecision).not.toBeNull());
    const pending = fixture.service.get_snapshot().pendingDecision;
    if (pending?.kind !== "write_approval") throw new Error("缺少待审批写入");

    await fixture.service.resolve_write_approval({ id: pending.id, decision: "reject" });
    await wait_for_idle(fixture.service);
    expect(fixture.service.get_snapshot().pendingDecision).toBeNull();
    expect(fixture.service.get_snapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "tool_call",
          toolName: "workspace_apply",
          status: "error",
          output: [expect.stringContaining('"action":"await_user"')],
        }),
      ]),
    );
  });

  it("reset 隔离仍在等待的写入决定", async () => {
    const fixture = await create_service();
    fake_agent_state.mode = "write";
    fake_agent_state.hold_tool_execution = true;

    await fixture.service.send_message({ text: "写入后重置", attachments: [] });
    await vi.waitFor(() =>
      expect(fixture.service.get_snapshot().pendingDecision).toMatchObject({
        kind: "write_approval",
      }),
    );
    await expect(fixture.service.reset()).resolves.toEqual({ revision: expect.any(Number) });
    expect(fixture.service.get_snapshot()).toMatchObject({
      state: "idle",
      pendingDecision: null,
      entries: [],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(fake_agent_state.release_tool_execution).toBeNull();
    expect(fixture.service.get_snapshot()).toMatchObject({
      state: "idle",
      pendingDecision: null,
      entries: [],
    });
  });

  it("ask_user 以结构化答案恢复同一工具轮次", async () => {
    const fixture = await create_service();
    fake_agent_state.mode = "question";

    await fixture.service.send_message({ text: "开始", attachments: [] });
    await vi.waitFor(() =>
      expect(fixture.service.get_snapshot().pendingDecision).toMatchObject({
        kind: "question",
        question: { prompt: "选择处理范围" },
      }),
    );
    const pending = fixture.service.get_snapshot().pendingDecision;
    if (pending?.kind !== "question") throw new Error("缺少待回答问题");
    expect(fixture.service.get_snapshot().inputQueue.canSendNow).toBe(false);

    await fixture.service.resolve_question({
      id: pending.id,
      response: { kind: "option", optionId: "complete" },
    });
    expect(fixture.service.get_snapshot().pendingDecision).toBeNull();
    await wait_for_idle(fixture.service);

    expect(read_tool_output(fixture.service, "question-1")).toEqual({
      outcome: "selected",
      optionId: "complete",
    });
    expect(
      fixture.service.get_snapshot().entries.filter((entry) => entry.kind === "user_message"),
    ).toHaveLength(1);
  });

  it("把纯图片作为 WebP 传给模型并原样写入公开时间线", async () => {
    const fixture = await create_service();

    await fixture.service.send_message({
      text: "",
      attachments: [uploaded_file("webp-a"), uploaded_file("webp-b")],
    });
    await wait_for_idle(fixture.service);

    expect(fixture.service.get_snapshot().entries[0]).toMatchObject({
      kind: "user_message",
      text: "",
      attachments: [uploaded_file("webp-a"), uploaded_file("webp-b")],
      status: "success",
    });
    const last_user = fake_agent_state.model_contexts
      .at(-1)
      ?.findLast((message) => message.role === "user");
    expect(last_user).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: expect.stringContaining("uploads/webp-a.png") },
        { type: "image", data: Buffer.from("webp-a").toString("base64"), mimeType: "image/webp" },
        { type: "image", data: Buffer.from("webp-b").toString("base64"), mimeType: "image/webp" },
      ],
    });
  });

  it("附件准备与消息受理都使用后端结果，图片准备不能跨 reset 提交", async () => {
    const images = {
      clear: vi.fn(),
      prepare: vi.fn(async (_data: unknown) => ({
        data: "prepared",
        mimeType: "image/webp" as const,
        width: 1,
        height: 1,
        originalWidth: 1,
        originalHeight: 1,
      })),
    };
    const { service } = await create_service(true, undefined, undefined, undefined, images);
    await service.send_message({
      text: "image",
      attachments: [uploaded_file("raw")],
    });
    await wait_for_idle(service);
    expect(service.get_snapshot().entries[0]).toMatchObject({
      attachments: [uploaded_file("raw")],
    });
    expect(
      fake_agent_state.model_contexts.at(-1)?.findLast((message) => message.role === "user"),
    ).toMatchObject({
      content: expect.arrayContaining([
        { type: "image", data: "prepared", mimeType: "image/webp" },
      ]),
    });
    let release!: (image: Awaited<ReturnType<typeof images.prepare>>) => void;
    images.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const pending = service.send_message({
      text: "late",
      attachments: [uploaded_file("raw")],
    });
    const rejected = expect(pending).rejects.toMatchObject({ code: "runtime.cancelled" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const reset = service.reset();
    release({
      data: "late",
      mimeType: "image/webp",
      width: 1,
      height: 1,
      originalWidth: 1,
      originalHeight: 1,
    });
    await rejected;
    await reset;
    expect(images.clear).toHaveBeenCalled();
    expect(service.get_snapshot().entries).toEqual([]);
  });

  it("把含空评论的回复批注写入公开时间线，并只向模型投影选文与评论", async () => {
    const fixture = await create_service();

    await fixture.service.send_message({
      text: "请按批注修改",
      attachments: [
        {
          kind: "response_annotation",
          selectedText: "旧回复片段",
          comment: "这里需要更准确",
        },
        { kind: "response_annotation", selectedText: "另一段旧回复", comment: "" },
      ],
    });
    await wait_for_idle(fixture.service);

    expect(fixture.service.get_snapshot().entries[0]).toMatchObject({
      kind: "user_message",
      text: "请按批注修改",
      attachments: [
        {
          kind: "response_annotation",
          selectedText: "旧回复片段",
          comment: "这里需要更准确",
        },
        { kind: "response_annotation", selectedText: "另一段旧回复", comment: "" },
      ],
    });
    const prompt = fake_agent_state.prompts.at(-1) ?? "";
    expect(prompt).toContain("旧回复片段");
    expect(prompt).toContain("这里需要更准确");
    expect(prompt).toContain("另一段旧回复");
    expect(prompt).not.toContain("response_annotation");
    expect(prompt.endsWith("请按批注修改")).toBe(true);
  });

  it("skill 快照复制 UI 描述，不向调用方暴露内部资源引用", async () => {
    const fixture = await create_service();
    const expected_skills = structuredClone(skill_test_fixture.snapshots);
    const snapshot = fixture.service.get_snapshot();

    snapshot.skills[0]!.displayDescriptions["en-US"] = "污染外部快照";

    expect(fixture.service.get_snapshot().skills).toEqual(expected_skills);
  });

  it("同一对话持续接收技能变化，模型请求只使用当前目录", async () => {
    const fixture = await create_service();
    const chat_id = fixture.service.get_snapshot().chatId;
    const next_skills = [
      ...skill_test_fixture.skills,
      {
        ...skill_test_fixture.skills[0]!,
        name: "new-skill",
        filePath: `${skill_test_fixture.skill_root}/new-skill/SKILL.md`,
      },
    ];
    skill_test_fixture.loader.mockReturnValue(next_skills);
    await fixture.skills.refresh();
    expect(fixture.service.get_snapshot().skills.map(({ name }) => name)).toContain("new-skill");
    expect(fixture.service.get_snapshot()).toMatchObject({ chatId: chat_id, entries: [] });
    expect(change_calls(fixture.publish)).toContainEqual([
      "agent.chat_event",
      expect.objectContaining({
        type: "skills_changed",
        skills: expect.arrayContaining([expect.objectContaining({ name: "new-skill" })]),
      }),
    ]);

    await fixture.service.send_message({ text: '@skill("new-skill") 开始', attachments: [] });
    await wait_for_idle(fixture.service);
    expect(fake_agent_state.system_prompts.at(-1)).toContain("<name>new-skill</name>");

    skill_test_fixture.loader.mockReturnValue(skill_test_fixture.skills);
    await fixture.skills.refresh();
    expect(fixture.service.get_snapshot().skills.map(({ name }) => name)).not.toContain(
      "new-skill",
    );
    await fixture.service.send_message({ text: "继续", attachments: [] });
    await wait_for_idle(fixture.service);
    expect(fake_agent_state.system_prompts.at(-1)).not.toContain("<name>new-skill</name>");
    expect(fixture.service.get_snapshot().chatId).toBe(chat_id);

    await fixture.service.reset();
    expect(fixture.service.get_snapshot().skills.map(({ name }) => name)).not.toContain(
      "new-skill",
    );
    skill_test_fixture.loader.mockReturnValue(next_skills);
    await fixture.skills.refresh();
    expect(fixture.service.get_snapshot().skills.map(({ name }) => name)).toContain("new-skill");
  });

  it.each(["success", "failure", "stop"] as const)(
    "工作区 %s 收尾后刷新技能，下一请求消费新目录",
    async (outcome) => {
      const fixture = await create_service();
      fake_agent_state.mode = "tool_only";
      fixture.read_items.mockImplementation(() => {
        skill_test_fixture.loader.mockReturnValue([
          ...skill_test_fixture.skills,
          { ...skill_test_fixture.skills[0]!, name: "installed-skill" },
        ]);
        if (outcome === "stop") void fixture.service.stop();
        if (outcome === "failure") throw new Error("程序写入后失败");
        return [];
      });
      await fixture.service.send_message({ text: "安装技能", attachments: [] });
      await wait_for_idle(fixture.service);
      expect(fixture.service.get_snapshot().skills.map(({ name }) => name)).toContain(
        "installed-skill",
      );
      if (outcome !== "stop") {
        expect(fake_agent_state.system_prompts.at(-1)).toContain("<name>installed-skill</name>");
      }
      expect(fixture.runtime_gate.get_snapshot().owner).toBeNull();
    },
  );

  it("模型请求在异步准备完成后消费当前目录", async () => {
    const fixture = await create_service();
    skill_test_fixture.loader.mockReturnValue([]);
    fake_agent_state.hold_auth = true;
    const sending = fixture.service.send_message({ text: "开始", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_auth).not.toBeNull());
    expect(fixture.service.get_snapshot().skills).toEqual([]);
    skill_test_fixture.loader.mockReturnValue(skill_test_fixture.skills);
    await fixture.skills.refresh();
    expect(fixture.service.get_snapshot().skills).toEqual(skill_test_fixture.snapshots);
    fake_agent_state.release_auth?.();
    await sending;
    await wait_for_idle(fixture.service);
    expect(fake_agent_state.system_prompts.at(-1)).toContain("<available_skills>");
    await fixture.service.reset();
    expect(fixture.service.get_snapshot().skills).toEqual(skill_test_fixture.snapshots);
  });

  it.each(["failure", "stop", "reset"] as const)(
    "首次附件准备被 %s 中断后，重试使用当前技能",
    async (interruption) => {
      const image = {
        data: "prepared",
        mimeType: "image/webp" as const,
        width: 1,
        height: 1,
        originalWidth: 1,
        originalHeight: 1,
      };
      let resolve_image!: (value: typeof image) => void;
      let reject_image!: (error: Error) => void;
      const pending_image = new Promise<typeof image>((resolve, reject) => {
        resolve_image = resolve;
        reject_image = reject;
      });
      const images = { clear: vi.fn(), prepare: vi.fn(async () => image) };
      images.prepare.mockImplementationOnce(() => pending_image);
      const { service, skills } = await create_service(
        true,
        undefined,
        undefined,
        undefined,
        images,
      );
      const sending = service.send_message({ text: "图片", attachments: [uploaded_file("raw")] });
      const rejected =
        interruption === "failure"
          ? expect(sending).rejects.toThrow("图片准备失败")
          : expect(sending).rejects.toMatchObject({ code: "runtime.cancelled" });
      await vi.waitFor(() => expect(images.prepare).toHaveBeenCalled());
      skill_test_fixture.loader.mockReturnValue([]);
      await skills.refresh();
      expect(service.get_snapshot().skills).toEqual([]);
      let reset: Promise<unknown> | undefined;
      if (interruption === "failure") reject_image(new Error("图片准备失败"));
      else {
        if (interruption === "stop") await service.stop();
        else reset = service.reset();
        resolve_image(image);
      }
      await rejected;
      await reset;
      expect(service.get_snapshot()).toMatchObject({ entries: [], skills: [] });
      await service.send_message({ text: "重试", attachments: [] });
      await wait_for_idle(service);
      expect(fake_agent_state.system_prompts.at(-1)).not.toContain("<available_skills>");
    },
  );

  it("各类技能引用按用户正文完整传给模型和公开时间线", async () => {
    const fixture = await create_service();
    const text = [
      '@skill("corpus-search") @skill("glossary-audit") @skill("internal-guidance")',
      '@skill("glossary-audit") @skill("unknown") @unknown(reference) @glossary-audit',
      String.raw`\@skill(\"glossary-audit\") 只讨论语法`,
    ].join("\n");

    await fixture.service.send_message({ text, attachments: [] });
    await wait_for_idle(fixture.service);

    expect(fake_agent_state.prompts.at(-1)).toBe(text);
    expect(fixture.service.get_snapshot().entries[0]).toMatchObject({ text });
  });

  it("模型回合从 running 回到 idle，并由条目保存成功终态", async () => {
    const { service, publish } = await create_service();

    await service.send_message({
      text: "开始",
      attachments: [uploaded_file("webp-image")],
    });
    expect(service.get_snapshot().state).toBe("running");
    expect(service.get_snapshot().entries[0]).toMatchObject({
      kind: "user_message",
      endedAt: null,
    });
    await wait_for_idle(service);

    expect_agent_system_prompt(fake_agent_state.system_prompts.at(-1));
    expect(service.get_snapshot()).toMatchObject({
      state: "idle",
      entries: [
        {
          kind: "user_message",
          text: "开始",
          attachments: [uploaded_file("webp-image")],
          status: "success",
          endedAt: expect.any(Number),
        },
        {
          kind: "assistant_message",
          parts: [{ kind: "text", text: "已完成" }],
          status: "success",
        },
      ],
    });
    const round_end_index = change_calls(publish).findIndex(([, event]) => {
      const entry = "entry" in event ? event.entry : undefined;
      return (
        event["type"] === "entry_upsert" &&
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        (entry as JsonRecord)["kind"] === "user_message" &&
        typeof (entry as JsonRecord)["endedAt"] === "number"
      );
    });
    const idle_index = change_calls(publish).findIndex(
      ([, event]) => event["type"] === "chat_status" && event["state"] === "idle",
    );
    expect(round_end_index).toBeGreaterThan(-1);
    expect(idle_index).toBeGreaterThan(round_end_index);
  });

  it("显示精度相同的速度不重复发布，但每个增量仍参与统计", async () => {
    vi.useFakeTimers();
    const { service, publish } = await create_service();
    fake_agent_state.mode = "streaming";
    fake_agent_state.stream_token_size = 1;
    fake_agent_state.stream_tokens_per_second = 10;
    const measure = AgentTokenSpeed.prototype.measure;
    let measurements = 0;
    const record_spy = vi.spyOn(AgentTokenSpeed.prototype, "record");
    const spy = vi.spyOn(AgentTokenSpeed.prototype, "measure").mockImplementation(function (
      this: AgentTokenSpeed,
      now,
    ) {
      measure.call(this, now);
      return 99.991 + (++measurements % 2) * 0.001;
    });
    try {
      await service.send_message({ text: "开始", attachments: [] });
      await vi.runAllTimersAsync();
      await wait_for_idle(service);
      const speeds = change_calls(publish).flatMap(([, payload]) => {
        const event = payload as PublishedChange;
        return event.type === "token_speed" ? [event.tokenSpeed?.tokensPerSecond ?? null] : [];
      });
      expect(measurements).toBeGreaterThan(1);
      expect(measurements).toBeLessThan(record_spy.mock.calls.length);
      expect(speeds).toEqual([99.99, null]);
    } finally {
      spy.mockRestore();
      record_spy.mockRestore();
    }
  });

  it("高频助手增量合并发布，终态保留完整正文和条目身份", async () => {
    vi.useFakeTimers();
    const { service, publish } = await create_service();
    fake_agent_state.mode = "streaming";
    fake_agent_state.stream_token_size = 1;
    fake_agent_state.stream_tokens_per_second = 40;
    const received_deltas = vi.spyOn(AgentTokenSpeed.prototype, "record"); // 此场景只含正文，计数入口接收每个原始增量。

    await service.send_message({ text: "开始", attachments: [] });
    await vi.runAllTimersAsync();
    await wait_for_idle(service);

    const events = change_calls(publish).map(([, payload]) => payload as PublishedChange);
    const assistant_entries = events.flatMap((event) =>
      event.type === "entry_upsert" && event.entry.kind === "assistant_message"
        ? [event.entry]
        : [],
    );
    const running_entries = assistant_entries.filter((entry) => entry.status === "running");
    const final_text = "abcdefghijklmnopqrstuvwxabcdefghijklmnopqrstuvwx";
    expect(running_entries.length).toBeGreaterThan(0);
    expect(running_entries.length).toBeLessThan(received_deltas.mock.calls.length);
    expect(
      running_entries.every(
        ({ parts }) =>
          parts.length === 1 && parts[0]?.kind === "text" && final_text.startsWith(parts[0].text),
      ),
    ).toBe(true);
    expect(
      running_entries
        .slice(1)
        .every(
          (entry, index) =>
            entry.parts[0]!.text.length >= running_entries[index]!.parts[0]!.text.length,
        ),
    ).toBe(true);
    expect(new Set(assistant_entries.map((entry) => entry.id)).size).toBe(1);
    expect(assistant_entries.at(-1)).toMatchObject({
      parts: [{ kind: "text", text: final_text }],
      status: "success",
    });
    const final_assistant_index = events.findLastIndex(
      (event) =>
        event.type === "entry_upsert" &&
        event.entry.kind === "assistant_message" &&
        event.entry.status === "success",
    );
    const final_user_index = events.findLastIndex(
      (event) =>
        event.type === "entry_upsert" &&
        event.entry.kind === "user_message" &&
        event.entry.status === "success",
    );
    expect(final_user_index).toBeGreaterThan(final_assistant_index);
    expect(service.get_snapshot().entries.at(-1)).toEqual(assistant_entries.at(-1));
  });

  it("从真实 Agent 消息历史发布上下文用量，并在重置时清空", async () => {
    const { service, publish } = await create_service();
    expect(service.get_snapshot().context).toEqual({
      tokens: null,
      compactable: false,
      limits: null,
    });

    await service.send_message({ text: "x".repeat(400), attachments: [] });
    await wait_for_idle(service);

    const context_events = change_calls(publish)
      .map(([, event]) => event)
      .filter((event) => event["type"] === "context");
    expect(context_events[0]).toEqual({
      type: "context",
      revision: expect.any(Number),
      context: {
        tokens: expect.any(Number),
        compactable: false,
        limits: { context_window: expect.any(Number), max_output_tokens: expect.any(Number) },
      },
    });
    expect(service.get_snapshot().context.tokens ?? 0).toBeGreaterThan(0);
    expect((context_events.at(-1)?.["context"] as JsonRecord | undefined)?.["tokens"]).toBe(
      service.get_snapshot().context.tokens,
    );

    await expect(service.reset()).resolves.toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot().context).toEqual({
      tokens: null,
      compactable: false,
      limits: null,
    });
    expect(publish).toHaveBeenLastCalledWith(
      "agent.chat_event",
      expect.objectContaining({ type: "snapshot_seed", snapshot: service.get_snapshot() }),
    );
  });

  it("同一对话在下一轮完整采用最新容量设置", async () => {
    const { service } = await create_service();
    await service.send_message({ text: "第一轮", attachments: [] });
    await wait_for_idle(service);

    fake_agent_state.context_window = 400_000;
    fake_agent_state.max_tokens = 50_000;
    await service.send_message({ text: "第二轮", attachments: [] });
    await wait_for_idle(service);
    expect(fake_agent_state.request_model_limits).toEqual([
      { contextWindow: 288_000, maxTokens: 32_000 },
      { contextWindow: 400_000, maxTokens: 50_000 },
    ]);
  });

  it("同一对话缩小容量后按新阈值压缩既有历史", async () => {
    const { service } = await create_service();
    for (const round of [1, 2, 3, 4]) {
      await service.send_message({
        text: `第${round.toString()}轮${"x".repeat(40_000)}`,
        attachments: [],
      });
      await wait_for_idle(service);
    }
    expect(fake_agent_state.request_kinds).not.toContain("summary");

    fake_agent_state.context_window = TEST_COMPACTION_CONTEXT_WINDOW;
    await service.send_message({ text: "继续", attachments: [] });
    await wait_for_idle(service);

    expect(fake_agent_state.request_kinds).toContain("summary");
    expect(
      JSON.stringify(
        fake_agent_state.model_contexts.at(-1)?.find((message) => message.role !== "system"),
      ),
    ).toContain("压缩摘要");
  });

  it("按上游顺序流式公开可见思考与正文，并隔离空白、脱敏内容和签名", async () => {
    vi.useFakeTimers();
    const { service, publish } = await create_service();
    fake_agent_state.mode = "thinking";
    fake_agent_state.stream_token_size = 1;
    fake_agent_state.stream_tokens_per_second = 10;

    await service.send_message({ text: "开始", attachments: [] });
    await vi.runAllTimersAsync();
    await wait_for_idle(service);
    const snapshot = service.get_snapshot();

    expect(snapshot.entries.at(-1)).toMatchObject({
      kind: "assistant_message",
      parts: [
        { kind: "thinking", text: "检查术语\n逐项核对" },
        { kind: "text", text: "已完成" },
      ],
      status: "success",
    });
    const running_assistant_entries = change_calls(publish).flatMap(([, payload]) => {
      const event = payload as PublishedChange;
      return event.type === "entry_upsert" &&
        event.entry.kind === "assistant_message" &&
        event.entry.status === "running"
        ? [event.entry]
        : [];
    });
    expect(running_assistant_entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          parts: [{ kind: "thinking", text: "检查术语\n逐项核对" }],
        }),
      ]),
    );
    expect(JSON.stringify(snapshot)).not.toContain("private-visible");
    expect(JSON.stringify(snapshot)).not.toContain("private-redacted");
    expect(JSON.stringify(publish.mock.calls)).not.toContain("private-visible");
    expect(JSON.stringify(publish.mock.calls)).not.toContain("private-redacted");
  });

  it("工具等待保留最近速度，失败继续先恢复均速，新回合保留历史结果", async () => {
    const { service, publish, runtime_gate } = await create_service();
    fake_agent_state.mode = "tools_error";
    fake_agent_state.hold_tool_execution = true;
    await service.send_message({ text: "查询", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
    const round_id = service.get_snapshot().entries[0]!.id;
    const waiting_speed = service.get_snapshot().tokenSpeed;
    expect(waiting_speed).toEqual({ roundId: round_id, tokensPerSecond: expect.any(Number) });
    const live_events = change_calls(publish).flatMap(([, payload]) => {
      const event = payload as PublishedChange;
      return event.type === "token_speed" ? [event.tokenSpeed] : [];
    });
    expect(live_events.at(-1)).toEqual(waiting_speed);
    expect(live_events).not.toContain(null);
    fake_agent_state.release_tool_execution?.();
    await wait_for_idle(service);
    const failed_round = service
      .get_snapshot()
      .entries.find(
        (entry): entry is AgentEntry & { kind: "user_message"; delivery: "round" } =>
          entry.kind === "user_message" && entry.delivery === "round",
      )!;
    expect(failed_round).toMatchObject({
      status: "error",
      averageTokensPerSecond: expect.any(Number),
      failure: { status: null, detail: "request failed" },
    });
    expect(service.get_snapshot().tokenSpeed).toBeNull();
    expect(change_calls(publish)).toContainEqual([
      "agent.chat_event",
      expect.objectContaining({ type: "entry_upsert", entry: failed_round }),
    ]);

    fake_agent_state.mode = "pending";
    fake_agent_state.hold_idle = true;
    const continue_event_start = change_calls(publish).length;
    await service.continue_chat({});
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    const resumed_speed = service.get_snapshot().tokenSpeed;
    expect(resumed_speed).toEqual({
      roundId: round_id,
      tokensPerSecond: Number(failed_round.averageTokensPerSecond!.toFixed(2)),
    });
    const continue_events = change_calls(publish)
      .slice(continue_event_start)
      .map(([, event]) => event as PublishedChange);
    const speed_index = continue_events.findIndex((event) => event.type === "token_speed");
    const running_index = continue_events.findIndex(
      (event) =>
        event.type === "entry_upsert" &&
        event.entry.id === round_id &&
        event.entry.status === "running",
    );
    expect(speed_index).toBeGreaterThanOrEqual(0);
    expect(running_index).toBeGreaterThan(speed_index);
    expect(service.get_snapshot().entries[0]).toMatchObject({
      id: round_id,
      status: "running",
      averageTokensPerSecond: null,
    });
    await service.stop();
    fake_agent_state.hold_idle = false;
    fake_agent_state.release_pending?.();
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());
    const stopped_round = service.get_snapshot().entries[0]!;
    expect(stopped_round).toMatchObject({
      status: "stopped",
      averageTokensPerSecond: failed_round.averageTokensPerSecond,
    });
    await service.send_message({ text: "新回合", attachments: [] });
    expect(service.get_snapshot().tokenSpeed).toBeNull();
    expect(service.get_snapshot().entries[0]).toEqual(stopped_round);
    expect(service.get_snapshot().entries.at(-1)).toMatchObject({
      delivery: "round",
      averageTokensPerSecond: null,
    });
    await service.reset();
    expect(service.get_snapshot()).toMatchObject({ entries: [], tokenSpeed: null });
  });

  it("纯工具调用消息仍统计生成速度且不产生空 assistant 条目", async () => {
    const { service } = await create_service();
    fake_agent_state.mode = "tool_only";

    await service.send_message({ text: "查询", attachments: [] });
    await wait_for_idle(service);

    expect(service.get_snapshot().entries.map((entry) => entry.kind)).toEqual([
      "user_message",
      "tool_call",
    ]);
    expect(service.get_snapshot().entries[0]).toMatchObject({
      averageTokensPerSecond: expect.any(Number),
    });
    expect(service.get_snapshot().tokenSpeed).toBeNull();
  });

  it("重置期间的工具终帧归入旧会话，新会话使用独立日志身份", async () => {
    const { service, log_append } = await create_service();
    fake_agent_state.mode = "tool_only";
    fake_agent_state.hold_tool_execution = true;
    await service.send_message({ text: "旧任务", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
    const started = log_append.mock.calls
      .map(([payload]) => payload.content)
      .find((content) => content.event === "tool_start");
    const reset = service.reset();
    expect(service.get_snapshot().entries).toEqual([]);
    expect(log_append.mock.calls.some(([payload]) => payload.content.event === "run_end")).toBe(
      false,
    );
    fake_agent_state.release_tool_execution?.();
    await reset;
    const records = log_append.mock.calls.map(([payload]) => payload.content);
    expect(records.filter((content) => content.event === "tool_end")).toEqual([
      expect.objectContaining({
        runtime_id: started.runtime_id,
        run_id: started.run_id,
        tool_call_id: started.tool_call_id,
        ended_at: expect.any(String),
      }),
    ]);
    expect(records.filter((content) => content.event === "run_end")).toEqual([
      expect.objectContaining({
        runtime_id: started.runtime_id,
        run_id: started.run_id,
        status: "stopped",
      }),
    ]);
    fake_agent_state.mode = "success";
    await service.send_message({ text: "新任务", attachments: [] });
    await wait_for_idle(service);
    const latest = log_append.mock.calls.at(-1)?.[0].content;
    expect(latest).toMatchObject({ event: "run_end", status: "success" });
    expect(latest.runtime_id).not.toBe(started.runtime_id);
  });

  it("成功工具与 SDK Schema 失败都记录完整 start/end", async () => {
    const { service, log_append } = await create_service();
    fake_agent_state.mode = "tool_only";
    await service.send_message({ text: "成功查询", attachments: [] });
    await wait_for_idle(service);

    fake_agent_state.mode = "invalid_tool";
    await service.send_message({ text: "非法查询", attachments: [] });
    await wait_for_idle(service);

    const records = log_append.mock.calls
      .map(([payload]) => payload.content as AgentLogContent)
      .filter((record) => record.event === "tool_start" || record.event === "tool_end");
    expect(records.filter((record) => record.tool_call_id === "tool-only")).toEqual([
      expect.objectContaining({ event: "tool_start" }),
      expect.objectContaining({
        event: "tool_end",
        status: "success",
        duration_ms: expect.any(Number),
      }),
    ]);
    expect(records.filter((record) => record.tool_call_id === "schema-invalid")).toEqual([
      expect.objectContaining({ event: "tool_start" }),
      expect.objectContaining({ event: "tool_end", status: "error" }),
    ]);
    expect(
      records.find(
        (record) => record.tool_call_id === "schema-invalid" && record.event === "tool_end",
      ),
    ).not.toHaveProperty("duration_ms");
  });

  it("工具执行体在 running 事件获得发送轮次后才开始", async () => {
    const { service, publish, read_items } = await create_service();
    fake_agent_state.mode = "tool_only";
    let running_event_send_turn_completed = false;
    let tool_started_before_running_turn = false;
    // publish 的下一轮代表本地 SSE 获得写出机会。工具执行体不得抢在它之前。
    publish.mockImplementation((_topic, payload) => {
      for (const event of unpack_event(payload)) {
        if (
          event.type === "entry_upsert" &&
          event.entry.kind === "tool_call" &&
          event.entry.status === "running"
        ) {
          setImmediate(() => {
            running_event_send_turn_completed = true;
          });
        }
      }
    });
    read_items.mockImplementation(() => {
      tool_started_before_running_turn = !running_event_send_turn_completed;
      return [];
    });

    await service.send_message({ text: "查询", attachments: [] });
    await wait_for_idle(service);

    expect(tool_started_before_running_turn).toBe(false);
    expect(read_items).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "多个文本块", texts: ["第一块", '{"second":2}\n', ""] },
    { label: "无文本块", texts: [] },
  ])("工具终帧将 $label 原样投影到事件和快照", async ({ texts }) => {
    const content: (TextContent | ImageContent)[] = [
      ...texts.map((text): TextContent => ({ type: "text", text })),
      { type: "image", data: "image-fixture", mimeType: "image/webp" },
    ];
    const create_tools = workspace_tools.create_agent_workspace_run_tool;
    const mock = vi
      .spyOn(workspace_tools, "create_agent_workspace_run_tool")
      .mockImplementation((options) => ({
        ...create_tools(options),
        execute: async () => ({ output: content, details: {} }),
      }));
    try {
      const { service, publish } = await create_service();
      fake_agent_state.mode = "tool_only";
      await service.send_message({ text: "查询", attachments: [] });
      await wait_for_idle(service);
      expect(service.get_snapshot().entries).toContainEqual(
        expect.objectContaining({
          kind: "tool_call",
          status: "success",
          output: texts,
        }),
      );
      expect(change_calls(publish)).toContainEqual([
        "agent.chat_event",
        expect.objectContaining({
          type: "entry_upsert",
          entry: expect.objectContaining({ kind: "tool_call", status: "success", output: texts }),
        }),
      ]);
    } finally {
      mock.mockRestore();
    }
  });

  it("模型回合按 user、assistant、tool_call、assistant 的真实时序追加条目", async () => {
    const { service, publish } = await create_service();
    fake_agent_state.mode = "tools";

    await service.send_message({ text: "查询", attachments: [] });
    await wait_for_idle(service);
    expect(change_calls(publish)).toContainEqual([
      "agent.chat_event",
      expect.objectContaining({
        type: "entry_upsert",
        entry: expect.objectContaining({
          kind: "tool_call",
          id: expect.stringMatching(/:tool-1$/u),
          status: "running",
          toolName: "workspace_run",
          input: JSON.stringify({ script: FAKE_WORKSPACE_SCRIPT }),
          output: null,
        }),
      }),
    ]);
    const published_tool_entries = change_calls(publish)
      .flatMap(([, payload]) => {
        const entry = "entry" in payload ? payload.entry : undefined;
        return typeof entry === "object" && entry !== null && !Array.isArray(entry)
          ? [entry as JsonRecord]
          : [];
      })
      .filter((entry) => entry["kind"] === "tool_call");
    expect(published_tool_entries).toHaveLength(2);
    expect(
      published_tool_entries.every(
        (entry) =>
          !("args" in entry) &&
          !("details" in entry) &&
          typeof entry["input"] === "string" &&
          "output" in entry,
      ),
    ).toBe(true);
    const published_events = change_calls(publish).map(([, payload]) => payload);
    const first_tool_success_index = published_events.findIndex((event) => {
      const entry = "entry" in event ? event.entry : undefined;
      return (
        event["type"] === "entry_upsert" &&
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        (entry as JsonRecord)["kind"] === "tool_call" &&
        (entry as JsonRecord)["status"] === "success"
      );
    });
    const next_assistant_index = published_events.findIndex((event, index) => {
      const entry = "entry" in event ? event.entry : undefined;
      return (
        index > first_tool_success_index &&
        event["type"] === "entry_upsert" &&
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        (entry as JsonRecord)["kind"] === "assistant_message"
      );
    });
    const tool_result_usage_index = published_events.findIndex(
      (event, index) =>
        index > first_tool_success_index &&
        index < next_assistant_index &&
        event["type"] === "context",
    );
    expect(first_tool_success_index).toBeGreaterThan(-1);
    expect(next_assistant_index).toBeGreaterThan(first_tool_success_index);
    expect(tool_result_usage_index).toBeGreaterThan(first_tool_success_index);
  });

  it("真实 Agent 将流终态错误封口到轮次，并让 prompt 正常结束", async () => {
    const { service, log_append } = await create_service();
    fake_agent_state.mode = "error";

    await service.send_message({
      text: "开始",
      attachments: [uploaded_file("webp-image")],
    });
    await wait_for_idle(service);

    expect(
      log_append.mock.calls
        .map(([payload]) => payload)
        .filter((payload) => payload.error !== undefined),
    ).toMatchObject([
      {
        level: "error",
        content: {
          event: "run_end",
          status: "error",
          chat_id: expect.any(String),
          run_id: expect.any(String),
        },
        error: { message: "request failed" },
      },
    ]);
    expect(service.get_snapshot()).toMatchObject({
      state: "idle",
      entries: [
        {
          kind: "user_message",
          text: "开始",
          attachments: [uploaded_file("webp-image")],
          status: "error",
          endedAt: expect.any(Number),
        },
      ],
    });
  });

  it("产品会话身份跨修订和换模保留，reset 与工程切换后更换", async () => {
    const fixture = await create_service();
    const { service } = fixture;
    await service.send_message({ text: "原任务", attachments: [] });
    await wait_for_idle(service);
    const identity = service.get_snapshot().chatId;
    const user = service.get_snapshot().entries.findLast((entry) => entry.kind === "user_message");
    if (user === undefined) throw new Error("缺少 user 条目");
    await service.revise_round({
      entryId: user.id,
      message: { text: user.text, attachments: [] },
    });
    await wait_for_idle(service);
    fixture.select_agent_model("next");
    await service.send_message({ text: "继续", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().chatId).toBe(identity);

    await service.reset();
    await service.send_message({ text: "新对话", attachments: [] });
    await wait_for_idle(service);
    const reset_identity = service.get_snapshot().chatId;
    expect(reset_identity).not.toBe(identity);

    await fixture.session_state.mark_loaded("next.lg");
    await service.send_message({ text: "新工程", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().chatId).not.toBe(reset_identity);
  });

  it("以相同 user 输入修订轮次时删除旧尝试并重新调用模型", async () => {
    const { service } = await create_service();
    await service.send_message({ text: "原任务", attachments: [] });
    await wait_for_idle(service);
    const user = service.get_snapshot().entries.find((entry) => entry.kind === "user_message");
    if (user === undefined) throw new Error("缺少 user 条目");

    await service.revise_round({
      entryId: user.id,
      message: { text: user.text, attachments: user.attachments },
    });
    await wait_for_idle(service);

    const snapshot = service.get_snapshot();
    expect(snapshot.entries.filter((entry) => entry.kind === "user_message")).toHaveLength(1);
    expect(snapshot.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "user_message", text: "原任务", status: "success" }),
        expect.objectContaining({ kind: "assistant_message", status: "success" }),
      ]),
    );
    expect(fake_agent_state.prompts).toEqual(["原任务", "原任务"]);
    expect(
      fake_agent_state.model_contexts
        .at(-1)
        ?.filter(
          (message) => message.role === "user" && JSON.stringify(message).includes("原任务"),
        ),
    ).toHaveLength(1);
  });

  it("修订历史后保留整个产品对话的累计用量，重置时清零", async () => {
    const { service, publish } = await create_service();
    await service.send_message({ text: "原任务", attachments: [] });
    await wait_for_idle(service);
    const user = service.get_snapshot().entries.find((entry) => entry.kind === "user_message");
    if (user === undefined) throw new Error("缺少 user 条目");
    const first_usage = service.get_snapshot().usage;
    expect(first_usage.input).toBeGreaterThan(0);
    expect(first_usage.output).toBeGreaterThan(0);

    await service.revise_round({
      entryId: user.id,
      message: { text: "重试任务", attachments: [] },
    });
    await wait_for_idle(service);
    const revised_usage = service.get_snapshot().usage;
    expect(revised_usage.input).toBeGreaterThan(first_usage.input);
    expect(revised_usage.output).toBe(first_usage.output * 2);
    expect(revised_usage.cacheWrite).toBeGreaterThan(first_usage.cacheWrite);
    expect(change_calls(publish).some(([, event]) => event["type"] === "usage")).toBe(true);

    const revised_user = service
      .get_snapshot()
      .entries.find((entry) => entry.kind === "user_message");
    if (revised_user === undefined) throw new Error("缺少修订后的 user 条目");
    await service.revise_round({
      entryId: revised_user.id,
      message: { text: "再次重试", attachments: [] },
    });
    await wait_for_idle(service);
    expect(service.get_snapshot().usage.output).toBe(first_usage.output * 3);

    await service.reset();
    expect(service.get_snapshot().usage).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it("恢复失败轮次时保留公开工具历史，并以隐藏消息继续原 user", async () => {
    const { service } = await create_service(true);
    fake_agent_state.mode = "tools_error";
    await service.send_message({ text: "原任务", attachments: [] });
    await wait_for_idle(service);
    const failed_entries = service.get_snapshot().entries;
    const failed_user = failed_entries.find((entry) => entry.kind === "user_message");
    const failed_assistant = failed_entries.findLast(
      (entry) => entry.kind === "assistant_message" && entry.status === "error",
    );
    const failed_tool_ids = failed_entries
      .filter((entry) => entry.kind === "tool_call")
      .map((entry) => entry.id);
    if (
      failed_user === undefined ||
      failed_assistant === undefined ||
      failed_tool_ids.length === 0
    ) {
      throw new Error("缺少失败轮次条目");
    }

    fake_agent_state.mode = "success";
    await expect(service.continue_chat({})).resolves.toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot().state).toBe("running");
    await wait_for_idle(service);

    const snapshot = service.get_snapshot();
    expect(snapshot.entries.filter((entry) => entry.kind === "user_message")).toEqual([
      expect.objectContaining({ id: failed_user.id, text: "原任务", status: "success" }),
    ]);
    expect(snapshot.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: failed_assistant.id, status: "error" }),
        expect.objectContaining({ kind: "assistant_message", status: "success" }),
      ]),
    );
    expect(
      snapshot.entries.filter((entry) => entry.kind === "tool_call").map((entry) => entry.id),
    ).toEqual(failed_tool_ids);
    expect(fake_agent_state.prompts.at(-1)).toBe("继续");
    expect(
      fake_agent_state.model_contexts.at(-1)?.some((message) => message.role === "toolResult"),
    ).toBe(true);
  });

  it("修改中间轮次 user 后保留前缀，替换目标及后续轮次并重新调用模型", async () => {
    const { service } = await create_service();
    for (const text of ["第一轮", "原输入", "第三轮"]) {
      if (text === "原输入") fake_agent_state.mode = "pending";
      await service.send_message({ text, attachments: [] });
      if (text === "原输入") {
        await service.send_message({ text: "旧轮次插队消息", attachments: [] });
        const queued = service.get_snapshot().inputQueue.items[0]!;
        await vi.waitFor(() => expect(service.get_snapshot().inputQueue.canSendNow).toBe(true));
        await service.send_queued_message({ id: queued.id });
        fake_agent_state.mode = "success";
        fake_agent_state.release_pending?.();
      }
      await wait_for_idle(service);
    }
    const before = service.get_snapshot().entries;
    expect(before).toContainEqual(
      expect.objectContaining({ text: "旧轮次插队消息", delivery: "steer" }),
    );
    const user = before.find((entry) => entry.kind === "user_message" && entry.text === "原输入");
    const old_assistant = before.find((entry) => entry.kind === "assistant_message");
    if (user === undefined || old_assistant === undefined) throw new Error("缺少历史轮次条目");
    const prefix = before.slice(0, before.indexOf(user));

    await expect(
      service.revise_round({
        entryId: old_assistant.id,
        message: { text: "旧回复修订", attachments: [] },
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    await service.revise_round({
      entryId: user.id,
      message: { text: "新输入", attachments: [uploaded_file("new-image")] },
    });
    await wait_for_idle(service);

    const entries = service.get_snapshot().entries;
    expect(entries.slice(0, prefix.length)).toEqual(prefix);
    expect(entries.filter((entry) => entry.kind === "user_message")).toEqual([
      expect.objectContaining({ text: "第一轮" }),
      expect.objectContaining({
        text: "新输入",
        attachments: [uploaded_file("new-image")],
        status: "success",
      }),
    ]);
    expect(fake_agent_state.prompts.at(-1)).toContain("新输入");
    const context = JSON.stringify(fake_agent_state.model_contexts.at(-1));
    expect(context).toContain("第一轮");
    expect(context).not.toContain("原输入");
    expect(context).not.toContain("第三轮");
    expect(context).not.toContain("旧轮次插队消息");
  });

  it("认证失效时仍可修改最新 assistant，并保留此前完整工具历史", async () => {
    const { service } = await create_service(true);
    fake_agent_state.mode = "tools";
    await service.send_message({ text: "开始", attachments: [] });
    await wait_for_idle(service);
    const assistants = service
      .get_snapshot()
      .entries.filter((entry) => entry.kind === "assistant_message");
    const intermediate_assistant = assistants[0];
    const assistant = assistants.at(-1);
    if (intermediate_assistant === undefined || assistant === undefined) {
      throw new Error("缺少可修改 assistant 条目");
    }
    const calls_before_edit = fake_agent_state.model_call_count;

    await expect(
      service.revise_round({
        entryId: intermediate_assistant.id,
        message: { text: "越过最终输出", attachments: [] },
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "request.validation_failed" }));
    await expect(
      service.revise_round({
        entryId: assistant.id,
        message: {
          text: "",
          attachments: [uploaded_file("image")],
        },
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "request.validation_failed" }));

    fake_agent_state.auth_configured = false;
    await service.revise_round({
      entryId: assistant.id,
      message: { text: "人工修订", attachments: [] },
    });

    expect(fake_agent_state.model_call_count).toBe(calls_before_edit);
    expect(service.get_snapshot().entries.at(-1)).toMatchObject({
      kind: "assistant_message",
      parts: [{ kind: "text", text: "人工修订" }],
      status: "success",
    });

    fake_agent_state.auth_configured = true;
    fake_agent_state.mode = "success";
    await service.send_message({ text: "下一轮", attachments: [] });
    await wait_for_idle(service);
    const next_context = JSON.stringify(fake_agent_state.model_contexts.at(-1));
    expect(next_context).toContain("人工修订");
    expect(next_context).toContain('"role":"toolResult"');
    expect(next_context).not.toContain("查询完成");
  });

  it("过期目标身份拒绝改写当前历史", async () => {
    const { service } = await create_service();
    await service.send_message({ text: "当前任务", attachments: [] });
    await wait_for_idle(service);
    const before = service.get_snapshot();

    await expect(service.continue_chat({})).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );
    await expect(
      service.revise_round({
        entryId: "stale",
        message: { text: "越权修改", attachments: [] },
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "request.validation_failed" }));

    expect(service.get_snapshot()).toEqual(before);
    expect(fake_agent_state.model_call_count).toBe(1);
  });

  it("工程会话切换仍清空会话", async () => {
    const { service, publish, session_state } = await create_service();

    await service.send_message({ text: "开始", attachments: [] });
    await wait_for_idle(service);
    await session_state.mark_loaded("next.lg");

    expect(service.get_snapshot()).toEqual({
      chatId: expect.any(String),
      revision: expect.any(Number),
      state: "idle",
      pendingDecision: null,
      entries: [],
      timeline: { hasEarlier: false, nextCursor: null, rounds: [] },
      skills: skill_test_fixture.snapshots,
      inputQueue: { paused: false, canSendNow: false, items: [] },
      doing: null,
      tokenSpeed: null,
      autoResume: null,
      autoContinue: null,
      context: { tokens: null, compactable: false, limits: null },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    expect(count_published_events(publish, "snapshot_seed")).toBe(1);
  });

  it("脚本阶段即时发布，停止后保留，后续回合去重、更新和清空", async () => {
    const { service, workspace, publish, runtime_gate } = await create_service();
    const run = vi.spyOn(workspace, "run");
    run.mockImplementationOnce(async (_script, signal, doing) => {
      await doing!("基础扫描");
      await wait_for_pending_release(signal);
      return { images: [], execution: workspace_execution() };
    });
    fake_agent_state.mode = "tool_only";
    await service.send_message({ text: "开始长任务", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    expect(service.get_snapshot()).toMatchObject({ state: "running", doing: "基础扫描" });
    expect(change_calls(publish)).toContainEqual([
      "agent.chat_event",
      expect.objectContaining({ type: "doing", doing: "基础扫描" }),
    ]);
    await service.stop();
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());
    expect(service.get_snapshot().doing).toBe("基础扫描");

    const before = count_published_events(publish, "doing");
    run.mockImplementationOnce(async (_script, _signal, doing) => {
      await doing!("基础扫描");
      return { images: [], execution: workspace_execution() };
    });
    await service.send_message({ text: "继续同一阶段", attachments: [] });
    await wait_for_idle(service);
    expect(count_published_events(publish, "doing")).toBe(before);

    run.mockImplementationOnce(async (_script, _signal, doing) => {
      await doing!("核验结果");
      return { images: [], execution: workspace_execution() };
    });
    await service.send_message({ text: "核验", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().doing).toBe("核验结果");
    run.mockImplementationOnce(async (_script, _signal, doing) => {
      await doing!(null);
      return { images: [], execution: workspace_execution() };
    });
    await service.send_message({ text: "完成", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().doing).toBeNull();
    expect(change_calls(publish)).toContainEqual([
      "agent.chat_event",
      expect.objectContaining({ type: "doing", doing: null }),
    ]);
  });

  it.each(["stop", "reset"] as const)("%s 后拒绝已结束脚本的阶段更新", async (boundary) => {
    const { service, workspace, publish, runtime_gate } = await create_service();
    let old_write: ((text: string | null) => Promise<void>) | undefined;
    vi.spyOn(workspace, "run").mockImplementationOnce(async (_script, _signal, doing) => {
      old_write = doing;
      await doing!("基础扫描");
      return { images: [], execution: workspace_execution() };
    });
    fake_agent_state.mode = "tool_only";
    await service.send_message({ text: "开始", attachments: [] });
    // 已结束执行的信号仍有效，拒绝更新必须依靠所属会话和运行世代。
    await wait_for_idle(service);
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());
    if (boundary === "reset") await service.reset();
    else await service.stop();
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());
    const before = change_calls(publish).length;
    await expect(old_write!("迟到更新")).rejects.toThrow();
    expect(change_calls(publish).length).toBe(before);
    expect(service.get_snapshot().doing).toBe(boundary === "reset" ? null : "基础扫描");
  });

  it("执行失败、等待问题和审批均保留模型设置的 `doing` 内容", async () => {
    const { service, workspace } = await create_service();
    vi.spyOn(workspace, "run").mockImplementationOnce(async (_script, _signal, doing) => {
      await doing!("基础扫描");
      throw new Error("工作区执行失败");
    });
    fake_agent_state.mode = "tool_only";
    await service.send_message({ text: "执行工具", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot()).toMatchObject({
      doing: "基础扫描",
      entries: expect.arrayContaining([
        expect.objectContaining({ kind: "tool_call", toolName: "workspace_run", status: "error" }),
      ]),
    });
    fake_agent_state.mode = "tools_error";
    await service.send_message({ text: "模型失败", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().doing).toBe("基础扫描");
    for (const mode of ["question", "write"] as const) {
      fake_agent_state.mode = mode;
      await service.send_message({ text: "等待决定", attachments: [] });
      await vi.waitFor(() => expect(service.get_snapshot().pendingDecision).not.toBeNull());
      expect(service.get_snapshot().doing).toBe("基础扫描");
      const pending = service.get_snapshot().pendingDecision;
      if (pending?.kind === "question")
        await service.resolve_question({ id: pending.id, response: { kind: "cancel" } });
      else if (pending?.kind === "write_approval")
        await service.resolve_write_approval({ id: pending.id, decision: "reject" });
      else throw new Error("缺少待决定请求");
      await wait_for_idle(service);
      expect(service.get_snapshot().doing).toBe("基础扫描");
    }
  });

  it("重置对话、切换工程和销毁会话清空 doing", async () => {
    const { service, workspace, session_state } = await create_service();
    for (const clear of [
      () => service.reset(),
      () => session_state.mark_loaded("next.lg"),
      () => service.dispose(),
    ]) {
      vi.spyOn(workspace, "run").mockImplementationOnce(async (_script, _signal, doing) => {
        await doing!("基础扫描");
        return { images: [], execution: workspace_execution() };
      });
      fake_agent_state.mode = "tool_only";
      await service.send_message({ text: "建立正在处理的内容", attachments: [] });
      await wait_for_idle(service);
      expect(service.get_snapshot().doing).toBe("基础扫描");
      await clear();
      expect(service.get_snapshot().doing).toBeNull();
    }
  });

  it("仅在宿主搜索能力可用时注册 web_search", async () => {
    const web_search = vi.fn<AgentWebSearchPort>(async () => ({
      provider: "exa",
      text: "搜索结果",
    }));
    const { service } = await create_service(true, web_search);

    await service.send_message({ text: "读取网页", attachments: [] });
    await wait_for_idle(service);

    expect(fake_agent_state.tool_names.at(-1)).toContain("web_search");
  });

  it("术语查证开关关闭时不注册 lookup_term，开启后注册", async () => {
    const lookup = vi.fn<AgentTermLookupPort>(async () => ({
      query: "",
      languages: { source: "JA", target: "ZH", isDefault: true },
      results: [],
      attribution: [],
      warnings: [],
      truncated: false,
    }));
    const disabled = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      lookup,
      false,
    );
    disabled.set_term_lookup_enabled(false);
    await disabled.service.send_message({ text: "查询术语", attachments: [] });
    await wait_for_idle(disabled.service);
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("lookup_term");

    const enabled = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      lookup,
    );
    await enabled.service.send_message({ text: "查询术语", attachments: [] });
    await wait_for_idle(enabled.service);
    expect(fake_agent_state.tool_names.at(-1)).toContain("lookup_term");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("宿主提供远程小说端口时注册 novel 工具，端口缺席时不注册", async () => {
    const novel_chapters = vi.fn<AgentNovelChaptersPort>(async () => ({
      origin: "https://n.novelia.cc",
      host: "n.novelia.cc",
      kind: "web",
      title: "测试小说",
      total: 1,
      offset: 0,
      chapters: [
        { index: 1, chapter_id: "c1", volume_id: null, title: "第一章", translated: false },
      ],
    }));
    const { service } = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      novel_chapters,
    );

    await service.send_message({ text: "列出章节", attachments: [] });
    await wait_for_idle(service);

    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_chapters");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_metadata_read");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_chapter_titles_update");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_chapter_import");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_chapter_read");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_source_rebind");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_chapter_upload");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_chapter_line_upload");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_sync_preview");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_sync_apply");

    const with_read = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      novel_chapters,
      undefined,
      async () => ({
        chapter_id: "c1",
        volume_id: null,
        title: "第一章",
        translated: false,
        total_paragraphs: 1,
        offset: 0,
        paragraphs: [{ n: 1, jp: "第一段", zh: null }],
        glossary_id: "no glossary",
        old_glossary_id: null,
        translation_current: false,
        next_offset: null,
        truncated: false,
      }),
    );
    await with_read.service.send_message({ text: "读取章节", attachments: [] });
    await wait_for_idle(with_read.service);

    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_chapter_read");

    const with_sync = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      novel_chapters,
      undefined,
      undefined,
      async () => ({
        chapter_id: "c1",
        volume_id: null,
        title: "第一章",
        translated: false,
        total_paragraphs: 1,
        offset: 0,
        paragraphs: [{ n: 1, jp: "同步后的第一段", zh: null }],
        glossary_id: "no glossary",
        old_glossary_id: null,
        translation_current: false,
        next_offset: null,
        truncated: false,
      }),
    );
    await with_sync.service.send_message({ text: "同步章节", attachments: [] });
    await wait_for_idle(with_sync.service);

    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_chapter_sync");

    const with_import = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      novel_chapters,
      async () => ({
        imported: true,
        asset_path: "测试小说 - 第一章.txt",
        chapter_id: "c1",
        volume_id: null,
        title: "第一章",
        paragraph_count: 1,
        char_count: 3,
        translated: false,
      }),
    );
    await with_import.service.send_message({ text: "导入章节", attachments: [] });
    await wait_for_idle(with_import.service);

    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_chapter_import");

    const novel_sync_preview = vi.fn<AgentNovelSyncPreviewPort>();
    const novel_sync_apply = vi.fn<AgentNovelSyncApplyPort>();
    const with_whole_book_sync = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      novel_chapters,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      novel_sync_preview,
      novel_sync_apply,
    );
    await with_whole_book_sync.service.send_message({ text: "同步整本", attachments: [] });
    await wait_for_idle(with_whole_book_sync.service);

    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_sync_preview");
    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_sync_apply");

    const novel_source_rebind = vi.fn<AgentNovelSourceRebindPort>();
    const novel_chapter_upload = vi.fn<AgentNovelChapterUploadPort>();
    const novel_chapter_line_upload = vi.fn<AgentNovelChapterLineUploadPort>();
    const with_uploads = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      novel_chapters,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      novel_source_rebind,
      novel_chapter_upload,
      novel_chapter_line_upload,
    );
    await with_uploads.service.send_message({ text: "上传章节", attachments: [] });
    await wait_for_idle(with_uploads.service);

    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_source_rebind");
    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_chapter_upload");
    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_chapter_line_upload");
  });

  it("远程元数据端口存在时分别注册读取与章节标题工具", async () => {
    const read_metadata = vi.fn<AgentNovelMetadataReadPort>();
    const update_titles = vi.fn<AgentNovelChapterTitlesUpdatePort>();

    const read_only = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      read_metadata,
    );
    await read_only.service.send_message({ text: "读取元数据", attachments: [] });
    await wait_for_idle(read_only.service);
    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_metadata_read");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_chapter_titles_update");

    const update_only = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      update_titles,
    );
    await update_only.service.send_message({ text: "更新标题", attachments: [] });
    await wait_for_idle(update_only.service);
    expect(fake_agent_state.tool_names.at(-1)).toContain("novel_chapter_titles_update");
    expect(fake_agent_state.tool_names.at(-1)).not.toContain("novel_metadata_read");
  });

  it("远程元数据读取与章节标题写入工具在 Agent 回合内调用端口", async () => {
    fake_agent_state.mode = "novel_metadata";
    const read_metadata = vi.fn<AgentNovelMetadataReadPort>(async () => ({
      origin: "https://n.novelia.cc",
      host: "n.novelia.cc",
      kind: "web",
      revision: "rev-1",
      novel: {
        title_jp: "作品",
        title_zh: "作品中文",
        type: "连载中",
        total_characters: 100,
        chapter_count: 1,
        separator_count: 0,
      },
      toc: {
        total: 1,
        offset: 0,
        limit: 100,
        entries: [
          {
            position: 1,
            title_jp: "一",
            title_zh: "一中文",
            chapter_id: "c1",
            create_at: 1710000000,
          },
        ],
        next_offset: null,
        truncated: false,
      },
      volumes: null,
      volume_files: null,
    }));
    const update_titles = vi.fn<AgentNovelChapterTitlesUpdatePort>(async () => ({
      updated: true,
      revision: "rev-2",
      chapters: [{ chapter_id: "c1", title_jp: "一", title_zh: "一 新中文" }],
    }));
    const { service } = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      read_metadata,
      update_titles,
    );

    await service.send_message({ text: "更新章节标题", attachments: [] });
    await wait_for_idle(service);

    expect(read_metadata).toHaveBeenCalledWith({ offset: 0, limit: 100 }, expect.any(AbortSignal));
    expect(update_titles).toHaveBeenCalledWith(
      {
        updates: [{ chapter_id: "c1", title_zh: "一 新中文" }],
        expected_revision: "rev-1",
      },
      expect.any(AbortSignal),
    );
    expect(read_tool_output(service, "metadata-read")).toMatchObject({
      kind: "web",
      revision: "rev-1",
    });
    expect(read_tool_output(service, "titles-update")).toMatchObject({
      updated: true,
      revision: "rev-2",
    });
  });

  it("目录顺序与文库卷写入工具在 Agent 回合内调用端口", async () => {
    fake_agent_state.mode = "novel_metadata_write";
    const update_toc_order = vi.fn<AgentNovelTocOrderUpdatePort>(async () => ({
      changed: true,
      from: 1,
      to: 3,
      total: 4,
      revision: "rev-2",
    }));
    const update_volumes = vi.fn<AgentNovelVolumesUpdatePort>(async () => ({
      changed: true,
      revision: "rev-3",
      volumes: [
        { position: 1, asin: "B02", title: "第二卷 新", title_zh: null },
        { position: 2, asin: "B01", title: "第一卷", title_zh: null },
      ],
    }));
    const { service } = await create_service(
      true,
      undefined, // web_search
      undefined, // workspace
      undefined, // batch_translation
      undefined, // images
      undefined, // catalog
      undefined, // novel_chapters
      undefined, // novel_chapter_import
      undefined, // novel_chapter_read
      undefined, // novel_chapter_sync
      undefined, // term_lookup
      undefined, // term_lookup_enabled
      undefined, // novel_sync_preview
      undefined, // novel_sync_apply
      undefined, // novel_source_rebind
      undefined, // novel_chapter_upload
      undefined, // novel_chapter_line_upload
      undefined, // novel_metadata_read
      undefined, // novel_chapter_titles_update
      update_toc_order,
      update_volumes,
    );

    await service.send_message({ text: "调整目录与卷", attachments: [] });
    await wait_for_idle(service);

    expect(update_toc_order).toHaveBeenCalledWith(
      { from: 1, to: 3, expected_revision: "rev-1" },
      expect.any(AbortSignal),
    );
    expect(update_volumes).toHaveBeenCalledWith(
      {
        volumes: [
          { asin: "B02", title: "第二卷 新" },
          { asin: "B01", title_zh: null },
        ],
        expected_revision: "rev-1",
      },
      expect.any(AbortSignal),
    );
    expect(read_tool_output(service, "toc-order-update")).toMatchObject({
      changed: true,
      from: 1,
      to: 3,
      total: 4,
      revision: "rev-2",
    });
    expect(read_tool_output(service, "volumes-update")).toMatchObject({
      changed: true,
      revision: "rev-3",
      volumes: [
        { position: 1, asin: "B02", title: "第二卷 新", title_zh: null },
        { position: 2, asin: "B01", title: "第一卷", title_zh: null },
      ],
    });
  });

  it("整本同步工具在 Agent 回合内调用预览与提交端口", async () => {
    fake_agent_state.mode = "novel_sync";
    const preview_sync = vi.fn<AgentNovelSyncPreviewPort>(async () => novel_sync_preview_result());
    const apply_sync = vi.fn<AgentNovelSyncApplyPort>(async () => novel_sync_apply_result());
    const { service } = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      preview_sync,
      apply_sync,
    );

    await service.send_message({ text: "同步整本", attachments: [] });
    await wait_for_idle(service);

    expect(preview_sync).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(apply_sync).toHaveBeenCalledWith(
      { stash_id: "stash-1", mode: "auto" },
      expect.any(AbortSignal),
    );
    expect(read_tool_output(service, "sync-preview")).toMatchObject({
      stash_id: "stash-1",
      stats: { added: 2 },
    });
    expect(read_tool_output(service, "sync-apply")).toMatchObject({
      mode: "auto",
      accepted: true,
      updated_sections: ["files", "items"],
    });
  });

  it("换源与逐章上传工具在 Agent 租约内调用端口并返回回执", async () => {
    fake_agent_state.mode = "novel_upload";
    let run_agent_write: (() => Promise<boolean>) | null = null;
    const rebind_source = vi.fn<AgentNovelSourceRebindPort>(async (request) => {
      // 模拟真实换源写路径：普通工程写会在 Agent 回合内返回 runtime.busy。
      expect(run_agent_write).not.toBeNull();
      await expect(run_agent_write!()).resolves.toBe(true);
      return {
        changed: true,
        previous: {
          url: "https://n.novelia.cc/novel/kakuyomu/12345",
          title: "旧作品",
          kind: "web",
        },
        current: {
          url: request.url,
          title: "新作品",
          kind: "web",
          chapter_count: 2,
        },
        asset_path: "测试小说.txt",
        text_matches: false,
      };
    });
    const upload_chapter = vi.fn<AgentNovelChapterUploadPort>(async () => ({
      uploaded: true,
      chapter_id: "c2",
      volume_id: null,
      title: "第二章",
      paragraphs: 2,
    }));
    const upload_line = vi.fn<AgentNovelChapterLineUploadPort>(async () => ({
      uploaded: true,
      chapter_id: "c2",
      volume_id: null,
      title: "第二章",
      paragraphs: 2,
      line: 1,
    }));
    const upload_service = await create_service(
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      rebind_source,
      upload_chapter,
      upload_line,
    );
    run_agent_write = () => upload_service.runtime_gate.run_agent_project_write(async () => true);

    await upload_service.service.send_message({ text: "换源并上传", attachments: [] });
    await wait_for_idle(upload_service.service);

    expect(rebind_source).toHaveBeenCalledWith(
      { url: "https://n.novelia.cc/novel/kakuyomu/67890" },
      expect.any(AbortSignal),
    );
    expect(upload_chapter).toHaveBeenCalledWith(
      { chapter_id: "c2", volume_id: null, text: "第一段译文\n第二段译文" },
      expect.any(AbortSignal),
    );
    expect(upload_line).toHaveBeenCalledWith(
      { chapter_id: "c2", volume_id: null, line: 1, text: "补传译文" },
      expect.any(AbortSignal),
    );
    expect(read_tool_output(upload_service.service, "source-rebind")).toMatchObject({
      changed: true,
      current: { chapter_count: 2, title: "新作品" },
      text_matches: false,
    });
    expect(read_tool_output(upload_service.service, "chapter-upload")).toMatchObject({
      uploaded: true,
      chapter_id: "c2",
      paragraphs: 2,
    });
    expect(read_tool_output(upload_service.service, "chapter-line-upload")).toMatchObject({
      uploaded: true,
      line: 1,
      paragraphs: 2,
    });
    await upload_service.service.dispose();
  });

  it("预览读取在请求前后校验会话，重置期间的旧响应失效", async () => {
    const { service, workspace } = await create_service(true);
    const chatId = service.get_snapshot().chatId;
    expect(await service.read_workspace_document({ chatId, path: "work/report.md" })).toEqual({
      chatId,
      path: "work/report.md",
      content: "报告",
    });
    await expect(
      service.read_workspace_document({ chatId: "old", path: "work/report.md" }),
    ).rejects.toMatchObject({ code: "file.not_found" });
    const file = {
      path: "work/report.md",
      name: "报告",
      kind: "file" as const,
      preview: "markdown" as const,
    };
    vi.spyOn(workspace, "describe_file").mockReturnValue(file);
    expect(service.describe_workspace_file({ chatId, path: file.path })).toEqual(file);
    expect(() => service.describe_workspace_file({ chatId: "old", path: file.path })).toThrowError(
      expect.objectContaining({ code: "file.not_found" }),
    );
    let finish_read!: (value: { path: string; content: string }) => void;
    vi.spyOn(workspace, "read_document").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish_read = resolve;
        }),
    );
    const pending_read = service.read_workspace_document({ chatId, path: "work/report.md" });
    // 读取响应在会话切换之后到达，不能返回同名旧文件。
    const check_read = expect(pending_read).rejects.toMatchObject({ code: "file.not_found" });
    await service.reset();
    finish_read({ path: "work/report.md", content: "旧正文" });
    await check_read;
  });

  it("工作区端口随会话切换失效链接，显式重置删除材料", async () => {
    const { service, session_state, workspace } = await create_service();

    await service.send_message({ text: "批量处理", attachments: [] });
    await wait_for_idle(service);

    await expect(service.activate_workspace_path({ path: "work/report.md" })).resolves.toEqual({
      status: "cancelled",
    });
    expect(workspace.activate_path).toHaveBeenCalledWith("work/report.md");
    const reset = service.reset();
    expect(workspace.invalidate_links).toHaveBeenCalledOnce();
    await expect(service.activate_workspace_path({ path: "work/report.md" })).rejects.toMatchObject(
      { code: "runtime.busy" },
    );
    await reset;
    expect(workspace.delete_chat).toHaveBeenCalledOnce();
    await session_state.mark_loaded("next.lg");
    expect(workspace.activate_chat).toHaveBeenCalledTimes(3);
    const invalidations = vi.mocked(workspace.invalidate_links).mock.calls.length;
    const dispose = service.dispose();
    expect(workspace.invalidate_links).toHaveBeenCalledTimes(invalidations + 1);
    await dispose;
  });

  it("停止会中断当前回合并回到 idle，主动 abort 不上报请求失败", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { service, diagnostics } = await create_service();
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "开始", attachments: [] });
    await vi.advanceTimersByTimeAsync(0);

    vi.setSystemTime(13_500);
    const stopped_ack = await service.stop();
    const stopping_snapshot = service.get_snapshot();
    expect(stopped_ack).toEqual({ revision: stopping_snapshot.revision });
    expect(stopping_snapshot.state).toBe("stopping");
    await vi.runAllTimersAsync();
    await wait_for_idle(service);
    const stopped_snapshot = service.get_snapshot();
    expect(stopped_snapshot).toMatchObject({
      state: "idle",
      entries: [
        expect.objectContaining({
          kind: "user_message",
          status: "stopped",
          createdAt: 1_000,
          endedAt: expect.any(Number),
        }),
      ],
    });
    expect(stopped_snapshot.context.tokens).toEqual(expect.any(Number));
    expect(fake_agent_state.abort_count).toBe(1);
    await service.dispose();
    expect(diagnostics()).toEqual([]);
  });

  it("停止采用 SDK 已提交正文，并支持重开后离线修订", async () => {
    vi.useFakeTimers();
    const { service, publish, diagnostics, session_state } = await create_service();
    fake_agent_state.mode = "streaming";
    fake_agent_state.stream_token_size = 1;
    fake_agent_state.stream_tokens_per_second = 40;

    await service.send_message({ text: "开始", attachments: [] });
    await vi.advanceTimersByTimeAsync(200);
    await service.stop();
    await vi.runAllTimersAsync();
    await wait_for_idle(service);
    const stopped_snapshot = service.get_snapshot();
    const stopped_assistant = stopped_snapshot.entries.find(
      (entry) => entry.kind === "assistant_message",
    );

    expect(stopped_assistant).toMatchObject({
      kind: "assistant_message",
      parts: [{ kind: "text", text: expect.any(String) }],
      status: "stopped",
    });
    expect(stopped_snapshot).toMatchObject({
      state: "idle",
      entries: [
        expect.objectContaining({
          kind: "user_message",
          status: "stopped",
          endedAt: expect.any(Number),
        }),
        expect.objectContaining({ kind: "assistant_message", status: "stopped" }),
      ],
    });
    const stopped_index = change_calls(publish).findLastIndex(([, payload]) => {
      const event = payload as PublishedChange;
      return (
        event.type === "entry_upsert" &&
        event.entry.kind === "assistant_message" &&
        event.entry.status === "stopped"
      );
    });

    await vi.runAllTimersAsync();

    expect(
      change_calls(publish)
        .slice(stopped_index + 1)
        .some(([, payload]) => {
          const event = payload as PublishedChange;
          return (
            event.type === "entry_upsert" &&
            event.entry.kind === "assistant_message" &&
            event.entry.status === "running"
          );
        }),
    ).toBe(false);
    expect(
      service.get_snapshot().entries.find((entry) => entry.id === stopped_assistant?.id),
    ).toEqual(stopped_assistant);
    expect(service.get_snapshot().tokenSpeed).toEqual(stopped_snapshot.tokenSpeed);
    await session_state.mark_loaded("other.lg");
    await session_state.mark_loaded("test.lg");
    fake_agent_state.auth_configured = false;
    await service.revise_round({
      entryId: stopped_assistant!.id,
      message: { text: "停止后的人工修订", attachments: [] },
    });
    expect(service.get_snapshot().entries).toMatchObject([
      { kind: "user_message", status: "stopped" },
      {
        kind: "assistant_message",
        parts: [{ kind: "text", text: "停止后的人工修订" }],
        status: "success",
      },
    ]);
    expect(diagnostics()).toEqual([]);
  });

  it.each(["user", "reset", "project_change", "shutdown"] as const)(
    "取消脚本只记录一条完整终态，停止来源为 %s",
    async (reason) => {
      const { service, workspace, session_state, log_append, diagnostics } = await create_service();
      const run = vi.spyOn(workspace, "run").mockImplementation(async (_script, signal) => {
        await once(signal, "abort");
        throw signal.reason;
      });
      fake_agent_state.mode = "tool_only";
      await service.send_message({ text: "等待脚本", attachments: [] });
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      const old_chat = service.get_snapshot().chatId;
      if (reason === "user") {
        await service.stop();
        await service.stop();
        await wait_for_idle(service);
      } else if (reason === "reset") await service.reset();
      else if (reason === "project_change") await session_state.mark_loaded("next.lg");
      else await service.dispose();
      const payloads = log_append.mock.calls.map(([payload]) => payload);
      expect(payloads.filter((payload) => payload.content.event === "tool_end")).toMatchObject([
        {
          level: "info",
          content: {
            status: "stopped",
            stop_reason: reason,
            chat_id: old_chat,
            tool_name: "workspace_run",
            tool_call_id: "tool-only",
            started_at: expect.any(String),
            ended_at: expect.any(String),
          },
        },
      ]);
      expect(payloads.filter((payload) => payload.content.event === "run_end")).toMatchObject([
        { level: "info", content: { status: "stopped", stop_reason: reason, chat_id: old_chat } },
      ]);
      expect(payloads.filter((payload) => payload.content.event === "stop_requested")).toHaveLength(
        1,
      );
      expect(payloads.filter((payload) => payload.error !== undefined)).toEqual([]);
      expect(
        payloads.find((payload) => payload.content.event === "tool_end")?.content.output,
      ).toMatchObject({
        kind: "content",
        content: [{ type: "text", text: expect.any(String) }],
      });
      expect(diagnostics()).toEqual([]);
    },
  );

  it("取消收尾失败由执行拥有者记录一次并释放运行权", async () => {
    const { service, runtime_gate, log_append } = await create_service();
    const original = AgentChat.prototype.stop;
    const failure = new Error("取消收尾失败");
    // 原型 spy 不会被配置级恢复重置，显式还原避免后续用例命中这里的抛错实现。
    const stop = vi.spyOn(AgentChat.prototype, "stop").mockImplementation(async function (
      this: AgentChat,
      execution,
      average,
    ) {
      await original.call(this, execution, average);
      throw failure;
    });
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "执行", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    await service.stop();
    await wait_for_idle(service);
    expect(runtime_gate.get_snapshot().owner).toBeNull();
    expect(
      log_append.mock.calls
        .map(([payload]) => payload)
        .filter((payload) => payload.content.event === "run_end"),
    ).toMatchObject([{ content: { status: "stopped", stop_reason: "user" } }]);
    expect(
      log_append.mock.calls
        .map(([payload]) => payload)
        .filter((payload) => payload.error !== undefined),
    ).toMatchObject([
      {
        level: "warning",
        content: { event: "operation_end", operation: "cleanup", chat_id: expect.any(String) },
        error: { message: "取消收尾失败" },
      },
    ]);
    stop.mockRestore();
  });

  it.each(["expected", "warning"] as const)(
    "工具结束日志沿用 %s 严重性，受控原因链不重复诊断",
    async (severity) => {
      const { service, workspace, log_append } = await create_service();
      const error =
        severity === "expected"
          ? new AgentToolError({ code: "test.controlled" }, new Error("已记录的来源失败"))
          : new AppError("model.provider_failed");
      vi.spyOn(workspace, "run").mockRejectedValueOnce(error);
      fake_agent_state.mode = "tool_only";
      await service.send_message({ text: "调用工具", attachments: [] });
      await wait_for_idle(service);
      const ends = log_append.mock.calls
        .map(([payload]) => payload)
        .filter((payload) => payload.content.event === "tool_end");
      expect(ends).toMatchObject([
        {
          level: severity === "expected" ? "info" : "warning",
          content: {
            status: "error",
            output: {
              value: {
                code: severity === "expected" ? "test.controlled" : "model.provider_failed",
              },
            },
          },
        },
      ]);
      expect(ends[0].error === undefined).toBe(severity === "expected");
    },
  );

  it("停止期间的真实脚本故障保留 SDK 回执与原始诊断", async () => {
    const { service, workspace, log_append } = await create_service();
    const run = vi.spyOn(workspace, "run").mockImplementation(async (_script, signal) => {
      await once(signal, "abort");
      throw new Error("真实脚本故障");
    });
    fake_agent_state.mode = "tool_only";
    await service.send_message({ text: "脚本", attachments: [] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await service.stop();
    await wait_for_idle(service);
    const failures = log_append.mock.calls
      .map(([payload]) => payload)
      .filter((payload) => payload.error !== undefined);
    expect(failures).toMatchObject([
      {
        level: "error",
        content: { event: "tool_end", status: "stopped", output: { kind: "content" } },
        error: { message: "真实脚本故障" },
      },
    ]);
    const tool = service.get_snapshot().entries.find((entry) => entry.kind === "tool_call");
    expect(tool).toMatchObject({ status: "stopped" });
    expect(failures[0].content.output.content.map((part: { text: string }) => part.text)).toEqual(
      tool?.kind === "tool_call" ? tool.output : undefined,
    );
  });

  it("停止期间保留占用，迟到工具按 SDK 回执结算", async () => {
    const { service, runtime_gate, log_append } = await create_service();
    fake_agent_state.mode = "tool_only";
    fake_agent_state.hold_tool_execution = true;
    await service.send_message({ text: "查询", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
    await service.stop();
    expect(service.get_snapshot().state).toBe("stopping");
    expect(runtime_gate.get_snapshot().owner).toBe("agent");
    await service.stop();
    fake_agent_state.release_tool_execution?.();
    await wait_for_idle(service);
    expect(runtime_gate.get_snapshot().owner).toBeNull();
    expect(service.get_snapshot().entries).toContainEqual(
      expect.objectContaining({
        kind: "user_message",
        status: "stopped",
      }),
    );
    const tool = service.get_snapshot().entries.find((entry) => entry.kind === "tool_call");
    expect(tool).toMatchObject({ kind: "tool_call", status: "stopped", output: expect.any(Array) });
    expect(
      log_append.mock.calls
        .map(([payload]) => payload)
        .filter((payload) => payload.content.event === "tool_end"),
    ).toMatchObject([
      { level: "info", content: { status: "stopped", output: expect.any(Object) } },
    ]);
  });

  it("workspace_apply 运行期间拒绝停止，提交终帧仍成为唯一结果", async () => {
    const { service, runtime_gate, log_append, set_approval_mode } = await create_service();
    set_approval_mode("auto");
    fake_agent_state.mode = "write";
    fake_agent_state.hold_tool_execution = true;
    await service.send_message({ text: "写入", attachments: [] });
    await vi.waitFor(() => {
      expect(service.get_snapshot().entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "tool_call",
            id: expect.stringMatching(/:write-1$/u),
            status: "running",
          }),
        ]),
      );
    });

    await expect(service.stop()).rejects.toThrow(expect.objectContaining({ code: "runtime.busy" }));
    expect(service.get_snapshot()).toMatchObject({ state: "running" });

    fake_agent_state.release_tool_execution?.();
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());
    expect(service.get_snapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "tool_call",
          id: expect.stringMatching(/:write-1$/u),
          status: "success",
        }),
      ]),
    );
    expect(
      log_append.mock.calls
        .map(([payload]) => payload.content as JsonRecord)
        .filter((record) => record["tool_call_id"] === "write-1"),
    ).toEqual([
      expect.objectContaining({ event: "tool_start" }),
      expect.objectContaining({ event: "tool_end" }),
    ]);
  });

  it("SDK preflight 尚未结束时 stop 也不会迟到启动模型请求", async () => {
    const { service, diagnostics } = await create_service();
    fake_agent_state.hold_auth = true;
    await service.send_message({ text: "立即停止", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_auth).not.toBeNull());

    expect(await service.stop()).toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot().state).toBe("stopping");
    fake_agent_state.release_auth?.();
    await vi.waitFor(() => expect(fake_agent_state.release_auth).toBeNull());
    await Promise.resolve();

    expect(fake_agent_state.model_call_count).toBe(0);
    expect(diagnostics()).toEqual([]);
  });

  it("reset 会立即隔离并等待 SDK preflight 真正 settle", async () => {
    const { service } = await create_service();
    fake_agent_state.hold_auth = true;
    await service.send_message({ text: "立即重置", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_auth).not.toBeNull());

    let settled = false;
    const resetting = service.reset().then((snapshot) => {
      settled = true;
      return snapshot;
    });
    expect(service.get_snapshot()).toMatchObject({ state: "idle", entries: [] });
    await Promise.resolve();
    expect(settled).toBe(false);

    fake_agent_state.release_auth?.();
    await expect(resetting).resolves.toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot()).toMatchObject({ state: "idle", entries: [] });
    expect(fake_agent_state.model_call_count).toBe(0);
  });

  it("运行中重置立即隔离旧会话，并在旧回合退出后创建全新上下文", async () => {
    const { service, publish } = await create_service();
    fake_agent_state.mode = "pending";
    fake_agent_state.hold_idle = true;
    await service.send_message({ text: '@skill("corpus-search") 旧任务', attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());

    let settled = false;
    const resetting = service.reset().then((snapshot) => {
      settled = true;
      return snapshot;
    });
    expect(service.get_snapshot()).toEqual({
      chatId: expect.any(String),
      revision: expect.any(Number),
      state: "idle",
      pendingDecision: null,
      entries: [],
      timeline: { hasEarlier: false, nextCursor: null, rounds: [] },
      skills: skill_test_fixture.snapshots,
      inputQueue: { paused: false, canSendNow: false, items: [] },
      doing: null,
      tokenSpeed: null,
      autoResume: null,
      autoContinue: null,
      context: { tokens: null, compactable: false, limits: null },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.waitFor(() => expect(fake_agent_state.abort_count).toBe(1));

    const old_request = expect(
      service.send_message({ text: "过早的新任务", attachments: [] }),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    expect(service.get_snapshot().entries).toEqual([]);

    fake_agent_state.hold_idle = false;
    fake_agent_state.release_pending?.();
    await expect(resetting).resolves.toEqual({ revision: expect.any(Number) });
    await old_request;
    expect(service.get_snapshot()).toMatchObject({ state: "idle", entries: [] });
    expect(publish).toHaveBeenLastCalledWith(
      "agent.chat_event",
      expect.objectContaining({ type: "snapshot_seed", snapshot: service.get_snapshot() }),
    );
    fake_agent_state.mode = "success";
    await service.send_message({ text: "新任务", attachments: [] });
    await wait_for_idle(service);

    expect(service.get_snapshot().entries.filter((entry) => entry.kind === "user_message")).toEqual(
      [expect.objectContaining({ text: "新任务" })],
    );
  });

  it("reset 丢弃窗口内 pending 正文且不发布迟到事件", async () => {
    vi.useFakeTimers();
    const { service, publish } = await create_service();
    fake_agent_state.mode = "streaming";
    fake_agent_state.stream_token_size = 1;
    fake_agent_state.stream_tokens_per_second = 40;

    await service.send_message({ text: "旧任务", attachments: [] });
    await vi.advanceTimersByTimeAsync(25);
    const resetting = service.reset();
    expect(service.get_snapshot()).toMatchObject({ state: "idle", entries: [] });
    await vi.runAllTimersAsync();
    await expect(resetting).resolves.toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot()).toMatchObject({ state: "idle", entries: [] });
    const seed_index = change_calls(publish).findLastIndex(
      ([, payload]) => payload["type"] === "snapshot_seed",
    );
    expect(seed_index).toBeGreaterThan(-1);
    expect(
      change_calls(publish)
        .slice(seed_index + 1)
        .some(([, payload]) => {
          const event = payload as PublishedChange;
          return event.type === "entry_upsert" && event.entry.kind === "assistant_message";
        }),
    ).toBe(false);
  });

  it("dispose 清理 pending timer 且不再发布事件", async () => {
    vi.useFakeTimers();
    const { service, publish } = await create_service();
    fake_agent_state.mode = "streaming";
    fake_agent_state.stream_token_size = 1;
    fake_agent_state.stream_tokens_per_second = 40;

    await service.send_message({ text: "旧任务", attachments: [] });
    await vi.advanceTimersByTimeAsync(25);
    const disposing = service.dispose();
    const publish_count = publish.mock.calls.length;

    await vi.runAllTimersAsync();
    await disposing;
    expect(publish).toHaveBeenCalledTimes(publish_count);
  });

  it("dispose 等待已经脱离 runtime 的重置收尾", async () => {
    const { service } = await create_service();
    fake_agent_state.mode = "pending";
    fake_agent_state.hold_idle = true;
    await service.send_message({ text: "旧任务", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    const resetting = service.reset();

    let disposed = false;
    const disposing = service.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);

    fake_agent_state.hold_idle = false;
    fake_agent_state.release_pending?.();
    await Promise.all([resetting, disposing]);
    expect(disposed).toBe(true);
  });

  it("技能引用进入消息历史后，普通回合继续使用稳定 system prompt", async () => {
    const { service } = await create_service();

    await service.send_message({ text: '@skill("glossary-audit") 审校', attachments: [] });
    await wait_for_idle(service);
    await service.send_message({ text: "普通对话", attachments: [] });
    await wait_for_idle(service);

    expect(fake_agent_state.system_prompts.at(-1)).toBe(fake_agent_state.system_prompts.at(-2));
    expect_agent_system_prompt(fake_agent_state.system_prompts.at(-1));
    expect(fake_agent_state.prompts.at(-2)).not.toContain(
      skill_test_fixture.fixture_contents.glossary_audit,
    );
    expect(fake_agent_state.prompts.at(-1)).toBe("普通对话");
  });

  it("空闲回合之间重绑定 Agent 模型并保留历史", async () => {
    const { service, select_agent_model } = await create_service();

    await service.send_message({ text: "第一轮", attachments: [] });
    await wait_for_idle(service);
    select_agent_model("next");
    await service.send_message({ text: "第二轮", attachments: [] });
    await wait_for_idle(service);

    expect(fake_agent_state.model_ids).toEqual(["test-model", "next-model"]);
    expect(
      service.get_snapshot().entries.filter((entry) => entry.kind === "user_message"),
    ).toHaveLength(2);
  });

  it("建会话准备失败时保留空白对话，重试采用最新技能", async () => {
    const { service, publish, skills } = await create_service();
    agent_model_registrar.mockImplementationOnce(() => {
      throw new Error("模型解析失败");
    });
    const before = service.get_snapshot();

    await expect(service.send_message({ text: "不会受理", attachments: [] })).rejects.toThrow(
      "模型解析失败",
    );

    expect(service.get_snapshot()).toEqual(before);
    expect(publish).not.toHaveBeenCalled();
    expect(fake_agent_state.model_call_count).toBe(0);
    skill_test_fixture.loader.mockReturnValue([]);
    await skills.refresh();
    expect(service.get_snapshot().skills).toEqual([]);
    await service.send_message({ text: "重试", attachments: [] });
    await wait_for_idle(service);
    expect(fake_agent_state.system_prompts.at(-1)).not.toContain("<available_skills>");
  });

  it("换模鉴权失败时保留原公开快照", async () => {
    const { service, select_agent_model } = await create_service();
    await service.send_message({ text: "第一轮", attachments: [] });
    await wait_for_idle(service);
    const before = service.get_snapshot();
    select_agent_model("next");
    fake_agent_state.auth_configured = false;

    await expect(service.send_message({ text: "不会追加", attachments: [] })).rejects.toThrow(
      expect.objectContaining({ code: "model.auth_required" }),
    );

    expect(service.get_snapshot()).toEqual(before);
    expect(fake_agent_state.model_call_count).toBe(1);
  });

  it("用户输入修订预检失败时不裁剪公开时间线或模型历史", async () => {
    const { service } = await create_service();
    await service.send_message({ text: "第一轮", attachments: [] });
    await wait_for_idle(service);
    const before = service.get_snapshot();
    const user = before.entries.findLast((entry) => entry.kind === "user_message");
    if (user === undefined) throw new Error("缺少 user 条目");
    fake_agent_state.auth_configured = false;

    await expect(
      service.revise_round({
        entryId: user.id,
        message: { text: "不会提交", attachments: [] },
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "model.auth_required" }));

    expect(service.get_snapshot()).toEqual(before);
    expect(fake_agent_state.model_call_count).toBe(1);
  });

  it("创建运行时期间 stop 会令候选失效且不产生公开受理事实", async () => {
    const { service, skills } = await create_service();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(skills, "refresh").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });

    const sending = service.send_message({ text: "不会启动", attachments: [] });
    const rejected = expect(sending).rejects.toMatchObject({
      code: "runtime.cancelled",
    });
    await entered.promise;
    expect(await service.stop()).toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot()).toMatchObject({ state: "stopping", entries: [] });
    release.resolve();
    await rejected;
    expect(service.get_snapshot()).toMatchObject({ state: "idle", entries: [] });
    expect(fake_agent_state.model_call_count).toBe(0);
  });

  it("换模期间 stop 会关闭候选运行时并保留既有公开历史", async () => {
    const { service, select_agent_model } = await create_service();
    await service.send_message({ text: "既有历史", attachments: [] });
    await wait_for_idle(service);
    const entries_before = service.get_snapshot().entries;
    select_agent_model("next");
    fake_agent_state.hold_auth = true;

    const switching = service.send_message({ text: "不会受理", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_auth).not.toBeNull());
    expect(await service.stop()).toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot()).toMatchObject({ state: "stopping", entries: entries_before });
    fake_agent_state.release_auth?.();

    await expect(switching).rejects.toMatchObject({
      diagnostic_context: { reason: "agent_message_invalidated" },
    });
    expect(service.get_snapshot()).toMatchObject({ state: "idle", entries: entries_before });
    expect(fake_agent_state.model_call_count).toBe(1);
  });

  it("首次容量不足后自动重试成功，不公开中间失败", async () => {
    vi.useFakeTimers();
    const { service, diagnostics } = await create_service();
    fake_agent_state.mode = "retry";

    await service.send_message({ text: "重试", attachments: [] });
    await vi.runAllTimersAsync();
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(2);
    expect(service.get_snapshot().entries.at(-1)).toMatchObject({
      kind: "assistant_message",
      parts: [{ kind: "text", text: "已完成" }],
      status: "success",
    });
    expect(diagnostics()).toEqual([]);
  });

  it("可重试模型失败耗尽内层重试后自动重试并清除等待", async () => {
    vi.useFakeTimers();
    const { service, diagnostics } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "自动续跑", attachments: [] });
    await advance_to_auto_resume(service);

    expect(fake_agent_state.model_call_count).toBe(4);
    expect(fake_agent_state.prompts.at(-1)).toBe("自动续跑");
    expect(service.get_snapshot().autoResume).toMatchObject({
      attempt: 1,
      maxAttempts: null,
      phase: "waiting",
    });
    expect(service.get_snapshot().entries[0]).toMatchObject({
      kind: "user_message",
      status: "error",
      failure: { status: 503, detail: "Service Unavailable" },
    });

    fake_agent_state.mode = "success";
    await vi.advanceTimersByTimeAsync(5_000);
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(5);
    expect(fake_agent_state.prompts.at(-1)).toBe("继续");
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "success", failure: null });
    expect(diagnostics()).toMatchObject([
      { level: "error", content: { event: "run_end", status: "error" } },
    ]);
  });

  it("默认不限次数时持续安排自动重试", async () => {
    vi.useFakeTimers();
    const { service } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "持续故障", attachments: [] });
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).toMatchObject({
      attempt: 1,
      maxAttempts: null,
    });

    // 第二次失败后仍按增长后的间隔继续安排，没有五次上限。
    await vi.advanceTimersByTimeAsync(5_000);
    await advance_to_auto_resume(service);

    expect(fake_agent_state.model_call_count).toBe(8);
    expect(service.get_snapshot()).toMatchObject({ state: "idle" });
    expect(service.get_snapshot().autoResume).toMatchObject({
      attempt: 2,
      maxAttempts: null,
    });
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "error" });
    await service.stop();
  });

  it("配置次数上限后停止继续安排", async () => {
    vi.useFakeTimers();
    const { service, diagnostics, set_auto_resume_settings } = await create_service();
    set_auto_resume_settings({ agent_auto_resume_max_attempts: 5 });
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "持续故障", attachments: [] });
    await vi.runAllTimersAsync();
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(4 * (1 + 5));
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "error" });
    expect(diagnostics()).toHaveLength(6);
    expect(diagnostics().every((payload) => payload.level === "error")).toBe(true);
  });

  it("关闭自动重试后不安排等待", async () => {
    vi.useFakeTimers();
    const { service, set_auto_resume_settings } = await create_service();
    set_auto_resume_settings({ agent_auto_resume_enabled: false });
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "关闭重试", attachments: [] });
    await vi.runAllTimersAsync();
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(4);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "error" });
  });

  it("首次等待时长来自设置并持续翻倍", async () => {
    vi.useFakeTimers();
    const { service, set_auto_resume_settings } = await create_service();
    set_auto_resume_settings({
      agent_auto_resume_initial_delay: 2,
      agent_auto_resume_max_delay: 9,
    });
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "自定义间隔", attachments: [] });
    await advance_to_auto_resume(service);

    const first_remaining = (service.get_snapshot().autoResume?.retryAt ?? 0) - Date.now();
    // 快照创建与实际推进之间存在毫秒级偏差，只校验落在设置决定的区间内。
    expect(first_remaining).toBeGreaterThan(1_000);
    expect(first_remaining).toBeLessThanOrEqual(2_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake_agent_state.model_call_count).toBe(4);
    await vi.advanceTimersByTimeAsync(1_000);
    await advance_to_auto_resume(service);

    // 第二次等待翻倍到 4 秒，仍未达到最长间隔。
    expect(fake_agent_state.model_call_count).toBe(8);
    const second_remaining = (service.get_snapshot().autoResume?.retryAt ?? 0) - Date.now();
    expect(second_remaining).toBeGreaterThan(2_000);
    expect(second_remaining).toBeLessThanOrEqual(4_000);
    await service.stop();
  });

  it("自动重试运行中只显示运行中，不保留失败与重试状态", async () => {
    vi.useFakeTimers();
    const { service } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "重试中", attachments: [] });
    await advance_to_auto_resume(service);
    fake_agent_state.mode = "pending";
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());

    // 重试开始后快照切换为续跑相位，轮次按运行中展示、失败原因清空。
    expect(service.get_snapshot()).toMatchObject({
      state: "running",
      autoResume: { phase: "continuing" },
    });
    expect(service.get_snapshot().entries[0]).toMatchObject({
      kind: "user_message",
      status: "running",
      failure: null,
    });

    fake_agent_state.release_pending?.();
    await wait_for_idle(service);

    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({
      status: "success",
      failure: null,
    });
  });

  it("等待期间关闭自动重试后本次等待不再请求模型", async () => {
    vi.useFakeTimers();
    const { service, set_auto_resume_settings } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "等待关闭", attachments: [] });
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).not.toBeNull();
    const calls = fake_agent_state.model_call_count;

    set_auto_resume_settings({ agent_auto_resume_enabled: false });
    await vi.runAllTimersAsync();
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(calls);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "error" });
  });

  it("自动重试执行中停止会结束轮次并清除重试状态", async () => {
    vi.useFakeTimers();
    const { service } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "重试中停止", attachments: [] });
    await advance_to_auto_resume(service);
    fake_agent_state.mode = "pending";
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    expect(service.get_snapshot()).toMatchObject({
      state: "running",
      autoResume: { phase: "continuing" },
    });

    await service.stop();
    await wait_for_idle(service);

    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({
      status: "stopped",
      failure: null,
    });
  });

  it("重试再次遇到可重试错误时重新进入自动重试", async () => {
    vi.useFakeTimers();
    const { service, set_auto_resume_settings } = await create_service();
    set_auto_resume_settings({
      agent_auto_resume_initial_delay: 60,
      agent_auto_resume_max_delay: 600,
    });
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "反复失败", attachments: [] });
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 1, maxAttempts: null });

    // 第一次重试挂起：界面按续跑状态展示，轮次运行中且失败原因清空。
    fake_agent_state.mode = "pending_then_error";
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    expect(service.get_snapshot()).toMatchObject({
      state: "running",
      autoResume: { attempt: 1, phase: "continuing" },
    });
    expect(service.get_snapshot().autoResume?.retryAt).toBeNull();
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "running", failure: null });

    // 释放后再次以 503 失败，重新进入第 2 次等待，间隔翻倍到 120 秒。
    fake_agent_state.release_pending?.();
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 2, maxAttempts: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({
      status: "error",
      failure: { status: 503, detail: "Service Unavailable" },
    });
    const remaining = (service.get_snapshot().autoResume?.retryAt ?? 0) - Date.now();
    expect(remaining).toBeGreaterThan(100_000);
    expect(remaining).toBeLessThanOrEqual(120_000);

    // 第 2 次重试成功后正常收口。
    fake_agent_state.mode = "success";
    await vi.advanceTimersByTimeAsync(120_000);
    await wait_for_idle(service);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "success", failure: null });
  });

  it("不可重试模型失败不安排自动续跑", async () => {
    vi.useFakeTimers();
    const { service } = await create_service();
    fake_agent_state.mode = "error";

    await service.send_message({ text: "终止失败", attachments: [] });
    await vi.runAllTimersAsync();
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(1);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "error" });
  });

  it("等待自动续跑期间停止只取消等待，不再请求模型", async () => {
    vi.useFakeTimers();
    const { service } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "等待停止", attachments: [] });
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).not.toBeNull();
    const calls = fake_agent_state.model_call_count;

    await service.stop();
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    await vi.runAllTimersAsync();
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(calls);
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "error" });
  });

  it("手动继续取消自动等待并重新获得完整续跑额度", async () => {
    vi.useFakeTimers();
    const { service } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "手动继续", attachments: [] });
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 1 });

    await service.continue_chat({ chatId: service.get_snapshot().chatId });
    await vi.advanceTimersByTimeAsync(14_000);
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(8);
    // 用户主动继续后从第 1 次重新计数，而不是沿用已安排的次数。
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 1 });
    await service.stop();
  });

  it.each(["reset", "project_change", "dispose"] as const)(
    "%s 取消等待中的自动续跑",
    async (action) => {
      vi.useFakeTimers();
      const { service, session_state } = await create_service();
      fake_agent_state.mode = "retry_exhausted";

      await service.send_message({ text: action, attachments: [] });
      await advance_to_auto_resume(service);
      expect(service.get_snapshot().autoResume).not.toBeNull();
      const calls = fake_agent_state.model_call_count;

      if (action === "reset") {
        await service.reset();
        expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
      } else if (action === "project_change") {
        await session_state.mark_loaded("next.lg");
        expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
      } else {
        await service.dispose();
      }
      await vi.advanceTimersByTimeAsync(20_000);

      expect(fake_agent_state.model_call_count).toBe(calls);
    },
  );

  it("关闭自动继续时不发起完成度判定", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: false });

    await service.send_message({ text: "不判定", attachments: [] });
    await wait_for_idle(service);

    expect(agent_completion_judge_fixture.judge).not.toHaveBeenCalled();
    expect(fake_agent_state.model_call_count).toBe(1);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoContinue: null });
  });

  it("判定为已完成时不自动继续", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    agent_completion_judge_fixture.judge.mockResolvedValueOnce({
      completed: true,
      reason: "账本显示 remaining_count 为 0。",
    });

    await service.send_message({ text: "已经做完", attachments: [] });
    await wait_for_idle(service);

    expect(agent_completion_judge_fixture.judge).toHaveBeenCalledOnce();
    expect(fake_agent_state.model_call_count).toBe(1);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoContinue: null });
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "success" });
  });

  const review_tool = (name: string, args: JsonRecord, id: string) =>
    fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });

  const review_item = (item_id: number) => ({
    item_id,
    src: `原文${item_id}`,
    dst: `译文${item_id}`,
    row_number: item_id,
    file_path: "review.txt",
    status: "PROCESSED",
  });

  async function resolve_review(
    service: AgentService,
    optionId: "decline" | "confirm",
    ids: number[],
  ) {
    await vi.waitFor(() =>
      expect(service.get_snapshot().pendingDecision).toMatchObject({
        kind: "question",
        question: { description: ids.join(", "), options: [{ id: "decline" }, { id: "confirm" }] },
      }),
    );
    await service.resolve_question({
      id: service.get_snapshot().pendingDecision!.id,
      response: { kind: "option", optionId },
    });
  }

  it("校对范围包含不存在或不可校对条目时不锁死任务，修正 ID 后可重新启动并确认", async () => {
    const { service, read_items } = await create_service();
    read_items.mockReturnValue([review_item(1)]);
    fake_agent_state.scripted_responses = [
      review_tool("proofreading_progress_start", { item_ids: [1, 999] }, "review-invalid"),
      review_tool("proofreading_progress_start", { item_ids: [1] }, "review-retry"),
      review_tool("proofreading_progress", { action: "next" }, "review-next"),
      review_tool("proofreading_progress_record", { item_id: 1, verdict: "keep" }, "review-record"),
      fauxAssistantMessage("已修正并完成"),
    ];
    await service.send_message({ text: "校对条目 1 和 999", attachments: [] });
    await resolve_review(service, "confirm", [1]);
    await wait_for_idle(service);
    expect(read_tool_output(service, "review-invalid")).toMatchObject({
      code: "proofreading_scope_invalid",
      item_id: 999,
    });
    expect(read_tool_output(service, "review-retry")).toMatchObject({
      status: "confirmed",
      item_ids: [1],
    });
    expect(read_tool_output(service, "review-record")).toMatchObject({
      covered_count: 1,
      remaining_count: 0,
      stop_reason: null,
    });
    expect(service.get_snapshot().doing).toContain("1/1");
  });

  it("校对确认默认不启用且展示全部五个 ID，拒绝后不发放、不写入、不回退判定", async () => {
    const { service, set_auto_continue_settings, read_items, workspace } = await create_service();
    const ids = Array.from({ length: 5 }, (_, i) => Number.MAX_SAFE_INTEGER - i);
    read_items.mockReturnValue(ids.map(review_item));
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    fake_agent_state.scripted_responses = [
      review_tool("proofreading_progress_start", { item_ids: ids }, "review-start"),
      review_tool("proofreading_progress", { action: "next" }, "review-next"),
      review_tool("workspace_apply", {}, "review-write"),
      fauxAssistantMessage("未启用"),
    ];
    await service.send_message({ text: "启用这些条目的校对续跑", attachments: [] });
    await resolve_review(service, "decline", ids);
    await wait_for_idle(service);
    expect(read_tool_output(service, "review-start")).toMatchObject({
      status: "stopped",
      stop_reason: "declined",
    });
    expect(read_tool_output(service, "review-next")).toMatchObject({
      code: "proofreading_progress_unavailable",
    });
    expect(workspace.apply_workspace).not.toHaveBeenCalled();
    expect(agent_completion_judge_fixture.judge).not.toHaveBeenCalled();
    expect(service.get_snapshot().doing).toContain("0/5");
  });

  it("校对只按新增结算续跑，覆盖后不再自动补报告", async () => {
    const { service, set_auto_continue_settings, read_items } = await create_service();
    read_items.mockReturnValue([1, 2].map(review_item));
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    fake_agent_state.scripted_responses = [
      review_tool("proofreading_progress_start", { item_ids: [1, 2] }, "review-start"),
      review_tool("proofreading_progress", { action: "next" }, "review-next"),
      review_tool("proofreading_progress_record", { item_id: 1, verdict: "keep" }, "review-first"),
      fauxAssistantMessage("第一项已审"),
      review_tool("proofreading_progress", { action: "next" }, "review-next-again"),
      review_tool(
        "proofreading_progress_record",
        { item_id: 2, verdict: "unresolved" },
        "review-second",
      ),
      fauxAssistantMessage("覆盖完成，第二项缺少上下文"),
    ];
    await service.send_message({ text: "校对 1 和 2 并自动继续", attachments: [] });
    await resolve_review(service, "confirm", [1, 2]);
    await wait_for_idle(service);
    expect(read_tool_output(service, "review-next")).toMatchObject({ status: "unit", item_id: 1 });
    expect(read_tool_output(service, "review-next-again")).toMatchObject({
      status: "unit",
      item_id: 2,
    });
    expect(read_tool_output(service, "review-second")).toMatchObject({
      covered_count: 2,
      unresolved_count: 1,
    });
    expect(
      service
        .get_snapshot()
        .entries.filter((entry) => entry.kind === "user_message")
        .map((entry) => entry.delivery),
    ).toEqual(["round", "auto_continue"]);
    expect(service.get_snapshot().doing).toContain("2/2");
    expect(agent_completion_judge_fixture.judge).not.toHaveBeenCalled();
  });

  it("无结算不续跑，批次汇总不能代替逐条写入回执", async () => {
    const { service, set_auto_continue_settings, set_approval_mode, read_items, workspace } =
      await create_service();
    read_items.mockReturnValue([review_item(1)]);
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    set_approval_mode("auto");
    fake_agent_state.scripted_responses = [
      review_tool("proofreading_progress_start", { item_ids: [1] }, "review-start"),
      review_tool("proofreading_progress", { action: "next" }, "review-next"),
      review_tool("workspace_apply", {}, "review-write"),
      review_tool(
        "proofreading_progress_record",
        { item_id: 1, verdict: "change" },
        "review-record",
      ),
      fauxAssistantMessage("无法核对写入"),
    ];
    await service.send_message({ text: "校对条目 1 并自动继续", attachments: [] });
    await resolve_review(service, "confirm", [1]);
    await wait_for_idle(service);
    expect(workspace.apply_workspace).toHaveBeenCalledOnce();
    expect(read_tool_output(service, "review-write")).toMatchObject({
      proofreading: { confirmed_write_count: 0, stop_reason: "receipt" },
    });
    expect(read_tool_output(service, "review-record")).toMatchObject({
      code: "proofreading_progress_unavailable",
    });
    expect(agent_completion_judge_fixture.judge).not.toHaveBeenCalled();
  });

  it("有进展也优先处理用户队列，新任务不能领取原范围", async () => {
    const { service, set_auto_continue_settings, read_items } = await create_service();
    read_items.mockReturnValue([1, 2].map(review_item));
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    fake_agent_state.scripted_responses = [
      review_tool("proofreading_progress_start", { item_ids: [1, 2] }, "review-start"),
      review_tool("proofreading_progress", { action: "next" }, "review-next"),
      review_tool("proofreading_progress_record", { item_id: 1, verdict: "keep" }, "review-first"),
      async (_context, options) =>
        await wait_for_pending_release(options?.signal, fauxAssistantMessage("第一项已审")),
      review_tool("proofreading_progress", { action: "next" }, "review-old"),
      fauxAssistantMessage("已开始新任务"),
    ];
    await service.send_message({ text: "校对 1 和 2 并自动继续", attachments: [] });
    await resolve_review(service, "confirm", [1, 2]);
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    await service.send_message({ text: "改做另一个任务", attachments: [] });
    fake_agent_state.release_pending?.();
    await wait_for_idle(service);
    expect(read_tool_output(service, "review-first")).toMatchObject({ covered_count: 1 });
    expect(read_tool_output(service, "review-old")).toMatchObject({
      code: "proofreading_progress_unavailable",
    });
    expect(
      service
        .get_snapshot()
        .entries.filter((entry) => entry.kind === "user_message")
        .map((entry) => entry.delivery),
    ).toEqual(["round", "round"]);
    expect(agent_completion_judge_fixture.judge).toHaveBeenCalledOnce();
  });

  it.each(["reject", "partial", "committed_sync_failed"] as const)(
    "校对写入遇到 %s 后停机，后续工具调用不能重写",
    async (scenario) => {
      const { service, read_items, workspace, set_auto_continue_settings } = await create_service();
      const row = review_item(1);
      read_items.mockReturnValue([row, review_item(2)]);
      set_auto_continue_settings({ agent_auto_continue_enabled: true });
      const apply = vi.mocked(workspace.apply_workspace);
      if (scenario !== "reject") {
        apply.mockImplementationOnce(async (approve, observer) => {
          await approve?.({
            pages: 0,
            items: 1,
            glossary: 0,
            textPreserve: 0,
            preReplacement: 0,
            postReplacement: 0,
            prompts: 0,
          });
          if (scenario === "partial")
            return { status: "partial", applied: { items: { updated: 1 } } };
          const current = { ...row, status: "PROCESSED" as const, name_src: null, name_dst: null };
          const next = { ...current, dst: "新译文" };
          read_items.mockReturnValue([next, review_item(2)]);
          observer?.committed([{ item_id: 1, current, next, patch: { dst: next.dst } }]);
          throw new AppError("data.committed_sync_failed", { public_details: { committed: true } });
        });
      }
      fake_agent_state.scripted_responses = [
        review_tool("proofreading_progress_start", { item_ids: [1, 2] }, "review-start"),
        review_tool("proofreading_progress", { action: "next" }, "review-next"),
        review_tool("workspace_apply", {}, "review-write"),
        review_tool("proofreading_progress", { action: "next" }, "review-stopped"),
        fauxAssistantMessage("写入流程停止"),
      ];
      await service.send_message({ text: "校对 1 和 2", attachments: [] });
      await resolve_review(service, "confirm", [1, 2]);
      await vi.waitFor(() =>
        expect(service.get_snapshot().pendingDecision?.kind).toBe("write_approval"),
      );
      await service.resolve_write_approval({
        id: service.get_snapshot().pendingDecision!.id,
        decision: scenario === "reject" ? "reject" : "allow_once",
      });
      await wait_for_idle(service);
      expect(read_tool_output(service, "review-stopped")).toMatchObject({
        status: "stopped",
        stop_reason: scenario === "committed_sync_failed" ? "receipt" : "write_blocked",
        covered_count: 0,
        confirmed_write_count: scenario === "committed_sync_failed" ? 1 : 0,
      });
      if (scenario === "committed_sync_failed")
        expect(read_tool_output(service, "review-write")).toMatchObject({
          code: "data.committed_sync_failed",
          committed: true,
        });
      expect(apply).toHaveBeenCalledOnce();
      expect(agent_completion_judge_fixture.judge).not.toHaveBeenCalled();
    },
  );

  it("同路径重新加载取消待确认范围，且不从对话历史恢复", async () => {
    const { service, session_state, read_items, set_auto_continue_settings } =
      await create_service();
    read_items.mockReturnValue([review_item(1)]);
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    fake_agent_state.scripted_responses = [
      review_tool("proofreading_progress_start", { item_ids: [1] }, "review-start"),
    ];
    await service.send_message({ text: "校对条目 1", attachments: [] });
    await vi.waitFor(() => expect(service.get_snapshot().pendingDecision?.kind).toBe("question"));
    await session_state.mark_loaded(session_state.require_loaded_project_path());
    expect(service.get_snapshot().pendingDecision).toBeNull();
    expect(agent_completion_judge_fixture.judge).not.toHaveBeenCalled();
    fake_agent_state.scripted_responses = [
      review_tool("proofreading_progress", { action: "next" }, "review-old"),
      fauxAssistantMessage("没有已确认范围"),
    ];
    await service.send_message({ text: "读取旧进度", attachments: [] });
    await wait_for_idle(service);
    expect(read_tool_output(service, "review-old")).toMatchObject({
      code: "proofreading_progress_unavailable",
    });
  });

  it("判定为未完成时发出自动继续并开始新轮次", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    agent_completion_judge_fixture.judge.mockResolvedValueOnce({
      completed: false,
      reason: "remaining_count 仍是 12。",
    });

    await service.send_message({ text: "还有尾巴", attachments: [] });
    await wait_for_idle(service);

    // 继续之后的那一轮结束后仍要再判定一次，判定为完成才真正收口。
    expect(agent_completion_judge_fixture.judge).toHaveBeenCalledTimes(2);
    // 判定后接着跑一次模型，新轮次作为可见的“继续”输入接在原任务之后。
    expect(fake_agent_state.model_call_count).toBe(2);
    const rounds = service
      .get_snapshot()
      .entries.filter(
        (entry): entry is Extract<AgentEntry, { kind: "user_message" }> =>
          entry.kind === "user_message",
      );
    expect(rounds).toHaveLength(2);
    expect(rounds[0]).toMatchObject({ text: "还有尾巴", delivery: "round", status: "success" });
    expect(rounds[1]).toMatchObject({ delivery: "auto_continue", status: "success" });
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoContinue: null });
  });

  it("判定输入带上本轮任务与上一轮答复", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    agent_completion_judge_fixture.judge.mockResolvedValueOnce({
      completed: false,
      reason: "remaining_count 仍是 1。",
    });

    await service.send_message({ text: "校对第三章", attachments: [] });
    await wait_for_idle(service);

    const options = agent_completion_judge_fixture.judge.mock.calls[0]![0];
    expect(options.task).toContain("校对第三章");
    expect(options.answer.length).toBeGreaterThan(0);
  });

  it("达到连续自动继续上限后不再判定", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({
      agent_auto_continue_enabled: true,
      agent_auto_continue_max_continues: 1,
    });
    agent_completion_judge_fixture.judge.mockResolvedValue({
      completed: false,
      reason: "remaining_count 仍是 3。",
    });

    await service.send_message({ text: "一次就好", attachments: [] });
    await wait_for_idle(service);

    expect(agent_completion_judge_fixture.judge).toHaveBeenCalledOnce();
    expect(fake_agent_state.model_call_count).toBe(2);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoContinue: null });
  });

  it("判定期间用户停止则不再发出继续", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    const judge_gate: { release: (() => void) | null } = { release: null };
    agent_completion_judge_fixture.judge.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        judge_gate.release = resolve;
      });
      return { completed: false, reason: "remaining_count 仍是 5。" };
    });

    await service.send_message({ text: "判定中停止", attachments: [] });
    await vi.waitFor(() => expect(judge_gate.release).not.toBeNull());
    await service.stop();
    judge_gate.release?.();
    await wait_for_idle(service);

    expect(fake_agent_state.model_call_count).toBe(1);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoContinue: null });
  });

  it.each([true, false])("判定期间新入队的用户消息优先，原判定 completed=%s", async (completed) => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    const judging = Promise.withResolvers<void>();
    const verdict = Promise.withResolvers<{ completed: boolean; reason: string }>();
    agent_completion_judge_fixture.judge.mockImplementationOnce(async () => {
      judging.resolve();
      return verdict.promise;
    });
    try {
      await service.send_message({ text: "当前任务", attachments: [] });
      await judging.promise;
      await service.send_message({ text: "用户的新任务", attachments: [] });
    } finally {
      verdict.resolve({ completed, reason: "还有 5 条。" });
    }
    await wait_for_idle(service);
    expect(service.get_snapshot().entries.filter((entry) => entry.kind === "user_message")).toEqual(
      [
        expect.objectContaining({ text: "当前任务", delivery: "round", status: "success" }),
        expect.objectContaining({ text: "用户的新任务", delivery: "round", status: "success" }),
      ],
    );
    expect(service.get_snapshot().inputQueue.items).toEqual([]);
  });

  it.each(["disable", "lower_limit"] as const)(
    "判定期间变更设置 %s 阻止在途建议提交",
    async (change) => {
      const { service, set_auto_continue_settings } = await create_service();
      set_auto_continue_settings({ agent_auto_continue_enabled: true });
      const judging = Promise.withResolvers<void>();
      const verdict = Promise.withResolvers<{ completed: boolean; reason: string }>();
      if (change === "lower_limit") {
        agent_completion_judge_fixture.judge.mockResolvedValueOnce({
          completed: false,
          reason: "还有 5 条。",
        });
      }
      agent_completion_judge_fixture.judge.mockImplementationOnce(async () => {
        judging.resolve();
        return verdict.promise;
      });
      await service.send_message({ text: "正在校对", attachments: [] });
      await judging.promise;
      set_auto_continue_settings(
        change === "disable"
          ? { agent_auto_continue_enabled: false }
          : { agent_auto_continue_max_continues: 1 },
      );
      verdict.resolve({ completed: false, reason: "还有 4 条。" });
      await wait_for_idle(service);
      expect(
        service.get_snapshot().entries.filter((entry) => entry.kind === "user_message"),
      ).toHaveLength(change === "disable" ? 1 : 2);
      expect(service.get_snapshot().autoContinue).toBeNull();
    },
  );

  it("判定与继续阶段发布 autoContinue 状态", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    const phases: string[] = [];
    agent_completion_judge_fixture.judge.mockImplementationOnce(async () => {
      phases.push(service.get_snapshot().autoContinue?.phase ?? "none");
      return { completed: false, reason: "remaining_count 仍是 2。" };
    });

    await service.send_message({ text: "状态可见", attachments: [] });
    await wait_for_idle(service);

    expect(phases).toEqual(["judging"]);
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoContinue: null });
  });

  it("自动继续预登记后关闭开关，仍不受理新输入", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    const registered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    agent_completion_judge_fixture.judge.mockImplementationOnce(async () => {
      const chat = service["chat"]!;
      const change = chat.change.bind(chat);
      vi.spyOn(chat, "change").mockImplementationOnce(async (update) => {
        await change(update);
        registered.resolve();
        await release.promise;
      });
      return { completed: false, reason: "还有工作。" };
    });
    try {
      await service.send_message({ text: "原任务", attachments: [] });
      await registered.promise;
      set_auto_continue_settings({ agent_auto_continue_enabled: false });
    } finally {
      release.resolve();
    }
    await wait_for_idle(service);
    expect(service.get_snapshot().entries.filter((entry) => entry.kind === "user_message")).toEqual(
      [expect.objectContaining({ text: "原任务", delivery: "round", status: "success" })],
    );
    expect(fake_agent_state.model_call_count).toBe(1);
  });

  it.each(["SDK 回执", "回执后同步"] as const)(
    "已受理的自动继续遇到%s故障时沿用原输入，模型结束前不释放租约",
    async (boundary) => {
      const { service, runtime_gate, set_auto_continue_settings } = await create_service();
      set_auto_continue_settings({
        agent_auto_continue_enabled: true,
        agent_auto_continue_max_continues: 1,
      });
      const fault = new Error(`Continuation failure: ${boundary}`);
      agent_completion_judge_fixture.judge.mockImplementationOnce(async () => {
        fake_agent_state.mode = "pending";
        const chat = service["chat"]!;
        const conversation = chat["conversation"];
        const submit = conversation.submit.bind(conversation);
        vi.spyOn(conversation, "submit").mockImplementationOnce(async (draft, context) => {
          const submission = await submit(draft, context);
          if (boundary === "SDK 回执") throw fault;
          vi.spyOn(chat, "flush").mockRejectedValueOnce(fault);
          return submission;
        });
        return { completed: false, reason: "还有工作。" };
      });
      try {
        await service.send_message({ text: "原任务", attachments: [] });
        await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
        await vi.waitFor(() =>
          expect(service.get_snapshot().autoContinue).toMatchObject({ attempt: 1 }),
        );
        expect(runtime_gate.get_snapshot().owner).toBe("agent");
      } finally {
        fake_agent_state.release_pending?.();
      }
      await wait_for_idle(service);
      expect(
        service.get_snapshot().entries.filter((entry) => entry.kind === "user_message"),
      ).toEqual([
        expect.objectContaining({ text: "原任务", delivery: "round", status: "success" }),
        expect.objectContaining({ delivery: "auto_continue", status: "success" }),
      ]);
      expect(fake_agent_state.model_call_count).toBe(2);
      expect(runtime_gate.get_snapshot().owner).toBeNull();
    },
  );

  it("无下一项的决定生效后，迟到发送等待结算并开启新轮次", async () => {
    const { service, runtime_gate } = await create_service();
    const finishing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finish = service["finish_execution"].bind(service);
    vi.spyOn(service, "finish_execution").mockImplementationOnce(
      async (chat, execution, errors) => {
        finishing.resolve();
        await release.promise;
        return finish(chat, execution, errors);
      },
    );
    await service.send_message({ text: "旧任务", attachments: [] });
    await finishing.promise;
    const last = service["next_input_settled"];
    const late = service.send_message({ text: "迟到的新任务", attachments: [] });
    try {
      // 等真实发送抵达串行受理边界，此时仍不能消费新输入。
      await vi.waitFor(() => expect(service["next_input_settled"]).not.toBe(last));
      await service["next_input_settled"];
      expect(runtime_gate.get_snapshot().owner).toBe("agent");
      expect(service.get_snapshot().inputQueue.items).toEqual([]);
    } finally {
      release.resolve();
    }
    await late;
    await wait_for_idle(service);
    expect(service.get_snapshot().entries.filter((entry) => entry.kind === "user_message")).toEqual(
      [
        expect.objectContaining({ text: "旧任务", status: "success" }),
        expect.objectContaining({ text: "迟到的新任务", delivery: "round", status: "success" }),
      ],
    );
    expect(service.get_snapshot().inputQueue.items).toEqual([]);
  });

  it("新用户轮次开始时重置自动继续计数", async () => {
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({
      agent_auto_continue_enabled: true,
      agent_auto_continue_max_continues: 1,
    });
    agent_completion_judge_fixture.judge.mockResolvedValue({
      completed: false,
      reason: "remaining_count 仍是 3。",
    });

    await service.send_message({ text: "第一轮", attachments: [] });
    await wait_for_idle(service);
    expect(agent_completion_judge_fixture.judge).toHaveBeenCalledTimes(1);

    await service.send_message({ text: "第二轮", attachments: [] });
    await wait_for_idle(service);
    expect(agent_completion_judge_fixture.judge).toHaveBeenCalledTimes(2);
  });

  it("自动继续次数按任务链累计并在重启后从历史恢复", async () => {
    const { service, set_auto_continue_settings, set_auto_resume_settings, session_state } =
      await create_service();
    set_auto_continue_settings({
      agent_auto_continue_enabled: true,
      agent_auto_continue_max_continues: 3,
    });
    set_auto_resume_settings({ agent_auto_resume_enabled: false });
    const attempts: Array<number | undefined> = [];
    agent_completion_judge_fixture.judge
      .mockImplementationOnce(async () => {
        attempts.push(service.get_snapshot().autoContinue?.attempt);
        return { completed: false, reason: "第 1 次未完成" };
      })
      .mockImplementationOnce(async () => {
        attempts.push(service.get_snapshot().autoContinue?.attempt);
        // 让自动继续轮次失败，验证重启后手动继续仍沿用同一任务链计数。
        fake_agent_state.mode = "error";
        return { completed: false, reason: "第 2 次未完成" };
      })
      .mockImplementation(async () => {
        attempts.push(service.get_snapshot().autoContinue?.attempt);
        return { completed: false, reason: "仍未完成" };
      });

    await service.send_message({ text: "整章校对", attachments: [] });
    await wait_for_idle(service);
    expect(
      service.get_snapshot().entries.filter((entry) => entry.kind === "user_message"),
    ).toHaveLength(3);
    expect(service.get_snapshot().entries.at(-1)).toMatchObject({ status: "error" });

    await session_state.mark_loaded("other.lg");
    await session_state.mark_loaded("test.lg");
    expect(service.get_snapshot().autoContinue).toBeNull();
    fake_agent_state.mode = "success";

    await service.continue_chat({ chatId: service.get_snapshot().chatId });
    await wait_for_idle(service);

    // 重启与手动继续都不会重置按任务链累计的自动继续次数。
    expect(attempts).toEqual([1, 2, 3]);
    const rounds = service
      .get_snapshot()
      .entries.filter(
        (entry): entry is Extract<AgentEntry, { kind: "user_message" }> =>
          entry.kind === "user_message",
      );
    expect(rounds.map((entry) => entry.delivery)).toEqual([
      "round",
      "auto_continue",
      "auto_continue",
      "auto_continue",
    ]);
    expect(rounds.every((entry) => entry.status === "success")).toBe(true);
  });

  it("自动继续提交失败时不消耗次数且当前轮次保持成功", async () => {
    const { service, set_auto_continue_settings, diagnostics } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    agent_completion_judge_fixture.judge.mockResolvedValueOnce({
      completed: false,
      reason: "remaining_count 仍是 4。",
    });
    const original_submit = AgentChat.prototype.submit;
    // 原型 spy 不会被用例级 mockReset 恢复，显式还原避免后续用例命中这里的抛错实现。
    const submit = vi.spyOn(AgentChat.prototype, "submit").mockImplementation(function (
      this: AgentChat,
      message,
      prepared,
      execution,
      delivery,
      queuedId,
      commandId,
    ) {
      if (delivery === "auto_continue")
        return Promise.reject(new Error("auto continue submit failed"));
      return original_submit.call(
        this,
        message,
        prepared,
        execution,
        delivery,
        queuedId,
        commandId,
      );
    });
    try {
      await service.send_message({ text: "提交失败", attachments: [] });
      await wait_for_idle(service);

      // 提交失败不写入历史，因此次数仍按 0 推导，原轮次保持成功收口。
      const rounds = service
        .get_snapshot()
        .entries.filter(
          (entry): entry is Extract<AgentEntry, { kind: "user_message" }> =>
            entry.kind === "user_message",
        );
      expect(rounds).toHaveLength(1);
      expect(rounds[0]).toMatchObject({ delivery: "round", status: "success" });
      expect(service.get_snapshot()).toMatchObject({ state: "idle", autoContinue: null });
      expect(diagnostics()).toMatchObject([
        { level: "warning", content: { event: "operation_end", operation: "cleanup" } },
      ]);
    } finally {
      submit.mockRestore();
    }
  });

  it("自动继续轮次失败后自动重试定位该轮次", async () => {
    vi.useFakeTimers();
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    agent_completion_judge_fixture.judge
      .mockImplementationOnce(async () => {
        fake_agent_state.mode = "retry_exhausted";
        return { completed: false, reason: "remaining_count 仍是 2。" };
      })
      .mockResolvedValue({ completed: true, reason: "已完成" });

    await service.send_message({ text: "继续后失败", attachments: [] });
    await advance_to_auto_resume(service);

    const failed = service
      .get_snapshot()
      .entries.findLast(
        (entry): entry is Extract<AgentEntry, { kind: "user_message" }> =>
          entry.kind === "user_message",
      );
    expect(failed).toMatchObject({ delivery: "auto_continue", status: "error" });
    expect(service.get_snapshot().autoResume).toMatchObject({
      roundId: failed!.id,
      attempt: 1,
    });

    fake_agent_state.mode = "success";
    await vi.advanceTimersByTimeAsync(5_000);
    await wait_for_idle(service);

    expect(service.get_snapshot().autoResume).toBeNull();
    expect(service.get_snapshot().entries.find((entry) => entry.id === failed!.id)).toMatchObject({
      status: "success",
      failure: null,
    });
  });

  it("自动继续轮次失败后可手动继续同一轮次", async () => {
    vi.useFakeTimers();
    const { service, set_auto_continue_settings } = await create_service();
    set_auto_continue_settings({ agent_auto_continue_enabled: true });
    agent_completion_judge_fixture.judge
      .mockImplementationOnce(async () => {
        fake_agent_state.mode = "retry_exhausted";
        return { completed: false, reason: "未完成" };
      })
      .mockResolvedValue({ completed: true, reason: "已完成" });

    await service.send_message({ text: "手动接续", attachments: [] });
    await advance_to_auto_resume(service);
    const failed = service
      .get_snapshot()
      .entries.findLast(
        (entry): entry is Extract<AgentEntry, { kind: "user_message" }> =>
          entry.kind === "user_message",
      );
    expect(failed).toMatchObject({ delivery: "auto_continue", status: "error" });

    await service.stop();
    fake_agent_state.mode = "success";
    await service.continue_chat({ chatId: service.get_snapshot().chatId });
    await wait_for_idle(service);

    // 手动继续沿用失败轮次，不新建轮次。
    expect(
      service.get_snapshot().entries.filter((entry) => entry.kind === "user_message"),
    ).toHaveLength(2);
    expect(service.get_snapshot().entries.find((entry) => entry.id === failed!.id)).toMatchObject({
      status: "success",
    });
  });

  it("取消等待与手动继续都不消耗自动重试次数", async () => {
    vi.useFakeTimers();
    const { service } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "取消等待", attachments: [] });
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 1 });

    await service.stop();
    expect(service.get_snapshot().autoResume).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fake_agent_state.model_call_count).toBe(4);

    await service.continue_chat({ chatId: service.get_snapshot().chatId });
    await advance_to_auto_resume(service);
    // 取消等待没有写入历史，手动继续也不写入 auto_resume，下一次等待仍从第 1 次开始。
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 1 });
    await service.stop();
  });

  it("重启后自动重试次数按已提交历史恢复", async () => {
    vi.useFakeTimers();
    const { service, session_state } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "重启后计数", attachments: [] });
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 1 });

    // 第一次自动重试实际提交并再次失败，历史里留下一条 auto_resume。
    await vi.advanceTimersByTimeAsync(5_000);
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 2 });

    await service.stop();
    await session_state.mark_loaded("other.lg");
    await session_state.mark_loaded("test.lg");
    expect(service.get_snapshot().autoResume).toBeNull();

    await service.continue_chat({ chatId: service.get_snapshot().chatId });
    await advance_to_auto_resume(service);
    // 已提交的 1 次自动重试仍计入，重启与手动继续都不会清零。
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 2 });
    await service.stop();
  });

  it("空闲等待自动重试时停止立即发布清除快照", async () => {
    vi.useFakeTimers();
    const { service, publish } = await create_service();
    fake_agent_state.mode = "retry_exhausted";

    await service.send_message({ text: "停止等待", attachments: [] });
    await advance_to_auto_resume(service);
    expect(service.get_snapshot().autoResume).not.toBeNull();
    publish.mockClear();

    await service.stop();

    expect(service.get_snapshot().autoResume).toBeNull();
    expect(change_calls(publish)).toContainEqual([
      expect.any(String),
      expect.objectContaining({ type: "auto_resume", autoResume: null }),
    ]);
  });

  it("分页读取窗口并拒绝失效游标与非法页大小", async () => {
    const { service } = await create_service();
    for (const text of ["第一轮", "第二轮"]) {
      await service.send_message({ text, attachments: [] });
      await wait_for_idle(service);
    }
    const chat_id = service.get_snapshot().chatId;

    const latest = await service.get_timeline_page({ chatId: chat_id, before: null, limit: 1 });
    expect(latest.chatId).toBe(chat_id);
    expect(latest.entries).toHaveLength(1);
    expect(latest.headers.length).toBeGreaterThan(0);
    expect(latest.nextCursor).not.toBeNull();

    const earlier = await service.get_timeline_page({
      chatId: chat_id,
      before: latest.nextCursor,
      limit: 40,
    });
    expect(earlier.chatId).toBe(chat_id);
    expect(earlier.entries.length).toBeLessThanOrEqual(40);

    await expect(
      service.get_timeline_page({ chatId: chat_id, before: "missing", limit: 40 }),
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      public_details: { reason: "agent_timeline_cursor_expired" },
    });
    await expect(
      service.get_timeline_page({ chatId: chat_id, before: null, limit: 41 }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    await expect(
      service.get_timeline_page({ chatId: chat_id, before: null, limit: 0 }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
  });

  it("工具详情按条目身份读取完整输出，时间线只保留预览", async () => {
    const full = "z".repeat(3000);
    const create_tools = workspace_tools.create_agent_workspace_run_tool;
    const mock = vi
      .spyOn(workspace_tools, "create_agent_workspace_run_tool")
      .mockImplementation((options) => ({
        ...create_tools(options),
        execute: async () => ({ output: [{ type: "text", text: full }], details: {} }),
      }));
    try {
      const { service } = await create_service();
      fake_agent_state.mode = "tool_only";
      await service.send_message({ text: "查询", attachments: [] });
      await wait_for_idle(service);
      const snapshot = service.get_snapshot();
      const tool = snapshot.entries.find((entry) => entry.kind === "tool_call");
      expect(tool).toBeDefined();
      expect(tool).toMatchObject({
        output: ["z".repeat(2048)],
        outputTruncated: true,
      });

      await expect(
        service.get_timeline_entry({ chatId: snapshot.chatId, id: tool!.id }),
      ).resolves.toMatchObject({
        chatId: snapshot.chatId,
        entry: { kind: "tool_call", id: tool!.id, output: [full], outputTruncated: false },
      });
      await expect(
        service.get_timeline_entry({ chatId: snapshot.chatId, id: "missing" }),
      ).rejects.toMatchObject({ code: "request.validation_failed" });
      await expect(
        service.get_timeline_entry({ chatId: snapshot.chatId, id: "" }),
      ).rejects.toMatchObject({ code: "request.validation_failed" });
    } finally {
      mock.mockRestore();
    }
  });

  it("已受理 steer 的后续生成失败时，整个产品轮次失败并暂停草稿", async () => {
    const { service } = await create_service();
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "初始输入", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    await service.send_message({ text: "即时输入", attachments: [] });
    await service.send_queued_message({ id: service.get_snapshot().inputQueue.items[0]!.id });
    await service.send_message({ text: "后续草稿", attachments: [] });
    fake_agent_state.mode = "error";
    fake_agent_state.release_pending?.();
    await wait_for_idle(service);
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "error" });
    expect(service.get_snapshot().inputQueue).toMatchObject({
      paused: true,
      items: [{ text: "后续草稿" }],
    });
  });

  it.each(["success", "stop", "failure"] as const)(
    "截断恢复持续占用未消费 steer，%s 后按回执消费或归还",
    async (outcome) => {
      const { service, runtime_gate } = await create_service();
      await prepare_manual_compaction_history(service);
      const before = fake_agent_state.model_call_count;
      fake_agent_state.mode = "length_pending";
      await service.send_message({ text: "需要恢复", attachments: [] });
      await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
      await service.send_message({ text: "恢复后优先处理", attachments: [] });
      const id = service.get_snapshot().inputQueue.items[0]!.id;
      await service.send_queued_message({ id });
      expect(service.get_snapshot().inputQueue.items[0]?.status).toBe("sending");
      fake_agent_state.hold_next_summary = true;
      fake_agent_state.release_pending?.();
      await vi.waitFor(() => expect(fake_agent_state.release_summary).not.toBeNull());
      expect(service.get_snapshot().inputQueue.items[0]?.status).toBe("sending");
      await expect(service.delete_queued_message({ id })).rejects.toThrow();
      await expect(
        service.update_queued_message({ id, message: { text: "不能改写", attachments: [] } }),
      ).rejects.toThrow();
      if (outcome === "stop") await service.stop();
      if (outcome === "failure") fake_agent_state.summary_failures_remaining = 100;
      fake_agent_state.release_summary?.();
      await wait_for_idle(service);
      if (outcome !== "success") {
        expect(service.get_snapshot().inputQueue).toMatchObject({
          paused: true,
          items: [{ id, text: "恢复后优先处理", status: "queued" }],
        });
        expect(
          service
            .get_snapshot()
            .entries.some(
              (entry) => entry.kind === "user_message" && entry.text === "恢复后优先处理",
            ),
        ).toBe(false);
        await service.update_queued_message({ id, message: { text: "可编辑", attachments: [] } });
        expect(runtime_gate.get_snapshot().owner).toBeNull();
        return;
      }
      expect(fake_agent_state.model_call_count - before).toBe(2);
      expect(
        service
          .get_snapshot()
          .entries.filter(
            (entry) => entry.kind === "user_message" && entry.text === "恢复后优先处理",
          ),
      ).toMatchObject([{ delivery: "steer" }]);
      expect(service.get_snapshot().inputQueue.items).toEqual([]);
      expect(JSON.stringify(fake_agent_state.summary_contexts)).not.toContain("废弃的恢复尝试");
      expect(JSON.stringify(fake_agent_state.model_contexts.at(-1))).not.toContain(
        "废弃的恢复尝试",
      );
      expect(runtime_gate.get_snapshot().owner).toBeNull();
    },
  );
  it("连续截断只补救一次，保留用量并以失败结束", async () => {
    const { service } = await create_service();
    await prepare_manual_compaction_history(service);
    const before = fake_agent_state.model_call_count;
    const usage = service.get_snapshot().usage.output;
    fake_agent_state.length_responses_remaining = 2;
    await service.send_message({ text: "连续截断", attachments: [] });
    await wait_for_idle(service);
    expect(fake_agent_state.model_call_count - before).toBe(2);
    expect(
      service.get_snapshot().entries.findLast((entry) => entry.kind === "user_message"),
    ).toMatchObject({ text: "连续截断", status: "error" });
    expect(service.get_snapshot().usage.output).toBeGreaterThan(usage);
    await service.continue_chat({});
    await wait_for_idle(service);
    expect(JSON.stringify(fake_agent_state.model_contexts.at(-1))).not.toContain("废弃的恢复尝试");
  });
  it("length 输出达到原始预算时不触发截断补救", async () => {
    const { service } = await create_service();
    fake_agent_state.max_tokens = 1;
    fake_agent_state.mode = "length";
    await service.send_message({ text: "允许到达预算", attachments: [] });
    await wait_for_idle(service);
    expect(fake_agent_state.request_kinds).toEqual(["model"]);
    expect(service.get_snapshot().entries[0]).toMatchObject({ status: "success" });
  });

  it.each(["overflow", "length"] as const)(
    "%s 恢复失败按当前运行结算并暂停队列，继续时不重放废弃响应",
    async (mode) => {
      const { service } = await create_service();
      await prepare_manual_compaction_history(service);
      fake_agent_state.mode = mode;
      fake_agent_state.hold_next_summary = true;
      fake_agent_state.summary_failures_remaining = 1;

      await service.send_message({ text: "触发恢复", attachments: [] });
      await vi.waitFor(() => expect(fake_agent_state.release_summary).not.toBeNull());
      await service.send_message({ text: "排队工作", attachments: [] });
      fake_agent_state.release_summary?.();
      await wait_for_idle(service);

      expect(service.get_snapshot()).toMatchObject({
        inputQueue: { paused: true, items: [{ text: "排队工作" }] },
      });
      expect(
        service.get_snapshot().entries.findLast((entry) => entry.kind === "user_message"),
      ).toMatchObject({ text: "触发恢复", status: "error" });
      expect(fake_agent_state.prompts).not.toContain("排队工作");

      await service.continue_chat({});
      await wait_for_idle(service);
      expect(JSON.stringify(fake_agent_state.model_contexts)).not.toContain("废弃的恢复尝试");
      expect(service.get_snapshot()).toMatchObject({ inputQueue: { paused: false, items: [] } });
      expect(
        service.get_snapshot().entries.findLast((entry) => entry.kind === "user_message"),
      ).toMatchObject({ text: "排队工作", status: "success" });
    },
  );

  it("溢出恢复成功后再次压缩和请求都不恢复废弃响应", async () => {
    const { service, diagnostics } = await create_service();
    await prepare_manual_compaction_history(service);
    fake_agent_state.mode = "overflow";

    await service.send_message({ text: "触发恢复", attachments: [] });
    await wait_for_idle(service);
    expect(
      service.get_snapshot().entries.findLast((entry) => entry.kind === "user_message"),
    ).toMatchObject({ text: "触发恢复", status: "success" });

    await service.send_message({ text: `后续材料${"x".repeat(80_000)}`, attachments: [] });
    await wait_for_idle(service);
    await service.compact_context();
    await vi.waitFor(() =>
      expect(service.get_snapshot().entries.at(-1)).toMatchObject({
        kind: "context_compaction",
        status: "success",
      }),
    );
    await service.send_message({ text: "压缩后继续", attachments: [] });
    await wait_for_idle(service);

    expect(fake_agent_state.summary_contexts.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(fake_agent_state.summary_contexts)).not.toContain("废弃的恢复尝试");
    expect(JSON.stringify(fake_agent_state.model_contexts)).not.toContain("废弃的恢复尝试");
    expect(diagnostics()).toEqual([]);
  });

  it("重试等待期间 stop 会取消后续调用且不报告失败", async () => {
    vi.useFakeTimers();
    const { service, diagnostics } = await create_service();
    fake_agent_state.mode = "retry";
    await service.send_message({ text: "取消重试", attachments: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake_agent_state.model_call_count).toBe(1);

    expect(await service.stop()).toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot().state).toBe("stopping");
    await vi.runAllTimersAsync();

    expect(fake_agent_state.model_call_count).toBe(1);
    expect(diagnostics()).toEqual([]);
  });

  it("空闲会话手动压缩旧历史，不创建模型轮次并更新上下文可用性", async () => {
    const { service } = await create_service();
    await prepare_manual_compaction_history(service);
    const before = service.get_snapshot();
    const visible_entries = before.entries.filter((entry) => entry.kind !== "context_compaction");
    const model_calls = fake_agent_state.request_kinds.filter((kind) => kind === "model").length;
    expect(before.context.compactable).toBe(true);

    await expect(service.compact_context()).resolves.toEqual({ revision: expect.any(Number) });
    await vi.waitFor(() =>
      expect(service.get_snapshot().entries.at(-1)).toMatchObject({
        kind: "context_compaction",
        status: "success",
      }),
    );

    const after = service.get_snapshot();
    expect(after.state).toBe("idle");
    expect(after.context.compactable).toBe(false);
    expect(after.context.tokens ?? Number.POSITIVE_INFINITY).toBeLessThan(before.context.tokens!);
    expect(after.entries.filter((entry) => entry.kind !== "context_compaction")).toEqual(
      visible_entries,
    );
    expect(fake_agent_state.request_kinds.filter((kind) => kind === "model")).toHaveLength(
      model_calls,
    );
    expect(fake_agent_state.request_kinds.at(-1)).toBe("summary");
  });

  it("手动压缩先返回受理回执，确认切点后公开 running 并由后台结算", async () => {
    const { service, runtime_gate } = await create_service();
    await prepare_manual_compaction_history(service);
    fake_agent_state.hold_next_summary = true;
    const acknowledgement = await service.compact_context();
    expect(acknowledgement).toEqual({ revision: service.get_snapshot().revision });

    await vi.waitFor(() =>
      expect(service.get_snapshot().entries.at(-1)).toMatchObject({
        kind: "context_compaction",
        status: "running",
      }),
    );
    expect(runtime_gate.get_snapshot().owner).toBe("agent");

    await vi.waitFor(() => expect(fake_agent_state.release_summary).not.toBeNull());
    fake_agent_state.release_summary?.();
    await vi.waitFor(() =>
      expect(service.get_snapshot().entries.at(-1)).toMatchObject({
        kind: "context_compaction",
        status: "success",
      }),
    );
    expect(runtime_gate.get_snapshot().owner).toBeNull();
  });

  it("手动压缩可停止，取消后保留历史和用量并释放占用", async () => {
    const { service, runtime_gate, diagnostics, log_append } = await create_service();
    await prepare_manual_compaction_history(service);
    const before = service.get_snapshot();
    fake_agent_state.hold_next_summary = true;
    await service.compact_context();
    await vi.waitFor(() => expect(fake_agent_state.release_summary).not.toBeNull());
    await service.stop();
    expect(service.get_snapshot().state).toBe("stopping");
    expect(runtime_gate.get_snapshot().owner).toBe("agent");
    fake_agent_state.release_summary?.();
    await wait_for_idle(service);
    expect(runtime_gate.get_snapshot().owner).toBeNull();
    expect(
      service.get_snapshot().entries.filter((entry) => entry.kind !== "context_compaction"),
    ).toEqual(before.entries.filter((entry) => entry.kind !== "context_compaction"));
    expect(service.get_snapshot().entries.at(-1)).toMatchObject({
      kind: "context_compaction",
      status: "stopped",
    });
    expect(service.get_snapshot().usage.output).toBeGreaterThanOrEqual(before.usage.output);
    expect(diagnostics()).toEqual([]);
    const ends = log_append.mock.calls
      .map(([payload]) => payload)
      .filter(
        (payload) =>
          payload.content.event === "compaction_end" && payload.content.status === "stopped",
      );
    expect(ends).toMatchObject([
      { level: "info", content: { stop_reason: "user", reason: "manual" } },
    ]);
    expect(ends[0].content.run_id).toBeUndefined();
  });

  it("手动压缩失败保留历史与重试能力并释放运行 lease", async () => {
    const { service, runtime_gate, log_append } = await create_service();
    await prepare_manual_compaction_history(service);
    const before = service.get_snapshot();
    fake_agent_state.summary_failures_remaining = 100;

    await expect(service.compact_context()).resolves.toEqual({ revision: expect.any(Number) });
    await vi.waitFor(() =>
      expect(service.get_snapshot().entries.at(-1)).toMatchObject({
        kind: "context_compaction",
        status: "error",
      }),
    );

    const failures = log_append.mock.calls
      .map(([payload]) => payload)
      .filter((payload) => payload.error !== undefined);
    expect(failures).toMatchObject([
      {
        level: "warning",
        content: {
          event: "compaction_end",
          status: "error",
          reason: "manual",
          task_id: expect.any(Number),
        },
        error: { message: expect.any(String) },
      },
    ]);
    const failed = service.get_snapshot();
    expect(failed.context).toEqual(before.context);
    expect(runtime_gate.get_snapshot().owner).toBeNull();

    fake_agent_state.summary_failures_remaining = 0;
    await expect(service.compact_context()).resolves.toEqual({ revision: expect.any(Number) });
    await vi.waitFor(() =>
      expect(service.get_snapshot().entries.at(-1)).toMatchObject({
        kind: "context_compaction",
        status: "success",
      }),
    );
  });

  it("reset 等待已受理的手动压缩退出后发布空会话", async () => {
    const { service, runtime_gate } = await create_service();
    await prepare_manual_compaction_history(service);
    fake_agent_state.hold_next_summary = true;
    fake_agent_state.hold_idle = true;
    await service.compact_context();
    await vi.waitFor(() => expect(fake_agent_state.release_summary).not.toBeNull());

    let reset_settled = false;
    const reset = service.reset().then((acknowledgement) => {
      reset_settled = true;
      return acknowledgement;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reset_settled).toBe(false);

    fake_agent_state.hold_idle = false;
    fake_agent_state.release_summary?.();
    await expect(reset).resolves.toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot()).toMatchObject({
      state: "idle",
      entries: [],
      context: { tokens: null, compactable: false, limits: null },
    });
    expect(runtime_gate.get_snapshot().owner).toBeNull();
  });

  it("运行中与历史不足固定保留量时拒绝手动压缩", async () => {
    const { service } = await create_service();
    await expect(service.compact_context()).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );

    await service.send_message({ text: "短历史", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().context.compactable).toBe(false);
    await expect(service.compact_context()).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );

    fake_agent_state.mode = "pending";
    await service.send_message({ text: "持续运行", attachments: [] });
    await vi.waitFor(() => expect(service.get_snapshot().state).toBe("running"));
    await expect(service.compact_context()).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    await service.stop();
  });

  it("高用量回答触发阈值压缩，公开时间线不缩水且下一轮从摘要继续", async () => {
    const { service, publish } = await create_service();
    fake_agent_state.context_window = TEST_COMPACTION_CONTEXT_WINDOW;
    for (const round of [1, 2, 3, 4, 5]) {
      await service.send_message({
        text: `第${round.toString()}轮${"x".repeat(40_000)}`,
        attachments: [],
      });
      await wait_for_idle(service);
    }
    const after_compaction = service.get_snapshot();
    const usage_tokens = change_calls(publish).flatMap(([, event]) =>
      event["type"] === "context" ? [Number((event["context"] as JsonRecord)["tokens"])] : [],
    );

    expect(fake_agent_state.request_kinds).toContain("summary");
    expect(
      after_compaction.entries.filter((entry) => entry.kind !== "context_compaction"),
    ).toHaveLength(10);
    expect(after_compaction.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "context_compaction", status: "success" }),
      ]),
    );

    await service.send_message({ text: "继续", attachments: [] });
    await wait_for_idle(service);
    const next_context = fake_agent_state.model_contexts.at(-1);
    expect(JSON.stringify(next_context?.find((message) => message.role !== "system"))).toContain(
      "压缩摘要",
    );
    expect(JSON.stringify(next_context)).toContain("第5轮");
    expect(service.get_snapshot().context.tokens ?? Number.POSITIVE_INFINITY).toBeLessThan(
      Math.max(...usage_tokens),
    );
    expect(
      service.get_snapshot().entries.filter((entry) => entry.kind !== "context_compaction"),
    ).toHaveLength(12);
  });

  it("长工具结果跨阈值后保留调用配对，压缩并继续同一轮次", async () => {
    const { service, read_items } = await create_service();
    await prepare_long_tool_history(service, read_items);
    expect(fake_agent_state.request_kinds).not.toContain("summary");
    const requests_before_compaction = fake_agent_state.request_kinds.length;
    fake_agent_state.mode = "tool_compaction";

    await service.send_message({ text: "检查长条目", attachments: [] });
    await wait_for_idle(service);

    const compaction_requests = fake_agent_state.request_kinds.slice(requests_before_compaction);
    expect(compaction_requests[0]).toBe("model");
    expect(compaction_requests).toContain("summary");
    expect(compaction_requests.at(-1)).toBe("model");
    expect(compaction_requests.filter((kind) => kind === "model")).toHaveLength(2);
    expect(read_items).toHaveBeenCalledOnce();
    expect(service.get_snapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "context_compaction", status: "success" }),
        expect.objectContaining({
          kind: "assistant_message",
          parts: [{ kind: "text", text: "压缩后完成" }],
          status: "success",
        }),
      ]),
    );
    expect(
      service
        .get_snapshot()
        .entries.filter((entry) => entry.kind === "user_message" && entry.text === "检查长条目"),
    ).toHaveLength(1);

    const resumed_context = fake_agent_state.model_contexts.at(-1) ?? [];
    const call_index = resumed_context.findIndex(
      (message) =>
        message.role === "assistant" &&
        JSON.stringify(message.content).includes("tool-compaction-query"),
    );
    const result_index = resumed_context.findIndex(
      (message) => message.role === "toolResult" && message.toolCallId === "tool-compaction-query",
    );
    expect(call_index).toBeGreaterThanOrEqual(0);
    expect(result_index).toBeGreaterThan(call_index);
  });

  it("工具轮次压缩后优先消费待发送 steer", async () => {
    const { service, read_items } = await create_service();
    await prepare_long_tool_history(service, read_items);
    const prompts_before = fake_agent_state.prompts.length;
    fake_agent_state.mode = "tool_compaction";
    fake_agent_state.hold_tool_execution = true;
    await service.send_message({ text: "检查长条目", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
    await service.send_message({ text: "插队优先", attachments: [] });
    const queued = service.get_snapshot();
    await vi.waitFor(() => expect(service.get_snapshot().inputQueue.canSendNow).toBe(true));
    await service.send_queued_message({ id: queued.inputQueue.items[0]!.id });

    fake_agent_state.mode = "success";
    fake_agent_state.release_tool_execution?.();
    await wait_for_idle(service);

    const prompts = fake_agent_state.prompts.slice(prompts_before);
    expect(prompts).toContain("插队优先");
    expect(prompts).not.toContain("继续");
    expect(service.get_snapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "context_compaction", status: "success" }),
        expect.objectContaining({
          kind: "user_message",
          delivery: "steer",
          text: "插队优先",
        }),
      ]),
    );
  });

  it("同一 run 压缩结束后恢复队列即时发送能力", async () => {
    const { service, read_items, publish } = await create_service();
    await prepare_long_tool_history(service, read_items);
    fake_agent_state.mode = "tool_compaction";
    fake_agent_state.hold_tool_execution = true;
    await service.send_message({ text: "检查长条目", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
    await service.send_message({ text: "等待发送", attachments: [] });

    fake_agent_state.mode = "success";
    fake_agent_state.release_tool_execution?.();
    await wait_for_idle(service);

    const events = change_calls(publish).map(([, event]) => event as PublishedChange);
    const compaction_end_index = events.findIndex(
      (event) =>
        event.type === "entry_upsert" &&
        event.entry.kind === "context_compaction" &&
        event.entry.status === "success",
    );
    expect(
      events
        .slice(compaction_end_index + 1)
        .some((event) => event.type === "input_queue" && event.inputQueue.canSendNow),
    ).toBe(true);
  });

  it("阻塞自动压缩失败结束本轮并暂停队列，下一轮可以重试", async () => {
    // 关闭自动续跑，让本用例专注手动重试语义，也避免等待定时器抢跑恢复失败轮次。
    const { service, read_items, log_append, set_auto_resume_settings } = await create_service();
    set_auto_resume_settings({ agent_auto_resume_enabled: false });
    await prepare_long_tool_history(service, read_items);
    fake_agent_state.mode = "tool_compaction";
    fake_agent_state.summary_failures_remaining = 100;
    fake_agent_state.hold_next_summary = true;
    const calls_before_compaction = fake_agent_state.model_call_count;

    await service.send_message({ text: "检查长条目", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_summary).not.toBeNull());
    await service.send_message({ text: "待继续", attachments: [] });
    fake_agent_state.release_summary?.();
    await wait_for_idle(service);

    const failed_compaction = service
      .get_snapshot()
      .entries.findLast((entry) => entry.kind === "context_compaction");
    expect(
      service.get_snapshot().entries.findLast((entry) => entry.kind === "user_message"),
    ).toMatchObject({ text: "检查长条目", status: "error" });
    expect(failed_compaction).toMatchObject({ status: "error" });
    expect(fake_agent_state.model_call_count - calls_before_compaction).toBe(1);
    expect(service.get_snapshot().inputQueue.paused).toBe(true);
    expect(
      log_append.mock.calls
        .map(([payload]) => payload)
        .filter(
          (payload) =>
            payload.content.event === "compaction_end" && payload.content.status === "error",
        ),
    ).toMatchObject([
      {
        level: "warning",
        content: { task_id: expect.any(Number) },
        error: { message: expect.any(String) },
      },
    ]);

    fake_agent_state.summary_failures_remaining = 0;
    fake_agent_state.mode = "success";
    await service.delete_queued_message({ id: service.get_snapshot().inputQueue.items[0]!.id });
    await service.send_message({ text: "下一轮", attachments: [] });
    await wait_for_idle(service);
    expect(
      service.get_snapshot().entries.findLast((entry) => entry.kind === "context_compaction"),
    ).toMatchObject({ status: "success" });
    expect(
      service.get_snapshot().entries.find((entry) => entry.id === failed_compaction?.id)?.status,
    ).toBe("error");
    expect(fake_agent_state.prompts.at(-1)).toBe("下一轮");
  });

  it("上下文压缩失败按固定上限自动续跑并在摘要恢复后完成", async () => {
    vi.useFakeTimers();
    const { service, read_items } = await create_service();
    await prepare_long_tool_history(service, read_items);
    fake_agent_state.mode = "tool_compaction";
    fake_agent_state.summary_failures_remaining = 100;

    await service.send_message({ text: "检查长条目", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 1, maxAttempts: 3 });

    fake_agent_state.summary_failures_remaining = 0;
    fake_agent_state.mode = "success";
    await vi.advanceTimersByTimeAsync(5_000);
    await wait_for_idle(service);

    expect(
      service.get_snapshot().entries.findLast((entry) => entry.kind === "context_compaction"),
    ).toMatchObject({ status: "success" });
    expect(
      service.get_snapshot().entries.findLast((entry) => entry.kind === "user_message"),
    ).toMatchObject({ text: "检查长条目", status: "success", failure: null });
    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
  });

  it("压缩失败持续发生时最多自动重试三次", async () => {
    vi.useFakeTimers();
    const { service, read_items, log_append } = await create_service();
    await prepare_long_tool_history(service, read_items);
    fake_agent_state.mode = "tool_compaction";
    fake_agent_state.summary_failures_remaining = 100;

    await service.send_message({ text: "检查长条目", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().autoResume).toMatchObject({ attempt: 1, maxAttempts: 3 });

    // 重试与失败在同一批定时器中级联，直到固定上限耗尽后不再安排。
    await vi.runAllTimersAsync();
    await wait_for_idle(service);

    expect(service.get_snapshot()).toMatchObject({ state: "idle", autoResume: null });
    const failed_summaries = log_append.mock.calls
      .map(([payload]) => payload)
      .filter(
        (payload) =>
          payload.content.event === "compaction_end" && payload.content.status === "error",
      );
    // 首次失败加上三次重试，共四次压缩失败。
    expect(failed_summaries).toHaveLength(4);
  });

  it("同一事件循环的第二条消息异步拒绝", async () => {
    const { service } = await create_service();
    fake_agent_state.mode = "pending";

    const first = service.send_message({ text: "第一轮", attachments: [] });
    const second = service.send_message({ text: "第二轮", attachments: [] });

    await expect(second).rejects.toThrow(expect.objectContaining({ code: "runtime.busy" }));
    await expect(first).resolves.toEqual({ revision: expect.any(Number) });
    expect(service.get_snapshot().state).toBe("running");
    expect(service.get_snapshot().entries).toEqual([expect.objectContaining({ text: "第一轮" })]);
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    await service.stop();
  });

  it("运行中消息按 FIFO 排队并在出队时采用模型设置", async () => {
    const { service, select_agent_model } = await create_service();
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "第一轮", attachments: [] });

    await service.send_message({ text: "第二轮", attachments: [] });
    await service.send_message({ text: "第三轮", attachments: [] });
    expect(service.get_snapshot().inputQueue.items.map((item) => item.text)).toEqual([
      "第二轮",
      "第三轮",
    ]);
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    select_agent_model("next");
    expect(fake_agent_state.model_ids).toEqual(["test-model"]);
    fake_agent_state.mode = "success";
    fake_agent_state.release_pending?.();
    await wait_for_idle(service);

    expect(fake_agent_state.model_ids).toEqual(["test-model", "next-model", "next-model"]);
    expect(fake_agent_state.prompts.slice(-3)).toEqual(["第一轮", "第二轮", "第三轮"]);
    expect(service.get_snapshot().inputQueue.items).toEqual([]);
    expect(
      service
        .get_snapshot()
        .entries.filter((entry) => entry.kind === "user_message")
        .map((entry) => entry.text),
    ).toEqual(["第一轮", "第二轮", "第三轮"]);
  });

  it("入队与修改只验证引用，发送准备失败保留队列和修订前历史", async () => {
    const images = {
      clear: vi.fn(),
      prepare: vi.fn(async () => {
        throw new Error("decode failed");
      }),
    };
    const { service } = await create_service(true, undefined, undefined, undefined, images);
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "第一轮", attachments: [] });
    const file_message = { text: "文件", attachments: [uploaded_file("broken")] };
    await service.send_message(file_message);
    const id = service.get_snapshot().inputQueue.items[0]!.id;
    await service.update_queued_message({ id, message: file_message });
    expect(images.prepare).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(service.get_snapshot().inputQueue.canSendNow).toBe(true));
    await expect(service.send_queued_message({ id })).rejects.toThrow("decode failed");
    expect(service.get_snapshot().inputQueue.items).toMatchObject([{ id, status: "queued" }]);
    fake_agent_state.mode = "success";
    fake_agent_state.release_pending?.();
    await wait_for_idle(service);
    expect(service.get_snapshot().inputQueue).toMatchObject({
      paused: true,
      items: [{ id, status: "queued" }],
    });
    const before = service.get_snapshot().entries;
    expect(before.filter((entry) => entry.kind === "user_message")).toHaveLength(1);
    await expect(
      service.revise_round({ entryId: before[0]!.id, message: file_message }),
    ).rejects.toThrow("decode failed");
    expect(service.get_snapshot().entries).toEqual(before);
  });

  it.each(["stop", "dispose"] as const)(
    "自动出队图片准备期间 %s 不产生错误诊断并释放运行权",
    async (action) => {
      const prepared = Promise.withResolvers<import("../../shared/agent-image").AgentImage>();
      const prepare = vi.fn(() => prepared.promise);
      const { service, runtime_gate, diagnostics } = await create_service(
        true,
        undefined,
        undefined,
        undefined,
        {
          clear: vi.fn(),
          prepare,
        },
      );
      fake_agent_state.mode = "pending";
      await service.send_message({ text: "第一轮", attachments: [] });
      await service.send_message({ text: "图片", attachments: [uploaded_file("pending")] });
      await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
      fake_agent_state.mode = "success";
      fake_agent_state.release_pending?.();
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
      const stopping = action === "stop" ? service.stop() : service.dispose();
      prepared.resolve({
        data: "ready",
        mimeType: "image/webp",
        width: 1,
        height: 1,
        originalWidth: 1,
        originalHeight: 1,
      });
      await stopping;
      await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());
      expect(diagnostics()).toEqual([]);
      if (action === "stop") {
        expect(service.get_snapshot().entries[0]).toMatchObject({
          text: "第一轮",
          status: "success",
        });
        expect(service.get_snapshot().inputQueue).toMatchObject({
          paused: true,
          items: [{ text: "图片", status: "queued" }],
        });
      }
      expect(fake_agent_state.model_call_count).toBe(1);
    },
  );

  it("队列发送预检失败保留原输入并暂停后续执行", async () => {
    const { service } = await create_service();
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "第一轮", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    await service.send_message({ text: "第二轮", attachments: [] });
    await service.send_message({ text: "第三轮", attachments: [] });
    fake_agent_state.auth_configured = false;
    fake_agent_state.release_pending?.();
    await wait_for_idle(service);
    expect(
      service.get_snapshot().entries.filter((entry) => entry.kind === "user_message"),
    ).toMatchObject([{ text: "第一轮", status: "success" }]);
    expect(service.get_snapshot().inputQueue).toMatchObject({
      paused: true,
      items: [
        { text: "第二轮", status: "queued" },
        { text: "第三轮", status: "queued" },
      ],
    });
  });

  it("停止会保留并暂停队列", async () => {
    const { service, runtime_gate } = await create_service();
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "第一轮", attachments: [] });
    await service.send_message({ text: "第二轮", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());

    await service.stop();
    await wait_for_idle(service);
    const snapshot = service.get_snapshot();

    expect(snapshot.state).toBe("idle");
    expect(snapshot.inputQueue).toMatchObject({ paused: true, items: [{ text: "第二轮" }] });
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());
    expect(service.get_snapshot().inputQueue.canSendNow).toBe(true);
    const task_lease = runtime_gate.begin_runtime("batch_translation");
    await expect(service.continue_chat({})).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    expect(service.get_snapshot().inputQueue).toMatchObject({
      paused: true,
      items: [{ text: "第二轮" }],
    });
    runtime_gate.finish_runtime(task_lease);
    await expect(service.send_message({ text: "不得越过队首", attachments: [] })).rejects.toThrow(
      expect.objectContaining({ code: "request.validation_failed" }),
    );

    fake_agent_state.mode = "success";
    await service.continue_chat({
      message: { text: "第三轮", attachments: [] },
    });
    await wait_for_idle(service);
    expect(fake_agent_state.prompts.slice(-2)).toEqual(["第二轮", "第三轮"]);
    expect(service.get_snapshot().inputQueue.items).toEqual([]);
  });

  it("暂停队列允许空 continue 且不制造公开空 user", async () => {
    const { service, runtime_gate } = await create_service();
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "第一轮", attachments: [] });
    await service.send_message({ text: "第二轮", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_pending).not.toBeNull());
    await service.stop();
    await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());

    fake_agent_state.mode = "success";
    await service.continue_chat({});
    await wait_for_idle(service);

    expect(service.get_snapshot().inputQueue.items).toEqual([]);
    expect(service.get_snapshot().entries.filter((entry) => entry.kind === "user_message")).toEqual(
      [
        expect.objectContaining({ text: "第一轮", status: "stopped" }),
        expect.objectContaining({ text: "第二轮", status: "success" }),
      ],
    );
  });

  it("失败轮次 continue 成功后自动消费暂停队列", async () => {
    const { service } = await create_service();
    fake_agent_state.mode = "tools_error";
    fake_agent_state.hold_tool_execution = true;
    await service.send_message({ text: "第一轮", attachments: [] });
    await vi.waitFor(() => expect(fake_agent_state.release_tool_execution).not.toBeNull());
    await service.send_message({ text: "第二轮", attachments: [] });
    fake_agent_state.release_tool_execution?.();
    await wait_for_idle(service);
    expect(service.get_snapshot().inputQueue).toMatchObject({
      paused: true,
      items: [{ text: "第二轮" }],
    });

    fake_agent_state.mode = "success";
    await service.continue_chat({});
    await wait_for_idle(service);

    expect(service.get_snapshot().inputQueue.items).toEqual([]);
    expect(
      service
        .get_snapshot()
        .entries.filter((entry) => entry.kind === "user_message")
        .map((entry) => entry.text),
    ).toEqual(["第一轮", "第二轮"]);
    expect(fake_agent_state.prompts.slice(-2)).toEqual(["继续", "第二轮"]);
  });

  it("立即发送由 Pi 消费后才从队列提交为 steer 消息", async () => {
    const { service } = await create_service();
    fake_agent_state.mode = "pending";
    await service.send_message({ text: "第一轮", attachments: [] });
    await service.send_message({ text: "插队消息", attachments: [] });
    const queued = service.get_snapshot();
    const item_id = queued.inputQueue.items[0]?.id;
    expect(item_id).toBeDefined();
    await vi.waitFor(() => expect(service.get_snapshot().inputQueue.canSendNow).toBe(true));

    await service.send_queued_message({ id: item_id! });
    expect(service.get_snapshot().inputQueue.items[0]?.status).toBe("sending");
    fake_agent_state.mode = "success";
    fake_agent_state.release_pending?.();
    await wait_for_idle(service);

    expect(service.get_snapshot().inputQueue.items).toEqual([]);
    expect(service.get_snapshot().entries.filter((entry) => entry.kind === "user_message")).toEqual(
      [
        expect.objectContaining({ text: "第一轮", delivery: "round" }),
        expect.objectContaining({ text: "插队消息", delivery: "steer" }),
      ],
    );
  });

  it.each([null, "next"])("批量翻译按保存偏好 %s 直接执行并跟随下一轮主模型", async (model_id) => {
    fake_agent_state.batch_mode = true;
    const run = vi.fn<
      import("../batch-translation/batch-translation-service").BatchTranslationService["run_under_agent"]
    >(async () => ({ status: "done", progress: normalize_batch_translation_progress({}) }));
    const { service, select_agent_model, select_batch_translation_model } = await create_service(
      true,
      undefined,
      undefined,
      { run_under_agent: run },
    );
    select_batch_translation_model(model_id);
    await service.send_message({ text: "执行翻译", attachments: [] });
    await wait_for_idle(service);
    expect(run).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(AbortSignal),
      expect.objectContaining(
        model_id === null
          ? { id: "active", model_id: "test-model", api_key: "secret", thinking: { level: "OFF" } }
          : {
              id: "next",
              model_id: "next-model",
              api_key: "next-secret",
              thinking: { level: "HIGH" },
            },
      ),
      { item_statuses: ["NONE"] },
    );
    expect(service.get_snapshot().pendingDecision).toBeNull();
    select_agent_model("next");
    await service.send_message({ text: "继续翻译", attachments: [] });
    await wait_for_idle(service);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.at(-1)?.[2]).toMatchObject({ id: "next" });
  });

  it("跟随批量调用默认降到最低可用等级", async () => {
    fake_agent_state.batch_mode = true;
    const run = vi.fn<
      import("../batch-translation/batch-translation-service").BatchTranslationService["run_under_agent"]
    >(async () => ({ status: "done", progress: normalize_batch_translation_progress({}) }));
    const fixture = await create_service(
      true,
      undefined,
      undefined,
      { run_under_agent: run },
      undefined,
      {
        read_models: () => [
          {
            id: "next-model",
            api: "openai-completions",
            provider: "openai",
            baseUrl: "https://example.test/v1",
            reasoning: true,
            contextWindow: 128_000,
            maxTokens: 16_000,
          },
        ],
      },
    );
    fixture.select_agent_model("next");

    await fixture.service.send_message({ text: "执行翻译", attachments: [] });
    await wait_for_idle(fixture.service);

    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[2].thinking.level).toBe("OFF");
  });

  it.each([{ cleanup_failed: false }, { cleanup_failed: true }])(
    "用户停止后同轮暂停，后续用户轮次可继续，$cleanup_failed",
    async ({ cleanup_failed }) => {
      fake_agent_state.batch_mode = true;
      fake_agent_state.batch_retries = 2;
      const progress = {
        start_time: 0,
        time: 0,
        total_line: 2,
        line: 1,
        processed_line: 1,
        error_line: 0,
        total_tokens: 0,
        total_input_tokens: 0,
        total_reasoning_tokens: 0,
        total_output_tokens: 0,
      };
      const run = vi.fn(async () => {
        const result = {
          status: cleanup_failed ? ("error" as const) : ("stopped" as const),
          stop_source: "user" as const,
          progress,
          run_progress: progress,
        };
        if (cleanup_failed)
          throw new BatchTranslationCompletionError(result, new Error("cleanup failed"));
        return result;
      });
      const { service, log_append } = await create_service(true, undefined, undefined, {
        run_under_agent: run,
      });
      await service.send_message({ text: "翻译工程", attachments: [] });

      await wait_for_idle(service);
      expect(run).toHaveBeenCalledTimes(1);
      expect(read_tool_output(service, "batch-translation")).toMatchObject({
        ...(cleanup_failed ? { code: "tool_failed" } : { status: "stopped" }),
        stop_source: "user",
        items: { total: 2, succeeded: 1, failed: 0, unfinished: 1 },
      });
      // 同轮再次调用被明确拒绝，不重放上次运行的统计。
      const outputs = service
        .get_snapshot()
        .entries.flatMap((entry) =>
          entry.kind === "tool_call" && entry.id.endsWith(":batch-translation") && entry.output
            ? [JSON.parse(entry.output[0]!) as JsonRecord]
            : [],
        );
      expect(outputs.slice(1)).toEqual([
        { code: "batch_translation.stopped", stop_source: "user" },
        { code: "batch_translation.stopped", stop_source: "user" },
      ]);
      if (cleanup_failed) {
        expect(
          log_append.mock.calls
            .map(([payload]) => payload)
            .filter((payload) => payload.error !== undefined),
        ).toMatchObject([
          {
            level: "error",
            content: {
              event: "tool_end",
              tool_name: "batch_item_translation",
              status: "error",
            },
            error: {
              cause_chain: expect.arrayContaining([
                expect.objectContaining({ name: "BatchTranslationCompletionError" }),
              ]),
            },
          },
        ]);
      }
      await service.send_message({ text: "继续翻译", attachments: [] });

      await wait_for_idle(service);
      expect(run).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["complete", "stop", "reset", "dispose"] as const)(
    "批量工具阻塞真实 SDK 回合并正确处理 %s",
    async (action) => {
      fake_agent_state.batch_mode = true;
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let signal: AbortSignal | undefined;
      let received_lease: import("../runtime-operation-gate").RuntimeLease | undefined;
      const { service, runtime_gate } = await create_service(true, undefined, undefined, {
        run_under_agent: async (lease, parent) => {
          received_lease = lease;
          signal = parent;
          await pending;
          return {
            status: parent.aborted ? "stopped" : "done",
            progress: {
              start_time: 0,
              time: 0,
              line: 2,
              total_line: 2,
              processed_line: 2,
              error_line: 0,
              total_tokens: 0,
              total_input_tokens: 0,
              total_reasoning_tokens: 0,
              total_output_tokens: 0,
            },
          };
        },
      });
      await service.send_message({ text: "翻译当前工程", attachments: [] });

      await vi.waitFor(() => expect(signal).toBeDefined());
      expect(fake_agent_state.model_call_count).toBe(1);
      expect(runtime_gate.get_snapshot().owner).toBe("agent");
      runtime_gate.assert_current_runtime(received_lease!, "agent");
      let closing: Promise<unknown> | undefined;
      if (action !== "complete") {
        closing = Promise.resolve(
          action === "stop"
            ? service.stop()
            : action === "reset"
              ? service.reset()
              : service.dispose(),
        );
        await vi.waitFor(() => expect(signal?.aborted).toBe(true));
        expect(runtime_gate.get_snapshot().owner).toBe("agent");
      }
      finish();
      await closing;
      await vi.waitFor(() => expect(runtime_gate.get_snapshot().owner).toBeNull());
      if (action === "complete") {
        expect(fake_agent_state.model_call_count).toBe(2);
        expect(read_tool_output(service, "batch-translation")).toMatchObject({
          status: "done",
          items: null,
          usage: null,
        });
      }
    },
  );

  it("资源未加载时拒绝启动模型回合", async () => {
    const { service } = await create_service(false);

    await expect(service.send_message({ text: "开始", attachments: [] })).rejects.toThrow(
      expect.objectContaining({ code: "runtime.internal_invariant" }),
    );
  });

  it("普通任务占用运行时期间拒绝 Agent 消息", async () => {
    const { service, runtime_gate } = await create_service();
    const lease = runtime_gate.begin_runtime("batch_translation");

    await expect(service.send_message({ text: "开始", attachments: [] })).rejects.toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    runtime_gate.finish_runtime(lease);
  });

  it("工程 A 切换到 B 后再打开 A，恢复原身份和历史并等待新指令", async () => {
    const { service, session_state } = await create_service();
    await service.send_message({ text: "工程 A", attachments: [] });
    await wait_for_idle(service);
    const original = service.get_snapshot();
    await session_state.mark_loaded("next.lg");
    await service.send_message({ text: "工程 B", attachments: [] });
    await wait_for_idle(service);
    expect(service.get_snapshot().chatId).not.toBe(original.chatId);
    const calls = fake_agent_state.model_call_count;
    await session_state.mark_loaded("test.lg");
    expect(service.get_snapshot()).toMatchObject({
      chatId: original.chatId,
      entries: original.entries,
      usage: original.usage,
      state: "idle",
      pendingDecision: null,
      inputQueue: { items: [], paused: false },
    });
    expect(fake_agent_state.model_call_count).toBe(calls);
    await service.reset();
    const reset = service.get_snapshot().chatId;
    expect(reset).not.toBe(original.chatId);
    await session_state.mark_loaded("next.lg");
    await session_state.mark_loaded("test.lg");
    expect(service.get_snapshot()).toMatchObject({ chatId: reset, entries: [] });
  });

  /** 只替换资源、模型与领域协作者，生命周期、门禁和 AgentChat 仍走生产实现。 */
  /** 自动重试设置随每次读取生效，便于用例在失败之间调整策略。 */
  type TestAutoResumeSettings = {
    agent_auto_resume_enabled: boolean;
    agent_auto_resume_initial_delay: number;
    agent_auto_resume_max_delay: number;
    agent_auto_resume_max_attempts: number;
  };
  /** 自动继续设置同样随每次读取生效，便于用例在轮次之间调整策略。 */
  type TestAutoContinueSettings = {
    agent_auto_continue_enabled: boolean;
    agent_auto_continue_max_continues: number;
  };

  async function create_service(
    load_resources = true,
    web_search?: AgentWebSearchPort,
    workspace?: AgentWorkspacePort,
    batch_translation?: Pick<
      import("../batch-translation/batch-translation-service").BatchTranslationService,
      "run_under_agent"
    >,
    images: ConstructorParameters<typeof AgentService>[0]["images"] = {
      clear: vi.fn(),
      prepare: async (data) => ({
        data: Buffer.from(data).toString("base64"),
        mimeType: "image/webp",
        width: 1,
        height: 1,
        originalWidth: 1,
        originalHeight: 1,
      }),
    },
    catalog: PiModelCatalogReader = { read_models: read_builtin_pi_models },
    novel_chapters?: AgentNovelChaptersPort,
    novel_chapter_import?: AgentNovelChapterImportPort,
    novel_chapter_read?: AgentNovelChapterReadPort,
    novel_chapter_sync?: AgentNovelChapterSyncPort,
    term_lookup?: AgentTermLookupPort,
    term_lookup_enabled = true,
    novel_sync_preview?: AgentNovelSyncPreviewPort,
    novel_sync_apply?: AgentNovelSyncApplyPort,
    novel_source_rebind?: AgentNovelSourceRebindPort,
    novel_chapter_upload?: AgentNovelChapterUploadPort,
    novel_chapter_line_upload?: AgentNovelChapterLineUploadPort,
    novel_metadata_read?: AgentNovelMetadataReadPort,
    novel_chapter_titles_update?: AgentNovelChapterTitlesUpdatePort,
    novel_toc_order_update?: AgentNovelTocOrderUpdatePort,
    novel_volumes_update?: AgentNovelVolumesUpdatePort,
  ): Promise<{
    workspace: AgentWorkspacePort;
    service: AgentService;
    skills: AgentSkillsService;
    publish: ReturnType<typeof vi.fn>;
    read_items: ReturnType<typeof vi.fn<() => JsonRecord[]>>;
    diagnostics: () => readonly LogAppendPayload[];
    log_append: ReturnType<typeof vi.fn>;
    select_agent_model: (model_id: "active" | "next") => void;
    set_app_language: (app_language: AppLanguage) => void;
    runtime_gate: RuntimeOperationGate;
    select_batch_translation_model: (model_id: string | null) => void;
    set_personality: (value: string | null) => void;
    set_approval_mode: (value: AgentApprovalMode) => void;
    set_auto_resume_settings: (value: Partial<TestAutoResumeSettings>) => void;
    set_auto_continue_settings: (value: Partial<TestAutoContinueSettings>) => void;
    set_term_lookup_enabled: (value: boolean) => void;
    session_state: ProjectSessionState;
  }> {
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded("test.lg");
    const read_items = vi.fn<() => JsonRecord[]>(() => []);
    let agent_model_id: "active" | "next" = "active";
    let batch_model_id: string | null = null;
    let app_language: AppLanguage = "ZH";
    let personality: string | null = null;
    let approval_mode: AgentApprovalMode = "manual";
    let auto_resume_settings: TestAutoResumeSettings = {
      agent_auto_resume_enabled: true,
      agent_auto_resume_initial_delay: 5,
      agent_auto_resume_max_delay: 300,
      agent_auto_resume_max_attempts: 0,
    };
    let auto_continue_settings: TestAutoContinueSettings = {
      agent_auto_continue_enabled: false,
      agent_auto_continue_max_continues: 10,
    };
    let agent_term_lookup_enabled = term_lookup_enabled;
    const settings = {
      read_setting: () => {
        return {
          app_language,
          agent_personality: personality,
          agent_approval_mode: approval_mode,
          ...auto_resume_settings,
          ...auto_continue_settings,
          agent_term_lookup_enabled,
          model_selection: {
            translation: "active",
            agent: agent_model_id,
            agent_batch_translation: batch_model_id,
          },
          models: [
            {
              id: "active",
              name: "Test",
              thinking: { level: "OFF" },
              api_format: "OpenAI",
              api_url: "https://example.test/v1",
              api_key: "secret",
              model_id: "test-model",
              threshold: { input_token_limit: 4096, output_token_limit: 1024 },
            },
            {
              id: "next",
              name: "Next",
              thinking: { level: "HIGH" },
              api_format: "OpenAI",
              api_url: "https://example.test/v1",
              api_key: "next-secret",
              model_id: "next-model",
              threshold: { input_token_limit: 4096, output_token_limit: 1024 },
            },
          ],
        };
      },
    };
    const effective_workspace =
      workspace ??
      ({
        uploads: fake_uploads(),
        list_files: async () => [],
        activate_path: vi.fn(async () => ({ status: "cancelled" as const })),
        read_document: vi.fn(async () => ({ path: "work/report.md", content: "报告" })),
        describe_file: vi.fn(),
        read_document_image: vi.fn(async () => ({ bytes: new Uint8Array(), mime: "image/png" })),
        invalidate_links: vi.fn(),
        create_chat: vi.fn(async () => randomUUID()),
        activate_chat: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        delete_chat: vi.fn(async () => undefined),
        cancel_uploads: vi.fn(),
        run: vi.fn<AgentWorkspacePort["run"]>(async () => {
          await wait_for_held_tool();
          return { images: [], execution: workspace_execution({ items: read_items() }) };
        }),
        apply_workspace: vi.fn(async (request_approval) => {
          await request_approval?.({
            pages: 0,
            items: 1,
            glossary: 0,
            textPreserve: 0,
            preReplacement: 0,
            postReplacement: 0,
            prompts: 0,
          });
          await wait_for_held_tool();
          return { status: "applied" };
        }),
      } satisfies AgentWorkspacePort);

    /** 把单个工具停在执行体内，分别验证普通工具与原子 apply 的 stop 语义。 */
    async function wait_for_held_tool(): Promise<void> {
      if (!fake_agent_state.hold_tool_execution) return;
      await new Promise<void>((resolve) => {
        fake_agent_state.release_tool_execution = () => {
          fake_agent_state.hold_tool_execution = false;
          fake_agent_state.release_tool_execution = null;
          resolve();
        };
      });
    }
    const publish = vi.fn((_topic: string, _payload: JsonRecord) => undefined);
    const log_warning = vi.fn();
    const log_append = vi.fn();
    const runtime_gate = new RuntimeOperationGate();
    const skills = new AgentSkillsService(
      {
        get_agent_builtin_skill_dir: () => skill_test_fixture.skill_root,
        get_agent_user_skill_dir: () => `${skill_test_fixture.app_root}/user-skills`,
      },
      { ...settings, save_setting: vi.fn(), publish_settings_changed: vi.fn() },
      { warning: log_warning },
      runtime_gate,
    );
    const connections = new Map<string, NodeSqliteDatabase>();
    const database = {
      get_items_by_ids: async (_project: string, ids: number[]) =>
        read_items().filter((item) => ids.includes(Number(item.item_id))),
      open_agent_store: (project: string) => {
        let connection = connections.get(project);
        if (connection === undefined) {
          const sqlite = new DatabaseSync(":memory:");
          sqlite.exec(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE agent_chats (id TEXT PRIMARY KEY, data TEXT)",
          );
          databases.push(sqlite);
          connection = new NodeSqliteDatabase(sqlite);
          connections.set(project, connection);
        }
        return new AgentChatStorage(new AgentDatabaseAccess((callback) => callback(connection!)));
      },
    };
    const service = new AgentService({
      database,
      skills,
      catalog,
      images,
      batchTranslation: batch_translation ?? {
        run_under_agent: async () => ({
          status: "done",
          progress: normalize_batch_translation_progress({}),
        }),
      },
      paths: {
        get_app_root: () => skill_test_fixture.app_root,
        get_agent_builtin_skill_dir: () => skill_test_fixture.skill_root,
        get_agent_user_skill_dir: () => `${skill_test_fixture.app_root}/user-skills`,
        get_agent_system_prompt_path: () => `${skill_test_fixture.app_root}/builtin/system.md`,
        get_agent_chat_seed_path: () => `${skill_test_fixture.app_root}/builtin/chat_seed.json`,
        get_agent_completion_judge_prompt_path: () =>
          `${skill_test_fixture.app_root}/builtin/completion_judge.md`,
      },
      settings,
      userAgent: "LinguaGacha/Test",
      sessionState: session_state,
      runtimeGate: runtime_gate,
      webSearch: web_search,
      termLookup: term_lookup,
      novelChapters: novel_chapters,
      novelMetadataRead: novel_metadata_read,
      novelChapterTitlesUpdate: novel_chapter_titles_update,
      novelTocOrderUpdate: novel_toc_order_update,
      novelVolumesUpdate: novel_volumes_update,
      novelChapterImport: novel_chapter_import,
      novelChapterRead: novel_chapter_read,
      novelChapterSync: novel_chapter_sync,
      novelSyncPreview: novel_sync_preview,
      novelSyncApply: novel_sync_apply,
      novelSourceRebind: novel_source_rebind,
      novelChapterUpload: novel_chapter_upload,
      novelChapterLineUpload: novel_chapter_line_upload,
      workspace: effective_workspace,
      logManager: { append: log_append },
      publish,
    });
    if (load_resources) await service.load_resources();
    publish.mockClear();
    if (vi.isMockFunction(effective_workspace.invalidate_links))
      effective_workspace.invalidate_links.mockClear();
    services.push(service);
    return {
      set_approval_mode: (value) => {
        approval_mode = value;
      },
      set_personality: (value: string | null) => {
        personality = value;
      },
      set_auto_resume_settings: (value) => {
        auto_resume_settings = { ...auto_resume_settings, ...value };
      },
      set_auto_continue_settings: (value) => {
        auto_continue_settings = { ...auto_continue_settings, ...value };
      },
      set_term_lookup_enabled: (value) => {
        agent_term_lookup_enabled = value;
      },
      service,
      workspace: effective_workspace,
      skills,
      publish,
      read_items,
      diagnostics: () =>
        log_append.mock.calls
          .map(([payload]) => payload)
          .filter((payload) => payload.error !== undefined),
      log_append,
      select_agent_model: (model_id) => {
        agent_model_id = model_id;
      },
      set_app_language: (next_app_language) => {
        app_language = next_app_language;
      },
      runtime_gate,
      select_batch_translation_model: (id) => {
        batch_model_id = id;
      },
      session_state,
    };
  }
});

/** 先建立可压缩旧历史，再用单个大工具结果跨过下一请求阈值。 */
async function prepare_long_tool_history(
  service: AgentService,
  read_items: ReturnType<typeof vi.fn<() => JsonRecord[]>>,
): Promise<void> {
  read_items.mockReturnValue([
    {
      item_id: 1,
      src: `Alice${"x".repeat(100_000)}`,
      dst: "",
      row_number: 1,
      file_path: "large.json",
      status: "translated",
    },
  ]);
  fake_agent_state.context_window = TEST_COMPACTION_CONTEXT_WINDOW;
  for (const round of [1, 2, 3]) {
    await service.send_message({
      text: `历史${round.toString()}${"x".repeat(16_000)}`,
      attachments: [],
    });
    await wait_for_idle(service);
  }
}

/** 建立超过固定保留量、但尚未达到默认自动压缩阈值的空闲历史。 */
async function prepare_manual_compaction_history(service: AgentService): Promise<void> {
  for (const round of [1, 2, 3, 4]) {
    await service.send_message({
      text: `第${round.toString()}轮${"x".repeat(40_000)}`,
      attachments: [],
    });
    await wait_for_idle(service);
  }
}

/** 等待公开会话终态，不依赖 SDK 内部 idle 时序。 */
async function wait_for_idle(service: AgentService): Promise<void> {
  await vi.waitFor(() => expect(service.get_snapshot().state).toBe("idle"));
}

/** 推进 SDK 内层 2/4/8 秒重试，直到外层自动续跑等待发布。 */
async function advance_to_auto_resume(service: AgentService): Promise<void> {
  await vi.advanceTimersByTimeAsync(14_000);
  await wait_for_idle(service);
}

/** 从公开时间线读取模型实际收到的工具 JSON，验证跨回合生命周期。 */
function read_tool_output(service: AgentService, id: string): JsonRecord {
  const entry = service
    .get_snapshot()
    .entries.find((candidate) => candidate.kind === "tool_call" && candidate.id.endsWith(`:${id}`));
  if (entry?.kind !== "tool_call" || entry.output === null) {
    throw new Error(`缺少工具结果: ${id}`);
  }
  expect(entry.output).toHaveLength(1);
  return JSON.parse(entry.output[0]!) as JsonRecord;
}

/** 事件数量本身是 reset/生命周期只发布一次 seed 的公开契约。 */
function count_published_events(publish: ReturnType<typeof vi.fn>, type: string): number {
  return change_calls(publish).filter(([, event]) => event["type"] === type).length;
}

/** 集中断言每轮都必须保持的系统指令边界，避免多个用例复制长清单。 */
function expect_agent_system_prompt(prompt: string | undefined): void {
  expect(prompt).toContain(agent_resource_fixture.system_prompt);
  expect(prompt).toContain("<available_skills>");
  expect(prompt).toContain("<name>glossary-audit</name>");
  expect(prompt).toContain("<description>审校术语</description>");
  expect(prompt).not.toContain("Review glossary");
  expect(prompt).toContain("<name>internal-guidance</name>");
  expect(prompt).not.toContain("<location>");
  expect((prompt ?? "").indexOf("<name>glossary-audit</name>")).toBeLessThan(
    (prompt ?? "").indexOf("<name>internal-guidance</name>"),
  );
  expect(prompt).not.toContain("<name>corpus-search</name>");
  expect(prompt).not.toContain("<visible>");
  expect(prompt).not.toContain(skill_test_fixture.fixture_contents.glossary_audit);
  expect(prompt?.match(/<cwd>/gu)).toHaveLength(1);
  const working_directory = prompt?.match(/<cwd>\s*([\s\S]*?)\s*<\/cwd>/u)?.[1];
  expect(working_directory?.replaceAll("\\", "/")).toBe(skill_test_fixture.app_root);
}

/** 服务编排测试通过字节身份隔离编解码，磁盘发布由上传存储测试验证。 */
function fake_uploads(): AgentWorkspacePort["uploads"] {
  return {
    get: (id) => uploaded_file(id),
    read_image: (id) => Buffer.from(id),
    upload: vi.fn(),
    open: vi.fn(),
  };
}

/** 行为用例检查批次中的业务变化，传输修订用例仍检查原始帧。 */
type PublishedChange = (AgentChatChange | Extract<AgentChatEvent, { type: "snapshot_seed" }>) & {
  revision: number;
};
/** 展开一个传输批次，保留该批次共享的修订号。 */
function unpack_event(payload: JsonRecord): PublishedChange[] {
  const event = payload as AgentChatEvent;
  return event.type === "chat_update"
    ? event.changes.map((change) => ({ ...change, revision: event.revision }))
    : [event];
}
/** 按实际发布顺序读取业务变化，供行为断言使用。 */
function change_calls(publish: { mock: { calls: unknown[][] } }): Array<[string, PublishedChange]> {
  return publish.mock.calls.flatMap(([topic, payload]) =>
    unpack_event(payload as JsonRecord).map((event): [string, PublishedChange] => [
      String(topic),
      event,
    ]),
  );
}
