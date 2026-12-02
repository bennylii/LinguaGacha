import { font_fixture } from "../../test/font-fixture";
import { create_godot_fixture, godot_pack_fixture } from "../../test/godot-fixture";
import { GameFormat } from "../file/shared/game/format";
import { read_json_record } from "../../domain/json";
import { png_fixture, encrypted_media, MEDIA_KEY } from "../../test/media-fixture";
import { NativeFs } from "../../native/native-fs";
import { Model } from "../../domain/model";
import http from "node:http";
import { create_workspace_runtime_fixture } from "../../test/agent-workspace-fixture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackendResources } from "./backend-resources";
import { BackendServices } from "./backend-services";
import { AgentService } from "../agent/agent-service";
import { AgentChat } from "../agent/agent-chat";
import { AgentRuntimeLog } from "../agent/agent-runtime-log";
import { AgentWorkspaceService } from "../agent/workspace/service";
import { ProjectDatabase } from "../database/database-operations";
import { WebSearchService } from "../agent/web-search-service";
import { ApiGatewayServer } from "../api/api-gateway-server";

import { GuiBackendBootstrap } from "./gui-backend-bootstrap";
import { SHUTDOWN_STAGE_TIMEOUT_MS } from "../../shared/shutdown-timing";
import { AppPathService } from "../app/app-path-service";
import { LLMClient } from "../llm/llm-client";
import { PiModelCatalog } from "../llm/pi-model-catalog";

