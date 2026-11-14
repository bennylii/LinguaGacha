import { resolve_app_resources } from "../native/app-resources";
import { resolve_workspace_runtime_directory } from "../native/workspace-runtime";
import { configure_app_proxy } from "../native/app-proxy";
import { create_shutdown_trace } from "../native/shutdown-trace";
import { app, BrowserWindow, session, shell } from "electron";
import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";

import * as AppErrors from "../shared/error";
import {
  APP_QUIT_WATCHDOG_MS,
  SHUTDOWN_STAGE_TIMEOUT_MS,
  WORKER_STOP_TIMEOUT_MS,
} from "../shared/shutdown-timing";
import { is_timeout_error, with_timeout } from "../shared/utils/timeout";
import { create_pdf_host } from "../native/pdf-host";
import { prepare_agent_image } from "../native/agent-image-host";
import type { BackendRuntimeReady } from "../shared/backend-runtime";
import type { NetworkProxyPolicy } from "../domain/setting";
import { register_desktop_ipc_handlers } from "./shell/desktop-ipc-host";
import { pick_save_path } from "./shell/path-dialog";
import {
  configure_development_remote_debugging,
  configure_renderer_public_path,
  create_log_window_host,
  create_main_window,
} from "./shell/desktop-window-host";
import { type LogWindowHost } from "./shell/log-window-host";
import { create_remote_login_window_host } from "./shell/remote-login-window-host";
import { install_main_fatal_error_handler } from "./shell/main-fatal-error-handler";
import { try_show_native_error_dialog } from "./shell/native-error-dialog";
import {
  configure_renderer_crash_reporting,
  create_renderer_process_diagnostics_registry,
} from "./shell/renderer-process-diagnostics";
import { DesktopUpdateService } from "./shell/desktop-update-service";
import { BackendRuntimeClient } from "./runtime/backend-runtime-client";

export interface GuiEntryOptions {
  desktopBundleDir: string; // 产品入口解析出的桌面 bundle 根目录
  backendRuntimeWorkerEntryUrl: URL;
  initialProjectPath?: string | null; // 新窗口由 --project 预加载的工程
}

const PROXY_BYPASS_RULES = "localhost,127.0.0.1,[::1]"; // 本机回环固定直连，与后端路由保持一致

