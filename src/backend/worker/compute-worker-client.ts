import crypto from "node:crypto";
import { Worker } from "node:worker_threads";
import { setImmediate } from "node:timers/promises";

import { AppError, normalize_log_error } from "../../shared/error";
import type { BackendWorkerExecution } from "./worker-execution";
import {
  ComputeWorkerTaskRunner,
  type ComputeWorkerTask,
  type ComputeWorkerTaskResult,
} from "./compute-worker-task";
import type {
  ComputeWorkerIncomingMessage,
  ComputeWorkerOutgoingMessage,
} from "./compute-worker-entry";
import type {
  ProofreadingSyncHeader,
  ProofreadingEvaluatedSlice,
  ProofreadingItemRecord,
} from "../../shared/proofreading/proofreading-reader";

type PendingTask = {
  signal: AbortSignal;
  operation: (pending: PendingTask) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  abort_listener: () => void;
  wait_for_cleanup: boolean; // 校对缓存把返回 Promise 用作构建资源屏障；普通任务保留及时取消反馈。
  failure?: unknown;
};

export type ProofreadingWorkerJob = {
  header: ProofreadingSyncHeader;
  batches: Iterable<ProofreadingItemRecord[]> | AsyncIterable<ProofreadingItemRecord[]>; // 窗口批次按需从数据库读取。
  accept: (
    items: ProofreadingItemRecord[],
    result: ProofreadingEvaluatedSlice,
  ) => void | Promise<void>;
  signal: AbortSignal;
};

/** 单飞 FIFO 门面；完整校对作业占用一个队列槽，批次背压与取消收尾不让其他作业穿插。 */
export class ComputeWorkerClient {
  private readonly execution: BackendWorkerExecution;
  private readonly runner = new ComputeWorkerTaskRunner();
  private readonly queue: PendingTask[] = [];
  private worker: Worker | null = null;
  private active_task: PendingTask | null = null;
  private active_settlement: Promise<void> | null = null;
  private response: {
    id: string;
    cancellable: boolean;
    resolve: (data: unknown) => void;
    reject: (error: unknown) => void;
  } | null = null;
  private disposed = false;
  private restarting = false;
  private worker_settled: Promise<void> | null = null;

  public constructor(options: { execution: BackendWorkerExecution }) {
    this.execution = options.execution;
    if (this.execution.kind === "worker_threads") this.worker = this.create_worker();
  }

  public run<TTask extends ComputeWorkerTask>(
    task: TTask,
    signal: AbortSignal,
  ): Promise<ComputeWorkerTaskResult<TTask>> {
    return this.enqueue(signal, async (pending) => {
      try {
        const result = await this.send_task(task, this.worker);
        this.assert_current(pending);
        return result;
      } catch (error) {
        if (signal.aborted) throw this.create_cancelled_error();
        throw error;
      }
    }) as Promise<ComputeWorkerTaskResult<TTask>>;
  }

  /** 每次只拉取一批；接收方吸收完成后才读取下一批，规则上下文在整次作业内复用。 */
  public runProofreading(options: ProofreadingWorkerJob): Promise<void> {
    return this.enqueue(
      options.signal,
      async (pending) => {
        const worker = this.worker;
        const job_id = crypto.randomUUID();
        let completed = false;
        let outcome: { ok: true } | { ok: false; error: unknown } = { ok: true };
        try {
          await this.send_task(
            { type: "proofreading_begin", input: { job_id, header: options.header } },
            worker,
          );
          this.assert_current(pending);
          let sequence = 0;
          for await (const items of options.batches) {
            this.assert_current(pending);
            const result = await this.send_task(
              { type: "proofreading_batch", input: { job_id, sequence, items } },
              worker,
            );
            this.assert_current(pending);
            await options.accept(items, result);
            this.assert_current(pending);
            sequence += 1;
          }
          completed = true;
        } catch (error) {
          outcome = {
            ok: false,
            error: options.signal.aborted ? this.create_cancelled_error() : error,
          };
        }
        // 取消 begin 的回包不代表 worker 未建态；取消也必须发送 end 并等待确认。
        // 线程已退出时上下文随之释放，不能把旧作业的 end 发给重建后的线程。
        if (!this.disposed && this.worker === worker) {
          try {
            await this.send_task(
              { type: "proofreading_end", input: { job_id, completed } },
              worker,
            );
          } catch (error) {
            outcome = {
              ok: false,
              error: outcome.ok
                ? error
                : new AggregateError([outcome.error, error], "Compute job cleanup failed."),
            };
          }
        }
        if (!outcome.ok) throw outcome.error;
        this.assert_current(pending);
      },
      true,
    ) as Promise<void>;
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    const error = this.create_disposed_error();
    for (const pending of this.queue.splice(0)) this.reject_task(pending, error);
    if (this.active_task !== null) {
      this.active_task.failure = error;
      this.active_task.reject(error);
    }
    this.response?.reject(error);
    this.response = null;
    await this.worker?.terminate();
    this.worker = null;
    await this.worker_settled;
    await this.active_settlement;
    this.runner.dispose();
  }

