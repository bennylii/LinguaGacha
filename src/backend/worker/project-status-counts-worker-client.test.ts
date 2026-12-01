import { beforeEach, describe, expect, it, vi } from "vitest";
import { setImmediate } from "node:timers/promises";

import { AppError } from "../../shared/error";
import { ProjectStatusCountsWorkerClient } from "./project-status-counts-worker-client";
import { ProjectStatusCountsCache } from "../project/project-status-counts-cache";

const worker_threads_mock = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  class FakeWorker {
    static instances: FakeWorker[] = [];

    readonly posted_messages: unknown[] = [];
    readonly terminate = vi.fn(async () => 0);
    private readonly listeners = new Map<string, Listener[]>();

    constructor(_url: URL) {
      FakeWorker.instances.push(this);
    }

    on(event: string, listener: Listener): this {
      const listeners = this.listeners.get(event) ?? [];
      listeners.push(listener);
      this.listeners.set(event, listeners);
      return this;
    }

    postMessage(message: unknown): void {
      this.posted_messages.push(message);
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }
  }

  return { FakeWorker };
});

vi.mock("node:worker_threads", () => ({
  default: { Worker: worker_threads_mock.FakeWorker },
  Worker: worker_threads_mock.FakeWorker,
}));

const EXECUTION = {
  kind: "worker_threads" as const,
  computeWorkerEntryUrl: new URL("file:///compute.js"),
  projectStatusCountsWorkerEntryUrl: new URL("file:///status-counts.js"),
  gamePrepareWorkerEntryUrl: new URL("file:///game.js"),
  planningWorkerEntryUrl: new URL("file:///planning.js"),
  workUnitWorkerEntryUrl: new URL("file:///unit.js"),
};

describe("ProjectStatusCountsWorkerClient", () => {
  beforeEach(() => {
    worker_threads_mock.FakeWorker.instances.length = 0;
  });

  it("回包保留稳定错误码，不把 database.busy 改写成执行失败", async () => {
    const client = new ProjectStatusCountsWorkerClient({ execution: EXECUTION });
    const worker = worker_threads_mock.FakeWorker.instances[0];
    if (worker === undefined) throw new Error("缺少统计 worker。");
    const read = client.read("E:/demo.lg");
    await vi.waitFor(() => expect(worker.posted_messages).toHaveLength(1));
    const request = worker.posted_messages[0] as { id: string };
    const busy = new AppError("database.busy", {
      diagnostic_context: { operation: "status_counts" },
    });

    // worker 入口以 `to_log_error()` 回传身份；客户端必须还原错误码和公开细节。
    worker.emit("message", {
      id: request.id,
      ok: false,
      error: {
        message: busy.message,
        context: { code: busy.code, public_details: busy.public_details },
      },
    });
    await expect(read).rejects.toMatchObject({
      code: "database.busy",
      public_details: busy.public_details,
    });
    await client.dispose();
  });

  it("线程故障后等待 terminate 结算才重建，且不再派发旧线程", async () => {
    const client = new ProjectStatusCountsWorkerClient({ execution: EXECUTION });
    const first = worker_threads_mock.FakeWorker.instances[0];
    if (first === undefined) throw new Error("缺少统计 worker。");
    const first_read = client.read("E:/demo.lg");
    const first_rejected = expect(first_read).rejects.toThrow("status counts worker exited");
    // 退出后才能结束故障读取并重建线程。
    first.emit("exit", 1);
    await first_rejected;
    expect(first.terminate).toHaveBeenCalledTimes(1);

    const second_read = client.read("E:/demo.lg");
    await vi.waitFor(() => expect(worker_threads_mock.FakeWorker.instances).toHaveLength(2));
    const second = worker_threads_mock.FakeWorker.instances[1]!;
    await vi.waitFor(() => expect(second.posted_messages).toHaveLength(1));
    const request = second.posted_messages[0] as { id: string };
    second.emit("message", {
      id: request.id,
      ok: true,
      snapshot: { revision: 1, counts: [] },
    });
    await expect(second_read).resolves.toMatchObject({ revision: 1 });
    expect(second.posted_messages).toHaveLength(1);
    await client.dispose();
  });

  it("卸载时等待线程终止，不再接受后续读取", async () => {
    const client = new ProjectStatusCountsWorkerClient({ execution: EXECUTION });
    const worker = worker_threads_mock.FakeWorker.instances[0]!;
    const read = client.read("E:/demo.lg");
    const rejected = expect(read).rejects.toMatchObject({ code: "runtime.disposed" });

    await client.dispose();
    await rejected;
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    await expect(client.read("E:/demo.lg")).rejects.toMatchObject({ code: "runtime.disposed" });
  });

  it("故障读取的释放屏障等待线程实际退出，撤回等待中的旧派发", async () => {
    const client = new ProjectStatusCountsWorkerClient({ execution: EXECUTION });
    const worker = worker_threads_mock.FakeWorker.instances[0]!;
    const exited = Promise.withResolvers<number>();
    worker.terminate.mockReturnValue(exited.promise);
    const cache = new ProjectStatusCountsCache(client);
    const read = cache.read("E:/demo.lg", 1, 1);
    const rejected = expect(read).rejects.toThrow("扫描线程异常");
    const failure = new Error("扫描线程异常");
    worker.emit("error", failure);
    const pending = new AbortController();
    const stale = expect(client.read("E:/demo.lg", pending.signal)).rejects.toMatchObject({
      code: "runtime.cancelled",
    });
    let released = false;
    const release = cache.release().then(() => {
      released = true;
    });
    pending.abort();
    try {
      await setImmediate();
      expect(released).toBe(false);
    } finally {
      exited.resolve(1);
      await Promise.all([rejected, stale, release]);
      await client.dispose();
    }
    expect(worker_threads_mock.FakeWorker.instances).toEqual([worker]);
    expect(worker.posted_messages).toHaveLength(1);
  });
});
