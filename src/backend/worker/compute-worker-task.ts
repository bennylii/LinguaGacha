import {
  createProofreadingEvaluator,
  type ProofreadingEvaluatedSlice,
  type ProofreadingSyncHeader,
} from "../../shared/proofreading/proofreading-reader";
import type { ProofreadingItemRecord } from "../../shared/proofreading/proofreading-types";
import { AppError } from "../../shared/error";
import {
  run_quality_rule_statistics_worker_task,
  type QualityRuleStatisticsWorkerTaskInput,
  type QualityRuleStatisticsWorkerTaskResult,
} from "./tasks/quality-rule-statistics-worker-task";

export type ComputeWorkerTaskInputByType = {
  quality_rule_statistics: QualityRuleStatisticsWorkerTaskInput;
  proofreading_begin: { job_id: string; header: ProofreadingSyncHeader };
  proofreading_batch: { job_id: string; sequence: number; items: ProofreadingItemRecord[] };
  proofreading_end: { job_id: string; completed: boolean };
};

export type ComputeWorkerTaskResultByType = {
  quality_rule_statistics: QualityRuleStatisticsWorkerTaskResult;
  proofreading_begin: null;
  proofreading_batch: ProofreadingEvaluatedSlice;
  proofreading_end: null;
};

export type ComputeWorkerTaskName = keyof ComputeWorkerTaskInputByType;

export type ComputeWorkerTask = {
  [TType in ComputeWorkerTaskName]: {
    type: TType;
    input: ComputeWorkerTaskInputByType[TType];
  };
}[ComputeWorkerTaskName];

export type ComputeWorkerTaskResult<TTask extends ComputeWorkerTask> =
  ComputeWorkerTaskResultByType[TTask["type"]];

/** 单个计算执行环境的作业上下文，线程与 in_process 共用规则和批次状态机。 */
export class ComputeWorkerTaskRunner {
  private proofreading: {
    id: string;
    sequence: number;
    count: number;
    total: number;
    evaluate: ReturnType<typeof createProofreadingEvaluator>;
  } | null = null;

  public async run<TTask extends ComputeWorkerTask>(
    task: TTask,
  ): Promise<ComputeWorkerTaskResult<TTask>> {
    return this.execute(task) as Promise<ComputeWorkerTaskResult<TTask>>;
  }

  public dispose(): void {
    this.proofreading = null;
  }

  private async execute(
    task: ComputeWorkerTask,
  ): Promise<ComputeWorkerTaskResultByType[ComputeWorkerTaskName]> {
    if (task.type === "quality_rule_statistics") {
      if (this.proofreading !== null) throw this.invalid_job();
      return run_quality_rule_statistics_worker_task(task.input);
    }
    if (task.type === "proofreading_begin") {
      if (
        this.proofreading !== null ||
        task.input.job_id === "" ||
        !Number.isSafeInteger(task.input.header.total_item_count) ||
        task.input.header.total_item_count < 0
      )
        throw this.invalid_job();
      this.proofreading = {
        id: task.input.job_id,
        sequence: 0,
        count: 0,
        total: task.input.header.total_item_count,
        evaluate: createProofreadingEvaluator(task.input.header),
      };
      return null;
    }
    const job = this.proofreading;
    if (job === null || job.id !== task.input.job_id) throw this.invalid_job();
    if (task.type === "proofreading_end") {
      this.proofreading = null; // 完成校验失败也不能留下编译规则与作业引用。
      if (task.input.completed && job.count !== job.total) throw this.invalid_job();
      return null;
    }
    if (task.input.sequence !== job.sequence || job.count + task.input.items.length > job.total)
      throw this.invalid_job();
    const result = job.evaluate(task.input.items);
    job.sequence += 1;
    job.count += task.input.items.length;
    return result;
  }

  private invalid_job(): AppError {
    return new AppError("runtime.internal_invariant", {
      diagnostic_context: { reason: "invalid_proofreading_worker_job" },
    });
  }
}
