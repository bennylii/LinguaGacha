// Prepare or execute an explicitly authorized new matrix. Never resume or mutate a prior evidence root.
import assert from "node:assert/strict";
import { existsSync, statfsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { staged_entries, start_app } from "./electron.mjs";
import { disk_budget } from "./disk-budget.mjs";
import { open_immutable, verify_saved_rows, workspace_expected } from "./fixture.mjs";
import {
  digest,
  file_sha256,
  FROZEN_INPUT,
  observe_steady,
  pair_plan,
  read_warning_binding,
  TIMING,
} from "./protocol.mjs";
import { read_samples, sample_gaps } from "./sampler.mjs";
import { run_workload } from "./workload.mjs";
import { create_workspace_driver } from "./workspace.mjs";

const U0 = Object.freeze({
  exe: "80ee0dc77900d3bfdd52ff75d49fc8f90c4fabf7e4b41e5a292cff92537acc6d",
  asar: "18585306abb6ba830dc0cd03730c24769b1c5964747ba22fb3458fc097b3a7d0",
});
const read_json = async (file) => JSON.parse(await readFile(file, "utf8"));
const save = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
const sha_pattern = /^[a-f\d]{64}$/u;

function run_identity(root, manifest, job) {
  return {
    evidence: root,
    build: manifest.builds[job.role].asar,
    input: FROZEN_INPUT.sha256,
    role: job.role,
    pair: job.pair,
  };
}

async function resource_identity(root) {
  const values = {};
  let staged_bytes = 0;
  for await (const { relative, directory } of staged_entries(root)) {
    if (directory) continue;
    const file = path.join(root, relative);
    staged_bytes += (await stat(file)).size;
    const key = relative.replaceAll("\\", "/");
    if (key !== "app.exe" && key !== "resources/app.asar") values[key] = await file_sha256(file);
  }
  for (const name of ["builtin", "fonts", "workspace"])
    assert(
      Object.keys(values).some((file) => file.startsWith(`resources/${name}/`)),
      `发行资源缺失: ${name}`,
    );
  assert(values["resources/pdf-print.css"] && values["version.txt"]);
  assert(
    Object.keys(values).some((file) => file.startsWith("locales/")),
    "发行包缺少 locales",
  );
  return { sha256: digest(values), staged_bytes };
}

async function host_state(root) {
  const command =
    "$ErrorActionPreference='Stop'; $o=Get-CimInstance Win32_OperatingSystem; $m=Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory; $c=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter \"Name='_Total'\"; @{available=[long]$o.FreePhysicalMemory*1024; commit=[long]$m.CommittedBytes; commit_limit=[long]$m.CommitLimit; cpu_percent=[int]$c.PercentProcessorTime} | ConvertTo-Json -Compress";
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { timeout: 12_000, windowsHide: true },
  );
  const disk = statfsSync(root);
  return {
    time: Date.now(),
    os: os.release(),
    cpu: os.cpus()[0]?.model,
    total_ram: os.totalmem(),
    driver_node: process.version,
    free_disk: disk.bavail * disk.bsize,
    ...JSON.parse(stdout),
  };
}

function require_host(host, limits) {
  assert(
    host.available >= limits.min_available &&
      host.commit_limit - host.commit >= limits.min_commit_headroom &&
      host.free_disk >= limits.min_disk &&
      host.cpu_percent <= limits.max_cpu_percent,
    "主机未达到事先确认的资源预检线",
  );
}

