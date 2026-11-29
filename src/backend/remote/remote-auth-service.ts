import type { JsonRecord, JsonValue } from "../../domain/json";
import { normalize_setting_snapshot } from "../../domain/setting";
import type { AppSettingService } from "../app/app-setting-service";
import type { LogManager } from "../log/log-manager";
import { AppError } from "../../shared/error/app-error";
import { decode_novelia_token_payload } from "../../shared/novelia-access-token";
import {
  normalize_novel_origin,
  normalize_novelia_clear_origin,
  type NoveliaCredentialClearScope,
} from "../../shared/novelia-origin";
import {
  derive_novelia_auth_origin,
  type RemoteAuthDiagnostic,
  type RemoteAuthHost,
} from "../../shared/remote-auth-host";
import type { NoveliaAuthBridge, NoveliaAuthBridgeStatus } from "./novelia-auth-bridge";
import {
  type NoveliaCredentialSource,
  type NoveliaCredentialStatus,
  type NoveliaCredentialStore,
  type NoveliaRefreshCandidate,
} from "./novelia-credential-store";

export const DEFAULT_NOVELIA_ORIGIN = "https://n.novelia.cc";

export type RemoteLoginStatus =
  | "idle"
  | "running"
  | "succeeded"
  | "cancelled"
  | "timeout"
  | "unavailable";

export interface RemoteLoginSnapshot {
  status: RemoteLoginStatus;
  origin: string | null;
  started_at: string | null;
}

export interface RemoteAuthSnapshot {
  default_origin: string;
  origins: NoveliaCredentialStatus[];
  bridge: {
    enabled: boolean;
    status: NoveliaAuthBridgeStatus;
  };
  login: RemoteLoginSnapshot;
}

export interface RemoteAuthServiceOptions {
  credentials: NoveliaCredentialStore;
  bridge: NoveliaAuthBridge;
  settings: Pick<AppSettingService, "read_setting" | "read_network_proxy_policy">;
  /** 内嵌登录窗口与续期宿主；CLI 缺席时登录拒绝、续期停用。 */
  auth_host?: RemoteAuthHost | undefined;
  log?: Pick<LogManager, "warning">;
}

const LOGIN_ATTEMPT_TIMEOUT_MS = 5 * 60_000;
const REFRESH_CHECK_INTERVAL_MS = 15 * 60_000;
// 与站点前端一致：token 签发超过 1 小时才有续期价值，成功续期后 1 小时内不再重复。
const REFRESH_COOLDOWN_SECONDS = 3_600;
const LOGIN_CANCELLED_REASON = new Error("remote login cancelled");
const LOGIN_TIMEOUT_REASON = new Error("remote login timeout");

interface LoginAttempt {
  origin: string;
  started_at: number;
  controller: AbortController;
  timeout: NodeJS.Timeout;
  finished: Promise<void>;
  finish: () => void;
}

/**
 * 凭据导入、桥接开关、登录窗口与 token 自动续期的应用层入口。
 * token 只经过凭据存储，本服务只返回末位与更新时间。
 */
export class RemoteAuthService {
  private readonly credentials: NoveliaCredentialStore;
  private readonly bridge: NoveliaAuthBridge;
  private readonly settings: RemoteAuthServiceOptions["settings"];
  private readonly auth_host: RemoteAuthHost | null;
  private readonly log: RemoteAuthServiceOptions["log"];
  private login_attempt: LoginAttempt | null = null;
  private login_state: RemoteLoginSnapshot = {
    status: "idle",
    origin: null,
    started_at: null,
  };
  private readonly pending_refreshes = new Map<string, Promise<boolean>>();
  private disposed = false;
  private refresh_timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(snapshot: RemoteAuthSnapshot) => void>();

