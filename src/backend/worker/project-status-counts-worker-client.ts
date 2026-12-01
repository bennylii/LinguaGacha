import crypto from "node:crypto";
import { Worker } from "node:worker_threads";

import { AppError, restore_app_error } from "../../shared/error";
import {
  read_project_status_counts_snapshot,
  type ProjectStatusCountsSnapshot,
} from "../database/project-status-counts";
import type { ProjectStatusCountsReader } from "../project/project-status-counts-cache";
import type { BackendWorkerExecution } from "./worker-execution";
import type {
  ProjectStatusCountsWorkerOutgoingMessage,
  ProjectStatusCountsWorkerRunMessage,
} from "./project-status-counts-worker-entry";

type PendingRead = {
  resolve: (snapshot: ProjectStatusCountsSnapshot) => void;
  reject: (error: unknown) => void;
};

type WorkerFailure = Extract<ProjectStatusCountsWorkerOutgoingMessage, { ok: false }>["error"];

/**
 * 工作台状态计数的独立 worker 门面。
 *
 * 与校对 ComputeWorkerClient 分离，长作业不会阻塞工作台统计；
 * 线程按需重建，单次读取只携带工程路径和聚合结果。
 * `in_process` 仅用于测试与源码执行，生产仍由入口层选择 worker_threads。
 */
export class ProjectStatusCountsWorkerClient implements ProjectStatusCountsReader {
  private readonly execution: BackendWorkerExecution;
  private readonly pending = new Map<string, PendingRead>();
  private worker: Worker | null = null;
  // 线程退出与 `terminate()` 结算必须完成，下一次读取才能新建线程，避免旧线程仍持有工程文件。
  private worker_settled: Promise<void> = Promise.resolve();
  private disposed = false;

  public constructor(options: { execution: BackendWorkerExecution }) {
    this.execution = options.execution;
    if (this.execution.kind === "worker_threads") {
      this.worker = this.start_worker(this.execution.projectStatusCountsWorkerEntryUrl);
    }
  }

  public async read(
    project_path: string,
    signal?: AbortSignal,
  ): Promise<ProjectStatusCountsSnapshot> {
    if (this.disposed) throw this.create_disposed_error();
    this.throw_if_cancelled(signal);
    if (this.execution.kind === "in_process") {
      const snapshot = read_project_status_counts_snapshot(project_path);
      this.throw_if_cancelled(signal);
      return snapshot;
    }
    let worker = this.worker;
    if (worker === null) {
      // 故障线程的 `terminate()` 尚未结算时不能抢先重建，避免两个线程同时持有工程文件。
      await this.worker_settled;
      if (this.disposed) throw this.create_disposed_error();
      this.throw_if_cancelled(signal);
      worker = this.worker ?? this.start_worker(this.execution.projectStatusCountsWorkerEntryUrl);
    }
    this.throw_if_cancelled(signal);
    const id = crypto.randomUUID();
    return await new Promise<ProjectStatusCountsSnapshot>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({
          id,
          projectPath: project_path,
        } satisfies ProjectStatusCountsWorkerRunMessage);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    const error = this.create_disposed_error();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    const worker = this.worker;
    this.worker = null;
    try {
      await worker?.terminate();
    } finally {
      await this.worker_settled;
    }
  }

  /**
   * 线程故障后丢弃旧线程；退出屏障未完成前不再派发新读取。
   * `shared` 线程复用期间，项目状态计数与校对计算共用同一份入口约束。
   */
  private start_worker(entry_url: URL): Worker {
    if (this.worker !== null) return this.worker;
    const worker = new Worker(entry_url);
    worker.on("message", (message: ProjectStatusCountsWorkerOutgoingMessage) => {
      if (this.worker !== worker) return;
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (message.ok) pending.resolve(message.snapshot);
      else pending.reject(this.create_execution_error(message.error));
    });
    worker.on("error", (error) => this.fail_worker(worker, error));
    worker.on("exit", (code) => {
      if (this.disposed || this.worker !== worker) return;
      this.fail_worker(
        worker,
        new Error(`Project status counts worker exited: ${code.toString()}`),
      );
    });
    this.worker = worker;
    return worker;
  }

  /** 线程故障后先等退出再结束读取；调用方以读取结算判断工程文件是否已释放。 */
  private fail_worker(worker: Worker, error: unknown): void {
    if (this.worker !== worker) return;
    this.worker = null;
    const failed = Array.from(this.pending.values());
    this.pending.clear();
    const terminated = worker.terminate().then(
      () => undefined,
      () => undefined,
    );
    this.worker_settled = Promise.all([this.worker_settled, terminated]).then(
      () => undefined,
      () => undefined,
    );
    void this.worker_settled.then(() => {
      for (const pending of failed) pending.reject(error);
    });
  }

  /**
   * worker 入口把 `AppError` 身份随 `to_log_error()` 传回；还原稳定错误码后
   * `database.busy` 等可恢复错误不会被改写成 `worker.execution_failed`。
   */
  private create_execution_error(error: WorkerFailure): AppError {
    return restore_app_error(error, "Project status counts worker execution failed.");
  }

  private throw_if_cancelled(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new AppError("runtime.cancelled", {
        diagnostic_context: { reason: "project_session_changed" },
      });
    }
  }

  private create_disposed_error(): AppError {
    return new AppError("runtime.disposed", {
      public_details: { resource: "ProjectStatusCountsWorkerClient" },
      diagnostic_context: { pending_reads: this.pending.size },
    });
  }
}