  private enqueue(
    signal: AbortSignal,
    operation: PendingTask["operation"],
    wait_for_cleanup = false,
  ): Promise<unknown> {
    if (this.disposed) return Promise.reject(this.create_disposed_error());
    if (signal.aborted) return Promise.reject(this.create_cancelled_error());
    return new Promise((resolve, reject) => {
      const pending: PendingTask = {
        signal,
        operation,
        resolve,
        reject,
        abort_listener: () => this.cancel_task(pending),
        wait_for_cleanup,
      };
      signal.addEventListener("abort", pending.abort_listener, { once: true });
      this.queue.push(pending);
      this.drain_queue();
    });
  }

  private drain_queue(): void {
    if (this.active_task !== null || this.disposed || this.restarting) return;
    const pending = this.queue.shift();
    if (pending === undefined) return;
    this.active_task = pending;
    this.active_settlement = (async () => {
      try {
        this.assert_current(pending);
        const result = await pending.operation(pending);
        this.assert_current(pending);
        pending.resolve(result);
      } catch (error) {
        // 线程故障的原始上下文随 terminate 完成才释放；调用方也不能提前启动下一次构建。
        await this.worker_settled;
        pending.reject(pending.failure ?? error);
      } finally {
        pending.signal.removeEventListener("abort", pending.abort_listener);
        this.active_task = null;
        this.active_settlement = null;
        this.drain_queue();
      }
    })();
  }

  private assert_current(pending: PendingTask): void {
    if (pending.failure !== undefined) throw pending.failure;
    if (this.disposed) throw this.create_disposed_error();
    if (pending.signal.aborted) throw this.create_cancelled_error();
  }

  private async send_task<TTask extends ComputeWorkerTask>(
    task: TTask,
    worker: Worker | null,
  ): Promise<ComputeWorkerTaskResult<TTask>> {
    if (this.disposed) throw this.create_disposed_error();
    if (this.execution.kind === "in_process") {
      const result = await this.runner.run(task);
      await setImmediate(); // 与线程路径相同，在批次边界接收失效和取消。
      return result;
    }
    if (worker === null || worker !== this.worker) throw new AppError("worker.execution_failed");
    const id = crypto.randomUUID();
    const result = new Promise<unknown>((resolve, reject) => {
      this.response = { id, cancellable: task.type !== "proofreading_end", resolve, reject };
    });
    try {
      worker.postMessage({ id, type: "run", task } satisfies ComputeWorkerIncomingMessage);
      return (await result) as ComputeWorkerTaskResult<TTask>;
    } finally {
      if (this.response?.id === id) this.response = null;
    }
  }

  /** 普通调用可先收到取消，但不释放队列槽；回包与 end 确认完成后才能启动下一项。 */
  private cancel_task(pending: PendingTask): void {
    const index = this.queue.indexOf(pending);
    if (index >= 0) {
      this.queue.splice(index, 1);
      this.reject_task(pending, this.create_cancelled_error());
    } else if (this.active_task === pending) {
      if (!pending.wait_for_cleanup) pending.reject(this.create_cancelled_error());
      if (this.response?.cancellable)
        this.worker?.postMessage({
          id: this.response.id,
          type: "cancel",
        } satisfies ComputeWorkerIncomingMessage);
    }
  }

  private create_worker(): Worker {
    if (this.execution.kind !== "worker_threads")
      throw new Error("Compute worker requires worker_threads mode.");
    const worker = new Worker(this.execution.computeWorkerEntryUrl);
    worker.on("message", (message: ComputeWorkerOutgoingMessage) => {
      if (this.worker !== worker || this.response?.id !== message.id) return;
      if (message.ok) this.response.resolve(message.data);
      else {
        const failure = normalize_log_error(message.error, "Compute worker execution failed.");
        this.response.reject(
          new AppError("worker.execution_failed", {
            message: failure.message,
            diagnostic_context: { failure },
          }),
        );
      }
    });
    worker.on("error", (error) => this.fail_worker(worker, error));
    worker.on("exit", (code) => {
      if (!this.disposed)
        this.fail_worker(worker, new Error(`Compute worker exited: ${code.toString()}`));
    });
    return worker;
  }

  private fail_worker(worker: Worker, error: unknown): void {
    if (this.worker !== worker) return;
    this.worker = null;
    this.restarting = true;
    if (this.active_task !== null) this.active_task.failure = error;
    this.response?.reject(error);
    this.response = null;
    // error 先于 exit 时也须等待旧线程释放，不允许两代计算环境重叠。
    this.worker_settled = (async () => {
      try {
        await worker.terminate();
        if (!this.disposed) this.worker = this.create_worker();
      } catch (cause) {
        this.disposed = true;
        const failure = new AggregateError([error, cause], "Compute worker recovery failed.");
        if (this.active_task !== null) this.active_task.failure = failure;
        for (const pending of this.queue.splice(0)) this.reject_task(pending, failure);
      } finally {
        this.restarting = false;
        this.worker_settled = null;
        this.drain_queue();
      }
    })();
  }

  private reject_task(pending: PendingTask, error: unknown): void {
    pending.signal.removeEventListener("abort", pending.abort_listener);
    pending.reject(error);
  }

  private create_disposed_error(): AppError {
    return new AppError("runtime.disposed", {
      public_details: { resource: "ComputeWorkerClient" },
      diagnostic_context: { queue_length: this.queue.length },
    });
  }

  private create_cancelled_error(): AppError {
    return new AppError("runtime.cancelled", { public_details: { resource: "compute_worker" } });
  }
}
