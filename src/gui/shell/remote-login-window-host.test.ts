import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = () => void;

const created_windows: FakeBrowserWindow[] = [];
let load_error: Error | null = null;
let load_pending = false;

class FakeBrowserWindow {
  static instances: FakeBrowserWindow[] = [];

  webContents = {
    setWindowOpenHandler: vi.fn(),
  };
  destroyed = false;
  visible = false;
  loaded_url: string | null = null;
  loadURL = vi.fn(async (url: string) => {
    this.loaded_url = url;
    if (load_error !== null) throw load_error;
    if (load_pending) await new Promise<void>(() => {});
  });
  private listeners = new Map<string, Listener[]>();

  constructor() {
    created_windows.push(this);
    FakeBrowserWindow.instances.push(this);
  }

  once(event_name: string, listener: Listener): void {
    const listeners = this.listeners.get(event_name) ?? [];
    listeners.push(listener);
    this.listeners.set(event_name, listeners);
  }

  emit(event_name: string): void {
    for (const listener of this.listeners.get(event_name) ?? []) listener();
    this.listeners.delete(event_name);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  show(): void {
    this.visible = true;
  }

  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("closed");
  }
}

const partition_session = {
  fetch: vi.fn(),
  setProxy: vi.fn(async () => {}),
  closeAllConnections: vi.fn(async () => {}),
  cookies: {
    get: vi.fn(
      async () =>
        [] as Array<{
          name: string;
          value: string;
          domain: string;
          path?: string;
          secure?: boolean;
        }>,
    ),
  },
};

vi.mock("electron", () => {
  return {
    BrowserWindow: FakeBrowserWindow,
    session: {
      fromPartition: vi.fn(() => partition_session),
    },
  };
});

const OPERATION = {
  kind: "open_remote_login_window" as const,
  url: "https://n.novelia.cc/?app=n&theme=light",
  refresh_url: "https://auth.novelia.cc/api/v1/auth/refresh?app=n",
  origin: "https://n.novelia.cc",
  proxy: { mode: "proxy" as const, address: "127.0.0.1:18182" },
};
const REFRESH = { ...OPERATION, kind: "remote_auth_refresh" as const, url: OPERATION.refresh_url };
const now = Math.floor(Date.now() / 1000);
const valid_token = [
  Buffer.from('{"alg":"RS256"}').toString("base64url"),
  Buffer.from(JSON.stringify({ sub: "fake-user", iat: now, exp: now + 3600 })).toString(
    "base64url",
  ),
  "fake-signature",
].join(".");

/** 模拟 Chromium 网络栈返回的续期响应；只有 text() 与状态码参与结算。 */
function token_response(token: string, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => token,
  } as Response;
}

async function open_host() {
  const { create_remote_login_window_host } = await import("./remote-login-window-host");
  return create_remote_login_window_host();
}

