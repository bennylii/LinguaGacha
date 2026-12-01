import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

import { ProxyHttpClient } from "./proxy-http-client";

const require = createRequire(import.meta.url);
const tls = require("node:tls") as typeof import("node:tls");

/**
 * 真实 Undici 会在 CONNECT 到 HTTPS 代理时经 `node:tls` 建立外层 TLS。
 * 拦截 `tls.connect()` 记录实际 ALPN 选项后立即失败，不连接远端。
 */
describe("ProxyHttpClient HTTPS 代理 TLS", () => {
  it("外层连接只协商 HTTP/1.1", async () => {
    const alpn_options: unknown[] = [];
    const connect = vi.spyOn(tls, "connect").mockImplementation(((options: unknown) => {
      alpn_options.push((options as { ALPNProtocols?: unknown }).ALPNProtocols);
      throw Object.assign(new Error("stop after observing TLS options"), {
        code: "TEST_TLS_CONNECT_STOP",
      });
    }) as typeof tls.connect);
    const client = new ProxyHttpClient({
      resolveProxy: vi.fn(async () => "HTTPS 127.0.0.1:7890"),
    });
    try {
      await expect(client.fetch("https://api.example/v1/chat")).rejects.toBeDefined();
    } finally {
      await client.dispose();
      connect.mockRestore();
    }

    expect(alpn_options.length).toBeGreaterThan(0);
    expect(
      alpn_options.every((protocols) => JSON.stringify(protocols) === JSON.stringify(["http/1.1"])),
    ).toBe(true);
  });
});
