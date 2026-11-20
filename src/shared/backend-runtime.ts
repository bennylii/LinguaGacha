import type { PDFHostOperation } from "./pdf";
import type { AgentImageHostOperation } from "./agent-image";
import type { RemoteAuthRefreshOperation, RemoteLoginWindowOperation } from "./remote-auth-host";
import type { LogError, LogErrorContext } from "./error";
import type { LocaleKey } from "./i18n";
import type { NetworkProxyPolicy } from "../domain/setting";

/** Backend 启动完成后 main 创建窗口所需的最小可克隆快照。 */
export type BackendRuntimeReady = Readonly<{
  apiBaseUrl: string;
  appVersion: string; // 后端启动时读取的应用版本，随 ready 交付桌面窗口
  berserkerUpdateRootDir: string;
  logDir: string; // 后端日志落点；退出追踪复用同一目录，避免宿主重复推导路径规则
  networkProxy: NetworkProxyPolicy; // main 按同一设置配置 Chromium 自身的代理
}>;

/** 所有控制请求和宿主回调共用的成功/失败信封。 */
export type BackendRuntimeResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: LogError };

/** 必须留在 Electron main 执行的宿主能力。 */
export type BackendRuntimeHostOperation =
  | PDFHostOperation
  | AgentImageHostOperation
  | RemoteLoginWindowOperation
  | RemoteAuthRefreshOperation
  | { kind: "resolve_proxy"; url: string }
  | { kind: "open_directory"; path: string }
  | { kind: "pick_save_path"; defaultName: string }
  | { kind: "focus_window" }
  | { kind: "open_project_window"; project_path: string }
  | { kind: "open_new_project_window" };

export type BackendRuntimeDiagnosticLevel = "warning" | "error" | "fatal";

/** Electron main 发往 Backend Runtime worker 的控制消息。 */
export type BackendRuntimeMainMessage =
  | { type: "stop"; requestId: string }
  | { type: "read_app_language"; requestId: string }
  | {
      type: "record_host_diagnostic";
      requestId: string;
      level: BackendRuntimeDiagnosticLevel;
      messageKey: LocaleKey;
      error?: LogError;
      context?: LogErrorContext;
    }
  | {
      type: "host_response";
      requestId: string;
      result: BackendRuntimeResult;
    };

/** Backend Runtime worker 发往 Electron main 的生命周期与响应消息。 */
export type BackendRuntimeWorkerMessage =
  | { type: "host_cancel"; requestId: string }
  | { type: "ready"; data: BackendRuntimeReady }
  | { type: "start_failed"; error: LogError }
  | { type: "response"; requestId: string; result: BackendRuntimeResult }
  | {
      type: "host_request";
      requestId: string;
      operation: BackendRuntimeHostOperation;
    };