  /** 凭据与登录状态变化推送给事件层；载荷与 snapshot() 一致。 */
  public subscribe(listener: (snapshot: RemoteAuthSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public constructor(options: RemoteAuthServiceOptions) {
    this.credentials = options.credentials;
    this.bridge = options.bridge;
    this.settings = options.settings;
    this.auth_host = options.auth_host ?? null;
    this.log = options.log;
  }

  /** 应用启动后按设置决定是否监听；端口失败只体现在状态里。 */
  public async start(): Promise<void> {
    this.ensure_refresh_timer();
    if (this.is_bridge_enabled()) await this.bridge.start();
    this.publish();
    // 启动即查：登录来源的凭据立刻尝试一次续期，失败不打断启动。
    void this.refresh_login_credentials();
  }

  /** 设置保存后立即生效；关闭开关会释放本地端口。 */
  public async apply_setting(): Promise<void> {
    this.ensure_refresh_timer();
    if (this.is_bridge_enabled()) await this.bridge.start();
    else await this.bridge.stop();
    this.publish();
  }

  public snapshot(): RemoteAuthSnapshot {
    return this.create_snapshot();
  }

  /** 凭据由桥接或其它进程写入后，主动推送当前公开状态。 */
  public notify_credentials_changed(): void {
    this.publish();
  }

  /** 手动粘贴支持 token、Cookie 串与旧版 localStorage JSON。 */
  public import(body: JsonRecord): RemoteAuthSnapshot {
    const origin = read_origin(body["origin"]);
    const token = body["token"];
    if (typeof token !== "string" || token.trim() === "") {
      throw new AppError("request.validation_failed", { public_details: { field: "token" } });
    }
    this.credentials.save_token({
      origin,
      raw_token: token,
      source: read_source(body["source"]) ?? "manual",
    });
    return this.publish();
  }

  /** 本地清除成功后，取消同一范围的在途登录；不登出远端或撤销站点会话。 */
  public async clear(body: JsonRecord): Promise<RemoteAuthSnapshot> {
    const request = read_clear_scope(body);
    this.credentials.clear(request);
    const attempt = this.login_attempt;
    if (
      attempt !== null &&
      (request.scope === "all" || normalize_novel_origin(attempt.origin) === request.origin)
    ) {
      // 清除和 abort 间没有异步间隔；即使宿主已回包，登录保存前也会再次检查信号。
      return await this.cancel_login();
    }
    return this.publish();
  }

  /**
   * 站点登录：宿主打开站点登录入口，轮询 auth 域续期端点。
   * 成功才落盘凭据；取消、超时和不可用作为本轮结果保留在快照中。
   */
  public async login(body: JsonRecord): Promise<RemoteAuthSnapshot> {
    const origin = read_origin(body["origin"]);
    if (this.auth_host === null) {
      throw new AppError("remote.window_unsupported", {
        public_details: { reason: "login_window_unavailable" },
      });
    }
    if (this.login_attempt !== null) throw new AppError("remote.login_in_progress");
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(LOGIN_TIMEOUT_REASON),
      LOGIN_ATTEMPT_TIMEOUT_MS,
    );
    timeout.unref?.();
    const finished = Promise.withResolvers<void>();
    const started_at = Date.now();
    const attempt: LoginAttempt = {
      origin,
      started_at,
      controller,
      timeout,
      finished: finished.promise,
      finish: finished.resolve,
    };
    this.login_attempt = attempt;
    this.login_state = {
      status: "running",
      origin,
      started_at: new Date(started_at).toISOString(),
    };
    this.publish();
    let terminal_status: RemoteLoginStatus = "unavailable";
    try {
      // 登录窗口也会 POST 续期端点；等同站点已发出的续期结算，不与登录轮询争用会话。
      const pending = this.pending_refreshes.get(origin);
      if (pending !== undefined) await pending.catch(() => false);
      controller.signal.throwIfAborted();
      const proxy = this.settings.read_network_proxy_policy();
      const result = await this.auth_host(
        {
          kind: "open_remote_login_window",
          url: build_login_window_url(origin, body["theme"] === "dark" ? "dark" : "light"),
          refresh_url: build_auth_refresh_url(origin),
          origin,
          proxy,
        },
        controller.signal,
      );
      if (
        result.status === "unavailable" ||
        result.status === "timeout" ||
        (result.status === "cancelled" && controller.signal.reason === LOGIN_TIMEOUT_REASON)
      ) {
        this.log_host_failure(
          "login",
          origin,
          proxy.mode,
          controller.signal.reason === LOGIN_TIMEOUT_REASON ? "timeout" : result.status,
          result.diagnostic,
        );
      }
      controller.signal.throwIfAborted();
      terminal_status = result.status === "unauthorized" ? "unavailable" : result.status;
      if (result.status === "succeeded") {
        const previous = this.credentials.read_credential(origin);
        this.credentials.save_token({
          origin,
          raw_token: result.token,
          // 宿主只采集站点域 Cookie；空回包时保留旧 Cookie，避免误清登录态。
          cookie: result.cookie.trim() !== "" ? result.cookie : (previous?.cookie ?? ""),
          source: "login",
        });
      }
    } catch (error) {
      // 用户取消与超时都是本次尝试的终态；其余错误照常上抛。
      if (!controller.signal.aborted) {
        terminal_status = "unavailable";
        throw error;
      }
      terminal_status = controller.signal.reason === LOGIN_TIMEOUT_REASON ? "timeout" : "cancelled";
    } finally {
      clearTimeout(timeout);
      this.login_attempt = null;
      this.login_state = {
        status: terminal_status,
        origin,
        started_at: new Date(started_at).toISOString(),
      };
      this.publish();
      attempt.finish();
    }
    return this.snapshot();
  }

  /** 用户或界面取消当前登录窗口；等待宿主结束本轮尝试后返回终态快照。 */
  public async cancel_login(): Promise<RemoteAuthSnapshot> {
    const attempt = this.login_attempt;
    if (attempt !== null) {
      attempt.controller.abort(LOGIN_CANCELLED_REASON);
      await attempt.finished;
    }
    return this.snapshot();
  }

  /**
   * 续期登录来源的 Bearer token。遵守 1 小时冷却，`force` 只用于明确的无效令牌挑战。
   * 返回 token 是否发生了更新；会话失效时打过期标记，不删除凭据。
   */
  public async try_refresh(
    raw_origin: string,
    options: { force?: boolean } = {},
  ): Promise<boolean> {
    const origin = normalize_novel_origin(raw_origin);
    const host = this.auth_host;
    if (host === null || this.disposed || origin === null) return false;
    if (
      this.login_attempt !== null &&
      normalize_novel_origin(this.login_attempt.origin) === origin
    ) {
      return false;
    }
    const pending = this.pending_refreshes.get(origin);
    if (pending !== undefined) return await pending;
    const previous = this.credentials.read_refresh_candidate(origin);
    const payload = previous === null ? null : decode_novelia_token_payload(previous.token);
    // 只续期登录链路的凭据；手动/桥接凭据没有续期会话。
    if (previous === null || payload === null) return false;
    const now_seconds = Date.now() / 1000;
    if (!options.force && now_seconds - payload.iat < REFRESH_COOLDOWN_SECONDS) return false;
    // 先占住站点槽位，再调用宿主。自动扫描和 401 续期共享结果。
    const refresh = Promise.resolve().then(async () => await this.refresh(host, previous));
    this.pending_refreshes.set(origin, refresh);
    try {
      return await refresh;
    } finally {
      this.pending_refreshes.delete(origin);
    }
  }

  private async refresh(host: RemoteAuthHost, previous: NoveliaRefreshCandidate): Promise<boolean> {
    const { origin } = previous;
    const proxy = this.settings.read_network_proxy_policy();
    const result = await host({
      kind: "remote_auth_refresh",
      url: build_auth_refresh_url(origin),
      origin,
      proxy,
    });
    if (this.disposed) return false;
    if (result.status !== "succeeded") {
      if (result.status === "unavailable" || result.status === "timeout") {
        this.log_host_failure("refresh", origin, proxy.mode, result.status, result.diagnostic);
      }
      if (
        result.status === "unauthorized" &&
        this.credentials.apply_refresh(previous, "unauthorized")
      ) {
        this.publish();
      }
      return false;
    }
    if (
      !this.credentials.apply_refresh(previous, {
        raw_token: result.token,
        cookie: result.cookie.trim() !== "" ? result.cookie : previous.cookie,
      })
    )
      return false;
    this.publish();
    return true;
  }

  private log_host_failure(
    operation: "login" | "refresh",
    origin: string,
    proxy_mode: string,
    status: string,
    diagnostic?: RemoteAuthDiagnostic,
  ): void {
    // 只记录宿主已收口的字段；不记异常对象、原始地址或代理地址。
    this.log?.warning("Novelia authentication did not complete.", {
      source: "remote-auth",
      context: {
        operation,
        origin: normalize_novel_origin(origin),
        proxy_mode,
        status,
        ...(diagnostic !== undefined && {
          stage: diagnostic.stage,
          ...(diagnostic.http_status !== undefined && { http_status: diagnostic.http_status }),
          ...(diagnostic.chromium_error !== undefined && {
            chromium_error: diagnostic.chromium_error,
          }),
        }),
      },
    });
  }

  /** 关闭时停止续期与监听；凭据文件保留，重新启用后立即可用。 */
  public async dispose(): Promise<void> {
    this.disposed = true;
    if (this.refresh_timer !== null) {
      clearInterval(this.refresh_timer);
      this.refresh_timer = null;
    }
    await this.cancel_login();
    await this.bridge.stop();
  }

  private ensure_refresh_timer(): void {
    if (this.refresh_timer !== null || this.auth_host === null) return;
    this.refresh_timer = setInterval(() => {
      void this.refresh_login_credentials();
    }, REFRESH_CHECK_INTERVAL_MS);
    this.refresh_timer.unref?.();
  }

  /** 只为登录来源且未标记过期的凭据续期。 */
  private async refresh_login_credentials(): Promise<void> {
    for (const status of this.credentials.list()) {
      if (status.source !== "login" || status.expired) continue;
      await this.try_refresh(status.origin).catch(() => undefined);
    }
  }

  /** 读取快照不发布；只有实际状态变化才经 publish 推送给订阅者。 */
  private create_snapshot(): RemoteAuthSnapshot {
    return {
      default_origin: DEFAULT_NOVELIA_ORIGIN,
      origins: this.credentials.list(),
      bridge: {
        enabled: this.is_bridge_enabled(),
        status: this.bridge.get_status(),
      },
      login: { ...this.login_state },
    };
  }

  private publish(): RemoteAuthSnapshot {
    const snapshot = this.create_snapshot();
    for (const listener of this.listeners) listener(snapshot);
    return snapshot;
  }

  private is_bridge_enabled(): boolean {
    const setting = normalize_setting_snapshot(this.settings.read_setting());
    return setting.novelia_bridge_enabled !== false;
  }
}

function read_origin(value: JsonValue | undefined): string {
  if (value === undefined) return DEFAULT_NOVELIA_ORIGIN;
  if (typeof value !== "string") {
    throw new AppError("request.validation_failed", { public_details: { field: "origin" } });
  }
  if (value.trim() === "") return DEFAULT_NOVELIA_ORIGIN;
  const normalized = normalize_novel_origin(value);
  if (normalized === null) {
    throw new AppError("request.validation_failed", { public_details: { field: "origin" } });
  }
  return normalized;
}

function read_clear_scope(body: JsonRecord): NoveliaCredentialClearScope {
  const scope = body["scope"];
  const keys = Object.keys(body);
  if (scope === "origin") {
    const value = body["origin"];
    const origin = typeof value === "string" ? normalize_novelia_clear_origin(value) : null;
    if (origin === null) {
      throw new AppError("request.validation_failed", { public_details: { field: "origin" } });
    }
    if (keys.length === 2) return { scope, origin };
  } else if (scope === "all" && keys.length === 1) {
    return { scope };
  }
  // 配置里就算含空 origin 也不视为清除全部，避免模糊请求扩大范围。
  throw new AppError("request.validation_failed", { public_details: { field: "scope" } });
}

function read_source(value: JsonValue | undefined): NoveliaCredentialSource | null {
  return value === "bridge" || value === "manual" ? value : null;
}

/**
 * 登录表单在站点自身的「登录/注册」对话框里；auth 域只承担注册与会话续期，
 * 会话 Cookie 由站点登录流程写入 auth 域。窗口因此打开站点入口。
 */
function build_login_window_url(origin: string, theme: "dark" | "light"): string {
  const site_origin = normalize_novel_origin(origin);
  if (site_origin === null) {
    throw new AppError("remote.invalid_url", { public_details: { origin } });
  }
  return `${site_origin}/?app=n&theme=${theme}`;
}

function build_auth_refresh_url(origin: string): string {
  const site_origin = normalize_novel_origin(origin);
  const auth_origin = site_origin === null ? null : derive_novelia_auth_origin(site_origin);
  if (auth_origin === null) {
    throw new AppError("remote.invalid_url", { public_details: { origin } });
  }
  return `${auth_origin}/api/v1/auth/refresh?app=n`;
}