async function bytes(file, directory = false) {
  try {
    if (!directory) return (await stat(file)).size;
    let total = 0;
    for (const entry of await readdir(file, { withFileTypes: true })) {
      const name = path.join(file, entry.name);
      if (entry.isDirectory()) total += await bytes(name, true);
      else if (entry.isFile()) total += (await bytes(name)) ?? 0;
    }
    return total;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function disk_state(dir, project) {
  const [main, wal, shm, journal, temp, query_cache, workspace] = await Promise.all([
    bytes(project),
    bytes(project + "-wal"),
    bytes(project + "-shm"),
    bytes(project + "-journal"),
    bytes(path.join(dir, "temp"), true),
    bytes(path.join(dir, "app", "query-cache"), true),
    bytes(path.join(dir, "app", "userdata", "workspace"), true),
  ]);
  return { time: Date.now(), main, wal, shm, journal, temp, query_cache, workspace };
}

function boundary_state(root) {
  const disk = statfsSync(root);
  return { time: Date.now(), available: os.freemem(), free_disk: disk.bavail * disk.bsize };
}

async function preflight(manifest) {
  assert.equal(process.platform, "win32");
  assert.equal(manifest.protocol, "Q6-0/2026-11-17");
  const temp = await realpath(path.join(process.env.LOCALAPPDATA, "Temp", "opencode"));
  const root = path.resolve(manifest.evidence);
  assert.equal(await realpath(path.dirname(root)), temp, "证据根须直接位于批准目录");
  assert(
    path.basename(root).startsWith("lg-memory-query-") && !existsSync(root),
    "必须是全新证据根",
  );
  const sample = await realpath(manifest.sample);
  assert(
    sample.toLowerCase().startsWith(`${temp.toLowerCase()}${path.sep}`),
    "仅预检批准目录中的独立工程副本",
  );
  assert.equal((await stat(sample)).size, FROZEN_INPUT.bytes, "输入不是 Q6 冻结样本 (字节数)");
  assert.equal(await file_sha256(sample), FROZEN_INPUT.sha256, "输入不是 Q6 冻结样本 (SHA-256)");
  using db = open_immutable(sample);
  assert.equal(db.prepare("SELECT count(*) AS n FROM items").get().n, FROZEN_INPUT.items);
  assert.equal(db.prepare("PRAGMA integrity_check(1)").get().integrity_check, "ok");
  assert(sha_pattern.test(manifest.profile.sha256));
  assert.equal(await file_sha256(manifest.profile.file), manifest.profile.sha256);
  const profile = await read_json(manifest.profile.file);
  assert.equal(profile.sample_sha256, FROZEN_INPUT.sha256);
  assert(
    ["items", "quality", "proofreading"].every(
      (key) =>
        Number.isSafeInteger(profile.input_revision?.[key]) && profile.input_revision[key] >= 0,
    ),
    "缺少预冻结的未编辑输入修订",
  );
  assert(
    sha_pattern.test(profile.default_ids_sha) &&
      sha_pattern.test(profile.post_save_default_ids_sha),
  );
  assert(profile.workspace_metadata && Object.keys(profile.workspace_metadata).length > 0);
  assert(profile.save.length === 3 && typeof profile.marker === "string" && profile.marker !== "");
  const resources = {};
  for (const role of ["u0", "candidate"]) {
    const build = manifest.builds[role];
    assert(
      path.isAbsolute(build.root) && sha_pattern.test(build.exe) && sha_pattern.test(build.asar),
    );
    const local = await realpath(build.root);
    assert(
      local.toLowerCase().startsWith(`${temp.toLowerCase()}${path.sep}`),
      "不能从用户安装直接启动或把它当候选",
    );
    assert.equal(await file_sha256(path.join(local, "app.exe")), build.exe);
    assert.equal(await file_sha256(path.join(local, "resources", "app.asar")), build.asar);
    resources[role] = await resource_identity(local);
  }
  const u0 = manifest.builds.u0;
  const candidate = manifest.builds.candidate;
  assert.equal(u0.exe, U0.exe);
  assert.equal(u0.asar, U0.asar);
  assert.notEqual(candidate.asar, u0.asar);
  assert.equal(candidate.builder, "electron-builder");
  assert.equal(resources.u0.sha256, resources.candidate.sha256);
  assert(
    sha_pattern.test(candidate.source_sha256) && sha_pattern.test(candidate.integration_sha256),
  );
  assert.equal(await file_sha256(candidate.integration_file), candidate.integration_sha256);
  const integration = await read_json(candidate.integration_file);
  assert(
    integration.passed === true && integration.candidate_asar === candidate.asar,
    "缺少与候选绑定的 Q6-1 集成证明",
  );
  assert.deepEqual(candidate.runtime, u0.runtime, "两侧运行时声明不一致");
  for (const key of ["electron", "node", "v8", "dependencies_sha256", "build_parameters_sha256"])
    assert(typeof u0.runtime[key] === "string" && u0.runtime[key] !== "");
  assert(
    ["min_available", "min_commit_headroom", "min_disk", "max_cpu_percent"].every(
      (field) =>
        Number.isSafeInteger(manifest.host_limits[field]) && manifest.host_limits[field] > 0,
    ),
  );
  const host = await host_state(temp);
  require_host(host, manifest.host_limits);
  const budget = disk_budget({
    matrix: pair_plan(),
    sample_bytes: FROZEN_INPUT.bytes,
    deployment_bytes: {
      u0: resources.u0.staged_bytes,
      candidate: resources.candidate.staged_bytes,
    },
    reserves: manifest.disk_reserves,
  });
  assert(
    host.free_disk >= budget.required,
    `正式矩阵磁盘不足：可用 ${host.free_disk} B，保留副本与预留需 ${budget.required} B`,
  );
  return { root, resources, profile, host, budget };
}

async function one({ root, manifest, expected, profile, job, binding }) {
  const dir = path.join(root, `${job.scenario}-p${job.pair}-${job.role}`);
  const project = path.join(dir, "input.lg");
  const build = manifest.builds[job.role];
  const identity = run_identity(root, manifest, job);
  const phases = {};
  const disk = [];
  const boundaries = {};
  const report = { job, identity, phases, disk, boundaries };
  await mkdir(dir);
  let host;
  const capture = new AbortController();
  let sampler_disk;
  let stopped = false;
  let result;
  const finish = async () => {
    report.quit_ms = await host.quit();
    boundaries.quit = boundary_state(root);
    stopped = true;
  };
  try {
    await copyFile(manifest.sample, project);
    assert.equal(await file_sha256(project), FROZEN_INPUT.sha256);
    report.environment_before = await host_state(root);
    require_host(report.environment_before, manifest.host_limits);
    sampler_disk = (async () => {
      while (!capture.signal.aborted) {
        disk.push(await disk_state(dir, project));
        await delay(250, undefined, { signal: capture.signal }).catch((error) => {
          if (error.name !== "AbortError") throw error;
        });
      }
    })().catch((error) => {
      report.disk_fault = String(error);
    });
    host = await start_app(dir, build.root, { project });
    phases.open = { start: host.launched, end: host.opened, ms: host.opened - host.launched };
    boundaries.open = boundary_state(root);
    const workspace = create_workspace_driver({ ...host, expected });
    result = await run_workload({
      scenario: job.scenario,
      identity,
      request: host.request,
      workspace,
      binding,
      action_profile: profile,
      async timed(name, fn) {
        const start = Date.now();
        const time = performance.now();
        const value = await fn();
        phases[name] = { start, end: Date.now(), ms: performance.now() - time };
        if (
          [
            "sync",
            "first_list",
            "save",
            "post_save_verify",
            "workspace_export",
            "workspace_reset",
          ].includes(name)
        ) {
          boundaries[name] = boundary_state(root);
        }
        return value;
      },
      async observe(phase) {
        const done = phases[phase]?.end;
        assert(Number.isFinite(done), "缺少终态完成标记");
        report.t_done = { phase, ms: done };
        return observe_steady({
          done,
          read_samples: () => read_samples(host.sample_file),
          async wait_until(end) {
            while (Date.now() < end) {
              host.assert_running();
              await delay(Math.min(500, Math.max(0, end - Date.now())));
            }
            // Let the final partial write settle; filtering still ends at the frozen boundary.
            await delay(150);
          },
        });
      },
      async verify_saved(changes) {
        await finish();
        using db = open_immutable(project, { after_exit: true });
        verify_saved_rows(db, changes);
      },
    });
    if (!stopped) await finish();
    assert.equal(host.renderer_queries(), 0, "存在未纳入负载的 renderer 校对请求");
    report.environment_after = await host_state(root);
    report.model = host.model_log();
    const samples = await read_samples(host.sample_file);
    report.sampling_gaps = Object.fromEntries(
      Object.entries(samples).map(([stream, points]) => [
        stream,
        sample_gaps(points, host.launched, boundaries.quit.time, TIMING[stream]),
      ]),
    );
    report.observed_peak = Object.fromEntries(
      Object.entries(samples).map(([stream, points]) => {
        const good = points.filter((sample) => sample.complete);
        return [
          stream,
          good.reduce(
            (peak, tick) => (!peak || tick.private_bytes > peak.private_bytes ? tick : peak),
            null,
          ),
        ];
      }),
    );
    report.peak_gate = "unresolved"; // Periodic enumeration cannot rule out processes/peaks between ticks.
    report.result = result;
    report.status =
      result.steady.state === "invalid" || report.disk_fault
        ? "measurement_invalid"
        : result.steady.state === "unresolved"
          ? "unresolved"
          : "captured";
  } catch (error) {
    report.status = host ? "stopped_for_review" : "preflight_or_launch_failed";
    report.failure = String(error);
    throw error;
  } finally {
    capture.abort();
    await sampler_disk;
    try {
      await host?.dispose();
    } finally {
      report.residue = await disk_state(dir, project);
      await save(path.join(dir, "result.json"), report);
    }
  }
  assert(
    report.status === "captured" || report.status === "unresolved",
    "测量无效，留证并停止，不自动重试",
  );
  return result;
}

const [mode, manifest_file, permission] = process.argv.slice(2);
assert(
  ["--preflight", "--run-authorized"].includes(mode) && manifest_file,
  "用法见 buildtools/q6/README.md",
);
const manifest = await read_json(manifest_file);
const { root, resources, host, profile, budget } = await preflight(manifest);
const matrix = pair_plan();
console.log(JSON.stringify({ root, resources, host, budget, matrix }, null, 2));
if (mode === "--run-authorized") {
  assert.equal(
    permission,
    await file_sha256(manifest_file),
    "必须显式传入已批准运行清单的 SHA-256",
  );
  require_formal_readiness();
  await mkdir(root);
  const expected = workspace_expected(manifest.sample, profile.workspace_metadata);
  await save(path.join(root, "manifest.json"), {
    manifest,
    resources,
    host,
    budget,
    matrix,
    profile,
  });
  const baselines = new Map();
  for (const job of matrix) {
    const key = `${job.role}:${job.pair}`;
    const binding =
      job.scenario === "t1"
        ? undefined
        : await read_warning_binding(
            baselines.get(key),
            run_identity(root, manifest, job),
            profile.input_revision,
          );
    const result = await one({ root, manifest, expected, profile, job, binding });
    if (job.scenario === "t1") {
      const file = path.join(root, `t1-p${job.pair}-${job.role}-warning.json`);
      await save(file, result.binding);
      baselines.set(key, { file, sha256: await file_sha256(file) });
    }
  }
}

function require_formal_readiness() {
  // Keep the unfinished collection path fail-closed, even with a forged/local manifest.
  throw new Error(
    "Formal collection is locked pending action profile, correctness and coverage validation. Use --preflight or the disposable smoke fixture.",
  );
}
