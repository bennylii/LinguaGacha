import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { JsonRecord } from "../../domain/json";
import { AppError } from "../../shared/error/app-error";
import type { AppSettingService } from "../app/app-setting-service";
import { call_with_credential_refresh } from "./credential-refresh";
import type { NoveliaAuthBridge, NoveliaAuthBridgeStatus } from "./novelia-auth-bridge";
import {
  NoveliaCredentialStore,
  type NoveliaCredentialStatus,
  type NoveliaRefreshCandidate,
} from "./novelia-credential-store";
import type { RemoteAuthHost, RemoteAuthHostResult } from "../../shared/remote-auth-host";
import { DEFAULT_NOVELIA_ORIGIN, RemoteAuthService } from "./remote-auth-service";

/** 凭据、桥接与登录窗口都是外部资源，这里只记录应用层调用的参数与顺序。 */

/** 构造一个仅用于解码测试的最小 JWT；iat 可控制续期冷却的判定。 */
function encode_token(payload: Record<string, unknown>): string {
  return ["header", Buffer.from(JSON.stringify(payload)).toString("base64url"), "signature"].join(
    ".",
  );
}

const FRESH_IAT = Math.floor(Date.now() / 1000);
const STALE_IAT = FRESH_IAT - 7_200;
const MIRROR_ORIGIN = "https://books.fishhawk.top";

function create_store(root: string): NoveliaCredentialStore {
  return new NoveliaCredentialStore({
    paths: { get_user_data_path: (...parts) => path.join(root, ...parts) },
  });
}

function create_service(
  options: {
    setting?: JsonRecord;
    auth_host?: RemoteAuthHost;
    login_sourced?: boolean;
    store?: NoveliaCredentialStore;
  } = {},
) {
  const saved: NoveliaCredentialStatus = {
    origin: DEFAULT_NOVELIA_ORIGIN,
    token_tail: "wxyz",
    updated_at: "2026-10-20T00:00:00.000Z",
    source: options.login_sourced === true ? "login" : "manual",
    expired: false,
  };
  const credential = {
    token: encode_token({ sub: "user", iat: STALE_IAT, exp: STALE_IAT + 7_200 }),
    cookie: "refresh-session=abc",
  };
  const credentials = {
    list: vi.fn(() => [saved]),
    read_credential: vi.fn(() => credential),
    read_refresh_candidate: vi.fn((origin: string): NoveliaRefreshCandidate | null =>
      options.login_sourced === true
        ? { ...saved, ...credential, origin, source: "login", revision: 0 }
        : null,
    ),
    apply_refresh: vi.fn(
      (
        expected: NoveliaRefreshCandidate,
        update: { raw_token: string; cookie: string } | "unauthorized",
      ): boolean => {
        if (update === "unauthorized") credentials.mark_expired(expected.origin, true);
        else credentials.save_token({ origin: expected.origin, source: "login", ...update });
        return true;
      },
    ),
    // 模拟真实存储：续期成功后凭据替换为刚签发的 token。
    save_token: vi.fn(
      (input: { raw_token: string; cookie?: string; origin?: string; source?: string }) => {
        credential.token =
          input.raw_token === "new"
            ? encode_token({ sub: "user", iat: FRESH_IAT, exp: FRESH_IAT + 7_200 })
            : credential.token;
        if (input.cookie !== undefined && input.cookie.trim() !== "")
          credential.cookie = input.cookie;
        return saved;
      },
    ),
    mark_expired: vi.fn(),
    clear: vi.fn(() => []),
  };
  const bridge_status: NoveliaAuthBridgeStatus = {
    running: true,
    port: 7331,
    address: "http://127.0.0.1:7331",
    error: null,
  };
  const bridge = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    get_status: vi.fn(() => bridge_status),
  };
  const settings = {
    read_setting: () => options.setting ?? {},
    read_network_proxy_policy: () => ({ mode: "proxy", address: "127.0.0.1:18182" }),
  } satisfies Pick<AppSettingService, "read_setting" | "read_network_proxy_policy">;
  const warning = vi.fn();
  return {
    credentials,
    bridge,
    warning,
    service: new RemoteAuthService({
      credentials: options.store ?? (credentials as unknown as NoveliaCredentialStore),
      bridge: bridge as unknown as NoveliaAuthBridge,
      settings,
      auth_host: options.auth_host,
      log: { warning },
    }),
  };
}