/** 启动独立窗口进程；子进程不继承当前窗口的生命周期。 */
function spawn_detached_window(args: readonly string[]): void {
  const child = spawn(process.execPath, [...args], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

/**
 * 启动 Electron GUI 入口。模块导入本身不注册 Electron 事件，便于顶层 index 分发 CLI。
 */
export function run_gui_entry(options: GuiEntryOptions): void {
  const desktop_bundle_dir = options.desktopBundleDir;
  configure_renderer_public_path(desktop_bundle_dir);
  configure_development_remote_debugging();
  configure_renderer_crash_reporting();
  const renderer_process_diagnostics = create_renderer_process_diagnostics_registry();
  // main 持有 renderer 黑匣子，覆盖原生崩溃时 HTTP 诊断来不及发出的场景

  let win: BrowserWindow | null = null; // 主窗口是桌面宿主的唯一工作台窗口，关闭后引用必须归零，避免 IPC 误用失效窗口
  let log_window_host: LogWindowHost | null = null; // 日志窗口由独立宿主管理，避免主窗口生命周期和日志诊断窗口互相持有复杂状态
  let backend_ready: BackendRuntimeReady | null = null; // main 持有固定启动快照，首次创建与重建窗口共用
  let desktop_update_service: DesktopUpdateService | null = null; // 更新下载和启动副作用只在 main 的单一服务入口执行
  let shutdown_promise: Promise<void> | null = null; // 所有退出请求等待同一次清理与退出动作
  let is_renderer_confirmed_app_quit = false; // renderer 已确认退出时，主窗口 close 事件不再反向弹出网页确认流程

  /**
   * 原生目录打开失败沿宿主通道回传。
   */
  async function open_directory(path: string): Promise<void> {
    const error_message = await shell.openPath(path);
    if (error_message !== "") {
      throw new AppErrors.AppError("file.io_failed", {
        diagnostic_context: { path, reason: error_message },
      });
    }
  }

  const app_root = app.isPackaged ? path.dirname(process.execPath) : process.cwd();
  const app_resources = resolve_app_resources({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    projectRoot: app.getAppPath(),
  });
  const workspace_runtime_directory = resolve_workspace_runtime_directory({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    projectRoot: process.cwd(),
  });
  const pdf_host = create_pdf_host(app_resources);
  const remote_login_window_host = create_remote_login_window_host();
  const backend_runtime = new BackendRuntimeClient({
    workerEntryUrl: options.backendRuntimeWorkerEntryUrl,
    appRoot: app_root,
    builtinRoot: app_resources.builtinRoot,
    workspaceRuntimeDirectory: workspace_runtime_directory,
    pdfHost: pdf_host,
    imageHost: prepare_agent_image,
    remoteAuthHost: remote_login_window_host,
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    openDirectory: open_directory,
    pickSavePath: async (default_name) => {
      const result = await pick_save_path(win, null, default_name, []);
      return result.canceled ? null : (result.paths[0] ?? null);
    },
    focusWindow: async () => {
      const target = win;
      if (target === null || target.isDestroyed()) return;
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    },
    openProjectWindow: async (project_path) => {
      // 开发态 process.execPath 是 Electron 可执行文件，必须显式带上应用目录。
      const args = process.defaultApp
        ? [app.getAppPath(), "--project", project_path]
        : ["--project", project_path];
      spawn_detached_window(args);
    },
    openNewProjectWindow: async () => {
      // 不带 --project 的窗口以工程主页为首屏，创建工程不会触碰当前窗口的会话与运行租约。
      spawn_detached_window(process.defaultApp ? [app.getAppPath()] : []);
    },
    onUnexpectedExit: (error) => {
      try_show_native_error_dialog("LinguaGacha 后端异常退出", error.message);
      void quit_app_after_backend_shutdown(1);
    },
  });
  // 窗口诊断失败不能形成新的 unhandled rejection。fatal 路径另行等待并兜底 stderr。
  const record_host_diagnostic: BackendRuntimeClient["recordHostDiagnostic"] = async (args) => {
    try {
      await backend_runtime.recordHostDiagnostic(args);
    } catch (error) {
      try {
        process.stderr.write(
          `[diagnostic] ${error instanceof Error ? error.message : String(error)}\n`,
        );
      } catch {
        // 诊断通道与 stderr 同时不可用时没有剩余安全出口，窗口业务仍继续。
      }
    }
  };

  /**
   * 按设置里的代理模式配置 Chromium 自身的网络栈；后端出站请求另按同一设置逐次解析。
   */
  async function apply_network_proxy(policy: NetworkProxyPolicy): Promise<void> {
    if (policy.mode === "proxy") {
      // setProxy 使用 Chromium 代理规则格式（host:port），不是 resolveProxy 返回的 PAC 格式。
      await session.defaultSession.setProxy({
        mode: "fixed_servers",
        proxyRules: policy.address,
        proxyBypassRules: PROXY_BYPASS_RULES,
      });
      return;
    }
    await session.defaultSession.setProxy({ mode: policy.mode === "direct" ? "direct" : "system" });
  }

  /**
   * 窗口在 Backend ready 后创建，API 地址与版本共用该启动快照。
   */
  function require_backend_ready(): BackendRuntimeReady {
    if (backend_ready === null) {
      throw new AppErrors.AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "backend_runtime_not_ready" },
      });
    }

    return backend_ready;
  }

  /**
   * 新窗口在 renderer 首次读取快照前打开 --project，避免首屏先显示工程主页。
   * 打开失败仍继续启动；工程主页会保留可见的错误入口。
   */
  async function open_initial_project(api_base_url: string): Promise<void> {
    const project_path = options.initialProjectPath?.trim() ?? "";
    if (project_path === "") return;
    try {
      const response = await fetch(`${api_base_url}/api/session/project/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: project_path }),
      });
      if (!response.ok)
        throw new Error(`Initial project open failed: ${response.status.toString()}.`);
    } catch (error) {
      await record_host_diagnostic({
        level: "warning",
        messageKey: "app.diagnostic.lifecycle.app_start_failed",
        error,
        context: { reason: "initial_project_open_failed", project_path },
      });
    }
  }

  /**
   * 创建主工作台窗口，并把窗口关闭后的跨宿主联动留在入口层。
   */
  function create_main_window_for_runtime(): void {
    const ready = require_backend_ready();
    win = create_main_window({
      desktopBundleDir: desktop_bundle_dir,
      backendApiBaseUrl: ready.apiBaseUrl,
      appVersion: ready.appVersion,
      rendererDiagnostics: renderer_process_diagnostics,
      shouldBypassCloseConfirmation: () => {
        return shutdown_promise !== null || is_renderer_confirmed_app_quit;
      },
      onClosed: () => {
        win = null;
        log_window_host?.close();
        // 常驻打印窗口不参与用户窗口生命周期，主窗口关闭仍进入统一退出路径。
        void quit_app_after_backend_shutdown(0);
      },
      recordHostDiagnostic: record_host_diagnostic,
    });
  }

  /**
   * 注册 renderer 可调用的桌面宿主桥接能力。
   */
  function register_runtime_ipc_handlers(): void {
    if (desktop_update_service === null) {
      throw new AppErrors.AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "desktop_update_service_not_ready" },
      });
    }

    const update_service = desktop_update_service;
    register_desktop_ipc_handlers({
      getMainWindow: () => {
        return win;
      },
      getLogWindowHost: () => {
        return log_window_host;
      },
      markRendererConfirmedAppQuit: () => {
        is_renderer_confirmed_app_quit = true;
      },
      recordRendererDiagnostics: renderer_process_diagnostics.recordRendererDiagnostics,
      readAppLanguage: () => backend_runtime.readAppLanguage(),
      updateService: {
        download_release: update_service.download_release.bind(update_service),
        launch_berserker: async (request) => {
          const launch = await update_service.prepare_berserker(request);
          await quit_app_after_backend_shutdown(0, launch);
          return { status: "launched" };
        },
      },
    });
  }

  /**
   * 退出前先关闭 Backend，确保 Gateway、ProjectDatabase 和日志系统按顺序收尾。
   * 退出链路任何一段都可能因日志索引互锁或会话收尾永久不结算，因此整段都有总时限，
   * 到点后强制结束进程，让卡死至少留下追踪并结束，而不是停在无限等待。
   */
  function quit_app_after_backend_shutdown(
    exit_code: number,
    launch_update?: () => Promise<void>,
  ): Promise<void> {
    if (shutdown_promise !== null) return shutdown_promise;
    // 先保存 Promise 再清理，关闭窗口触发的重入请求共用同一次退出。
    shutdown_promise = Promise.resolve().then(async () => {
      const trace = create_shutdown_trace({
        directory: backend_ready?.logDir ?? null,
        scope: "main",
      });
      const started_at = Date.now();
      trace("quit.begin", { exit_code });
      const watchdog = setTimeout(() => {
        trace("quit.watchdog_expired", { elapsed_ms: Date.now() - started_at });
        process.stderr.write(
          `[shutdown] quit watchdog expired after ${String(APP_QUIT_WATCHDOG_MS)} ms\n`,
        );
        app.exit(exit_code);
      }, APP_QUIT_WATCHDOG_MS);
      let timed_out = false;
      try {
        try {
          const backend_shutdown = backend_runtime.stop();
          backend_shutdown.catch(() => undefined); // 超时分支下面仍会终止 worker，先把拒绝就地消费
          await with_timeout("backend_runtime.stop", backend_shutdown, WORKER_STOP_TIMEOUT_MS);
          trace("backend_stopped", { elapsed_ms: Date.now() - started_at });
        } finally {
          await with_timeout("pdf_host.dispose", pdf_host.dispose(), SHUTDOWN_STAGE_TIMEOUT_MS);
          await with_timeout(
            "remote_login_window_host.dispose",
            remote_login_window_host.dispose(),
            SHUTDOWN_STAGE_TIMEOUT_MS,
          );
        }
        await launch_update?.();
      } catch (error) {
        exit_code = 1;
        timed_out = is_timeout_error(error);
        trace("quit.failed", {
          elapsed_ms: Date.now() - started_at,
          timed_out,
          error: error instanceof Error ? error.message : String(error),
        });
        // 退出卡死时再弹同步原生框会连带阻塞事件循环与看门狗，此时只留追踪后强制退出。
        if (!timed_out) {
          try_show_native_error_dialog(
            "LinguaGacha 退出失败 / Shutdown failed",
            error instanceof Error ? error.message : String(error),
          );
        }
      } finally {
        clearTimeout(watchdog);
        trace("quit.exit", { exit_code, elapsed_ms: Date.now() - started_at });
        app.exit(exit_code);
      }
    });
    return shutdown_promise;
  }

  install_main_fatal_error_handler({
    isAppShutdownInProgress: () => shutdown_promise !== null,
    quitAfterBackendShutdown: quit_app_after_backend_shutdown,
    getBackendRuntimeClient: () => backend_runtime,
  });

  // 所有窗口关闭时进入应用退出。日志窗口也要一起收掉，避免诊断窗口单独存活。
  app.on("window-all-closed", () => {
    win = null;
    log_window_host?.close();
    app.quit();
  });

  // Electron 原生退出前拦截一次，用统一 Backend 收尾路径替代直接退出。
  app.on("before-quit", (event) => {
    event.preventDefault();
    void quit_app_after_backend_shutdown(0);
  });

  // Electron ready 后才能启动 Backend 和创建窗口，保证 app API 与原生资源都已可用。
  app.whenReady().then(async () => {
    try {
      await configure_app_proxy();
      const backend_start_result = await backend_runtime.start();
      backend_ready = backend_start_result;
      // 后端出站请求已按设置逐次解析；此处让 Chromium 自身（更新检查与下载）使用同一设置。
      await apply_network_proxy(backend_start_result.networkProxy);
      desktop_update_service = new DesktopUpdateService({
        appRoot: app_root,
        updateRootDir: backend_start_result.berserkerUpdateRootDir,
        // 更新包必须复用默认 session 的 Chromium 网络栈，不能回退到 Node fetch。
        runtime: {
          fetch: (url, init) => session.defaultSession.fetch(url, init),
        },
      });
      await desktop_update_service.cleanup_berserker_version_dirs();
      log_window_host = create_log_window_host({
        desktopBundleDir: desktop_bundle_dir,
        backendApiBaseUrl: backend_start_result.apiBaseUrl,
        appVersion: backend_start_result.appVersion,
        rendererDiagnostics: renderer_process_diagnostics,
        recordHostDiagnostic: record_host_diagnostic,
      });
      register_runtime_ipc_handlers();
      await open_initial_project(backend_start_result.apiBaseUrl);
      // Backend、更新器和 IPC 完整就绪后才允许 macOS Dock 恢复窗口。
      app.on("activate", () => {
        if (shutdown_promise === null && (win === null || win.isDestroyed())) {
          create_main_window_for_runtime();
        }
      });
      create_main_window_for_runtime();
    } catch (error) {
      try {
        if (backend_ready === null) {
          process.stderr.write(
            `[startup] ${error instanceof Error ? error.message : String(error)}\n`,
          );
        } else {
          await backend_runtime.recordHostDiagnostic({
            level: "error",
            messageKey: "app.diagnostic.lifecycle.app_start_failed",
            error,
          });
        }
      } catch (diagnostic_error) {
        try {
          process.stderr.write(
            `[startup] ${diagnostic_error instanceof Error ? diagnostic_error.message : String(diagnostic_error)}\n`,
          );
        } catch {
          // 启动失败已进入退出路径，stderr 不可用时也必须继续关闭 Backend。
        }
      }
      try {
        const message = error instanceof Error ? error.message : "Backend 启动失败。";
        try_show_native_error_dialog("LinguaGacha 启动失败", message);
      } finally {
        await quit_app_after_backend_shutdown(1);
      }
    }
  });
}
