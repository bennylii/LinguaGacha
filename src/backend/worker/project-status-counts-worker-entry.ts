import { parentPort } from "node:worker_threads";

import { to_log_error } from "../../shared/error";
import {
  read_project_status_counts_snapshot,
  type ProjectStatusCountsSnapshot,
} from "../database/project-status-counts";

export type ProjectStatusCountsWorkerRunMessage = {
  id: string;
  projectPath: string;
};

export type ProjectStatusCountsWorkerOutgoingMessage =
  | {
      id: string;
      ok: true;
      snapshot: ProjectStatusCountsSnapshot;
    }
  | {
      id: string;
      ok: false;
      error: ReturnType<typeof to_log_error>;
    };

/**
 * 工作台统计 worker 只读工程文件，不接触后端可变运行态。
 * 请求按到达顺序同步执行，单次聚合失败只回传该请求的错误。
 */
function handle_message(message: ProjectStatusCountsWorkerRunMessage): void {
  try {
    const snapshot = read_project_status_counts_snapshot(message.projectPath);
    parentPort?.postMessage({
      id: message.id,
      ok: true,
      snapshot,
    } satisfies ProjectStatusCountsWorkerOutgoingMessage);
  } catch (error) {
    parentPort?.postMessage({
      id: message.id,
      ok: false,
      error: to_log_error(error, { worker_task_type: "project_status_counts" }),
    } satisfies ProjectStatusCountsWorkerOutgoingMessage);
  }
}

parentPort?.on("message", (message: ProjectStatusCountsWorkerRunMessage) => {
  handle_message(message);
});
