import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, closeSync, openSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loopback_client, MODEL_ID, MODEL_KEY, start_local_model } from "./loopback.mjs";
import { read_samples } from "./sampler.mjs";

async function wait(label, probe, timeout = 60_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await probe();
    if (value) return value;
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

export async function* staged_entries(source, directory = "") {
  for (const entry of await readdir(path.join(source, directory), { withFileTypes: true })) {
    const relative = path.join(directory, entry.name);
    if (directory === "") {
      const copied_dir = ["resources", "locales"].includes(entry.name);
      if (copied_dir)
        assert(entry.isDirectory(), `Not an isolated resource directory: ${relative}`);
      else if (!/\.(exe|dll|pak|dat|bin|txt|json|html)$/iu.test(entry.name)) continue;
      else if (entry.isDirectory()) continue;
    }
    if (entry.isDirectory()) {
      yield { relative, directory: true };
      yield* staged_entries(source, relative);
    } else if (entry.isFile()) {
      yield { relative, directory: false };
    } else {
      throw new Error(`Deployment contains a non-regular file: ${relative}`);
    }
  }
}

export async function stage_app(source, parent) {
  const app = path.join(parent, "app");
  await mkdir(app);
  for await (const { relative, directory } of staged_entries(source)) {
    const target = path.join(app, relative);
    if (directory) await mkdir(target);
    else await copyFile(path.join(source, relative), target);
  }
  assert(existsSync(path.join(app, "app.exe")) && existsSync(path.join(app, "resources/app.asar")));
  return app;
}

function launch(command, args, { root, name, env, cwd }) {
  const out = openSync(path.join(root, `${name}.stdout.log`), "wx");
  let err;
  try {
    err = openSync(path.join(root, `${name}.stderr.log`), "wx");
    const child = spawn(command, args, {
      env,
      cwd,
      windowsHide: true,
      stdio: ["ignore", out, err],
    });
    let status;
    const finished = new Promise((resolve) => {
      child.once("error", (error) => {
        status = { error };
        resolve(status);
      });
      child.once("exit", (code, signal) => {
        status = { code, signal };
        resolve(status);
      });
    });
    return { child, finished, status: () => status };
  } finally {
    closeSync(out);
    if (err !== undefined) closeSync(err);
  }
}

async function reserve_port() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function cdp_page(port, check_running, allows) {
  const target = await wait("独立 CDP 页面", async () => {
    check_running();
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(700),
      redirect: "error",
    }).catch(() => null);
    if (!response?.ok) return null;
    return (await response.json()).find((entry) => entry.type === "page" && allows(entry.url));
  });
  const url = new URL(target.webSocketDebuggerUrl);
  assert(url.protocol === "ws:" && url.hostname === "127.0.0.1" && Number(url.port) === port);
  const ws = new WebSocket(url);
  try {
    await wait(
      "CDP 连接",
      () => {
        if (ws.readyState === WebSocket.CLOSED) throw new Error("CDP connection closed");
        return ws.readyState === WebSocket.OPEN;
      },
      5_000,
    );
    let id = 0;
    let renderer_queries = 0;
    const pending = new Map();
    ws.addEventListener("message", (event) => {
      const data = JSON.parse(String(event.data));
      if (
        data.method === "Network.requestWillBeSent" &&
        new URL(data.params.request.url).pathname === "/api/proofreading/query"
      )
        renderer_queries++;
      pending.get(data.id)?.(data);
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const key = ++id;
        const timer = setTimeout(() => {
          pending.delete(key);
          reject(new Error(`CDP ${method} timed out`));
        }, 4_000);
        pending.set(key, (data) => {
          clearTimeout(timer);
          pending.delete(key);
          if (data.error || data.result?.exceptionDetails)
            reject(new Error(`CDP ${method} failed`));
          else resolve(data.result);
        });
        ws.send(JSON.stringify({ id: key, method, params }));
      });
    await send("Network.enable");
    const evaluate = async (expression) =>
      (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
    return { evaluate, close: () => ws.close(), renderer_queries: () => renderer_queries };
  } catch (error) {
    ws.close();
    throw error;
  }
}