/** 同步入口的校验错误没有返回值，用异常对象断言稳定错误码。 */
function read_error(action: () => unknown): unknown {
  try {
    action();
    return null;
  } catch (error) {
    return error;
  }
}

describe("RemoteAuthService", () => {
  it("只把登录与续期的去敏失败阶段写入日志，失败不修改凭据", async () => {
    const { service, warning, credentials } = create_service({
      login_sourced: true,
      auth_host: async (operation) => ({
        status: "unavailable",
        diagnostic:
          operation.kind === "open_remote_login_window"
            ? { stage: "site_load", chromium_error: -101 }
            : { stage: "invalid_token", http_status: 200 },
      }),
    });
    const login = await service.login({ origin: `${DEFAULT_NOVELIA_ORIGIN}/?private=query` });
    expect(login.login.status).toBe("unavailable");
    await expect(service.try_refresh(DEFAULT_NOVELIA_ORIGIN, { force: true })).resolves.toBe(false);
    expect(warning.mock.calls.map(([, metadata]) => metadata)).toEqual([
      {
        source: "remote-auth",
        context: {
          operation: "login",
          origin: DEFAULT_NOVELIA_ORIGIN,
          proxy_mode: "proxy",
          status: "unavailable",
          stage: "site_load",
          chromium_error: -101,
        },
      },
      {
        source: "remote-auth",
        context: {
          operation: "refresh",
          origin: DEFAULT_NOVELIA_ORIGIN,
          proxy_mode: "proxy",
          status: "unavailable",
          stage: "invalid_token",
          http_status: 200,
        },
      },
    ]);
    expect(credentials.save_token).not.toHaveBeenCalled();
    expect(credentials.apply_refresh).not.toHaveBeenCalled();
    expect(service.snapshot().origins[0]?.expired).toBe(false);
  });

  it("默认启用桥接，启动与设置变更都直接作用到监听器", async () => {
    const { service, bridge } = create_service();

    await service.start();
    expect(bridge.start).toHaveBeenCalledOnce();

    await service.apply_setting();
    expect(bridge.start).toHaveBeenCalledTimes(2);
    expect(bridge.stop).not.toHaveBeenCalled();

    await service.dispose();
    expect(bridge.stop).toHaveBeenCalledOnce();
  });

  it("关闭设置后不监听并释放已占用端口", async () => {
    const { service, bridge } = create_service({ setting: { novelia_bridge_enabled: false } });

    await service.start();
    expect(bridge.start).not.toHaveBeenCalled();

    await service.apply_setting();
    expect(bridge.stop).toHaveBeenCalledOnce();
  });

  it("快照只暴露凭据状态、桥接状态与登录状态", () => {
    const { service, credentials } = create_service();

    expect(service.snapshot()).toEqual({
      default_origin: DEFAULT_NOVELIA_ORIGIN,
      origins: credentials.list(),
      bridge: {
        enabled: true,
        status: {
          running: true,
          port: 7331,
          address: "http://127.0.0.1:7331",
          error: null,
        },
      },
      login: { status: "idle", origin: null, started_at: null },
    });
  });

  it("手动导入默认写入官方站点并标记来源", () => {
    const { service, credentials } = create_service();

    service.import({ token: "  Bearer abc.def.ghi  " });

    expect(credentials.save_token).toHaveBeenCalledWith({
      origin: DEFAULT_NOVELIA_ORIGIN,
      raw_token: "  Bearer abc.def.ghi  ",
      source: "manual",
    });
  });

  it("导入可指定站点与桥接来源", () => {
    const { service, credentials } = create_service();

    service.import({ origin: " https://books.fishhawk.top ", token: "abc", source: "bridge" });

    expect(credentials.save_token).toHaveBeenCalledWith({
      origin: "https://books.fishhawk.top",
      raw_token: "abc",
      source: "bridge",
    });
  });

  it("缺少 token 时拒绝导入且不写凭据", () => {
    const { service, credentials } = create_service();

    expect(read_error(() => service.import({}))).toMatchObject({
      code: "request.validation_failed",
    });
    expect(read_error(() => service.import({ token: "   " }))).toMatchObject({
      code: "request.validation_failed",
    });
    expect(credentials.save_token).not.toHaveBeenCalled();
  });

  it.each<JsonRecord>([
    {},
    { origin: DEFAULT_NOVELIA_ORIGIN },
    { scope: "unknown" },
    { scope: "origin" },
    { scope: "origin", origin: "  " },
    { scope: "origin", origin: null },
    { scope: "origin", origin: "https://other.invalid" },
    { scope: "origin", origin: `${DEFAULT_NOVELIA_ORIGIN}/novel/kakuyomu/example` },
    { scope: "all", origin: DEFAULT_NOVELIA_ORIGIN },
    { scope: "all", origin: "" },
  ])("没有无歧义的清除范围时保留所有凭据：%j", async (body) => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-novelia-clear-"));
    const store = create_store(root.path);
    store.save_token({
      origin: DEFAULT_NOVELIA_ORIGIN,
      raw_token: "default-test",
      source: "login",
    });
    store.save_token({ origin: MIRROR_ORIGIN, raw_token: "mirror-test", source: "manual" });
    const { service } = create_service({ store });
    const before = service.snapshot();

    await expect(service.clear(body)).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    expect(service.snapshot()).toEqual(before);
  });

  it("显式单站清除只删除规范化后的目标，清除全部需要独立范围", async () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-novelia-clear-"));
    const store = create_store(root.path);
    store.save_token({
      origin: DEFAULT_NOVELIA_ORIGIN,
      raw_token: "default-test",
      source: "login",
    });
    store.save_token({ origin: MIRROR_ORIGIN, raw_token: "mirror-test", source: "manual" });
    const { service } = create_service({ store });

    expect(
      (await service.clear({ scope: "origin", origin: "  https://BOOKS.FISHHAWK.TOP:443/ " }))
        .origins,
    ).toMatchObject([{ origin: DEFAULT_NOVELIA_ORIGIN, source: "login" }]);
    expect(store.read_token(MIRROR_ORIGIN)).toBeNull();
    expect((await service.clear({ scope: "all" })).origins).toEqual([]);
    expect(store.read_token(DEFAULT_NOVELIA_ORIGIN)).toBeNull();
  });
});

