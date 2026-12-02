import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  create_instance_temp_dir_path,
  parse_instance_temp_dir_pid,
  reap_orphan_temp_dirs,
  remove_instance_temp_dir,
} from "./temp-project-directory";

describe("temp-project-directory", () => {
  const temp_roots: string[] = [];

  afterEach(() => {
    for (const dir of temp_roots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function create_root(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-temp-project-dir-"));
    temp_roots.push(dir);
    return dir;
  }

  it("解析实例临时目录 PID，并拒绝非约定名称", () => {
    expect(parse_instance_temp_dir_pid("instance-4242-abc123")).toBe(4242);
    expect(parse_instance_temp_dir_pid("instance-1-dead_beef-01")).toBe(1);
    expect(parse_instance_temp_dir_pid("instance-0-abc")).toBeNull();
    expect(parse_instance_temp_dir_pid("instance--abc")).toBeNull();
    expect(parse_instance_temp_dir_pid("custom-dir")).toBeNull();
    expect(parse_instance_temp_dir_pid("stray.lg")).toBeNull();
  });

  it("启动期只回收已退出进程的孤儿目录，不触碰当前实例、存活进程或非约定条目", async () => {
    const temp_root = create_root();
    const current_dir = create_instance_temp_dir_path(temp_root, 1001, "self");
    const live_registry_dir = create_instance_temp_dir_path(temp_root, 2002, "live-reg");
    const live_pid_dir = create_instance_temp_dir_path(temp_root, 3003, "live-pid");
    const dead_dir = create_instance_temp_dir_path(temp_root, 999999, "orphan");
    const unrelated_dir = path.join(temp_root, "user-folder");
    const stray_file = path.join(temp_root, "keep.txt");

    for (const dir of [current_dir, live_registry_dir, live_pid_dir, dead_dir, unrelated_dir]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "temp.lg"), "fixture");
    }
    fs.writeFileSync(stray_file, "keep");

    const removed = await reap_orphan_temp_dirs({
      temp_root,
      current_instance_dir: current_dir,
      live_pids: new Set([2002]),
      is_pid_alive: (pid) => pid === 3003,
    });

    expect(removed).toEqual([dead_dir]);
    expect(fs.existsSync(dead_dir)).toBe(false);
    expect(fs.existsSync(current_dir)).toBe(true);
    expect(fs.existsSync(live_registry_dir)).toBe(true);
    expect(fs.existsSync(live_pid_dir)).toBe(true);
    expect(fs.existsSync(unrelated_dir)).toBe(true);
    expect(fs.existsSync(stray_file)).toBe(true);
  });

  it("退出清理递归删除当前实例临时目录，缺失时静默忽略", async () => {
    const temp_root = create_root();
    const instance_dir = create_instance_temp_dir_path(temp_root, 4242, "own");
    fs.mkdirSync(instance_dir, { recursive: true });
    fs.writeFileSync(path.join(instance_dir, "untitled.lg"), "tmp");

    await remove_instance_temp_dir(instance_dir);
    expect(fs.existsSync(instance_dir)).toBe(false);

    const warning = vi.fn();
    await expect(
      remove_instance_temp_dir(instance_dir, { log_manager: { warning } }),
    ).resolves.toBeUndefined();
    expect(warning).not.toHaveBeenCalled();
  });
});
