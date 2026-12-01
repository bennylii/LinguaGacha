import { beforeEach, describe, expect, it, vi } from "vitest";

import { prepare_quality_statistics_task_input } from "../../shared/quality/quality-statistics-input";
import { create_empty_quality_rule_block } from "../project/project-data-reader";
import type {
  ProofreadingItemRecord,
  ProofreadingSyncHeader,
} from "../../shared/proofreading/proofreading-reader";
import { ComputeWorkerClient } from "./compute-worker-client";
import type { ComputeWorkerTask } from "./compute-worker-task";
import type { ComputeWorkerIncomingMessage } from "./compute-worker-entry";

const worker_threads_mock = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  class FakeWorker {
    static instances: FakeWorker[] = [];

    readonly posted_messages: unknown[] = [];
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

    async terminate(): Promise<number> {
      this.emit("exit", 0);
      return 0;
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

/**
 * 构造可真实执行的质量统计任务，队列测试只隔离 worker client 调度行为。
 */
function create_quality_task(pattern: string): ComputeWorkerTask {
  return {
    type: "quality_rule_statistics",
    input: {
      ...prepare_quality_statistics_task_input({
        rule_key: "glossary",
        entries: [{ entry_id: pattern, src: pattern }],
        items: [{ src: `${pattern} appeared`, dst: "" }],
      }),
      include_subset_parents: true,
    },
  };
}

describe("ComputeWorkerClient", () => {
  beforeEach(() => {
    worker_threads_mock.FakeWorker.instances.length = 0;
  });

  it("线程取消后保留活动槽位，收到旧任务收尾回包后才派发下一项", async () => {
    const client = new ComputeWorkerClient({
      execution: {
        kind: "worker_threads",
        computeWorkerEntryUrl: new URL("file:///compute-worker-entry.js"),
        projectStatusCountsWorkerEntryUrl: new URL("file:///status-counts.js"),
        gamePrepareWorkerEntryUrl: new URL("file:///game.js"),
        planningWorkerEntryUrl: new URL("file:///planning.js"),
        workUnitWorkerEntryUrl: new URL("file:///unit.js"),
      },
    });
    const worker = worker_threads_mock.FakeWorker.instances[0]!;
    const controller = new AbortController();
    const first = client.run(create_quality_task("HP"), controller.signal);
    const rejected = expect(first).rejects.toMatchObject({ code: "runtime.cancelled" });
    const next = client.run(create_quality_task("MP"), new AbortController().signal);
    const sent = worker.posted_messages[0] as ComputeWorkerIncomingMessage;
    controller.abort();
    expect(worker.posted_messages).toHaveLength(2);
    expect(worker.posted_messages[1]).toEqual({ id: sent.id, type: "cancel" });
    await rejected;
    expect(worker.posted_messages).toHaveLength(2);
    worker.emit("message", { id: sent.id, ok: true, data: {} });
    await vi.waitFor(() => expect(worker.posted_messages).toHaveLength(3));
    const next_request = worker.posted_messages[2] as ComputeWorkerIncomingMessage;
    expect(next_request.type).toBe("run");
    worker.emit("message", { id: next_request.id, ok: true, data: { done: true } });
    await expect(next).resolves.toEqual({ done: true });
    await client.dispose();
  });

  it("在 in_process 模式下按提交顺序执行后台 task", async () => {
    const client = new ComputeWorkerClient({ execution: { kind: "in_process" } });

    const first = client.run(create_quality_task("HP"), new AbortController().signal);
    const second = client.run(create_quality_task("MP"), new AbortController().signal);

    await expect(first).resolves.toMatchObject({
      entry_ids: ["HP"],
      hits_by_entry_id: { HP: 1 },
    });
    await expect(second).resolves.toMatchObject({
      entry_ids: ["MP"],
      hits_by_entry_id: { MP: 1 },
    });

    await client.dispose();
  });

  it("取消排队 task 时拒绝该任务且继续完成已有任务", async () => {
    const client = new ComputeWorkerClient({ execution: { kind: "in_process" } });
    const first = client.run(create_quality_task("HP"), new AbortController().signal);
    const controller = new AbortController();
    const queued = client.run(create_quality_task("MP"), controller.signal);
    const cancelled = expect(queued).rejects.toMatchObject({ code: "runtime.cancelled" });

    controller.abort();

    await expect(first).resolves.toMatchObject({
      hits_by_entry_id: { HP: 1 },
    });
    await cancelled;

    await client.dispose();
  });

  it("取消 active task 时拒绝该任务并继续执行后续任务", async () => {
    const client = new ComputeWorkerClient({ execution: { kind: "in_process" } });
    const controller = new AbortController();
    const active = client.run(create_quality_task("HP"), controller.signal);
    const next = client.run(create_quality_task("MP"), new AbortController().signal);

    controller.abort();

    await expect(active).rejects.toMatchObject({ code: "runtime.cancelled" });
    await expect(next).resolves.toMatchObject({
      hits_by_entry_id: { MP: 1 },
    });

    await client.dispose();
  });

  it("dispose 后拒绝排队和后续提交的 task", async () => {
    const client = new ComputeWorkerClient({ execution: { kind: "in_process" } });
    const running = client.run(create_quality_task("HP"), new AbortController().signal);
    const queued = client.run(create_quality_task("MP"), new AbortController().signal);
    const running_rejected = expect(running).rejects.toMatchObject({ code: "runtime.disposed" });
    const queued_rejected = expect(queued).rejects.toMatchObject({ code: "runtime.disposed" });

    await client.dispose();

    await running_rejected;
    await queued_rejected;
    await expect(
      client.run(create_quality_task("TP"), new AbortController().signal),
    ).rejects.toMatchObject({ code: "runtime.disposed" });
  });

  it("worker 即使以 code 0 意外退出也拒绝活动任务并重建线程", async () => {
    const client = new ComputeWorkerClient({
      execution: {
        kind: "worker_threads",
        gamePrepareWorkerEntryUrl: new URL("file:///game-prepare-worker-entry.js"),
        computeWorkerEntryUrl: new URL("file:///compute-worker-entry.js"),
        projectStatusCountsWorkerEntryUrl: new URL("file:///status-counts.js"),
        planningWorkerEntryUrl: new URL("file:///planning-worker-entry.js"),
        workUnitWorkerEntryUrl: new URL("file:///work-unit-worker-entry.js"),
      },
    });
    const first_worker = worker_threads_mock.FakeWorker.instances[0];
    if (first_worker === undefined) throw new Error("缺少初始 Compute worker。");
    const task = client.run(create_quality_task("HP"), new AbortController().signal);

    first_worker.emit("exit", 0);

    await expect(task).rejects.toThrow("Compute worker exited: 0");
    expect(worker_threads_mock.FakeWorker.instances).toHaveLength(2);
    await client.dispose();
  });

  it("首次读批等待期间取消时不派发批次", async () => {
    const { client, worker } = create_thread_client();
    const controller = new AbortController();
    const reading = Promise.withResolvers<void>();
    const release_read = Promise.withResolvers<void>();
    const accepted = vi.fn();
    const active = client.runProofreading({
      header: proofreading_header(),
      signal: controller.signal,
      accept: accepted,
      batches: (async function* () {
        reading.resolve();
        await release_read.promise;
        yield [proofreading_item(1)];
      })(),
    });
    const rejected = expect(active).rejects.toMatchObject({ code: "runtime.cancelled" });
    respond(worker, first_request(worker), {});
    await reading.promise;

    controller.abort();
    release_read.resolve();

    const end = await wait_for_request(worker, "proofreading_end");
    respond(worker, end, {});
    await rejected;
    expect(accepted).not.toHaveBeenCalled();
    expect(posted_request_types(worker)).toEqual(["proofreading_begin", "proofreading_end"]);
    await client.dispose();
  });

  it("下一批预读等待期间取消时不派发也不吸收", async () => {
    const { client, worker } = create_thread_client();
    const controller = new AbortController();
    const second_read = Promise.withResolvers<void>();
    const release_second_read = Promise.withResolvers<void>();
    const accepted = vi.fn();
    const active = client.runProofreading({
      header: proofreading_header(),
      signal: controller.signal,
      accept: accepted,
      batches: (async function* () {
        yield [proofreading_item(1)];
        second_read.resolve();
        await release_second_read.promise;
        yield [proofreading_item(2)];
      })(),
    });
    const rejected = expect(active).rejects.toMatchObject({ code: "runtime.cancelled" });
    respond(worker, first_request(worker), {});
    const batch = await wait_for_request(worker, "proofreading_batch");
    respond(worker, batch, {});
    await second_read.promise;

    controller.abort();
    release_second_read.resolve();

    const end = await wait_for_request(worker, "proofreading_end");
    respond(worker, end, {});
    await rejected;
    expect(accepted).not.toHaveBeenCalled();
    expect(posted_request_types(worker)).toEqual([
      "proofreading_begin",
      "proofreading_batch",
      "proofreading_end",
    ]);
    await client.dispose();
  });

  it("复用同一数组的批次游标不会串批进入派发或吸收", async () => {
    const { client, worker } = create_thread_client();
    const accepted: ProofreadingItemRecord[][] = [];
    const batch: ProofreadingItemRecord[] = [proofreading_item(1)];
    // 数据库游标常见做法：复用同一个数组对象，预读时改写元素。
    const batches = (function* () {
      yield batch;
      batch[0] = proofreading_item(2);
      yield batch;
    })();
    const active = client.runProofreading({
      header: proofreading_header(2),
      signal: new AbortController().signal,
      accept: (items) => {
        accepted.push(items);
      },
      batches,
    });

    const begin = await wait_for_request(worker, "proofreading_begin");
    respond(worker, begin, {});
    const first_batch = await wait_for_request(worker, "proofreading_batch");
    // 首批发给线程的条目不能随后被游标改写。
    expect(first_batch.task.type).toBe("proofreading_batch");
    if (first_batch.task.type !== "proofreading_batch") throw new Error("缺少首批请求。");
    expect(first_batch.task.input.items.map((item) => item.item_id)).toEqual([1]);

    // 首批回包后才会预读并派发第二批；吸收首批仍使用与派发相同的快照。
    respond(worker, first_batch, {});
    await vi.waitFor(() => expect(worker.posted_messages).toHaveLength(3));
    const second_batch = worker.posted_messages[2] as Extract<
      ComputeWorkerIncomingMessage,
      { type: "run" }
    >;
    expect(second_batch.task.type).toBe("proofreading_batch");
    if (second_batch.task.type !== "proofreading_batch") throw new Error("缺少第二批请求。");
    expect(second_batch.task.input.items.map((item) => item.item_id)).toEqual([2]);
    await vi.waitFor(() => expect(accepted).toHaveLength(1));
    expect(accepted[0]!.map((item) => item.item_id)).toEqual([1]);
    expect(accepted[0]!.map((item) => item.item_id)).toEqual([1]);
    respond(worker, second_batch, {});
    const end = await wait_for_request(worker, "proofreading_end");
    respond(worker, end, {});
    await active;
    expect(accepted.map((items) => items.map((item) => item.item_id))).toEqual([[1], [2]]);
    await client.dispose();
  });

  it("省略 done 的两批 iterator 仍完整派发，显式 done 为 true 不产生空批", async () => {
    const { client, worker } = create_thread_client();
    const accepted: number[] = [];
    const batches: Iterable<ProofreadingItemRecord[]> = {
      [Symbol.iterator](): Iterator<ProofreadingItemRecord[]> {
        let index = 0;
        return {
          next(): IteratorResult<ProofreadingItemRecord[]> {
            if (index >= 2) return { done: true, value: undefined };
            index += 1;
            return { value: [proofreading_item(index)] };
          },
        };
      },
    };
    const active = client.runProofreading({
      header: proofreading_header(2),
      signal: new AbortController().signal,
      accept: (items) => {
        accepted.push(...items.map((item) => item.item_id));
      },
      batches,
    });

    const begin = await wait_for_request(worker, "proofreading_begin");
    respond(worker, begin, {});
    const first_batch = await wait_for_request(worker, "proofreading_batch");
    respond(worker, first_batch, {});
    await vi.waitFor(() => expect(worker.posted_messages).toHaveLength(3));
    const second_batch = worker.posted_messages[2] as Extract<
      ComputeWorkerIncomingMessage,
      { type: "run" }
    >;
    expect(second_batch.task.type).toBe("proofreading_batch");
    if (second_batch.task.type !== "proofreading_batch") throw new Error("缺少第二批请求。");
    respond(worker, second_batch, {});
    const end = await wait_for_request(worker, "proofreading_end");
    respond(worker, end, {});
    await active;

    expect(accepted).toEqual([1, 2]);
    expect(posted_request_types(worker)).toEqual([
      "proofreading_begin",
      "proofreading_batch",
      "proofreading_batch",
      "proofreading_end",
    ]);
    await client.dispose();
  });
});

/** 建线线程执行假件，测试只观察客户端派发与收尾顺序。 */
function create_thread_client(): {
  client: ComputeWorkerClient;
  worker: InstanceType<typeof worker_threads_mock.FakeWorker>;
} {
  const client = new ComputeWorkerClient({
    execution: {
      kind: "worker_threads",
      computeWorkerEntryUrl: new URL("file:///compute-worker-entry.js"),
      projectStatusCountsWorkerEntryUrl: new URL("file:///status-counts.js"),
      gamePrepareWorkerEntryUrl: new URL("file:///game.js"),
      planningWorkerEntryUrl: new URL("file:///planning.js"),
      workUnitWorkerEntryUrl: new URL("file:///unit.js"),
    },
  });
  const worker = worker_threads_mock.FakeWorker.instances.at(-1);
  if (worker === undefined) throw new Error("缺少 Compute worker。");
  return { client, worker };
}

function proofreading_header(total_item_count = 2): ProofreadingSyncHeader {
  return {
    projectId: "fixture.lg",
    total_item_count,
    revisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
    quality: create_empty_quality_rule_block(),
    processingConfig: { source_language: "JA", target_language: "ZH" },
  };
}

function proofreading_item(item_id: number): ProofreadingItemRecord {
  return {
    item_id,
    src: "原文",
    dst: "译文",
    name_src: ["甲"],
    name_dst: ["乙"],
    file_type: "TXT",
    file_path: "book.txt",
    internal_file_path: null,
    row_number: item_id,
    status: "PROCESSED",
  };
}

function first_request(
  worker: InstanceType<typeof worker_threads_mock.FakeWorker>,
): Extract<ComputeWorkerIncomingMessage, { type: "run" }> {
  const request = worker.posted_messages[0];
  if (request === undefined) throw new Error("缺少首个 Compute worker 请求。");
  return request as Extract<ComputeWorkerIncomingMessage, { type: "run" }>;
}

function posted_request_types(
  worker: InstanceType<typeof worker_threads_mock.FakeWorker>,
): string[] {
  return worker.posted_messages.map((message) => {
    const request = message as ComputeWorkerIncomingMessage;
    return request.type === "run" ? request.task.type : request.type;
  });
}

async function wait_for_request(
  worker: InstanceType<typeof worker_threads_mock.FakeWorker>,
  type: string,
): Promise<Extract<ComputeWorkerIncomingMessage, { type: "run" }>> {
  let request: Extract<ComputeWorkerIncomingMessage, { type: "run" }> | undefined;
  await vi.waitFor(() => {
    const found = worker.posted_messages.find((message) => {
      const candidate = message as ComputeWorkerIncomingMessage;
      return candidate.type === "run" && candidate.task.type === type;
    });
    expect(found).toBeDefined();
    request = found as Extract<ComputeWorkerIncomingMessage, { type: "run" }>;
  });
  return request!;
}

function respond(
  worker: InstanceType<typeof worker_threads_mock.FakeWorker>,
  request: Extract<ComputeWorkerIncomingMessage, { type: "run" }>,
  data: unknown,
): void {
  worker.emit("message", { id: request.id, ok: true, data });
}