export async function start_app(root, deployment, { project, sample = true } = {}) {
  const app = path.join(root, "app");
  const exe = path.join(app, "app.exe");
  const temp = path.join(root, "temp");
  const chromium = path.join(root, "chromium");
  const user = path.join(app, "userdata");
  if (project) assert.equal(path.dirname(project), root, "仅启动本轮工程副本");
  await stage_app(deployment, root);
  await Promise.all([mkdir(temp), mkdir(chromium), mkdir(user)]);
  const model = await start_local_model();
  const proxy = `http://${model.address}`;
  const csv = path.join(root, "samples.csv");
  const stop = path.join(root, "sampler.stop");
  const binding = path.join(root, "sampler-binding.json");
  let sampler;
  let process_run;
  let page;
  let cleaned = false;
  const settle = async (run, limit) => {
    const controller = new AbortController();
    try {
      return await Promise.race([run.finished, delay(limit, null, { signal: controller.signal })]);
    } finally {
      controller.abort();
    }
  };
  const force_copied_tree = async () => {
    // Only the live process we spawned is the root; don't kill by name or hit user instances.
    if (!process_run || process_run.status()) return;
    const cleanup = launch("taskkill.exe", ["/PID", String(process_run.child.pid), "/T", "/F"], {
      root,
      name: "forced-cleanup",
      cwd: root,
    });
    await settle(cleanup, 5_000);
    assert(await settle(process_run, 5_000), "隔离应用无法收尾");
  };
  const dispose = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (process_run && !process_run.status() && page) {
        await page.evaluate("void window.desktopApp.quitApp()").catch(() => {}); // Renderer may close before CDP replies.
        await settle(process_run, 3_000);
      }
      await force_copied_tree();
    } finally {
      page?.close();
      try {
        if (sampler && !sampler.status()) {
          await writeFile(stop, "");
          if (!(await settle(sampler, 5_000))) {
            sampler.child.kill();
            await settle(sampler, 5_000);
          }
        }
      } finally {
        await model.close();
      }
    }
  };
  const config = {
    network_proxy_mode: "proxy",
    network_proxy_address: model.address,
    agent_approval_mode: "manual",
    agent_auto_continue_enabled: false,
    agent_auto_resume_enabled: false,
    novelia_bridge_enabled: false,
    models: [
      {
        id: MODEL_ID,
        name: MODEL_ID,
        api_format: "OpenAI",
        api_url: `${proxy}/v1`,
        api_key: MODEL_KEY,
        model_id: MODEL_ID,
      },
    ],
    model_selection: { translation: MODEL_ID, agent: MODEL_ID, agent_batch_translation: null },
  };
  try {
    await writeFile(path.join(user, "config.json"), JSON.stringify(config), { flag: "wx" });
    const port = await reserve_port();
    const env = { ...process.env };
    for (const key of Object.keys(env))
      if (
        /^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS|NODE_USE_ENV_PROXY|LG_PROXY|(?:HTTPS?|ALL|NO)_PROXY)$/iu.test(
          key,
        )
      )
        delete env[key];
    Object.assign(env, {
      TEMP: temp,
      TMP: temp,
      LG_PROXY: proxy,
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      ALL_PROXY: proxy,
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
    if (sample) {
      sampler = launch(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.join(import.meta.dirname, "sampler.ps1"),
          "-Binding",
          binding,
          "-Out",
          csv,
          "-Stop",
          stop,
        ],
        { root, name: "sampler", cwd: root },
      );
      await wait(
        "采样器启动",
        () => {
          assert(!sampler.status(), "采样器提前退出");
          return existsSync(`${csv}.ready`);
        },
        20_000,
      );
    }
    const args = [
      `--user-data-dir=${chromium}`,
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      "--disable-background-networking",
      `--proxy-server=${proxy}`,
    ];
    if (project) args.push("--project", project);
    const launched = Date.now();
    process_run = launch(exe, args, { root, name: "app", cwd: app, env });
    const pid = process_run.child.pid;
    assert(pid, "没有应用 PID");
    const record = { pid, exe, launched_ms: launched };
    await writeFile(binding + ".tmp", JSON.stringify(record));
    await rename(binding + ".tmp", binding);
    const instance_file = path.join(user, "instances", `${pid}.json`);
    const assert_running = () => {
      assert(!process_run.status(), "应用提前退出");
      if (sampler) assert(!sampler.status(), "采样器提前退出");
    };
    const instance = await wait("独立实例注册", async () => {
      assert_running();
      return existsSync(instance_file) && JSON.parse(await readFile(instance_file, "utf8"));
    });
    assert.equal(instance.pid, pid);
    const request = loopback_client(instance.api_base_url);
    page = await cdp_page(port, assert_running, (url) => {
      if (!url.startsWith("file:")) return false;
      return decodeURIComponent(new URL(url).pathname)
        .replaceAll("\\", "/")
        .toLowerCase()
        .includes(`${app.replaceAll("\\", "/").toLowerCase()}/resources/app.asar/`);
    });
    await wait("渲染器退出桥", () =>
      page.evaluate("typeof window.desktopApp?.quitApp === 'function'"),
    );
    if (project)
      await wait(
        "工程实际加载",
        async () => {
          assert_running();
          const payload = await request("/api/session/project/snapshot", {});
          if (!payload.project.loaded) return false;
          assert.equal(path.resolve(payload.project.path).toLowerCase(), project.toLowerCase());
          return true;
        },
        240_000,
      );
    return {
      app,
      request,
      workspace_parent: path.join(user, "workspace"),
      model_log: model.log,
      launched,
      opened: Date.now(),
      sample_file: csv,
      assert_running,
      renderer_queries: page.renderer_queries,
      async quit() {
        const start = performance.now();
        const signal = page.evaluate("void window.desktopApp.quitApp()").catch(() => null);
        const result = await settle(process_run, 10_000);
        await signal;
        assert.equal(result?.code, 0, "产品未在 10 s 内正常退出");
        assert(!existsSync(instance_file), "实例注册残留");
        const quit_ms = performance.now() - start;
        if (sample)
          await wait(
            "进程树回收",
            async () =>
              (await read_samples(csv)).tree.some(
                (tick) => tick.at_ms >= launched && !tick.complete && tick.identities.length === 0,
              ),
            3_000,
          );
        return quit_ms;
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
