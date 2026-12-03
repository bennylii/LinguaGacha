import { AgentPersonalityService } from "../agent/agent-personality-service";
import { AgentSkillsService } from "../agent/agent-skills-service";
import type { PDFHost } from "../../shared/pdf";
import type { AgentImageHost } from "../../shared/agent-image";
import type { RemoteAuthHost } from "../../shared/remote-auth-host";
import { AgentImageService } from "../agent/agent-image-service";
import { AgentService } from "../agent/agent-service";
import { WebSearchService } from "../agent/web-search-service";
import { TermLookupService } from "../agent/term-lookup-service";
import { AgentWorkspaceService } from "../agent/workspace/service";
import { AgentWorkspaceRunner } from "../agent/workspace/runtime/runner";
import { ApiGatewayServer } from "../api/api-gateway-server";
import { ApiStreamHub } from "../api/api-stream-hub";
import { t_main_log } from "../log/log-text";
import type { ProxyResolver } from "../network/proxy-http-client";
import type { NetworkProxyPolicy } from "../../domain/setting";
import type { BackendWorkerExecution } from "../worker/worker-execution";
import type { ShutdownTrace } from "../../native/shutdown-trace";
import { AppError } from "../../shared/error";
import type { LogTargets } from "../../shared/log";
import { SHUTDOWN_STAGE_TIMEOUT_MS, SHUTDOWN_TOTAL_TIMEOUT_MS } from "../../shared/shutdown-timing";
import { is_timeout_error, with_timeout } from "../../shared/utils/timeout";
import { write_bootstrap_error } from "./bootstrap-log";
import { BackendResources } from "./backend-resources";
import { BackendServices } from "./backend-services";
import {
  create_instance_temp_dir_path,
  reap_orphan_temp_dirs,
  remove_instance_temp_dir,
} from "../project/temp-project-directory";

type GuiBackendBootstrapState = "idle" | "starting" | "ready" | "stopping" | "stopped" | "failed";

export interface GuiBackendBootstrapOptions {
  pdfHost?: PDFHost;
  imageHost: AgentImageHost;
  appRoot: string; // 安装根与便携数据位置
  builtinRoot: string; // 当前版本只读内置资产根
  logTargets?: Partial<LogTargets>; // GUI Backend 日志出口
  proxyResolver: ProxyResolver; // Electron main 提供的代理解析端口
  workspaceRuntimeDirectory: string; // 与 runner 同版本的标准 npm 环境
  openDirectory: (path: string) => Promise<void>; // Electron main 副作用端口
  pickSavePath: (defaultName: string) => Promise<string | null>; // 原生保存选择，取消返回 null
  focusWindow?: (() => Promise<void>) | undefined; // 聚焦本实例窗口，供其他实例的切换请求调用
  openProjectWindow?: ((projectPath: string) => Promise<void>) | undefined; // 以 --project 启动新窗口
  openNewProjectWindow?: (() => Promise<void>) | undefined; // 启动进入工程主页的空窗口，隔离当前窗口运行租约
  remoteAuthHost?: RemoteAuthHost | undefined; // 内嵌登录窗口与续期，Electron main 提供、CLI 缺席
  workerExecution: BackendWorkerExecution; // 正式 worker_threads 与测试执行策略
  shutdownTrace?: ShutdownTrace; // 退出阶段追踪；日志系统不可用时仍能留下最后到达的阶段
}

export interface GuiBackendBootstrapStartResult {
  apiBaseUrl: string;
  backendServices: BackendServices;
  readAppLanguage: () => unknown;
  networkProxy: NetworkProxyPolicy; // 宿主据此配置 Chromium 自身的代理
}

/** GUI Backend 的完整组合根。Agent、SSE 与 Gateway 在该入口恒定存在。 */
export class GuiBackendBootstrap {
  private state: GuiBackendBootstrapState = "idle";
  private resources: BackendResources | null = null;
  private services: BackendServices | null = null;
  private event_stream: ApiStreamHub | null = null;
  private agent: AgentService | null = null;
  private images: AgentImageService | null = null; // 关闭 Gateway 前取消模型图片准备，排空正在受理的发送请求
  private web_search: WebSearchService | null = null;
  private gateway: ApiGatewayServer | null = null;
  private instance_temp_dir: string | null = null; // 当前 GUI 实例独占的临时工程子目录，退出后回收
  private start_promise: Promise<GuiBackendBootstrapStartResult> | null = null; // stop 等待在途启动后再释放资源
  private stop_promise: Promise<void> | null = null; // 并发 stop 共用一次清理，清理期间拒绝 start

