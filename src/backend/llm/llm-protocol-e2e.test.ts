import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

import { Type } from "typebox";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BatchTranslationSnapshot } from "../../domain/batch-translation";
import type { JsonRecord, MutableJsonRecord } from "../../domain/json";
import { Model } from "../../domain/model";
import {
  build_project_execution_settings,
  read_project_language_settings,
} from "../../domain/project-settings";
import { NativeFs } from "../../native/native-fs";
import { read_text_quality_snapshot } from "../../shared/text/text-processing";
import type { AgentService } from "../agent/agent-service";
import { AgentChat, type AgentExecution } from "../agent/agent-chat";
import { register_agent_model } from "../agent/agent-model";
import { AgentRuntimeLog } from "../agent/agent-runtime-log";
import { agent_tool_result, define_agent_tool } from "../agent/tool-definition";
import { AgentUploadStore } from "../agent/workspace/uploads";
import { ApiGatewayServer } from "../api/api-gateway-server";
import { ApiStreamHub } from "../api/api-stream-hub";
import { AppMetadataService } from "../app/app-metadata-service";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import { BatchTranslationRuntime } from "../batch-translation/batch-translation-runtime";
import {
  BatchTranslationRunner,
  type BatchTranslationRunCommand,
  type BatchTranslationRunContext,
} from "../batch-translation/core/batch-translation-runner";
import { TranslationPlanner } from "../batch-translation/planning/translation-planner";
import { TranslationWorkerPool } from "../batch-translation/work-unit/translation-worker-pool";
import { BackendServices } from "../bootstrap/backend-services";
import { ProjectDatabase } from "../database/database-operations";
import { LogManager } from "../log/log-manager";
import { ProjectSessionState } from "../project/project-session-state";
import { RuntimeOperationGate } from "../runtime-operation-gate";
import { LLMClient } from "./llm-client";
import { read_builtin_pi_models } from "./pi-model-catalog";