describe("RemoteAuthService login", () => {
  it.each([{ scope: "origin", origin: "https://N.NOVELIA.CC:443/" }, { scope: "all" }])(
    "清除 %j 使尚未保存任何凭据的登录回包失效",
    async (body) => {
      using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-novelia-clear-"));
      const store = create_store(root.path);
      const reply = Promise.withResolvers<RemoteAuthHostResult>();
      const auth_host = vi.fn<RemoteAuthHost>(() => reply.promise);
      const { service } = create_service({ store, auth_host });
      const changed: string[] = [];
      service.subscribe((snapshot) => changed.push(snapshot.login.status));
      const login = service.login({});
      const clearing = service.clear(body);
      const cancelled = auth_host.mock.calls[0]?.[1]?.aborted;
      reply.resolve({ status: "succeeded", token: "late-login-test", cookie: "" });

      expect((await login).login.status).toBe("cancelled");
      expect((await clearing).origins).toEqual([]);
      expect(cancelled).toBe(true);
      expect(store.read_token(DEFAULT_NOVELIA_ORIGIN)).toBeNull();
      expect(changed).not.toContain("succeeded");
    },
  );

  it("只清除其他站点不取消正在进行的登录", async () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-novelia-clear-"));
    const store = create_store(root.path);
    store.save_token({ origin: MIRROR_ORIGIN, raw_token: "mirror-test", source: "manual" });
    const reply = Promise.withResolvers<RemoteAuthHostResult>();
    const auth_host = vi.fn<RemoteAuthHost>(() => reply.promise);
    const { service } = create_service({ store, auth_host });
    const login = service.login({});
    const clearing = service.clear({ scope: "origin", origin: MIRROR_ORIGIN });
    reply.resolve({ status: "succeeded", token: "login-test", cookie: "" });

    expect((await clearing).login.status).toBe("running");
    expect((await login).login.status).toBe("succeeded");
    expect(auth_host.mock.calls[0]?.[1]?.aborted).toBe(false);
    expect(store.read_token(DEFAULT_NOVELIA_ORIGIN)).toBe("login-test");
    expect(store.read_token(MIRROR_ORIGIN)).toBeNull();
  });

  it("登录成功后以 login 来源落盘凭据并记录冷却", async () => {
    const auth_host = vi.fn(async (): Promise<RemoteAuthHostResult> => ({
      status: "succeeded",
      token: "t.a.b",
      cookie: "s=1",
    }));
    const { service, credentials } = create_service({ auth_host });

    await service.login({});

    expect(auth_host).toHaveBeenCalledWith(
      {
        kind: "open_remote_login_window",
        url: "https://n.novelia.cc/?app=n&theme=light",
        refresh_url: "https://auth.novelia.cc/api/v1/auth/refresh?app=n",
        origin: DEFAULT_NOVELIA_ORIGIN,
        proxy: { mode: "proxy", address: "127.0.0.1:18182" },
      },
      expect.any(AbortSignal),
    );
    expect(credentials.save_token).toHaveBeenCalledWith({
      origin: DEFAULT_NOVELIA_ORIGIN,
      raw_token: "t.a.b",
      cookie: "s=1",
      source: "login",
    });
    expect(service.snapshot().login).toMatchObject({
      status: "succeeded",
      origin: DEFAULT_NOVELIA_ORIGIN,
    });
  });

  it("环境没有窗口能力时登录被拒绝", async () => {
    const { service } = create_service();

    await expect(service.login({})).rejects.toMatchObject({
      code: "remote.window_unsupported",
    });
  });

  it.each(["https://evil.example", "javascript:alert(1)", "not-a-url", 123, null])(
    "登录拒绝白名单外或非法 origin（%s）且不拉起宿主窗口",
    async (origin) => {
      const auth_host = vi.fn(async (): Promise<RemoteAuthHostResult> => ({
        status: "succeeded",
        token: "t.a.b",
        cookie: "",
      }));
      const { service } = create_service({ auth_host });

      await expect(service.login({ origin })).rejects.toMatchObject({
        code: "request.validation_failed",
        public_details: { field: "origin" },
      });
      expect(auth_host).not.toHaveBeenCalled();
      expect(service.snapshot().login).toEqual({ status: "idle", origin: null, started_at: null });
    },
  );

  it("取消登录以 cancelled 终态结算且不落盘凭据", async () => {
    const auth_host = vi.fn(
      async (_operation: unknown, signal?: AbortSignal): Promise<RemoteAuthHostResult> =>
        await new Promise<RemoteAuthHostResult>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const { service, credentials } = create_service({ auth_host });

    const pending = service.login({});
    await vi.waitFor(() => {
      expect(service.snapshot().login.status).toBe("running");
    });
    const cancelled = await service.cancel_login();
    expect(cancelled.login).toMatchObject({ status: "cancelled", origin: DEFAULT_NOVELIA_ORIGIN });
    const snapshot = await pending;
    expect(snapshot.login.status).toBe("cancelled");
    expect(credentials.save_token).not.toHaveBeenCalled();
    expect(auth_host).toHaveBeenCalledOnce();
  });

  it("宿主返回超时与不可用时按各自终态保留在快照里", async () => {
    for (const status of ["timeout", "unavailable", "unauthorized"] as const) {
      const auth_host = vi.fn(async (): Promise<RemoteAuthHostResult> => ({ status }));
      const { service, credentials } = create_service({ auth_host });

      const snapshot = await service.login({});
      expect(snapshot.login).toMatchObject({
        status: status === "unauthorized" ? "unavailable" : status,
        origin: DEFAULT_NOVELIA_ORIGIN,
      });
      expect(credentials.save_token).not.toHaveBeenCalled();
    }
  });

  it("登录过程向订阅者发布 running 与终态快照", async () => {
    const auth_host = vi.fn(async (): Promise<RemoteAuthHostResult> => ({
      status: "succeeded",
      token: "t.a.b",
      cookie: "",
    }));
    const { service } = create_service({ auth_host });
    const statuses: string[] = [];
    service.subscribe((snapshot) => statuses.push(snapshot.login.status));

    await service.login({});

    expect(statuses).toEqual(["running", "succeeded"]);
  });

  it("桥接写入凭据后主动发布认证快照", () => {
    const { service } = create_service();
    const listener = vi.fn();
    service.subscribe(listener);

    service.notify_credentials_changed();

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(service.snapshot());
  });
});

