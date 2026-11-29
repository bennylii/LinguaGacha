import { BrowserWindow, session } from "electron";

import { is_novelia_refresh_token } from "../../shared/novelia-access-token";
import {
  type RemoteAuthDiagnostic,
  type RemoteAuthHost,
  type RemoteAuthHostResult,
  type RemoteLoginWindowOperation,
} from "../../shared/remote-auth-host";
import { is_timeout_error, with_timeout } from "../../shared/utils/timeout";

const LOGIN_POLL_INTERVAL_MS = 3_000;
const LOGIN_WINDOW_TIMEOUT_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 5_000;
const LOOPBACK_BYPASS_RULES = "localhost;127.0.0.0/8;[::1]";
const CHROMIUM_NETWORK_ERRORS = new Set([
  "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_TIMED_OUT",
  "ERR_TIMED_OUT",
  "ERR_NAME_NOT_RESOLVED",
  "ERR_INTERNET_DISCONNECTED",
  "ERR_NETWORK_CHANGED",
  "ERR_PROXY_CONNECTION_FAILED",
  "ERR_TUNNEL_CONNECTION_FAILED",
  "ERR_NO_SUPPORTED_PROXIES",
  "ERR_SSL_PROTOCOL_ERROR",
  "ERR_CERT_AUTHORITY_INVALID",
  "ERR_CERT_COMMON_NAME_INVALID",
  "ERR_CERT_DATE_INVALID",
]);

/**
 * 内嵌登录窗口：加载站点入口让用户在站点自身的登录表单中登录，
 * 登录成功（auth 域续期端点返回 JWT）后经分区会话结算回包，并把站点域 Cookie 一并交付落盘。
 * Cookie 保存在持久分区里跨重启复用，因此 dispose 不清理存储。
 */