beforeEach(() => {
  vi.useFakeTimers();
  created_windows.length = 0;
  FakeBrowserWindow.instances.length = 0;
  load_error = null;
  load_pending = false;
  partition_session.fetch.mockReset();
  partition_session.setProxy.mockClear();
  partition_session.closeAllConnections.mockClear();
  partition_session.cookies.get.mockReset();
  partition_session.cookies.get.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("远程登录窗口宿主", () => {
  it("打开站点入口并在轮询 auth 域成功后结算 token 与站点 Cookie", async () => {
    partition_session.fetch.mockResolvedValue(token_response(valid_token));
    partition_session.cookies.get.mockResolvedValue([
      { name: "session", value: "abc", domain: "n.novelia.cc", path: "/", secure: true },
      { name: "parent", value: "p", domain: ".novelia.cc", path: "/" },
      { name: "scoped", value: "sub", domain: "n.novelia.cc", path: "/other" },
      { name: "other", value: "x", domain: "evil.example", path: "/" },
    ]);
    const host = await open_host();

    const pending = host(OPERATION);
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pending;

    expect(created_windows[0]?.loaded_url).toBe(OPERATION.url);
    expect(partition_session.fetch).toHaveBeenCalledWith(OPERATION.refresh_url, {
      method: "POST",
      credentials: "include",
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
    expect(partition_session.cookies.get).toHaveBeenCalledWith({ url: "https://n.novelia.cc/" });
    expect(result).toEqual({
      status: "succeeded",
      token: valid_token,
      cookie: "session=abc; parent=p",
    });
    expect(created_windows[0]?.destroyed).toBe(true);
    expect(created_windows[0]?.visible).toBe(true);
  });

  it("非 HTTPS 站点不采集 Secure Cookie", async () => {
    partition_session.fetch.mockResolvedValue(token_response(valid_token));
    partition_session.cookies.get.mockResolvedValue([
      { name: "plain", value: "1", domain: "n.novelia.cc", path: "/", secure: false },
      { name: "secret", value: "2", domain: "n.novelia.cc", path: "/", secure: true },
    ]);
    const host = await open_host();

    const result = await host({
      ...REFRESH,
      origin: "http://n.novelia.cc",
      url: "http://auth.novelia.cc/api/v1/auth/refresh?app=n",
    });

    expect(partition_session.cookies.get).toHaveBeenCalledWith({ url: "http://n.novelia.cc/" });
    expect(result).toEqual({ status: "succeeded", token: valid_token, cookie: "plain=1" });
  });

  it("页面加载完成前就显示窗口，避免登录入口长时间不可见", async () => {
    load_pending = true;
    const host = await open_host();
    const controller = new AbortController();
    const pending = host(OPERATION, controller.signal);
    await vi.advanceTimersByTimeAsync(0);

    expect(created_windows[0]?.visible).toBe(true);

    controller.abort();
    await expect(pending).resolves.toEqual({ status: "cancelled" });
  });

  it("用户关闭登录窗口时返回 cancelled 并停止轮询", async () => {
    const host = await open_host();
    const pending = host(OPERATION);
    await vi.advanceTimersByTimeAsync(0);

    created_windows[0]?.close();
    const result = await pending;

    expect(result).toEqual({ status: "cancelled" });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(partition_session.fetch).not.toHaveBeenCalled();
  });

  it("超时返回 timeout 并关闭窗口", async () => {
    partition_session.fetch.mockResolvedValue(token_response("", 401));
    const host = await open_host();
    const pending = host(OPERATION);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const result = await pending;

    expect(result).toEqual({ status: "timeout" });
    expect(created_windows[0]?.destroyed).toBe(true);
  });

  it("取消信号返回 cancelled 并关闭窗口", async () => {
    const host = await open_host();
    const controller = new AbortController();
    const pending = host(OPERATION, controller.signal);
    await vi.advanceTimersByTimeAsync(0);

    controller.abort();
    const result = await pending;

    expect(result).toEqual({ status: "cancelled" });
    expect(created_windows[0]?.destroyed).toBe(true);
  });

  it("页面加载失败返回 unavailable 且不遗留窗口", async () => {
    load_error = Object.assign(new Error("load failed at https://site.invalid/?private=query"), {
      errno: -101,
    });
    const host = await open_host();
    const result = await host(OPERATION);

    expect(result).toEqual({
      status: "unavailable",
      diagnostic: { stage: "site_load", chromium_error: -101 },
    });
    expect(created_windows[0]?.destroyed).toBe(true);
  });

  it("续期只请求指定 auth 地址，不跟随重定向且不创建窗口", async () => {
    partition_session.fetch.mockResolvedValue(token_response(` ${valid_token}\n`));
    const host = await open_host();

    const result = await host({
      kind: "remote_auth_refresh",
      url: "https://auth.novelia.cc/api/v1/auth/refresh?app=n",
      origin: "https://n.novelia.cc",
      proxy: OPERATION.proxy,
    });

    expect(partition_session.fetch).toHaveBeenCalledExactlyOnceWith(REFRESH.url, {
      method: "POST",
      credentials: "include",
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
    expect(result).toEqual({ status: "succeeded", token: valid_token, cookie: "" });
    expect(created_windows).toHaveLength(0);
  });

  it.each([
    [302, "", "redirect"],
    [307, "", "redirect"],
    [503, "private response", "http_status"],
    [200, "<html>sign in</html>", "invalid_token"],
    [200, "eyJhbGciOiJSUzI1NiJ9.e30.signature", "invalid_token"],
    [200, "", "invalid_token"],
  ])("续期拒绝 HTTP %s 的异常回包（%s）且不读取 Cookie", async (status, body, stage) => {
    partition_session.fetch.mockResolvedValue(token_response(body, status));
    const host = await open_host();
    await expect(host(REFRESH)).resolves.toEqual({
      status: "unavailable",
      diagnostic: { stage, http_status: status },
    });
    expect(partition_session.cookies.get).not.toHaveBeenCalled();
  });

  it("登录轮询不会把 HTML 回包当成已登录，之后收到有效令牌才关窗", async () => {
    partition_session.fetch
      .mockResolvedValueOnce(token_response("<html>test</html>"))
      .mockResolvedValueOnce(token_response(valid_token));
    const host = await open_host();
    const login = host(OPERATION);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(created_windows[0]?.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(login).resolves.toEqual({ status: "succeeded", token: valid_token, cookie: "" });
  });

  it("续期被拒绝时报告 unauthorized", async () => {
    partition_session.fetch.mockResolvedValue(token_response("", 401));
    const host = await open_host();

    const result = await host({
      kind: "remote_auth_refresh",
      url: "https://auth.novelia.cc/api/v1/auth/refresh?app=n",
      origin: "https://n.novelia.cc",
      proxy: OPERATION.proxy,
    });

    expect(result).toEqual({ status: "unauthorized" });
  });

  it("登录和续期在使用认证分区前应用各自的当前代理策略", async () => {
    partition_session.fetch.mockResolvedValue(token_response(valid_token));
    const host = await open_host();
    const login = host(OPERATION);
    await vi.advanceTimersByTimeAsync(3_000);
    await login;
    await host({ ...REFRESH, proxy: { mode: "direct", address: OPERATION.proxy.address } });

    expect(partition_session.setProxy.mock.calls).toEqual([
      [expect.objectContaining({ mode: "fixed_servers", proxyRules: OPERATION.proxy.address })],
      [{ mode: "direct" }],
    ]);
    expect(partition_session.closeAllConnections).toHaveBeenCalledOnce();
    expect(partition_session.closeAllConnections.mock.invocationCallOrder[0]).toBeLessThan(
      partition_session.fetch.mock.invocationCallOrder[1] ?? 0,
    );
  });

  it("网络失败不报告 unauthorized", async () => {
    partition_session.fetch.mockRejectedValue(new Error("net::ERR_CONNECTION_RESET"));
    const host = await open_host();
    await expect(host(REFRESH)).resolves.toEqual({
      status: "unavailable",
      diagnostic: { stage: "request", chromium_error: "ERR_CONNECTION_RESET" },
    });
  });

  it("Chromium 取消重定向且不返回响应时，不虚构 HTTP 状态", async () => {
    partition_session.fetch.mockRejectedValue(new Error("Redirect was cancelled"));
    const host = await open_host();
    await expect(host(REFRESH)).resolves.toEqual({
      status: "unavailable",
      diagnostic: { stage: "request" },
    });
  });

  it("读取正文异常只记录阶段和 HTTP 状态，不回传异常内容", async () => {
    partition_session.fetch.mockResolvedValue({
      ...token_response(valid_token),
      text: async () => {
        throw new Error("private response text");
      },
    });
    const host = await open_host();
    await expect(host(REFRESH)).resolves.toEqual({
      status: "unavailable",
      diagnostic: { stage: "body_read", http_status: 200 },
    });
  });

  it("续期请求挂起时按时结束并取消 Chromium 请求", async () => {
    partition_session.fetch.mockImplementation(() => new Promise(() => {}));
    const host = await open_host();
    const pending = host(REFRESH);
    await vi.advanceTimersByTimeAsync(5_000);

    const timeout = await Promise.race([pending, Promise.resolve("still_pending")]);
    expect(timeout).toEqual({ status: "timeout", diagnostic: { stage: "request" } });
    expect(partition_session.fetch.mock.lastCall?.[1].signal.aborted).toBe(true);
  });

  it("上一次登录轮询未完成时不会再发一次续期", async () => {
    partition_session.fetch.mockImplementation(() => new Promise(() => {}));
    const host = await open_host();
    const controller = new AbortController();
    const pending = host(OPERATION, controller.signal);
    try {
      await vi.advanceTimersByTimeAsync(6_000);
      expect(partition_session.fetch).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await pending;
    }
    expect(partition_session.fetch.mock.lastCall?.[1].signal.aborted).toBe(true);
  });
});