describe("GuiBackendBootstrap 集成", () => {
  let check_catalog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    check_catalog = vi.spyOn(PiModelCatalog.prototype, "check").mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([false, true])("退出回写包含 Agent 最后一次写入，busy 时仍清理：%s", async (busy) => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-checkpoint-shutdown-"));
    const options = create_options(temp.path);
    const bootstrap = new GuiBackendBootstrap(options);
    const database = new ProjectDatabase("1.2.3");
    const project = path.join(temp.path, "test # %.lg");
    const source = path.join(temp.path, "source.txt");
    const register = new AppPathService(options).get_user_data_path(
      "instances",
      `${process.pid}.json`,
    );
    const original_fetch = globalThis.fetch;
    fs.writeFileSync(source, "source");
    try {
      const { backendServices, apiBaseUrl } = await bootstrap.start();
      await backendServices.project.lifecycle.create_project_commit({
        path: project,
        source_paths: [source],
      });
      expect(fs.existsSync(register)).toBe(true);
      const close = AgentChat.prototype.close;
      const closing_chat = vi
        .spyOn(AgentChat.prototype, "close")
        .mockImplementationOnce(async function (this: AgentChat) {
          await close.call(this);
          // 模拟 SDK 收尾的最后一次持久化，使用真实 SQLite 写入且不调用模型。
          await database.transaction(project, (writer) =>
            writer.set_meta(project, "final_agent_write", "saved"),
          );
        });
      {
        using reader = new DatabaseSync(project, { readOnly: true });
        if (busy) {
          reader.exec("BEGIN");
          reader.prepare("SELECT count(*) FROM meta").get();
          await expect(bootstrap.stop()).rejects.toMatchObject({
            errors: [{ errors: [{ code: "database.busy" }] }],
          });
          expect((await database.get_all_meta(project)).final_agent_write).toBe("saved");
        } else {
          await expect(bootstrap.stop()).resolves.toBeUndefined();
          const copy = path.join(temp.path, "copy.lg");
          fs.copyFileSync(project, copy);
          expect((await database.get_all_meta(copy)).final_agent_write).toBe("saved");
          using copied = new DatabaseSync(copy, { readOnly: true });
          expect(copied.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        }
      }
      expect(closing_chat).toHaveBeenCalledOnce();
      expect(bootstrap.isStopped()).toBe(true);
      expect(fs.existsSync(register)).toBe(false);
      expect(globalThis.fetch).toBe(original_fetch);
      await expect(fetch(apiBaseUrl + "/api/health")).rejects.toThrow();
    } finally {
      await bootstrap.stop();
      await database.close();
    }
  });

  it("busy 与发布失败均恢复 A 的持久化对话，成功切换后才使用 B 的对话", async () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-checkpoint-agent-switch-"));
    const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
    const database = new ProjectDatabase("1.2.3");
    const a = path.join(temp.path, "a.lg");
    const b = path.join(temp.path, "b.lg");
    const source = path.join(temp.path, "source.txt");
    fs.writeFileSync(source, "source");
    try {
      const { backendServices, apiBaseUrl } = await bootstrap.start();
      const reset_log = vi.spyOn(AgentRuntimeLog.prototype, "reset");
      const lifecycle = backendServices.project.lifecycle;
      const get_chat_id = async (): Promise<string> => {
        const response = await (await fetch(apiBaseUrl + "/api/agent/snapshot")).json();
        expect(response).toMatchObject({ ok: true, data: { chatId: expect.any(String) } });
        return response.data.chatId;
      };
      await lifecycle.create_project_commit({ path: a, source_paths: [source] });
      const original_chat = await get_chat_id();
      expect(original_chat).not.toBe("inactive");
      {
        using reader = new DatabaseSync(a, { readOnly: true });
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM meta").get();
        await database.transaction(a, (writer) => writer.set_meta(a, "switch_probe", "saved"));
        await expect(
          lifecycle.create_project_commit({ path: b, source_paths: [source] }),
        ).rejects.toMatchObject({
          code: "data.committed_sync_failed",
        });
        expect(await get_chat_id()).toBe(original_chat);
      }
      // A 已回写，但 B 的 Agent 发布失败；真实会话订阅者须一起回到 A。
      vi.spyOn(AgentWorkspaceService.prototype, "activate_chat").mockRejectedValueOnce(
        new Error("test publish failure"),
      );
      await expect(lifecycle.load_project({ path: b })).rejects.toMatchObject({
        code: "data.committed_sync_failed",
      });
      expect(await get_chat_id()).toBe(original_chat);
      expect(await backendServices.project.readManifest()).toMatchObject({ projectPath: a });
      await lifecycle.load_project({ path: b });
      expect(await get_chat_id()).not.toBe(original_chat);
      expect(await backendServices.project.readManifest()).toMatchObject({ projectPath: b });
      expect(reset_log).toHaveBeenCalledWith("project");
    } finally {
      await bootstrap.stop();
      await database.close();
    }
  });

  it.each(["create", "import"])(
    "%s 固化原稿期间阻止同目录字体、预览与输出，结束后可重试",
    async (operation) => {
      using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-directory-boundary-"));
      const game = path.join(temp.path, "game");
      fs.mkdirSync(game);
      fs.writeFileSync(path.join(game, "game.pck"), godot_pack_fixture(create_godot_fixture()));
      const font_path = path.join(temp.path, "font.ttf");
      fs.writeFileSync(font_path, font_fixture([{ text: "Selected" }]));
      const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let pending: Promise<unknown> | undefined;
      try {
        const { backendServices: services, apiBaseUrl } = await bootstrap.start();
        await services.project.lifecycle.create_project_commit({
          path: path.join(temp.path, "first.lg"),
          source_paths: [game],
        });
        const preview = await services.project.content.preview_import_files({
          source_paths: [game],
        });
        const manifest = await services.project.readManifest();
        const create = GameFormat.prototype.create_container;
        vi.spyOn(GameFormat.prototype, "create_container").mockImplementationOnce(async function (
          this: GameFormat,
          ...args
        ) {
          entered.resolve();
          await release.promise;
          return create.apply(this, args);
        });
        pending =
          operation === "create"
            ? services.project.lifecycle.create_project_commit({
                path: path.join(temp.path, "next.lg"),
                source_paths: [game],
              })
            : services.project.content.import_files({
                files: preview.files.map(({ source_path, target_rel_path }) => ({
                  source_path,
                  target_rel_path,
                })),
                conflict_action: "replace",
                expected_section_revisions: {
                  files: preview.files_revision,
                  items: read_json_record(manifest.sectionRevisions).items ?? 0,
                },
              });
        await entered.promise;
        expect(fs.existsSync(path.join(game, ".tmp"))).toBe(false);
        for (const method of ["inspect", "apply"]) {
          const response = await fetch(apiBaseUrl + "/api/toolbox/game-font/" + method, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ game_path: game, font_path }),
          });
          expect(response.status).toBe(423);
          expect(await response.json()).toMatchObject({ error: { code: "file.busy" } });
        }
        await expect(
          services.project.content.preview_import_files({ source_paths: [game] }),
        ).rejects.toMatchObject({ code: "file.busy" });
        await expect(
          services.files.translationGeneration.generate_files_to_directory(temp.path),
        ).rejects.toMatchObject({ code: "file.busy" });
        release.resolve();
        await pending;
        await expect(
          services.files.gameFont.inspect({ game_path: game, font_path }),
        ).resolves.toBeDefined();
        await expect(
          services.files.translationGeneration.generate_files_to_directory(temp.path),
        ).resolves.toMatchObject({ accepted: true });
      } finally {
        release.resolve();
        await Promise.allSettled(pending ? [pending] : []);
        await bootstrap.stop();
      }
    },
  );

  it.each(["import", "font"])(
    "关闭在途 %s 时等待目录回滚与清理，随后才关闭数据库和 Gateway",
    async (operation) => {
      using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-import-shutdown-"));
      const game = path.join(temp.path, "game");
      fs.mkdirSync(path.join(game, "data"), { recursive: true });
      fs.mkdirSync(path.join(game, "js"));
      fs.mkdirSync(path.join(game, "img"));
      fs.mkdirSync(path.join(game, "fonts"));
      fs.writeFileSync(path.join(game, "fonts/main.ttf"), "original font");
      const font_path = path.join(temp.path, "selected.ttf");
      fs.writeFileSync(font_path, font_fixture([{ text: "Selected" }]));
      const original = JSON.stringify({ hasEncryptedImages: true, encryptionKey: MEDIA_KEY });
      fs.writeFileSync(path.join(game, "data/System.json"), original);
      fs.writeFileSync(path.join(game, "js/rmmz_core.js"), "// fixture");
      fs.writeFileSync(path.join(game, "img/a.png_"), encrypted_media(png_fixture()));
      const committed = Promise.withResolvers<void>(),
        cleanup = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const rename = NativeFs.prototype.rename,
        remove = NativeFs.prototype.remove_async;
      vi.spyOn(NativeFs.prototype, "rename").mockImplementation(function (
        this: NativeFs,
        from,
        to,
      ) {
        rename.call(this, from, to);
        if (
          from.startsWith(path.join(game, ".tmp", "writing") + path.sep) &&
          to === path.join(game, "img", "a.png")
        )
          committed.resolve();
      });
      vi.spyOn(NativeFs.prototype, "remove_async").mockImplementation(async function (
        this: NativeFs,
        target,
        options,
      ) {
        if (path.dirname(target) === path.join(game, ".tmp", "garbage")) {
          cleanup.resolve();
          await release.promise;
        }
        await remove.call(this, target, options);
      });
      const bootstrap = new GuiBackendBootstrap(create_options(temp.path));
      try {
        const started = await bootstrap.start();
        const gate = started.backendServices.state.runtimeGate;
        const lease = operation === "font" ? gate.begin_runtime("agent") : null;
        const request = fetch(
          started.apiBaseUrl +
            (operation === "font" ? "/api/toolbox/game-font/apply" : "/api/session/project/create"),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
              operation === "font"
                ? { game_path: game, font_path }
                : { path: path.join(temp.path, "cancelled.lg"), source_paths: [game] },
            ),
          },
        );
        const settled = Promise.allSettled([request]);
        await committed.promise;
        if (lease) {
          gate.finish_runtime(lease);
          const next = gate.begin_runtime("agent");
          await expect(gate.run_agent_project_write(async () => "committed")).resolves.toBe(
            "committed",
          );
          gate.finish_runtime(next);
        }
        let stopped = false;
        const closing = bootstrap.stop().then(() => {
          stopped = true;
        });
        await cleanup.promise;
        expect(stopped).toBe(false);
        expect(fs.readFileSync(path.join(game, "data/System.json"), "utf8")).toBe(original);
        expect(fs.existsSync(path.join(game, "img/a.png"))).toBe(false);
        expect(fs.readFileSync(path.join(game, "fonts/main.ttf"), "utf8")).toBe("original font");
        release.resolve();
        await closing;
        await settled;
        expect(bootstrap.isStopped()).toBe(true);
        expect(fs.existsSync(path.join(temp.path, "cancelled.lg"))).toBe(false);
        expect(fs.existsSync(path.join(game, ".tmp"))).toBe(false);
      } finally {
        release.resolve();
        await bootstrap.stop();
      }
    },
    15000,
  );

  it("技能管理在无工程时可用，空白对话立即采用开关和排序", async () => {
    using temporary = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skills-gateway-"));
    const app_root = temporary.path;
    const options = create_options(app_root);
    const paths = new AppPathService(options);
    for (const name of ["first", "second"]) {
      const directory = path.join(paths.get_agent_user_skill_dir(), name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, "SKILL.md"),
        `---\nname: ${name}\ndescription: Fixture skill\n---\nBody`,
      );
    }
    const bootstrap = new GuiBackendBootstrap(options);
    try {
      const { apiBaseUrl } = await bootstrap.start();
      /** 通过真实 Gateway 写配置，确保路由绑定和持久化共同生效。 */
      const post = async (route: string, body: Record<string, unknown> = {}) => {
        const response = await fetch(`${apiBaseUrl}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(response.ok).toBe(true);
        return response.json();
      };
      /** 从会话公开快照观察生效时机。 */
      const names = async (): Promise<string[]> => {
        const response = await fetch(`${apiBaseUrl}/api/agent/snapshot`);
        const payload = (await response.json()) as { data: { skills: { name: string }[] } };
        return payload.data.skills.map((skill) => skill.name);
      };
      expect(await names()).toEqual(["first", "second"]);
      await post("/api/skills/reorder", { names: ["second", "first"] });
      expect(await names()).toEqual(["second", "first"]);
      await post("/api/skills/enabled", { source: "user", name: "second", enabled: false });
      expect(await names()).toEqual(["first"]);
      await expect(post("/api/skills/snapshot")).resolves.toMatchObject({
        data: {
          skills: [
            { name: "second", enabled: false },
            { name: "first", enabled: true },
          ],
        },
      });
      await post("/api/agent/reset");
      expect(await names()).toEqual(["first"]);
      await post("/api/skills/enabled", { source: "user", name: "second", enabled: true });
      expect(await names()).toEqual(["second", "first"]);
      // 文件 API 与真实磁盘贯通，普通参考文件不改变技能候选。
      const skill = { source: "user", name: "first" };
      await expect(post("/api/skills/tree", skill)).resolves.toMatchObject({
        data: { entries: [{ path: "SKILL.md", kind: "file" }] },
      });
      await post("/api/skills/file/change", {
        ...skill,
        operation: "create_file",
        path: "reference.md",
      });
      const read = await post("/api/skills/file/read", { ...skill, path: "reference.md" });
      await post("/api/skills/file/save", {
        ...skill,
        path: "reference.md",
        revision: read.data.revision,
        text: "Reference\n",
      });
      expect(
        fs.readFileSync(
          path.join(paths.get_agent_user_skill_dir(), "first", "reference.md"),
          "utf8",
        ),
      ).toBe("Reference\n");
      expect(await names()).toEqual(["second", "first"]);
      const main = await post("/api/skills/file/read", { ...skill, path: "SKILL.md" });
      await post("/api/skills/file/save", {
        ...skill,
        path: "SKILL.md",
        revision: main.data.revision,
        document: { ...main.data.document, name: "renamed", description: "Updated fixture" },
      });
      expect(await names()).toEqual(["second", "renamed"]);
      const personality = await post("/api/agent/personality/read");
      const customized = await post("/api/agent/personality/save", {
        revision: personality.data.revision,
        body: "Custom integration role",
      });
      expect(customized.data.body).toBe("Custom integration role");
      const reset = await post("/api/agent/personality/save", {
        revision: customized.data.revision,
        body: null,
      });
      expect(reset.data.body).toBe("Test personality.");
      await post("/api/skills/delete", { source: "user", name: "renamed" });
      expect(await names()).toEqual(["second"]);
    } finally {
      await bootstrap.stop();
    }
  });

  it("关闭 Gateway 时取消流式上传并清理半成品", async ({ onTestFinished }) => {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-file-upload-"));
    fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3", "utf8");
    onTestFinished(() => fs.rmSync(app_root, { recursive: true, force: true }));
    const bootstrap = new GuiBackendBootstrap(create_options(app_root));
    try {
      const { apiBaseUrl } = await bootstrap.start();
      const source = path.join(app_root, "source.txt");
      fs.writeFileSync(source, "source");
      const created = await fetch(`${apiBaseUrl}/api/session/project/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: path.join(app_root, "test.lg"),
          source_paths: [source],
          languages: { source_language: "EN", target_language: "ZH" },
        }),
      });
      expect(await created.json()).toMatchObject({ ok: true });
      const paths = new AppPathService({
        appRoot: app_root,
        builtinRoot: path.join(app_root, "builtin"),
      });
      const snapshot = await (await fetch(apiBaseUrl + "/api/agent/snapshot")).json();
      const uploads = path.join(
        paths.get_agent_workspace_root_dir(),
        snapshot.data.chatId,
        "uploads",
      );
      const pending = new Promise<void>((resolve) => {
        const request = http.request(
          `${apiBaseUrl}/api/agent/uploads?name=unfinished.bin`,
          { method: "POST", headers: { "Content-Type": "application/octet-stream" } },
          (response) => {
            response.resume();
            response.on("end", resolve);
          },
        );
        request.on("error", () => resolve());
        request.write(Buffer.from([0, 255, 1]));
        onTestFinished(() => {
          request.destroy();
        });
      });
      await vi.waitFor(() =>
        expect(
          fs.existsSync(uploads) && fs.readdirSync(uploads).some((name) => name.endsWith(".part")),
        ).toBe(true),
      );
      await bootstrap.stop();
      await pending;
      expect(fs.readdirSync(uploads)).toEqual([]);
      expect(bootstrap.isStopped()).toBe(true);
    } finally {
      await bootstrap.stop();
    }
  });
  it("关闭真实 Gateway 时取消在途接口测试并完成请求排空", async ({ onTestFinished }) => {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-gateway-model-test-"));
    onTestFinished(() => fs.rmSync(app_root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3", "utf8");
    let started_request!: () => void;
    const ready = new Promise<void>((resolve) => {
      started_request = resolve;
    });
    const cancelled = vi.fn();
    const request = vi
      .spyOn(LLMClient.prototype, "request")
      .mockImplementation(async (_input, signal) => {
        started_request();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              cancelled();
              reject(signal.reason);
            },
            { once: true },
          );
        });
      });
    onTestFinished(() => request.mockRestore());
    const bootstrap = new GuiBackendBootstrap(create_options(app_root));
    try {
      const started = await bootstrap.start();
      const model_id = "shutdown-fixture";
      started.backendServices.app.settings.save_setting({
        models: [
          Model.from_json(
            {
              id: model_id,
              api_format: "OpenAI",
              api_url: "https://example.test/v1",
              api_key: "test-key",
              model_id: "test-model",
            },
            model_id,
          ).to_json(),
        ],
      });
      const pending = Promise.allSettled([
        fetch(`${started.apiBaseUrl}/api/models/test`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model_id }),
        }),
      ]);
      await ready;
      await bootstrap.stop();
      await pending;
      expect(cancelled).toHaveBeenCalledOnce();
      expect(bootstrap.isStopped()).toBe(true);
    } finally {
      await bootstrap.stop();
    }
  });

  it("启动真实 Agent 与 Gateway，公开 API 保存工作区文件并打开目录", async ({ onTestFinished }) => {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-gui-backend-"));
    onTestFinished(() => fs.rmSync(app_root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3", "utf8");
    const destination = path.join(app_root, "saved.md");
    const pick_save_path = vi.fn(async () => destination);
    const open_directory = vi.fn(async () => undefined);
    const bootstrap = new GuiBackendBootstrap({
      ...create_options(app_root),
      openDirectory: open_directory,
      pickSavePath: pick_save_path,
    });

    try {
      const started = await bootstrap.start();
      expect(check_catalog).toHaveBeenCalledOnce();
      const health = await fetch(`${started.apiBaseUrl}/api/health`);
      const agent = await fetch(`${started.apiBaseUrl}/api/agent/snapshot`);

      await expect(health.json()).resolves.toMatchObject({ ok: true });
      await expect(agent.json()).resolves.toMatchObject({
        ok: true,
        data: { state: "idle", entries: [] },
      });
      const paths = new AppPathService({
        appRoot: app_root,
        builtinRoot: path.join(app_root, "builtin"),
      });
      const source = path.join(app_root, "source.txt");
      fs.writeFileSync(source, "source");
      const project = await fetch(started.apiBaseUrl + "/api/session/project/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: path.join(app_root, "test.lg"),
          source_paths: [source],
          languages: { source_language: "EN", target_language: "ZH" },
        }),
      });
      expect(await project.json()).toMatchObject({ ok: true });
      const current = await (await fetch(started.apiBaseUrl + "/api/agent/snapshot")).json();
      const directory = path.join(
        paths.get_agent_workspace_root_dir(),
        current.data.chatId,
        "work",
        "报告",
      );
      fs.mkdirSync(directory, { recursive: true });
      const file = path.join(directory, "结果 # 1.md");
      fs.writeFileSync(file, "报告");
      const open = await fetch(`${started.apiBaseUrl}/api/agent/workspace/activate-path`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "work/报告/结果%20%23%201.md" }),
      });
      await expect(open.json()).resolves.toEqual({ ok: true, data: { status: "saved" } });
      expect(fs.readFileSync(destination).equals(fs.readFileSync(file))).toBe(true);
      expect(pick_save_path).toHaveBeenCalledWith("结果 # 1.md");
      const folder = await fetch(started.apiBaseUrl + "/api/agent/workspace/activate-path", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "work/报告/" }),
      });
      await expect(folder.json()).resolves.toEqual({ ok: true, data: { status: "opened" } });
      expect(open_directory).toHaveBeenCalledWith(directory);
      const missing = await fetch(`${started.apiBaseUrl}/api/agent/workspace/activate-path`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "work/missing.md" }),
      });
      expect(missing.status).toBe(404);
      await expect(missing.json()).resolves.toMatchObject({
        ok: false,
        error: { code: "file.not_found" },
      });
    } finally {
      await bootstrap.stop();
    }

    expect(bootstrap.isStopped()).toBe(true);
  });

  it("资源加载失败回滚网络入口，修复资源后可重新启动", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-failure-"));
    const options = create_options(directory.path);
    const paths = new AppPathService(options);
    fs.writeFileSync(paths.get_agent_system_prompt_path(), "invalid template");
    const original_fetch = globalThis.fetch;
    const bootstrap = new GuiBackendBootstrap(options);
    try {
      await expect(bootstrap.start()).rejects.toMatchObject({ code: "file.invalid_structure" });
      expect(bootstrap.isStopped()).toBe(true);
      expect(globalThis.fetch).toBe(original_fetch);
      create_options(directory.path);
      const started = await bootstrap.start();
      await expect((await fetch(started.apiBaseUrl + "/api/health")).json()).resolves.toMatchObject(
        { ok: true },
      );
    } finally {
      await bootstrap.stop();
    }
    expect(globalThis.fetch).toBe(original_fetch);
  });

  it("启动期间并发停止等待资源就绪并关闭完整生命周期", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-stop-"));
    const original_fetch = globalThis.fetch;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const start_resources = BackendResources.start;
    vi.spyOn(BackendResources, "start").mockImplementationOnce(async (options) => {
      const resources = await start_resources(options);
      entered.resolve();
      await release.promise;
      return resources;
    });
    const bootstrap = new GuiBackendBootstrap(create_options(directory.path));
    const starting = bootstrap.start();
    const rejected = expect(starting).rejects.toMatchObject({ code: "runtime.disposed" });
    try {
      await entered.promise;
      const stopping = Promise.all([bootstrap.stop(), bootstrap.stop()]);
      await expect(bootstrap.start()).rejects.toMatchObject({ code: "runtime.internal_invariant" });
      expect(bootstrap.isStopped()).toBe(false);
      release.resolve();
      await rejected;
      await stopping;
      expect(bootstrap.isStopped()).toBe(true);
      expect(globalThis.fetch).toBe(original_fetch);
    } finally {
      release.resolve();
      await bootstrap.stop();
    }
  });

  it("关闭阶段卡死时按时限放弃该阶段并继续释放后续资源", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-hang-"));
    const events: string[] = [];
    const bootstrap = new GuiBackendBootstrap({
      ...create_options(directory.path),
      shutdownTrace: (event) => {
        events.push(event);
      },
    });
    await bootstrap.start();
    // Agent 收尾等待一个永不结算的执行，模拟压缩或会话关闭卡死。
    vi.spyOn(AgentService.prototype, "dispose").mockImplementationOnce(
      async () => await new Promise<never>(() => undefined),
    );
    vi.useFakeTimers();
    try {
      const stopping = bootstrap.stop();
      const rejection = expect(stopping).rejects.toThrow("Failed to close GUI Backend resources");
      await vi.advanceTimersByTimeAsync(SHUTDOWN_STAGE_TIMEOUT_MS);
      await rejection;
    } finally {
      vi.useRealTimers();
    }

    expect(events).toContain("agent.dispose.begin");
    expect(events).toContain("agent.dispose.failed");
    expect(events).toContain("services.dispose.end");
    expect(events).toContain("resources.dispose.end");
    expect(events).toContain("dispose_end");
  });

  it("多个关闭阶段失败仍释放监听器和网络入口，并汇总全部异常", async () => {
    using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-bootstrap-cleanup-"));
    const original_fetch = globalThis.fetch;
    const bootstrap = new GuiBackendBootstrap(create_options(directory.path));
    const started = await bootstrap.start();
    const failures = Array.from({ length: 5 }, (_, index) => new Error("cleanup " + index));
    const stop_gateway = ApiGatewayServer.prototype.stop;
    vi.spyOn(ApiGatewayServer.prototype, "stop").mockImplementationOnce(async function (
      this: ApiGatewayServer,
    ) {
      await stop_gateway.call(this);
      throw failures[0];
    });
    for (const [index, prototype] of [
      AgentService.prototype,
      WebSearchService.prototype,
      BackendServices.prototype,
      BackendResources.prototype,
    ].entries()) {
      fail_after_dispose(prototype, failures[index + 1]!);
    }
    try {
      await expect(bootstrap.stop()).rejects.toMatchObject({ errors: failures });
      expect(bootstrap.isStopped()).toBe(true);
      expect(globalThis.fetch).toBe(original_fetch);
      await expect(fetch(started.apiBaseUrl + "/api/health")).rejects.toThrow();
      await expect(bootstrap.stop()).resolves.toBeUndefined();
    } finally {
      await bootstrap.stop();
    }
  });

  it("启动回收已退出进程残留临时目录，退出清理未转正临时工程与工作区，转正后保留会话与文件", async ({
    onTestFinished,
  }) => {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-gui-temp-project-"));
    onTestFinished(() => fs.rmSync(app_root, { recursive: true, force: true }));
    const options = create_options(app_root);
    const paths = new AppPathService(options);

    // 预置一个已退出进程的孤儿目录和一个当前活进程的模拟目录，验证多进程隔离回收。
    const dead_orphan_dir = path.join(paths.get_temp_dir(), "instance-999999-dead");
    const live_other_dir = path.join(
      paths.get_temp_dir(),
      `instance-${process.pid.toString()}-other`,
    );
    fs.mkdirSync(dead_orphan_dir, { recursive: true });
    fs.writeFileSync(path.join(dead_orphan_dir, "stale.lg"), "stale");
    fs.mkdirSync(live_other_dir, { recursive: true });
    fs.writeFileSync(path.join(live_other_dir, "alive.lg"), "alive");

    // 场景 1：未转正临时工程在关闭时同时清理 `.lg`、Agent 工作区和本实例临时子目录。
    const bootstrap1 = new GuiBackendBootstrap(options);
    let temp1_path = "";
    let temp1_dir = "";
    let temp1_workspace = "";
    try {
      const { apiBaseUrl } = await bootstrap1.start();
      expect(fs.existsSync(dead_orphan_dir)).toBe(false);
      expect(fs.existsSync(live_other_dir)).toBe(true);

      const created = await (
        await fetch(`${apiBaseUrl}/api/session/project/create-temporary`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
      expect(created).toMatchObject({
        ok: true,
        data: { project: { loaded: true, temporary: true } },
      });
      temp1_path = created.data.project.path as string;
      temp1_dir = path.dirname(temp1_path);
      expect(fs.existsSync(temp1_path)).toBe(true);

      const uploaded = await (
        await fetch(`${apiBaseUrl}/api/agent/uploads?name=draft.txt`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: Buffer.from("draft"),
        })
      ).json();
      expect(uploaded.ok).toBe(true);

      const agent_snapshot = await (await fetch(`${apiBaseUrl}/api/agent/snapshot`)).json();
      const chat_id = agent_snapshot.data.chatId as string;
      expect(chat_id).not.toBe("inactive");
      temp1_workspace = path.join(paths.get_agent_workspace_root_dir(), chat_id);
      expect(fs.existsSync(temp1_workspace)).toBe(true);
    } finally {
      await bootstrap1.stop();
    }
    expect(fs.existsSync(temp1_path)).toBe(false);
    expect(fs.existsSync(temp1_dir)).toBe(false);
    expect(fs.existsSync(temp1_workspace)).toBe(false);
    expect(fs.existsSync(live_other_dir)).toBe(true);

    // 场景 2：转正后的工程保留同一 Agent chatId 与上传工作区，退出后正式 `.lg` 与工作区均保留。
    const bootstrap2 = new GuiBackendBootstrap(options);
    let saved_path = "";
    let temp2_dir = "";
    let saved_workspace = "";
    try {
      const { apiBaseUrl } = await bootstrap2.start();
      const created = await (
        await fetch(`${apiBaseUrl}/api/session/project/create-temporary`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
      temp2_dir = path.dirname(created.data.project.path as string);

      const uploaded = await (
        await fetch(`${apiBaseUrl}/api/agent/uploads?name=keep.txt`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: Buffer.from("keep"),
        })
      ).json();
      expect(uploaded.ok).toBe(true);
      const before_snapshot = await (await fetch(`${apiBaseUrl}/api/agent/snapshot`)).json();
      const before_chat_id = before_snapshot.data.chatId as string;
      saved_workspace = path.join(paths.get_agent_workspace_root_dir(), before_chat_id);

      const target = path.join(app_root, "promoted.lg");
      const saved = await (
        await fetch(`${apiBaseUrl}/api/session/project/save-temporary`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: target }),
        })
      ).json();
      expect(saved).toMatchObject({
        ok: true,
        data: { project: { loaded: true, temporary: false } },
      });
      saved_path = saved.data.project.path as string;

      const after_snapshot = await (await fetch(`${apiBaseUrl}/api/agent/snapshot`)).json();
      expect(after_snapshot.data.chatId).toBe(before_chat_id);
      expect(fs.existsSync(path.join(saved_workspace, "uploads"))).toBe(true);
    } finally {
      await bootstrap2.stop();
    }
    expect(fs.existsSync(saved_path)).toBe(true);
    expect(fs.existsSync(saved_workspace)).toBe(true);
    expect(fs.existsSync(temp2_dir)).toBe(false);
  });

  it("经由 HTTP 串联临时工程隐藏、转正、空闲已打开改名、关闭后改名及切换工程静默回收", async ({
    onTestFinished,
  }) => {
    const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-gui-p14-lifecycle-"));
    onTestFinished(() => fs.rmSync(app_root, { recursive: true, force: true }));
    const options = create_options(app_root);
    const paths = new AppPathService(options);
    const instance_file = path.join(paths.get_user_data_path("instances"), `${process.pid}.json`);

    const post_json = async (api_base_url: string, endpoint: string, body: unknown = {}) => {
      const response = await fetch(`${api_base_url}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await response.json()) as { ok: boolean; data?: Record<string, unknown> };
    };
    const read_registered_project_path = (): string => {
      const record = JSON.parse(fs.readFileSync(instance_file, "utf8")) as {
        project_path?: string;
      };
      return record.project_path ?? "";
    };
    const read_recent_projects = async (
      api_base_url: string,
    ): Promise<Array<{ path: string; name: string }>> => {
      const res = await post_json(api_base_url, "/api/settings/app");
      const settings = (res.data?.settings ?? {}) as {
        recent_projects?: Array<{ path: string; name: string }>;
      };
      return settings.recent_projects ?? [];
    };

    const bootstrap = new GuiBackendBootstrap(options);
    try {
      const { apiBaseUrl } = await bootstrap.start();

      // 1. 创建未命名临时工程：携带语言偏好，但对实例注册表和最近列表不可见。
      const created = await post_json(apiBaseUrl, "/api/session/project/create-temporary", {
        languages: { source_language: "EN", target_language: "ZH" },
      });
      expect(created).toMatchObject({
        ok: true,
        data: {
          project: {
            loaded: true,
            temporary: true,
            languages: { source_language: "EN", target_language: "ZH" },
          },
        },
      });
      expect(read_registered_project_path()).toBe("");
      expect(await read_recent_projects(apiBaseUrl)).toEqual([]);

      const upload_keep = await (
        await fetch(`${apiBaseUrl}/api/agent/uploads?name=lifecycle.txt`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: Buffer.from("keep-me"),
        })
      ).json();
      expect(upload_keep.ok).toBe(true);
      const before_promote_agent = await (await fetch(`${apiBaseUrl}/api/agent/snapshot`)).json();
      const kept_chat_id = before_promote_agent.data.chatId as string;
      const kept_workspace = path.join(paths.get_agent_workspace_root_dir(), kept_chat_id);
      expect(fs.existsSync(path.join(kept_workspace, "uploads"))).toBe(true);

      // 2. 转正为正式工程后，实例注册表和最近列表同步更新，Agent 工作区保持连续。
      const alpha_path = path.join(app_root, "alpha.lg");
      const promoted = await post_json(apiBaseUrl, "/api/session/project/save-temporary", {
        path: alpha_path,
        conflict_mode: "fail",
      });
      expect(promoted).toMatchObject({
        ok: true,
        data: { project: { loaded: true, temporary: false, path: alpha_path } },
      });
      expect(read_registered_project_path()).toBe(alpha_path);
      expect(await read_recent_projects(apiBaseUrl)).toEqual([
        expect.objectContaining({ path: alpha_path, name: "alpha" }),
      ]);

      // 3. 当前已打开且空闲时改名：文件改名、实例注册表与最近列表同步、Agent 工作区保留。
      const beta_path = path.join(app_root, "beta.lg");
      const renamed_open = await post_json(apiBaseUrl, "/api/session/project/rename", {
        path: alpha_path,
        new_name: "beta",
      });
      expect(renamed_open).toMatchObject({
        ok: true,
        data: {
          project: { loaded: true, temporary: false, path: beta_path },
          settings: {
            recent_projects: [expect.objectContaining({ path: beta_path, name: "beta" })],
          },
        },
      });
      expect(fs.existsSync(alpha_path)).toBe(false);
      expect(fs.existsSync(beta_path)).toBe(true);
      expect(read_registered_project_path()).toBe(beta_path);
      expect(await read_recent_projects(apiBaseUrl)).toEqual([
        expect.objectContaining({ path: beta_path, name: "beta" }),
      ]);
      const after_rename_agent = await (await fetch(`${apiBaseUrl}/api/agent/snapshot`)).json();
      expect(after_rename_agent.data.chatId).toBe(kept_chat_id);
      expect(fs.existsSync(path.join(kept_workspace, "uploads"))).toBe(true);

      // 4. 关闭后对最近工程改名：仅改写磁盘文件与最近列表，不重新加载工程。
      const closed = await post_json(apiBaseUrl, "/api/session/project/close");
      expect(closed).toMatchObject({ ok: true, data: { project: { loaded: false } } });
      expect(read_registered_project_path()).toBe("");

      const gamma_path = path.join(app_root, "gamma.lg");
      const renamed_closed = await post_json(apiBaseUrl, "/api/session/project/rename", {
        path: beta_path,
        new_name: "gamma",
      });
      expect(renamed_closed).toMatchObject({
        ok: true,
        data: {
          settings: {
            recent_projects: [expect.objectContaining({ path: gamma_path, name: "gamma" })],
          },
        },
      });
      expect(renamed_closed.data?.project).toBeUndefined();
      expect(fs.existsSync(beta_path)).toBe(false);
      expect(fs.existsSync(gamma_path)).toBe(true);
      expect(read_registered_project_path()).toBe("");
      expect(await read_recent_projects(apiBaseUrl)).toEqual([
        expect.objectContaining({ path: gamma_path, name: "gamma" }),
      ]);

      // 5. 新建未转正临时工程并写入上传物后，直接切换到正式工程时静默回收临时工程与工作区。
      const throwaway = await post_json(apiBaseUrl, "/api/session/project/create-temporary");
      expect(throwaway).toMatchObject({
        ok: true,
        data: { project: { loaded: true, temporary: true } },
      });
      const throwaway_project = throwaway.data?.project as { path: string } | undefined;
      const throwaway_path = throwaway_project?.path ?? "";
      expect(throwaway_path).not.toBe("");
      const upload_throwaway = await (
        await fetch(`${apiBaseUrl}/api/agent/uploads?name=throwaway.txt`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: Buffer.from("discard-me"),
        })
      ).json();
      expect(upload_throwaway.ok).toBe(true);
      const throwaway_agent = await (await fetch(`${apiBaseUrl}/api/agent/snapshot`)).json();
      const throwaway_workspace = path.join(
        paths.get_agent_workspace_root_dir(),
        throwaway_agent.data.chatId as string,
      );
      expect(fs.existsSync(throwaway_path)).toBe(true);
      expect(fs.existsSync(throwaway_workspace)).toBe(true);

      const reopened = await post_json(apiBaseUrl, "/api/session/project/open", {
        path: gamma_path,
      });
      expect(reopened).toMatchObject({
        ok: true,
        data: { project: { loaded: true, temporary: false, path: gamma_path } },
      });
      expect(fs.existsSync(throwaway_path)).toBe(false);
      expect(fs.existsSync(throwaway_workspace)).toBe(false);
      expect(read_registered_project_path()).toBe(gamma_path);
    } finally {
      await bootstrap.stop();
    }
  });
});

/** 用测试自有资源启动真实服务，避免动态内置技能影响生命周期验证。 */
function create_options(app_root: string) {
  const builtin_root = path.join(app_root, "builtin");
  const paths = new AppPathService({ appRoot: app_root, builtinRoot: builtin_root });
  fs.mkdirSync(builtin_root, { recursive: true });
  fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3");
  fs.writeFileSync(
    paths.get_agent_system_prompt_path(),
    "Test system prompt.\n{{agent_personality}}",
  );
  fs.writeFileSync(paths.get_agent_chat_seed_path(), "[]");
  fs.mkdirSync(paths.get_model_preset_dir(), { recursive: true });
  fs.writeFileSync(path.join(paths.get_model_preset_dir(), "preset_model_builtin.json"), "[]");
  for (const type of Model.custom_types()) {
    fs.writeFileSync(
      path.join(paths.get_model_preset_dir(), Model.resolve_template_filename(type)),
      "{}",
    );
  }
  fs.writeFileSync(path.join(builtin_root, "personality.md"), "Test personality.");
  return {
    appRoot: app_root,
    builtinRoot: builtin_root,
    logTargets: { console: false, window: false },
    imageHost: async (): Promise<never> => {
      throw new Error("Unexpected image request");
    },
    proxyResolver: { resolveProxy: async () => "DIRECT" },
    workspaceRuntimeDirectory: create_workspace_runtime_fixture(app_root),
    openDirectory: async () => undefined,
    pickSavePath: async () => null,
    workerExecution: { kind: "in_process" as const },
  };
}

/** 真实清理完成后注入故障，避免故障测试本身遗留监听器、线程或网络入口。 */
function fail_after_dispose(prototype: { dispose(): Promise<void> }, failure: Error): void {
  const dispose = prototype.dispose;
  vi.spyOn(prototype, "dispose").mockImplementationOnce(async function (this: {
    dispose(): Promise<void>;
  }) {
    await dispose.call(this);
    throw failure;
  });
}