describe("LLM 协议与调用链本地 HTTP 端到端", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it.each(["OpenAI", "OpenAIResponses"] as const)(
    "%s 经真实本地 HTTP 与真实 Pi 适配器遇到内容拒绝时有限耗尽并继续提交后续单元",
    async (api_format) => {
      const received_paths: string[] = [];
      const mock_server = await start_mock_http_server(async (req, res, body) => {
        received_paths.push(req.url ?? "");
        const refused = body.includes("拒绝原文");
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        if (api_format === "OpenAI") {
          const chunk = refused
            ? {
                id: "chat-refusal",
                object: "chat.completion.chunk",
                created: 0,
                model: "gpt-5-mini",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "部分正文" },
                    finish_reason: "content_filter",
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 4 },
              }
            : {
                id: "chat-ok",
                object: "chat.completion.chunk",
                created: 0,
                model: "gpt-5-mini",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: '{"id":0,"text":"真实HTTP译文"}' },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 6 },
              };
          res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
          return;
        }
        if (refused) {
          res.end(
            `data: ${JSON.stringify({
              type: "response.incomplete",
              response: {
                id: "resp-refusal",
                status: "incomplete",
                incomplete_details: { reason: "content_filter" },
                usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
              },
            })}\n\n`,
          );
          return;
        }
        const events = [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: {
              id: "msg-1",
              type: "message",
              role: "assistant",
              status: "in_progress",
              content: [],
            },
          },
          {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            delta: '{"id":0,"text":"真实HTTP译文"}',
          },
          {
            type: "response.completed",
            response: {
              id: "resp-ok",
              status: "completed",
              usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 },
            },
          },
        ];
        res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
      });

      const builtin_root = create_template_root();
      const pool = new TranslationWorkerPool({
        builtinRoot: builtin_root,
        execution: { kind: "in_process" },
      });
      const recoveries: NonNullable<BatchTranslationSnapshot["request_recovery"]>[] = [];
      const runtime = new BatchTranslationRuntime(
        new ProjectSessionState(),
        {
          get_all_meta: () => ({}),
          get_section_revision: () => 0,
        } as unknown as ProjectDatabase,
        new RuntimeOperationGate(),
      );
      runtime.subscribe((snapshot) => {
        if (snapshot.request_recovery !== null) recoveries.push(snapshot.request_recovery);
      });
      cleanups.push(
        () => runtime.dispose(),
        () => pool.dispose(),
      );

      const committed: MutableJsonRecord[] = [];
      const runner = new BatchTranslationRunner({
        builtinRoot: builtin_root,
        taskRuntime: runtime,
        executorClient: pool,
        taskPlanner: new TranslationPlanner({
          planningWorkerPool: { count_items: async (items) => items.map(() => 1) },
        }),
        logManager: { append: () => null },
        llmClient: new LLMClient({
          userAgent: "LinguaGacha/e2e",
          catalog: { read_models: read_builtin_pi_models },
        }),
        taskStore: {
          build_quality_snapshot: () => read_text_quality_snapshot({}),
          get_translation_items: async () => [
            create_pending_item(1, "first.txt", "拒绝原文"),
            create_pending_item(2, "next.txt", "正常原文"),
          ],
          commit_translation_batch: async (items) => {
            committed.push(...items);
            return {
              changed_item_ids: items.map((item) => Number(item["id"])),
              section_revisions: {},
            };
          },
          update_translation_progress: async () => undefined,
        },
      });

      const context: BatchTranslationRunContext = {
        config_snapshot: build_project_execution_settings(
          { preceding_lines_threshold: 0, following_lines_threshold: 0 },
          read_project_language_settings({}),
        ),
        model: {
          ...Model.from_json(
            {
              id: "local-e2e",
              api_format,
              api_url: `${mock_server.base_url}/v1`,
              api_key: "local-key",
              model_id: "gpt-5-mini",
              threshold: { concurrency_limit: 1, input_token_limit: 512 },
            },
            "local-e2e",
          ),
        },
      };
      const command: BatchTranslationRunCommand = {
        operation: "translate",
        mode: "new",
        item_statuses: ["NONE"],
      };
      const handle = runtime.begin_standalone(command.operation);
      await runtime.execute(handle, () => runner.run(handle, command, context));
      await handle.completion;

      expect(await runtime.build_snapshot()).toMatchObject({
        status: "done",
        request_recovery: null,
        run_progress: { total_line: 2, processed_line: 1, error_line: 1 },
      });
      expect(recoveries).toEqual([]);
      expect(committed).toMatchObject([
        { id: 1, dst: "", status: "ERROR" },
        { id: 2, dst: "真实HTTP译文", status: "PROCESSED" },
      ]);
      expect(received_paths.length).toBeGreaterThanOrEqual(2);
      const expected_path = api_format === "OpenAI" ? "/v1/chat/completions" : "/v1/responses";
      expect(received_paths.every((item) => item === expected_path)).toBe(true);
    },
  );

  it("AgentChat 经真实本地 Responses HTTP 发送 strict=false，工具参数流式中断不产生工具执行与日志", async () => {
    const captured_payloads: Record<string, unknown>[] = [];
    const partial_sent = Promise.withResolvers<void>();
    const open_responses: ServerResponse[] = [];
    const mock_server = await start_mock_http_server(async (req, res, body) => {
      captured_payloads.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.flushHeaders();
      const events = [
        { type: "response.created", response: { id: "resp-tool-abort", status: "in_progress" } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "fc-1",
            call_id: "call_abort_1",
            type: "function_call",
            name: "probe_lookup",
            arguments: "",
            status: "in_progress",
          },
        },
        {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "fc-1",
          delta: '{"query":"partial',
        },
      ];
      for (const event of events) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      open_responses.push(res);
      partial_sent.resolve();
      req.on("close", () => {
        if (!res.writableEnded) res.end();
      });
    });
    cleanups.push(() => {
      for (const res of open_responses) {
        if (!res.writableEnded) res.end();
      }
    });

    const execute_tool = vi.fn(async () => agent_tool_result({ ok: true }));
    const parameters = Type.Object(
      {
        query: Type.String(),
        limit: Type.Optional(Type.Number({ minimum: 1 })),
      },
      { additionalProperties: false },
    );
    const tool = define_agent_tool({
      name: "probe_lookup",
      description: "测试工具",
      parameters,
      execute: execute_tool,
    });

    const models = createModels();
    const resolved = register_agent_model(
      models,
      {
        models: [
          {
            id: "responses-e2e",
            name: "Responses E2E",
            type: "CUSTOM_OPENAI_RESPONSES",
            api_format: "OpenAIResponses",
            api_url: `${mock_server.base_url}/v1`,
            api_key: "local-key",
            model_id: "custom-responses-model",
          },
        ],
        model_selection: { agent: "responses-e2e" },
      },
      { user_agent: "LinguaGacha/e2e" },
      { read_models: read_builtin_pi_models },
    );

    const log_append = vi.fn();
    const chat = await AgentChat.open({
      chatId: "e2e-chat",
      storage: new MemoryStorage(),
      cwd: process.cwd(),
      models,
      seed: [],
      tools: [tool],
      systemPrompt: () => "系统指令",
      skillsPrompt: () => "",
      continueText: () => "继续",
      log: new AgentRuntimeLog({ append: log_append }, "e2e-chat"),
      onChange: () => undefined,
      onModelEvent: vi.fn(),
      onReport: vi.fn(),
    });
    cleanups.push(() => chat.close());
    await chat.configure(resolved.model, resolved.thinkingLevel);

    const execution: AgentExecution = {
      controller: new AbortController(),
      stop_reason: null,
      lease: { owner: "agent" },
      roundId: null,
      phase: "running",
      acceptance: null,
      settlement: null,
      recoveryUsed: false,
      recoveryTask: null,
      steer: null,
      retrySteer: null,
      translationStopped: false,
    };
    chat.execution = execution;
    chat.log.begin_run("round", "prompt");
    const accepted = await chat.submit(
      { text: "查资料", attachments: [] },
      { text: "查资料", images: [] },
      execution,
      "round",
    );
    const running = chat.run(accepted, execution);
    await partial_sent.promise;
    // 给 SDK 事件循环一点时间消费已送达的 function_call_arguments.delta，再触发中止。
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    execution.stop_reason = "user";
    execution.controller.abort();
    await running;
    await chat.finish_round(execution, "stopped", null, null);
    chat.log.finish_run("stopped");
    chat.log.flush();
    chat.execution = null;

    expect(captured_payloads).toHaveLength(1);
    expect(captured_payloads[0]?.["tools"]).toEqual([
      {
        type: "function",
        name: "probe_lookup",
        description: "测试工具",
        parameters,
        strict: false,
      },
    ]);
    expect(execute_tool).not.toHaveBeenCalled();
    expect(chat.entries.some((entry) => entry.kind === "tool_call")).toBe(false);
    expect(
      log_append.mock.calls.filter(
        ([payload]) =>
          payload.content.event === "tool_start" || payload.content.event === "tool_end",
      ),
    ).toEqual([]);
  });

  it("ApiGatewayServer 经真实本地 HTTP 完成模型列表拉取与内容拒绝测试反馈", async () => {
    const provider_requests: string[] = [];
    const mock_server = await start_mock_http_server(async (req, res) => {
      provider_requests.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "e2e-model-b" }, { id: "e2e-model-a" }] }));
        return;
      }
      if (req.url === "/v1/responses") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.end(
          `data: ${JSON.stringify({
            type: "response.incomplete",
            response: {
              id: "resp-gateway-refusal",
              status: "incomplete",
              incomplete_details: { reason: "content_filter" },
              usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 },
            },
          })}\n\n`,
        );
        return;
      }
      res.writeHead(404).end();
    });

    const app_root = create_app_root();
    const paths = new AppPathService({
      appRoot: app_root,
      builtinRoot: path.join(app_root, "builtin"),
    });
    const settings = new AppSettingService(paths);
    settings.save_setting({
      models: [
        {
          id: "gateway-responses",
          name: "Gateway Responses",
          type: "CUSTOM_OPENAI_RESPONSES",
          api_format: "OpenAIResponses",
          api_url: `${mock_server.base_url}/v1`,
          api_key: "gateway-secret-key",
          model_id: "e2e-model-a",
        },
      ],
      model_selection: { translation: "gateway-responses" },
    });
    const database = new ProjectDatabase("1.0.0");
    const log_manager = new LogManager({
      consoleWriter: () => undefined,
      logDir: path.join(app_root, "log"),
    });
    cleanups.push(() => log_manager.shutdown());
    const backend_services = new BackendServices({
      paths,
      metadata: new AppMetadataService(paths),
      appSettingService: settings,
      database,
      logManager: log_manager,
      publishEvent: () => undefined,
      openOutputFolder: async () => undefined,
      workerExecution: { kind: "in_process" },
    });
    const uploads = new AgentUploadStore(app_root, new NativeFs());
    const gateway = new ApiGatewayServer({
      backendServices: backend_services,
      agentService: {
        upload_file: (name: string, body: ReadableStream<Uint8Array>, signal: AbortSignal) =>
          uploads.upload(name, body, signal),
        read_upload: (id: string) => uploads.open(id),
        read_workspace_document: async (request: { chatId: string; path: string }) => ({
          ...request,
          content: "",
        }),
        read_workspace_image: async () => ({ mime: "image/png", bytes: new Uint8Array() }),
        get_snapshot: vi.fn(),
        input_command: vi.fn(),
        input_command_status: vi.fn(),
        resolve_question: vi.fn(),
        resolve_write_approval: vi.fn(),
        update_queued_message: vi.fn(),
        delete_queued_message: vi.fn(),
        reorder_queued_messages: vi.fn(),
        set_input_queue_paused: vi.fn(),
        get_timeline_window: vi.fn(),
        read_entry_full: vi.fn(),
        fork_round: vi.fn(),
        revise_assistant: vi.fn(),
        revise_user: vi.fn(),
        stop: vi.fn(),
        compact: vi.fn(),
        reset_conversation: vi.fn(),
        list_sessions: vi.fn(),
        switch_session: vi.fn(),
        create_session: vi.fn(),
        rename_session: vi.fn(),
        delete_session: vi.fn(),
      } as unknown as AgentService,
      personalityService: { read: vi.fn(), save: vi.fn() },
      skillsService: {
        delete: vi.fn(),
        snapshot: vi.fn(),
        set_enabled: vi.fn(),
        tree: vi.fn(),
        read_file: vi.fn(),
        save_file: vi.fn(),
        change_file: vi.fn(),
        reorder: vi.fn(),
      },
      eventStream: new ApiStreamHub(),
    });
    cleanups.push(
      () => uploads.close(),
      () => gateway.stop(),
      () => backend_services.dispose(),
      async () => await database.close(),
    );

    const { baseUrl } = await gateway.start();
    const list_res = await fetch(`${baseUrl}/api/models/list-available`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_id: "gateway-responses" }),
    });
    expect(list_res.status).toBe(200);
    await expect(list_res.json()).resolves.toEqual({
      ok: true,
      data: {
        models: [
          { id: "e2e-model-a", name: "e2e-model-a" },
          { id: "e2e-model-b", name: "e2e-model-b" },
        ],
      },
    });

    const test_res = await fetch(`${baseUrl}/api/models/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_id: "gateway-responses" }),
    });
    expect(test_res.status).toBe(200);
    const test_json = (await test_res.json()) as JsonRecord;
    expect(test_json).toMatchObject({
      ok: true,
      data: {
        success: false,
        total_count: 1,
        success_count: 0,
        failure_count: 1,
        key_results: [
          {
            success: false,
            input_tokens: 8,
            output_tokens: 3,
            error_reason: expect.stringMatching(/content_filter/u),
          },
        ],
      },
    });
    expect(provider_requests).toEqual(["GET /v1/models", "POST /v1/responses"]);
  });

  /** 启动零外部依赖的本地 HTTP 模拟供应商，结束后自动释放端口与连接。 */
  async function start_mock_http_server(
    handler: (req: IncomingMessage, res: ServerResponse, body: string) => Promise<void> | void,
  ): Promise<{ base_url: string }> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        void Promise.resolve(handler(req, res, Buffer.concat(chunks).toString("utf8"))).catch(
          (error) => {
            if (!res.headersSent) res.writeHead(500);
            res.end(String(error));
          },
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Mock HTTP server did not bind to an IP port.");
    }
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { base_url: `http://127.0.0.1:${address.port}` };
  }

  /** 创建临时应用目录与内置目录占位。 */
  function create_app_root(): string {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-llm-e2e-app-"));
    const preset_dir = path.join(app_root, "builtin", "model", "preset");
    fs.mkdirSync(preset_dir, { recursive: true });
    fs.writeFileSync(path.join(preset_dir, "preset_model_builtin.json"), "[]", "utf8");
    fs.writeFileSync(path.join(app_root, "version.txt"), "1.0.0", "utf8");
    cleanups.push(() => fs.rmSync(app_root, { recursive: true, force: true }));
    return app_root;
  }

  /** 提供最小翻译提示词模板目录，避免依赖仓库外资源。 */
  function create_template_root(): string {
    const builtin_root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-llm-e2e-tpl-"));
    const template_dir = path.join(builtin_root, "translation_prompt", "template", "zh");
    fs.mkdirSync(template_dir, { recursive: true });
    for (const [name, content] of Object.entries({
      "prefix.txt": "翻译前缀",
      "base.txt": "翻译正文 {target_language}",
      "thinking.txt": "翻译思考",
      "suffix.txt": "翻译后缀",
    })) {
      fs.writeFileSync(path.join(template_dir, name), content, "utf8");
    }
    cleanups.push(() => fs.rmSync(builtin_root, { recursive: true, force: true }));
    return builtin_root;
  }

  /** 构造待翻译文本项最小载荷。 */
  function create_pending_item(id: number, file_path: string, src: string): MutableJsonRecord {
    return {
      id,
      src,
      dst: "",
      name_src: null,
      name_dst: null,
      extra_field: {},
      tag: "",
      row: id,
      file_type: "TXT",
      file_path,
      text_type: "NONE",
      status: "NONE",
      retry_count: 0,
    };
  }
});