  /** 保存入口注入的宿主端口，资源只在 start 中创建。 */
  public constructor(private readonly options: GuiBackendBootstrapOptions) {}

  /** idle、stopped 与已清理的 failed 都没有活动 GUI Backend 资源。 */
  public isStopped(): boolean {
    return this.state === "idle" || this.state === "stopped" || this.state === "failed";
  }

  /** 串行启动完整 GUI Backend，并处理启动期间到达的 stop。 */
  public async start(): Promise<GuiBackendBootstrapStartResult> {
    const stop_in_progress = this.stop_promise !== null;
    if ((this.state !== "idle" && this.state !== "stopped") || stop_in_progress) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "gui_backend_bootstrap_start_invalid_state",
          state: this.state,
          stop_in_progress,
        },
      });
    }
    const starting = this.start_runtime();
    this.start_promise = starting;
    try {
      const result = await starting;
      const stopping = this.stop_promise;
      if (stopping !== null) {
        await stopping;
        throw new AppError("runtime.disposed", {
          diagnostic_context: { reason: "gui_backend_bootstrap_stopped_during_start" },
        });
      }
      return result;
    } finally {
      if (this.start_promise === starting) this.start_promise = null;
    }
  }

  /** 按共享资源、业务服务、Agent、Gateway 的顺序完成装配。 */
  private async start_runtime(): Promise<GuiBackendBootstrapStartResult> {
    this.state = "starting";
    try {
      const resources = await BackendResources.start(this.options);
      this.resources = resources;
      const instance_temp_dir = create_instance_temp_dir_path(resources.paths.get_temp_dir());
      this.instance_temp_dir = instance_temp_dir;
      const event_stream = new ApiStreamHub();
      this.event_stream = event_stream;
      const services = new BackendServices({
        paths: resources.paths,
        metadata: resources.metadata,
        appSettingService: resources.settings,
        database: resources.database,
        logManager: resources.logManager,
        publishEvent: (topic, payload) => event_stream.publish(topic, payload),
        openOutputFolder: this.options.openDirectory,
        focusWindow: this.options.focusWindow,
        openProjectWindow: this.options.openProjectWindow,
        openNewProjectWindow: this.options.openNewProjectWindow,
        remoteAuthHost: this.options.remoteAuthHost,
        instanceTempDir: instance_temp_dir,
        pdfHost: this.options.pdfHost,
        workspaceRuntimeDirectory: this.options.workspaceRuntimeDirectory,
        workerExecution: this.options.workerExecution,
        noveliaFetch: resources.noveliaFetch,
      });
      this.services = services;
      await services.start_remote_services();
      const web_search = new WebSearchService(
        resources.metadata.read_version_or_default(),
        resources.logManager,
      );
      this.web_search = web_search;
      const term_lookup = new TermLookupService({
        paths: resources.paths,
        userAgent: resources.metadata.build_linguagacha_user_agent(),
        fetch: globalThis.fetch,
      }); // 使用已安装的代理感知 transport，服务本身不持有需释放的连接。
      const images = new AgentImageService(this.options.imageHost);
      this.images = images;
      // runner 与 catalog 共用同一 AppPathService，避免重复维护可写数据根的选择。
      const runner = new AgentWorkspaceRunner({
        paths: resources.paths,
        runtimeDirectory: this.options.workspaceRuntimeDirectory,
        proxyResolver: resources.proxyResolver, // 子进程代理路由与后端同源
      });
      const workspace = new AgentWorkspaceService({
        images,
        paths: resources.paths,
        sessionState: services.state.session,
        cache: services.state.cache,
        proofreading: services.proofreading.query,
        database: resources.database,
        knowledge: services.project.knowledge,
        runtimeGate: services.state.runtimeGate,
        writeStore: services.state.writes,
        logManager: resources.logManager,
        run: runner.run.bind(runner),
        pdfHost: this.options.pdfHost,
        runtimeDirectory: this.options.workspaceRuntimeDirectory,
        openDirectory: this.options.openDirectory,
        pickSavePath: this.options.pickSavePath,
      });
      // 管理 API 和 Agent 共用技能队列，让当前对话接收设置变更。
      const skills = new AgentSkillsService(
        resources.paths,
        resources.settings,
        resources.logManager,
        services.state.runtimeGate,
      );
      const agent = new AgentService({
        database: resources.database,
        auth: services.modelAuth,
        acp: services.acp,
        skills,
        catalog: services.modelCatalog,
        images,
        batchTranslation: services.batchTranslation,
        paths: resources.paths,
        settings: resources.settings,
        userAgent: resources.metadata.build_linguagacha_user_agent(),
        sessionState: services.state.session,
        runtimeGate: services.state.runtimeGate,
        webSearch: web_search.search,
        termLookup: term_lookup.lookup,
        readLanguages: () => services.state.cache.languages.readBlock(),
        novelChapters: (request, signal) => services.remote.chapters.list_chapters(request, signal),
        novelMetadataRead: (request, signal) =>
          services.remote.metadata.read_metadata(request, signal),
        novelChapterTitlesUpdate: (request, signal) =>
          services.remote.metadata.update_chapter_titles(request, signal),
        novelTocOrderUpdate: (request, signal) =>
          services.remote.metadata.update_toc_order(request, signal),
        novelVolumesUpdate: (request, signal) =>
          services.remote.metadata.update_volumes(request, signal),
        novelChapterImport: (request, signal) =>
          services.remote.chapters.import_chapter(request, signal),
        novelChapterRead: (request, signal) =>
          services.remote.chapters.read_chapter(request, signal),
        novelChapterSync: (request, signal) =>
          services.remote.chapters.sync_chapter(request, signal),
        novelSourceRebind: (request, signal) => {
          signal.throwIfAborted();
          return services.remote.sources.rebind_existing(request.url, signal, {
            under_agent: true,
          });
        },
        novelChapterUpload: (request, signal) =>
          services.remote.chapters.upload_chapter(request, signal),
        novelChapterLineUpload: (request, signal) =>
          services.remote.chapters.upload_line(request, signal),
        novelSyncPreview: (signal) => services.remote.sources.preview_sync(signal),
        novelSyncApply: (request, signal) => {
          signal.throwIfAborted();
          return services.remote.sources.apply_sync_request(
            { stash_id: request.stash_id, mode: request.mode },
            { under_agent: true },
          );
        },
        workspace,
        logManager: resources.logManager,
        publish: (topic, payload) => event_stream.publish(topic, payload),
      });
      this.agent = agent;
      services.project.lifecycle.bind_project_close_participant({
        suspend: (options) => agent.suspend_project_chat(options),
        resume: (project_path) => agent.resume_project_chat(project_path),
      });
      await agent.load_resources();
      resources.settings.set_stream_publisher(event_stream);
      const gateway = new ApiGatewayServer({
        backendServices: services,
        agentService: agent,
        skillsService: skills,
        personalityService: new AgentPersonalityService(
          resources.paths,
          resources.settings,
          services.state.runtimeGate,
        ),
        eventStream: event_stream,
      });
      this.gateway = gateway;
      const gateway_result = await gateway.start();
      this.state = "ready";
      // 端口确定后才能写入实例注册项；注册失败只失去窗口切换能力，不应阻止启动。
      const live_pids = new Set<number>([process.pid]);
      try {
        await services.start_instances(gateway_result.baseUrl);
        for (const instance of await services.instances.list()) {
          live_pids.add(instance.pid);
        }
      } catch (error) {
        resources.logManager.warning(t_main_log("app.diagnostic.lifecycle.app_start_failed"), {
          error,
          context: { reason: "instance_registry_start_failed" },
        });
      }
      // 仅清理已确认退出进程的残留临时目录，不触碰其他运行中窗口的临时工程。
      await reap_orphan_temp_dirs({
        temp_root: resources.paths.get_temp_dir(),
        current_instance_dir: instance_temp_dir,
        live_pids,
        log_manager: resources.logManager,
      });
      services.start_model_catalog_check();
      return {
        apiBaseUrl: gateway_result.baseUrl,
        backendServices: services,
        readAppLanguage: () => resources.settings.read_app_language(),
        networkProxy: resources.settings.read_network_proxy_policy(),
      };
    } catch (error) {
      this.state = "failed";
      const failures: unknown[] = [error];
      const log_manager = this.resources?.logManager;
      if (log_manager !== undefined) {
        try {
          write_bootstrap_error(
            t_main_log("app.diagnostic.lifecycle.backend_gateway_start_failed"),
            { error },
            log_manager,
          );
        } catch (log_error) {
          failures.push(log_error);
        }
      }
      await this.dispose_runtime(failures);
      if (failures.length > 1) {
        throw new AggregateError(failures, "GUI Backend startup and cleanup failed.");
      }
      throw error;
    }
  }

  /** 幂等等待在途启动并逆序释放当前已创建的资源。 */
  public async stop(): Promise<void> {
    if (this.stop_promise !== null) {
      await this.stop_promise;
      return;
    }
    const starting = this.start_promise;
    const stopping = (async () => {
      if (starting !== null) await starting.catch(() => undefined);
      const failures: unknown[] = [];
      await this.dispose_runtime(failures);
      if (failures.length > 0) {
        throw new AggregateError(failures, "Failed to close GUI Backend resources.");
      }
    })();
    this.stop_promise = stopping;
    try {
      await stopping;
    } finally {
      if (this.stop_promise === stopping) this.stop_promise = null;
    }
  }

  /** 单项清理失败不跳过后续资源，最终由调用方统一汇总。 */
  private async dispose_runtime(failures: unknown[]): Promise<void> {
    if (this.state === "stopped" && this.resources === null) return;
    this.state = "stopping";
    const trace = this.options.shutdownTrace ?? (() => undefined);
    // 所有阶段共享同一截止时间：单段卡死不能把后面阶段的时间预算也吃掉。
    const deadline = Date.now() + SHUTDOWN_TOTAL_TIMEOUT_MS;
    trace("dispose_begin");
    this.agent?.cancel_uploads();
    this.images?.clear();
    this.images = null;
    const gateway = this.gateway;
    this.gateway = null;
    // Gateway 停止受理时同步取消在途接口测试与文件操作，排空须等到目录恢复结束。
    const [gateway_stopped, , file_operations_stopped] = await Promise.all([
      this.run_stage(failures, trace, deadline, "gateway.stop", async () => await gateway?.stop()),
      this.run_stage(
        failures,
        trace,
        deadline,
        "model.dispose",
        async () => await this.services?.model.dispose(),
      ),
      this.run_stage(
        failures,
        trace,
        deadline,
        "file_operations.stop",
        async () => await this.services?.stop_file_operations(),
      ),
    ]);

    this.resources?.settings.set_stream_publisher(null);
    const discard_temp_workspace = this.services?.state.session.snapshot().temporary === true;
    const agent = this.agent;
    this.agent = null;
    const agent_stopped = await this.run_stage(
      failures,
      trace,
      deadline,
      "agent.dispose",
      async () => await agent?.dispose({ remove_workspace: discard_temp_workspace }),
    );

    const web_search = this.web_search;
    this.web_search = null;
    await this.run_stage(
      failures,
      trace,
      deadline,
      "web_search.dispose",
      async () => await web_search?.dispose(),
    );

    this.event_stream?.stop();
    this.event_stream = null;

    const services = this.services;
    this.services = null;
    await this.run_stage(
      failures,
      trace,
      deadline,
      "services.dispose",
      async () =>
        await services?.dispose({
          checkpointLoadedProject: gateway_stopped && file_operations_stopped && agent_stopped,
        }),
    );

    const resources = this.resources;
    this.resources = null;
    await this.run_stage(
      failures,
      trace,
      deadline,
      "resources.dispose",
      async () => await resources?.dispose(),
    );
    const instance_temp_dir = this.instance_temp_dir;
    this.instance_temp_dir = null;
    if (instance_temp_dir !== null) {
      await this.run_stage(
        failures,
        trace,
        deadline,
        "temp_dir.cleanup",
        async () => await remove_instance_temp_dir(instance_temp_dir),
      );
    }
    this.state = "stopped";
    trace("dispose_end");
  }

  /**
   * 关闭阶段单段等待有界：日志索引互锁或会话收尾不结算时记录超时并继续释放后续资源，
   * 让 worker 能在总时限内应答 main，而不是把进程留在无界等待里。
   */
  private async run_stage(
    failures: unknown[],
    trace: ShutdownTrace,
    deadline: number,
    stage: string,
    operation: () => Promise<void>,
  ): Promise<boolean> {
    const started_at = Date.now();
    const budget = Math.min(SHUTDOWN_STAGE_TIMEOUT_MS, deadline - started_at);
    if (budget <= 0) {
      // 总预算耗尽后不再启动新阶段，剩余资源随 worker 终止一并回收。
      trace(`${stage}.skipped`, { reason: "shutdown_budget_exhausted" });
      failures.push(new Error(`Shutdown budget exhausted before ${stage}.`));
      return false;
    }
    trace(`${stage}.begin`, { budget_ms: budget });
    try {
      await with_timeout(stage, operation(), budget);
      trace(`${stage}.end`, { elapsed_ms: Date.now() - started_at });
      return true;
    } catch (error) {
      trace(`${stage}.failed`, {
        elapsed_ms: Date.now() - started_at,
        timed_out: is_timeout_error(error),
        error: error instanceof Error ? error.message : String(error),
      });
      failures.push(error);
      return false;
    }
  }
}
