import assert from "node:assert/strict";
import { createServer } from "node:http";
import { MARKER, SCRIPT } from "./workspace.mjs";

export const MODEL_ID = "q6-local-fixture";
export const MODEL_KEY = "q6-local-only";

export function loopback_client(base) {
  const url = new URL(base);
  assert(
    url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      url.port &&
      !url.username &&
      !url.password,
  );
  return async (route, body) => {
    assert(/^\/api\/[a-z0-9/_-]+$/u.test(route));
    const response = await fetch(new URL(route, url), {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(600_000),
      redirect: "error",
    });
    const payload = await response.json();
    if (!response.ok || payload.ok !== true) {
      const code = payload.error?.code;
      throw new Error(
        `${route}: HTTP ${response.status} (${typeof code === "string" && /^[a-z0-9._]+$/u.test(code) ? code : "unknown"})`,
      );
    }
    return payload.data;
  };
}

/** Only a fixed two-turn tool exchange; the proxy cannot forward any request. */
export async function start_local_model() {
  const state = { requests: 0, blocked: 0, finished: false, saw_marker: false, unexpected: 0 };
  const server = createServer(async (request, response) => {
    if (
      request.method !== "POST" ||
      request.url !== "/v1/chat/completions" ||
      request.headers.authorization !== `Bearer ${MODEL_KEY}`
    ) {
      state.blocked++;
      response.writeHead(403).end();
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        assert(size <= 4 * 1024 * 1024);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(body.model, MODEL_ID);
      assert.equal(body.stream, true);
      const index = state.requests++;
      assert(index === 0 || index === 1);
      const id = "call_q6_workspace";
      const result = body.messages.find(
        (message) => message.role === "tool" && message.tool_call_id === id,
      );
      if (index === 0) {
        assert(body.tools.some((tool) => tool.function?.name === "workspace_run"));
        assert(!result);
      } else {
        state.saw_marker = Boolean(result && JSON.stringify(result.content).includes(MARKER));
      }
      const payload = (delta, finish_reason = null) => ({
        id: `q6-${index}`,
        object: "chat.completion.chunk",
        created: 0,
        model: MODEL_ID,
        choices: [{ index: 0, delta, finish_reason }],
      });
      const choice =
        index === 0
          ? {
              tool_calls: [
                {
                  index: 0,
                  id,
                  type: "function",
                  function: {
                    name: "workspace_run",
                    arguments: JSON.stringify({ script: SCRIPT }),
                  },
                },
              ],
            }
          : { content: "Q6 fixture complete." };
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      for (const frame of [
        payload({ role: "assistant" }),
        payload(choice),
        payload({}, index === 0 ? "tool_calls" : "stop"),
      ]) {
        response.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
      state.finished = index === 1;
    } catch {
      state.unexpected++;
      response.destroy();
    }
  });
  server.on("connect", (_request, socket) => {
    state.blocked++;
    // 客户端收到 403 拒绝后可能立即发 TCP RST（ECONNRESET），忽略被拒隧道套接字的预期断开错误。
    socket.on("error", () => {});
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    address: `127.0.0.1:${server.address().port}`,
    log: () => ({ ...state }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