export function create_remote_login_window_host(): RemoteAuthHost & {
  dispose: () => Promise<void>;
} {
  const open_windows = new Set<BrowserWindow>();
  const applied_proxy_rules = new WeakMap<Electron.Session, string>();

  const get_partition_session = (origin: string): ReturnType<typeof session.fromPartition> => {
    return session.fromPartition(`persist:novelia-auth-${new URL(origin).host}`, { cache: false });
  };

  /** 同一宿主生命周期内复用分区会话；fetch 由 Chromium 网络栈附带 Cookie。 */
  async function get_configured_session(operation: Parameters<RemoteAuthHost>[0]) {
    const browser_session = get_partition_session(operation.origin);
    const proxy = operation.proxy;
    const rule = proxy.mode === "proxy" ? `proxy:${proxy.address}` : proxy.mode;
    const previous = applied_proxy_rules.get(browser_session);
    await browser_session.setProxy(
      proxy.mode === "proxy"
        ? {
            mode: "fixed_servers",
            proxyRules: proxy.address,
            proxyBypassRules: LOOPBACK_BYPASS_RULES,
          }
        : { mode: proxy.mode },
    );
    // Chromium 设置代理后仍可能复用旧代理的连接，只在规则改变时释放旧连接。
    if (previous !== undefined && previous !== rule) await browser_session.closeAllConnections();
    applied_proxy_rules.set(browser_session, rule);
    return browser_session;
  }

  async function refresh_once(
    url: string,
    origin: string,
    get_session: () => ReturnType<typeof get_configured_session>,
    signal?: AbortSignal,
  ): Promise<RemoteAuthHostResult> {
    const controller = new AbortController();
    const request_signal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const progress: RemoteAuthDiagnostic = { stage: "proxy" };
    try {
      return await with_timeout<RemoteAuthHostResult>(
        "remote_auth_refresh",
        (async () => {
          const browser_session = await get_session();
          request_signal.throwIfAborted();
          progress.stage = "request";
          const response = await browser_session.fetch(url, {
            method: "POST",
            credentials: "include",
            redirect: "manual", // 禁止把重定向目标的 HTML 当成认证端点签发的令牌。
            signal: request_signal,
          });
          request_signal.throwIfAborted();
          if (response.status !== 0) progress.http_status = response.status;
          if (
            response.type === "opaqueredirect" ||
            (response.status >= 300 && response.status < 400)
          ) {
            return {
              status: "unavailable",
              diagnostic: diagnostic_for("redirect", progress.http_status),
            };
          }
          if (response.status === 401) return { status: "unauthorized" };
          if (!response.ok) {
            return {
              status: "unavailable",
              diagnostic: diagnostic_for("http_status", progress.http_status),
            };
          }
          progress.stage = "body_read";
          const token = (await response.text()).trim();
          request_signal.throwIfAborted();
          if (!is_novelia_refresh_token(token)) {
            return {
              status: "unavailable",
              diagnostic: diagnostic_for("invalid_token", progress.http_status),
            };
          }
          progress.stage = "cookie_read";
          const cookie = await collect_site_cookies(browser_session, origin);
          request_signal.throwIfAborted();
          return { status: "succeeded", token, cookie };
        })(),
        REFRESH_TIMEOUT_MS,
      );
    } catch (error) {
      // 网络失败不能作为登录会话失效的证据。
      if (signal?.aborted) return { status: "cancelled" };
      // 部分 Electron 版本会直接取消 manual 重定向而不返回状态，按请求失败记录。
      return {
        status: is_timeout_error(error) ? "timeout" : "unavailable",
        diagnostic: diagnostic_for(
          progress.stage,
          progress.http_status,
          read_chromium_error(error),
        ),
      };
    } finally {
      controller.abort(); // 超时不仅结束等待，也中断 Chromium 请求。
    }
  }

  function open_login_window(
    operation: RemoteLoginWindowOperation,
    browser_session: Awaited<ReturnType<typeof get_configured_session>>,
    signal?: AbortSignal,
  ): Promise<RemoteAuthHostResult> {
    const { promise, resolve } = Promise.withResolvers<RemoteAuthHostResult>();
    let poll: NodeJS.Timeout | null = null;
    let timeout: NodeJS.Timeout | null = null;
    let settled = false;
    let polling = false;
    let last_poll_diagnostic: RemoteAuthDiagnostic | undefined;
    const poll_controller = new AbortController();

    const settle = (value: RemoteAuthHostResult): void => {
      if (settled) return;
      settled = true;
      if (poll !== null) clearInterval(poll);
      if (timeout !== null) clearTimeout(timeout);
      poll_controller.abort();
      signal?.removeEventListener("abort", on_abort);
      resolve(value);
    };
    // 先写终态再关窗：close 触发的 closed 回调随后只会命中 settled 分支。
    const finish = (value: RemoteAuthHostResult): void => {
      settle(value);
      if (!current.isDestroyed()) current.close();
    };
    const on_abort = (): void => {
      finish({
        status: "cancelled",
        ...(last_poll_diagnostic && { diagnostic: last_poll_diagnostic }),
      });
    };
    const poll_once = (): void => {
      if (settled || polling) return;
      polling = true;
      void refresh_once(
        operation.refresh_url,
        operation.origin,
        async () => browser_session,
        poll_controller.signal,
      ).then((outcome) => {
        polling = false;
        if (settled) return;
        if (outcome.status === "succeeded") finish(outcome);
        else if (outcome.status === "unavailable" || outcome.status === "timeout") {
          last_poll_diagnostic = outcome.diagnostic;
        }
      });
    };

    const current = new BrowserWindow({
      width: 480,
      height: 680,
      show: false,
      webPreferences: {
        session: browser_session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    current.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    current.once("closed", () => {
      open_windows.delete(current);
      settle({ status: "cancelled" });
    });
    open_windows.add(current);
    signal?.addEventListener("abort", on_abort, { once: true });
    // 站点首屏可能因网络、代理或挑战页长时间不完成；先显示窗口，
    // 让用户至少能看到登录入口和加载状态，而不是等待一个不可见窗口。
    current.show();
    void current
      .loadURL(operation.url)
      .then(() => {
        if (settled) return;
        poll = setInterval(poll_once, LOGIN_POLL_INTERVAL_MS);
        poll.unref?.();
        timeout = setTimeout(() => {
          finish({
            status: "timeout",
            ...(last_poll_diagnostic && { diagnostic: last_poll_diagnostic }),
          });
        }, LOGIN_WINDOW_TIMEOUT_MS);
        timeout.unref?.();
      })
      .catch((error: unknown) => {
        // 页面加载失败也结束本次尝试并关闭窗口，避免遗留不可见窗口。
        finish({
          status: "unavailable",
          diagnostic: diagnostic_for("site_load", undefined, read_chromium_error(error)),
        });
      });
    return promise;
  }

  const host: RemoteAuthHost = async (operation, signal) => {
    if (signal?.aborted) return { status: "cancelled" };
    if (operation.kind === "remote_auth_refresh") {
      return await refresh_once(
        operation.url,
        operation.origin,
        () => get_configured_session(operation),
        signal,
      );
    }
    try {
      const browser_session = await with_timeout(
        "remote_login_proxy",
        get_configured_session(operation),
        REFRESH_TIMEOUT_MS,
      );
      if (signal?.aborted) return { status: "cancelled" };
      return await open_login_window(operation, browser_session, signal);
    } catch (error) {
      if (signal?.aborted) return { status: "cancelled" };
      return {
        status: is_timeout_error(error) ? "timeout" : "unavailable",
        diagnostic: diagnostic_for("proxy", undefined, read_chromium_error(error)),
      };
    }
  };

  return Object.assign(host, {
    /** 关闭仍在打开的登录窗口；分区 Cookie 保留以支持重启后的自动续期。 */
    dispose: async () => {
      // Set 迭代期间删除当前项是定义良好的行为，close 触发的 closed 回调无需快照。
      for (const window of open_windows) {
        if (!window.isDestroyed()) window.close();
      }
      open_windows.clear();
    },
  });
}

function diagnostic_for(
  stage: RemoteAuthDiagnostic["stage"],
  http_status?: number,
  chromium_error?: number | string,
): RemoteAuthDiagnostic {
  return {
    stage,
    ...(http_status !== undefined && { http_status }),
    ...(chromium_error !== undefined && { chromium_error }),
  };
}

function read_chromium_error(error: unknown): number | string | undefined {
  if (!(error instanceof Error)) return undefined;
  const { errno, code } = error as Error & { errno?: unknown; code?: unknown };
  if (typeof errno === "number" && Number.isInteger(errno) && errno >= -999 && errno < 0) {
    return errno;
  }
  for (const value of [code, error.message]) {
    if (typeof value !== "string") continue;
    const candidate = value.replace(/^net::/u, "");
    if (CHROMIUM_NETWORK_ERRORS.has(candidate)) return candidate;
  }
  return undefined;
}

/** 只交付浏览器会发送给目标站点根路径的 Cookie，按 URL 过滤域名、Path 与 Secure。 */
async function collect_site_cookies(
  browser_session: ReturnType<typeof session.fromPartition>,
  origin: string,
): Promise<string> {
  const target_url = new URL("/", origin);
  const target_host = target_url.hostname.toLowerCase().replace(/\.$/u, "");
  const is_https = target_url.protocol === "https:";
  const cookies = await browser_session.cookies.get({ url: target_url.toString() });
  return cookies
    .filter((cookie) => {
      if (cookie.secure === true && !is_https) return false;
      const cookie_path = cookie.path ?? "/";
      if (cookie_path !== "" && cookie_path !== "/") return false;
      const domain = (cookie.domain ?? "").toLowerCase().replace(/^\./u, "");
      return domain === target_host || target_host.endsWith(`.${domain}`);
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}