describe("RemoteAuthService try_refresh", () => {
  it("只有 login 来源的凭据会续期", async () => {
    const auth_host = vi.fn(async (): Promise<RemoteAuthHostResult> => ({
      status: "succeeded",
      token: "new",
      cookie: "",
    }));
    const { service, credentials } = create_service({ auth_host, login_sourced: false });

    expect(await service.try_refresh(DEFAULT_NOVELIA_ORIGIN, { force: true })).toBe(false);
    expect(auth_host).not.toHaveBeenCalled();
    expect(credentials.save_token).not.toHaveBeenCalled();
  });

  it("签发超过 1 小时的凭据按需续期，未到期时跳过", async () => {
    const auth_host = vi.fn(async (): Promise<RemoteAuthHostResult> => ({
      status: "succeeded",
      token: "new",
      cookie: "",
    }));
    const { service, credentials } = create_service({ auth_host, login_sourced: true });

    // STALE_IAT 距今约 2 小时，冷却已过，应发起续期。
    expect(await service.try_refresh(DEFAULT_NOVELIA_ORIGIN)).toBe(true);
    expect(credentials.save_token).toHaveBeenCalledWith({
      origin: DEFAULT_NOVELIA_ORIGIN,
      raw_token: "new",
      cookie: "refresh-session=abc",
      source: "login",
    });

    // 刚刚成功续期过（iat 被替换为当前时间），冷却期内不再发起。
    expect(await service.try_refresh(DEFAULT_NOVELIA_ORIGIN)).toBe(false);
    expect(auth_host).toHaveBeenCalledOnce();
  });

  it("续期会话失效时只打过期标记", async () => {
    const auth_host = vi.fn(async (): Promise<RemoteAuthHostResult> => ({
      status: "unauthorized",
    }));
    const { service, credentials } = create_service({ auth_host, login_sourced: true });

    expect(await service.try_refresh(DEFAULT_NOVELIA_ORIGIN, { force: true })).toBe(false);
    expect(credentials.mark_expired).toHaveBeenCalledWith(DEFAULT_NOVELIA_ORIGIN, true);
  });

  it("同一站点的并发续期只调用宿主一次", async () => {
    const reply = Promise.withResolvers<RemoteAuthHostResult>();
    const auth_host = vi.fn(() => reply.promise);
    const { service } = create_service({ auth_host, login_sourced: true });
    const first = service.try_refresh(DEFAULT_NOVELIA_ORIGIN);
    const second = service.try_refresh("https://N.NOVELIA.CC:443/", { force: true });
    reply.resolve({ status: "succeeded", token: "new", cookie: "" });

    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(auth_host).toHaveBeenCalledOnce();
  });

  it("同站点的登录轮询不会与后台续期并行", async () => {
    const refresh_reply = Promise.withResolvers<RemoteAuthHostResult>();
    const login_reply = Promise.withResolvers<RemoteAuthHostResult>();
    const auth_host = vi.fn<RemoteAuthHost>((operation) =>
      operation.kind === "remote_auth_refresh" ? refresh_reply.promise : login_reply.promise,
    );
    const { service } = create_service({ auth_host, login_sourced: true });
    const refresh = service.try_refresh(DEFAULT_NOVELIA_ORIGIN);
    const login = service.login({});
    await expect(service.try_refresh(DEFAULT_NOVELIA_ORIGIN, { force: true })).resolves.toBe(false);
    expect(auth_host).toHaveBeenCalledOnce();
    expect(auth_host.mock.calls[0]?.[0].kind).toBe("remote_auth_refresh");

    refresh_reply.resolve({ status: "timeout" });
    await refresh;
    login_reply.resolve({ status: "cancelled" });
    await login;
    expect(auth_host.mock.calls.map(([operation]) => operation.kind)).toEqual([
      "remote_auth_refresh",
      "open_remote_login_window",
    ]);
  });

  it.each([
    "clear_origin",
    "clear_all",
    "bridge_success",
    "bridge_unauthorized",
    "manual_success",
    "timeout",
  ] as const)("续期交错 %s 不覆写凭据或重试原请求", async (action) => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-novelia-refresh-"));
    const store = create_store(root.path);
    const origin = DEFAULT_NOVELIA_ORIGIN;
    const token = encode_token({ sub: "test", iat: STALE_IAT, exp: FRESH_IAT });
    store.save_token({ origin, raw_token: token, source: "login" });
    const reply = Promise.withResolvers<RemoteAuthHostResult>();
    const started = Promise.withResolvers<void>();
    const { service } = create_service({
      store,
      auth_host: () => {
        started.resolve();
        return reply.promise;
      },
    });
    const rejection = new AppError("remote.auth_rejected", {
      public_details: { status: 401, reason: "invalid_token" },
    });
    const operation = vi.fn().mockRejectedValueOnce(rejection).mockResolvedValueOnce("replayed");
    const pending = call_with_credential_refresh(
      (site) => service.try_refresh(site, { force: true }),
      origin,
      operation,
    );
    const failed_as_expected = expect(pending).rejects.toBe(rejection);
    let expected: string | null = token;
    await started.promise;
    switch (action) {
      case "clear_origin":
      case "clear_all":
        await service.clear(
          action === "clear_origin" ? { scope: "origin", origin } : { scope: "all" },
        );
        expected = null;
        break;
      case "bridge_success":
      case "bridge_unauthorized":
        expected = "bridge-test-token";
        store.save_token({ origin, raw_token: expected, source: "bridge" });
        break;
      case "manual_success":
        expected = "manual-test-token";
        service.import({ origin, token: expected });
        break;
      case "timeout":
        break;
    }
    if (action === "timeout") reply.resolve({ status: "timeout" });
    else if (action === "bridge_unauthorized") reply.resolve({ status: "unauthorized" });
    else reply.resolve({ status: "succeeded", token: "late-test-token", cookie: "" });

    await failed_as_expected;
    expect(operation).toHaveBeenCalledOnce();
    expect(store.read_token(origin)).toBe(expected);
    expect(service.snapshot().origins).not.toContainEqual(
      expect.objectContaining({ expired: true }),
    );
  });
});

