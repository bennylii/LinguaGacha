import type { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import type { BackendServices } from "../bootstrap/backend-services";
import type { AgentService } from "../agent/agent-service";
import type { ApiJsonHandler } from "./api-request";
import { register_api_routes } from "./api-routes";

// 公开 HTTP 路径是客户端契约，独立清单用于发现误删、改名与重复注册。
const GET_PATHS = new Set([
  "/api/agent/files",
  "/api/agent/workspace/image",
  "/api/agent/uploads/:id",
  "/api/health",
  "/api/events/stream",
  "/api/agent/snapshot",
  "/api/models/selection",
  "/api/models/catalog/snapshot",
]);

const POST_PATHS = new Set([
  "/api/models/antigravity/check",
  "/api/models/auth/snapshot",
  "/api/models/auth/login",
  "/api/models/auth/cancel",
  "/api/models/auth/logout",
  "/api/agent/personality/read",
  "/api/agent/personality/save",
  "/api/skills/delete",
  "/api/skills/snapshot",
  "/api/skills/enabled",
  "/api/skills/reorder",
  "/api/skills/tree",
  "/api/skills/file/read",
  "/api/skills/file/save",
  "/api/skills/file/change",
  "/api/agent/uploads",
  "/api/logs/detail",
  "/api/logs/files",
  "/api/logs/page",
  "/api/diagnostics/renderer-error",
  "/api/app/instances",
  "/api/app/instances/focus",
  "/api/app/instances/open",
  "/api/app/instances/new-project",
  "/api/app/focus",
  "/api/runtime/snapshot",
  "/api/agent/input-status",
  "/api/agent/message",
  "/api/agent/workspace/activate-path",
  "/api/agent/workspace/document",
  "/api/agent/workspace/file",
  "/api/agent/question/resolve",
  "/api/agent/write-approval/resolve",
  "/api/agent/queue/update",
  "/api/agent/queue/delete",
  "/api/agent/queue/reorder",
  "/api/agent/queue/pause",
  "/api/agent/queue/resume",
  "/api/agent/queue/send",
  "/api/agent/round/revise",
  "/api/agent/round/fork",
  "/api/agent/timeline/page",
  "/api/agent/timeline/entry",
  "/api/agent/continue",
  "/api/agent/context/compact",
  "/api/agent/stop",
  "/api/agent/reset",
  "/api/session/project/manifest",
  "/api/session/project/snapshot",
  "/api/session/project/close",
  "/api/session/project/preview",
  "/api/session/source-files/summary",
  "/api/session/project/open",
  "/api/session/project/create",
  "/api/session/project/create-temporary",
  "/api/session/project/rename",
  "/api/session/project/save-temporary",
  "/api/remote/novel/preview",
  "/api/remote/novel/sync/preview",
  "/api/remote/novel/align/preview",
  "/api/remote/novel/sync",
  "/api/remote/workspace/start",
  "/api/remote/workspace/cancel",
  "/api/remote/workspace/snapshot",
  "/api/remote/source/read",
  "/api/remote/source/bind",
  "/api/remote/auth/status",
  "/api/remote/auth/login",
  "/api/remote/auth/login/cancel",
  "/api/remote/auth/import",
  "/api/remote/auth/clear",
  "/api/remote/auth/bridge",
  "/api/workbench/snapshot",
  "/api/project/translation-stats",
  "/api/workbench/files/import",
  "/api/workbench/file/reset",
  "/api/workbench/file/delete",
  "/api/workbench/files/reorder",
  "/api/workbench/files/preview",
  "/api/project/knowledge/read",
  "/api/project/knowledge/save",
  "/api/project/settings/update",
  "/api/workbench/translation/reset",
  "/api/proofreading/query",
  "/api/proofreading/page",
  "/api/proofreading/items/update",
  "/api/proofreading/translations/clear",
  "/api/proofreading/items/replace-all",
  "/api/quality/statistics/view",
  "/api/quality/rules/query",
  "/api/quality/prompts/view",
  "/api/quality/rules/update",
  "/api/quality/rules/import",
  "/api/quality/rules/export",
  "/api/quality/rules/presets",
  "/api/quality/rules/presets/read",
  "/api/quality/rules/presets/save",
  "/api/quality/rules/presets/rename",
  "/api/quality/rules/presets/delete",
  "/api/quality/prompts/template",
  "/api/quality/prompts/save",
  "/api/quality/prompts/import",
  "/api/quality/prompts/export",
  "/api/quality/prompts/presets",
  "/api/quality/prompts/presets/read",
  "/api/quality/prompts/presets/save",
  "/api/quality/prompts/presets/rename",
  "/api/quality/prompts/presets/delete",
  "/api/translation/files/generate",
  "/api/toolbox/game-font/inspect",
  "/api/toolbox/game-font/apply",
  "/api/toolbox/translation-transfer/apply",
  "/api/settings/app",
  "/api/settings/update",
  "/api/settings/recent-projects/add",
  "/api/settings/recent-projects/remove",
  "/api/models/snapshot",
  "/api/models/update",
  "/api/models/select",
  "/api/models/add",
  "/api/models/copy",
  "/api/models/delete",
  "/api/models/reset-preset",
  "/api/models/reorder",
  "/api/models/list-available",
  "/api/models/test",
  "/api/batch-translation/start",
  "/api/batch-translation/stop",
  "/api/batch-translation/snapshot",
]);

describe("register_api_routes", () => {
  it("注册完整且无重复的公开路径，不锁定注册顺序", () => {
    const fixture = create_route_fixture();
    const get_paths = fixture.get.mock.calls.map(([route_path]) => String(route_path));
    const post_paths = fixture.post_json.mock.calls.map(([route_path]) => String(route_path));
    const all_paths = [...get_paths, ...post_paths];

    expect(new Set(get_paths)).toEqual(GET_PATHS);
    expect(new Set(post_paths)).toEqual(POST_PATHS);
    expect(new Set(all_paths).size).toBe(all_paths.length);
  });

  it("GET 路由返回 Agent、模型选择和目录快照", () => {
    const fixture = create_route_fixture();
    const json = (value: unknown) => value; // 保留原始响应对象以验证公开载荷。

    expect(read_get_handler(fixture.get, "/api/agent/snapshot")({ json })).toEqual({
      ok: true,
      data: {
        revision: 0,
        state: "idle",
        pendingDecision: null,
        entries: [],
        skills: [],
        inputQueue: { paused: false, canSendNow: false, items: [] },
        doing: null,
        context: { tokens: null, compactable: false, limits: null },
      },
    });
    expect(read_get_handler(fixture.get, "/api/models/selection")({ json })).toEqual({
      ok: true,
      data: {
        model_selection: { translation: "a", agent: "c" },
        models: [],
      },
    });
    expect(read_get_handler(fixture.get, "/api/models/catalog/snapshot")({ json })).toEqual({
      ok: true,
      data: fixture.catalog_snapshot,
    });
  });

  it("POST 路由把任务与 Agent 命令原样转交组合根", async () => {
    const fixture = create_route_fixture();
    const task = { task_type: "translation" };
    const message: JsonRecord = { text: '@skill("glossary-audit") 审校' };

    expect(read_post_handler(fixture.post_json, "/api/batch-translation/start")(task)).toEqual({
      accepted: true,
    });
    expect(fixture.start_task).toHaveBeenCalledWith(task);
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/message")(message),
    ).resolves.toEqual({ revision: 7 });
    expect(fixture.input_command).toHaveBeenCalledWith("send", message);
    const question = { id: "question-1", response: { kind: "option", optionId: "safe" } };
    expect(read_post_handler(fixture.post_json, "/api/agent/question/resolve")(question)).toEqual({
      revision: 7,
    });
    expect(fixture.resolve_question).toHaveBeenCalledWith(question);
    const write = { id: "apply-1", decision: "allow_once" };
    expect(
      read_post_handler(fixture.post_json, "/api/agent/write-approval/resolve")(write),
    ).toEqual({ revision: 7 });
    expect(fixture.resolve_write_approval).toHaveBeenCalledWith(write);
    const queued = { id: "queue-1" };
    expect(read_post_handler(fixture.post_json, "/api/agent/queue/delete")(queued)).toEqual({
      revision: 7,
    });
    expect(fixture.delete_queued_message).toHaveBeenCalledWith(queued);
    const update = { id: "queue-1", message: { text: "修改", attachments: [] } };
    expect(read_post_handler(fixture.post_json, "/api/agent/queue/update")(update)).toEqual({
      revision: 7,
    });
    expect(fixture.update_queued_message).toHaveBeenCalledWith(update);
    const reorder = { ids: ["queue-2", "queue-1"] };
    expect(read_post_handler(fixture.post_json, "/api/agent/queue/reorder")(reorder)).toEqual({
      revision: 7,
    });
    expect(fixture.reorder_queued_messages).toHaveBeenCalledWith(reorder);
    expect(read_post_handler(fixture.post_json, "/api/agent/queue/pause")({})).toEqual({
      revision: 7,
    });
    expect(fixture.pause_input_queue).toHaveBeenCalledWith({});
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/queue/resume")({}),
    ).resolves.toEqual({ revision: 7 });
    expect(fixture.input_command).toHaveBeenCalledWith("queue_resume", {});
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/queue/send")(queued),
    ).resolves.toEqual({ revision: 7 });
    expect(fixture.input_command).toHaveBeenCalledWith("queue_send", queued);
    const continuation = { message: { text: "继续后追加", attachments: [] } };
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/continue")(continuation),
    ).resolves.toEqual({ revision: 7 });
    expect(fixture.input_command).toHaveBeenCalledWith("continue", continuation);
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/context/compact")({}),
    ).resolves.toEqual({ revision: 7 });
    expect(fixture.compact_context).toHaveBeenCalledWith();
    const page = { chatId: "chat", before: null, limit: 40 };
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/timeline/page")(page),
    ).resolves.toMatchObject({ request: page });
    expect(fixture.get_timeline_page).toHaveBeenCalledWith(page);
    const entry_request = { chatId: "chat", id: "tool-1" };
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/timeline/entry")(entry_request),
    ).resolves.toMatchObject({ request: entry_request });
    expect(fixture.get_timeline_entry).toHaveBeenCalledWith(entry_request);
    const revision = { entryId: "assistant-1", message: { text: "修订", attachments: [] } };
    await expect(
      read_post_handler(fixture.post_json, "/api/agent/round/revise")(revision),
    ).resolves.toEqual({ revision: 7 });
    expect(fixture.input_command).toHaveBeenCalledWith("revise", revision);
    expect(read_post_handler(fixture.post_json, "/api/agent/stop")({})).toEqual({ revision: 7 });
    expect(fixture.stop).toHaveBeenCalledWith();
    await expect(read_post_handler(fixture.post_json, "/api/agent/reset")({})).resolves.toEqual({
      revision: 7,
    });
    expect(fixture.reset).toHaveBeenCalledWith();
  });

  it("POST 路由从组合根读取统一运行时快照", () => {
    const fixture = create_route_fixture();

    expect(read_post_handler(fixture.post_json, "/api/runtime/snapshot")({})).toEqual({
      runtime: { revision: 0, owner: null },
    });
  });

  it("source-files 摘要路由把显式路径原样转交生命周期服务", () => {
    const fixture = create_route_fixture();
    const request = { source_paths: ["E:/source"] };

    expect(read_post_handler(fixture.post_json, "/api/session/source-files/summary")(request)).toBe(
      fixture.source_file_summary,
    );
    expect(fixture.summarize_source_files).toHaveBeenCalledWith(request);
  });

  it("小说源补绑定路由校验地址并转交服务", async () => {
    const fixture = create_route_fixture();
    const source = { binding: null, asset_present: false, snapshot_present: false };
    fixture.bind_source.mockResolvedValueOnce(source);
    const handler = read_post_handler(fixture.post_json, "/api/remote/source/bind");
    const url = "https://n.novelia.cc/novel/kakuyomu/123456";

    await expect(handler({ url })).resolves.toEqual({ source });
    expect(fixture.bind_source).toHaveBeenCalledWith(url);
    await expect(handler({ url: " " })).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    expect(fixture.bind_source).toHaveBeenCalledTimes(1);
  });

  it("设置更新只调用组合根提供的受保护写入口", () => {
    const fixture = create_route_fixture();

    expect(
      read_post_handler(fixture.post_json, "/api/settings/update")({ app_language: "ZH" }),
    ).toEqual({ settings: { app_language: "ZH" } });
    expect(fixture.update_settings).toHaveBeenCalledWith({ app_language: "ZH" });
  });

  it("新建工程窗口路由只请求宿主开窗，不读取路径", async () => {
    const fixture = create_route_fixture();
    await expect(
      read_post_handler(fixture.post_json, "/api/app/instances/new-project")({}),
    ).resolves.toEqual({});
    expect(fixture.open_project_home_window).toHaveBeenCalledOnce();
  });

  it("译文生成路由原样转交工程和输出目录", () => {
    const fixture = create_route_fixture();
    const request = { project_path: "E:/demo.lg", output_directory: "E:/output" };
    read_post_handler(fixture.post_json, "/api/translation/files/generate")(request);
    expect(fixture.generate_files).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("组合选模载荷原样转交唯一选模入口", () => {
    const fixture = create_route_fixture();
    const request = { target: "translation", model_id: "a", thinking_level: "HIGH" };
    expect(read_post_handler(fixture.post_json, "/api/models/select")(request)).toEqual({
      selected: request,
    });
    expect(fixture.select_model).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("复制路由原样转交源 ID 并返回副本身份和快照", () => {
    const fixture = create_route_fixture();
    const request = { model_id: "source" };
    const response = { copied_model_id: "copy", snapshot: { models: [] } };
    fixture.copy_model.mockReturnValue(response);
    expect(read_post_handler(fixture.post_json, "/api/models/copy")(request)).toBe(response);
    expect(fixture.copy_model).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("工程知识读取与保存路由分别转交到唯一工程知识服务", async () => {
    const fixture = create_route_fixture();
    const read_doc = { text: "# 工程知识\n", fp: "fp-empty" };
    const save_response = {
      accepted: true,
      changes: [],
      document: { text: "# 更新\n", fp: "fp-next" },
    };
    fixture.read_knowledge.mockResolvedValue(read_doc);
    fixture.save_knowledge.mockResolvedValue(save_response);

    await expect(
      read_post_handler(fixture.post_json, "/api/project/knowledge/read")({}),
    ).resolves.toBe(read_doc);
    expect(fixture.read_knowledge).toHaveBeenCalledExactlyOnceWith();

    const save_request = { text: "# 更新\n", fp: "fp-empty" };
    await expect(
      read_post_handler(fixture.post_json, "/api/project/knowledge/save")(save_request),
    ).resolves.toBe(save_response);
    expect(fixture.save_knowledge).toHaveBeenCalledExactlyOnceWith(save_request);
  });

  it("Antigravity 状态检查路由透传 force 参数并返回快照", async () => {
    const fixture = create_route_fixture();
    const snapshot = { instance_id: "acp", revision: 1, status: "connected" };
    fixture.check_antigravity.mockResolvedValue(snapshot);

    await expect(
      read_post_handler(fixture.post_json, "/api/models/antigravity/check")({}),
    ).resolves.toEqual({ snapshot });
    expect(fixture.check_antigravity).toHaveBeenLastCalledWith(false);

    await expect(
      read_post_handler(fixture.post_json, "/api/models/antigravity/check")({ force: true }),
    ).resolves.toEqual({ snapshot });
    expect(fixture.check_antigravity).toHaveBeenLastCalledWith(true);
  });
});

/** 每个行为独立注册一次，避免跨测试共享 mock 调用历史。 */
function create_route_fixture() {
  const catalog_snapshot = { instance_id: "catalog", started_at: 100, revision: 1 };
  const get = vi.fn();
  const post_json = vi.fn();
  const start_task = vi.fn(() => ({ accepted: true }));
  const acknowledgement = { revision: 7 };
  const input_command = vi.fn(async () => acknowledgement);
  const input_command_status = vi.fn(() => acknowledgement);
  const resolve_question = vi.fn(() => acknowledgement);
  const resolve_write_approval = vi.fn(() => acknowledgement);
  const update_queued_message = vi.fn(() => acknowledgement);
  const delete_queued_message = vi.fn(() => acknowledgement);
  const reorder_queued_messages = vi.fn(() => acknowledgement);
  const pause_input_queue = vi.fn(() => acknowledgement);
  const compact_context = vi.fn(async () => acknowledgement);
  const stop = vi.fn(() => acknowledgement);
  const reset = vi.fn(async () => acknowledgement);
  const get_timeline_page = vi.fn(async (request: JsonRecord) => ({
    chatId: "chat",
    revision: 1,
    entries: [],
    headers: [],
    rounds: [],
    hasEarlier: false,
    nextCursor: null,
    request,
  }));
  const get_timeline_entry = vi.fn(async (request: JsonRecord) => ({
    chatId: "chat",
    revision: 1,
    entry: null,
    request,
  }));
  const update_settings = vi.fn((request: JsonRecord) => ({ settings: request }));
  const open_project_home_window = vi.fn(async () => {});
  const generate_files = vi.fn();
  const select_model = vi.fn((request: JsonRecord) => ({ selected: request }));
  const copy_model = vi.fn();
  const check_antigravity = vi.fn();
  const read_knowledge = vi.fn();
  const save_knowledge = vi.fn();
  const source_file_summary = { source_file_count: 1, format_hit_counts: { txt: 1 } };
  const summarize_source_files = vi.fn(() => source_file_summary);
  const bind_source = vi.fn(async () => ({
    binding: null,
    asset_present: false,
    snapshot_present: false,
  }));
  const agent = {
    get_snapshot: vi.fn(() => ({
      revision: 0,
      state: "idle",
      pendingDecision: null,
      entries: [],
      skills: [],
      inputQueue: { paused: false, canSendNow: false, items: [] },
      doing: null,
      context: { tokens: null, compactable: false, limits: null },
    })),
    input_command,
    input_command_status,
    resolve_question,
    resolve_write_approval,
    update_queued_message,
    delete_queued_message,
    reorder_queued_messages,
    pause_input_queue,
    compact_context,
    stop,
    reset,
    get_timeline_page,
    get_timeline_entry,
  } as unknown as AgentService;
  const services = {
    acp: { check_status: check_antigravity },
    modelCatalog: { get_snapshot: () => catalog_snapshot },
    app: { metadata: {}, settings: {}, updateSettings: update_settings },
    instances: { open_project_home_window },
    project: {
      lifecycle: { summarize_source_files },
      summary: {},
      content: {},
      knowledge: { read: read_knowledge, save: save_knowledge },
    },
    remote: {
      sources: { bind_existing: bind_source },
      auth: {},
      workspace: {},
      chapters: {},
    },
    proofreading: { query: {}, commands: {} },
    quality: { statistics: {}, rules: {}, prompts: {} },
    files: { preview: {}, translationGeneration: { generate_files } },
    model: {
      get_selection_snapshot: vi.fn(() => ({
        model_selection: { translation: "a", agent: "c" },
        models: [],
      })),
      select_model,
      copy_model,
    },
    batchTranslation: { start: start_task },
    runtime: {
      getSnapshot: vi.fn(() => ({ runtime: { revision: 0, owner: null } })),
    },
  } as unknown as BackendServices;

  register_api_routes({
    app: { get } as unknown as Hono,
    services,
    agent,
    personality: { read: vi.fn(), save: vi.fn() },
    skills: {
      delete: vi.fn(),
      snapshot: vi.fn(),
      set_enabled: vi.fn(),
      tree: vi.fn(),
      read_file: vi.fn(),
      save_file: vi.fn(),
      change_file: vi.fn(),
      reorder: vi.fn(),
    },
    postJson: post_json,
    request: (method, route, handler) =>
      method === "GET" ? get(route, handler) : post_json(route, handler),
    createEventStreamResponse: vi.fn(),
    readLogFiles: vi.fn(),
    readLogPage: vi.fn(),
    readLogDetail: vi.fn(),
    recordRendererError: vi.fn(),
  });
  return {
    catalog_snapshot,
    get,
    post_json,
    compact_context,
    delete_queued_message,
    reset,
    input_command,
    input_command_status,
    resolve_question,
    resolve_write_approval,
    reorder_queued_messages,
    pause_input_queue,
    update_queued_message,
    get_timeline_page,
    get_timeline_entry,
    source_file_summary,
    summarize_source_files,
    bind_source,
    start_task,
    stop,
    update_settings,
    open_project_home_window,
    generate_files,
    select_model,
    copy_model,
    check_antigravity,
    read_knowledge,
    save_knowledge,
  };
}

/** 读取已注册 GET handler，缺失路径立即给出可定位错误。 */
function read_get_handler(
  get: ReturnType<typeof vi.fn>,
  route_path: string,
): (context: { json: (value: unknown) => unknown }) => unknown {
  const handler = get.mock.calls.find(([candidate]) => candidate === route_path)?.[1];
  if (typeof handler !== "function") throw new Error(`GET 路由未注册：${route_path}`);
  return handler;
}

/** 读取已注册 POST handler，缺失路径立即给出可定位错误。 */
function read_post_handler(
  post_json: ReturnType<typeof vi.fn>,
  route_path: string,
): ApiJsonHandler {
  const handler = post_json.mock.calls.find(([candidate]) => candidate === route_path)?.[1];
  if (typeof handler !== "function") throw new Error(`POST 路由未注册：${route_path}`);
  return handler as ApiJsonHandler;
}
