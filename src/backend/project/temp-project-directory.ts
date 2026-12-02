import path from "node:path";

import { NativeFs, default_native_fs } from "../../native/native-fs";
import { random_id } from "../../shared/utils/identifier";
import type { LogManager } from "../log/log-manager";

const INSTANCE_TEMP_DIR_PATTERN = /^instance-(\d+)-([a-z0-9_-]+)$/iu;

export type ReapOrphanTempDirsOptions = {
  temp_root: string;
  current_instance_dir?: string;
  live_pids?: ReadonlySet<number>;
  is_pid_alive?: (pid: number) => boolean;
  native_fs?: NativeFs;
  log_manager?: Pick<LogManager, "warning">;
};

/** 为当前进程分配独占的临时工程子目录，避免多窗口互相误删未转正的临时工程。 */
export function create_instance_temp_dir_path(
  temp_root: string,
  pid = process.pid,
  nonce = random_id(),
): string {
  return path.join(temp_root, `instance-${pid.toString()}-${nonce}`);
}

/** 从实例子目录名解析所属进程 PID，非约定目录返回 null 以免误删无关文件。 */
export function parse_instance_temp_dir_pid(dir_name: string): number | null {
  const match = INSTANCE_TEMP_DIR_PATTERN.exec(dir_name);
  if (match === null) return null;
  const pid = Number.parseInt(match[1] ?? "", 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/** 通过零号信号探测进程是否存活；权限受限说明目标进程仍在运行。 */
export function is_process_alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") return true;
    return false;
  }
}

/**
 * 启动期只回收已确认退出进程的残留临时目录，不触碰当前实例或任何存活进程的子目录。
 */
export async function reap_orphan_temp_dirs(options: ReapOrphanTempDirsOptions): Promise<string[]> {
  const native_fs = options.native_fs ?? default_native_fs;
  const check_pid_alive = options.is_pid_alive ?? is_process_alive;
  if (!native_fs.exists(options.temp_root)) return [];

  const current_identity =
    options.current_instance_dir === undefined
      ? null
      : native_fs.to_identity_path(options.current_instance_dir);
  const removed: string[] = [];

  let entries;
  try {
    entries = native_fs.read_dirents(options.temp_root);
  } catch (error) {
    options.log_manager?.warning("读取临时工程根目录失败，跳过残留目录回收。", {
      source: "project",
      error,
      context: { temp_root: options.temp_root },
    });
    return [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pid = parse_instance_temp_dir_pid(entry.name);
    if (pid === null) continue;
    const candidate_dir = path.join(options.temp_root, entry.name);
    if (
      current_identity !== null &&
      native_fs.to_identity_path(candidate_dir) === current_identity
    ) {
      continue;
    }
    if (options.live_pids?.has(pid) || check_pid_alive(pid)) continue;
    try {
      await native_fs.remove_async(candidate_dir, { recursive: true, force: true });
      removed.push(candidate_dir);
    } catch (error) {
      options.log_manager?.warning("清理已退出进程的残留临时工程目录失败。", {
        source: "project",
        error,
        context: { candidate_dir, pid },
      });
    }
  }
  return removed;
}

/** 进程正常退出时删除自身临时子目录；清理失败记录日志但不阻断退出。 */
export async function remove_instance_temp_dir(
  instance_temp_dir: string,
  options: {
    native_fs?: NativeFs;
    log_manager?: Pick<LogManager, "warning">;
  } = {},
): Promise<void> {
  const native_fs = options.native_fs ?? default_native_fs;
  if (!native_fs.exists(instance_temp_dir)) return;
  try {
    await native_fs.remove_async(instance_temp_dir, { recursive: true, force: true });
  } catch (error) {
    options.log_manager?.warning("清理当前实例临时工程目录失败。", {
      source: "project",
      error,
      context: { instance_temp_dir },
    });
  }
}