describe("RemoteAuthService 定时续期", () => {
  it("每 15 分钟检查，签发未满 1 小时不续期，到期后只续期登录来源", async () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-novelia-timer-"));
    vi.useFakeTimers();
    try {
      const started_at = new Date("2026-11-30T12:00:00.000Z");
      vi.setSystemTime(started_at);
      const now_seconds = Math.floor(started_at.getTime() / 1_000);
      const issued_at = now_seconds - 30 * 60;
      const stale_token = encode_token({ sub: "user", iat: issued_at, exp: now_seconds + 7_200 });
      const fresh_token = encode_token({
        sub: "user",
        iat: now_seconds + 30 * 60,
        exp: now_seconds + 90 * 60,
      });
      const store = create_store(root.path);
      store.save_token({ origin: DEFAULT_NOVELIA_ORIGIN, raw_token: stale_token, source: "login" });
      store.save_token({ origin: MIRROR_ORIGIN, raw_token: stale_token, source: "bridge" });
      const auth_host = vi.fn<RemoteAuthHost>(async () => ({
        status: "succeeded",
        token: fresh_token,
        cookie: "",
      }));
      const { service } = create_service({ store, auth_host });

      await service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(auth_host).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(auth_host).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(auth_host).toHaveBeenCalledOnce();
      expect(auth_host.mock.calls[0]?.[0].origin).toBe(DEFAULT_NOVELIA_ORIGIN);
      expect(store.read_token(DEFAULT_NOVELIA_ORIGIN)).toBe(fresh_token);
      expect(store.read_token(MIRROR_ORIGIN)).toBe(stale_token);

      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(auth_host).toHaveBeenCalledOnce();
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
