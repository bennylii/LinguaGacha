// Independent Q6-N1 diagnostic & formal runner. Keeps Q6-0 (formal.mjs) untouched and fail-closed.
import assert from "node:assert/strict";
import { existsSync, statfsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { staged_entries, start_app } from "./electron.mjs";
import { disk_budget } from "./disk-budget.mjs";
import { open_immutable, verify_saved_rows, workspace_expected } from "./fixture.mjs";
import {
  digest,
  file_sha256,
  FROZEN_INPUT,
  observe_steady,
  read_warning_binding,
  SCENARIOS,
  TIMING,
} from "./protocol.mjs";
import { read_samples, sample_gaps } from "./sampler.mjs";
import { run_workload } from "./workload.mjs";
import { create_workspace_driver } from "./workspace.mjs";

export const Q6N1_PROTOCOL = "Q6-N1";
export const Q6N1_EVIDENCE_PREFIX = "lg-q6n1-";
export const Q6N1_SCHEMA_V2_DERIVED_DISK_LIMIT_BYTES = 768 * 1024 * 1024; // 768 MiB schema v2 upper bound

const SHA_PATTERN = /^[a-f\d]{64}$/u;
const read_json = async (file) => JSON.parse(await readFile(file, "utf8"));
const save_wx = (file, data) =>
  writeFile(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });

function is_runtime_parity_path(relative_path) {
  return (
    relative_path === "version.txt" ||
    relative_path === "resources/pdf-print.css" ||
    relative_path.startsWith("locales/") ||
    relative_path.startsWith("resources/builtin/") ||
    relative_path.startsWith("resources/fonts/") ||
    /\.(dll|pak|bin|dat)$/iu.test(relative_path)
  );
}

/** Build a balanced Q6-N1 scenario matrix (AB / BA / AB across pairs). */
export function build_q6n1_matrix({ scenarios = SCENARIOS, pairs = 1 } = {}) {
  assert(Array.isArray(scenarios) && scenarios.length > 0, "scenarios 必须是非空数组");
  assert(Number.isSafeInteger(pairs) && pairs >= 1, "pairs 必须是正整数");
  const seen = new Set();
  for (const scenario of scenarios) {
    assert(SCENARIOS.includes(scenario), `未知场景: ${scenario}`);
    assert(!seen.has(scenario), `重复场景: ${scenario}`);
    seen.add(scenario);
  }
  const has_t2 = seen.has("t2-cold") || seen.has("t2-after");
  if (has_t2) {
    assert(seen.has("t1"), "运行 T2 场景必须先在同一证据根执行配套 T1 以绑定警告基线");
  }
  // Always run T1 before T2 scenarios so every (role, pair) has its T1 baseline ready.
  const ordered_scenarios = SCENARIOS.filter((scenario) => seen.has(scenario));
  const jobs = [];
  for (const scenario of ordered_scenarios) {
    for (let pair = 1; pair <= pairs; pair++) {
      const order = pair % 2 === 1 ? ["u0", "candidate"] : ["candidate", "u0"];
      for (const role of order) {
        jobs.push({ scenario, pair, role });
      }
    }
  }
  return jobs;
}

/** Compare non-app.exe / non-app.asar staged file hashes between sealed U0 and candidate. */
export function compare_non_asar_resources(u0_files, candidate_files, allowed_diffs = []) {
  assert(
    u0_files &&
      typeof u0_files === "object" &&
      candidate_files &&
      typeof candidate_files === "object",
  );
  assert(Array.isArray(allowed_diffs), "allowed_diffs 必须是数组");
  const allowed = new Set(allowed_diffs.map((entry) => entry.replaceAll("\\", "/")));
  const keys = new Set([...Object.keys(u0_files), ...Object.keys(candidate_files)]);
  const diffs = [];
  for (const file of [...keys].sort()) {
    const u0 = u0_files[file] ?? null;
    const candidate = candidate_files[file] ?? null;
    if (u0 !== candidate) {
      diffs.push({ file, u0, candidate });
    }
  }
  const unexpected_diffs = diffs.filter((entry) => !allowed.has(entry.file));
  const runtime_diffs = diffs.filter((entry) => is_runtime_parity_path(entry.file));
  return {
    matched: diffs.length === 0,
    diff_count: diffs.length,
    diffs,
    unexpected_diffs,
    runtime_diffs,
    runtime_parity_ok: runtime_diffs.length === 0,
  };
}

/** Summarize 250 ms disk telemetry samples against the schema v2 derived-disk budget. */
export function summarize_disk_samples(
  samples,
  limit_bytes = Q6N1_SCHEMA_V2_DERIVED_DISK_LIMIT_BYTES,
) {
  assert(Array.isArray(samples), "disk samples 必须是数组");
  let peak_main = 0;
  let peak_wal = 0;
  let peak_shm = 0;
  let peak_journal = 0;
  let peak_temp = 0;
  let peak_query_cache = 0;
  let peak_workspace = 0;
  let peak_derived = 0;
  let peak_derived_plus_wal = 0;
  for (const sample of samples) {
    const main = sample.main ?? 0;
    const wal = sample.wal ?? 0;
    const shm = sample.shm ?? 0;
    const journal = sample.journal ?? 0;
    const temp = sample.temp ?? 0;
    const query_cache = sample.query_cache ?? 0;
    const workspace = sample.workspace ?? 0;
    const derived = query_cache + temp;
    const derived_plus_wal = derived + wal + shm + journal;
    if (main > peak_main) peak_main = main;
    if (wal > peak_wal) peak_wal = wal;
    if (shm > peak_shm) peak_shm = shm;
    if (journal > peak_journal) peak_journal = journal;
    if (temp > peak_temp) peak_temp = temp;
    if (query_cache > peak_query_cache) peak_query_cache = query_cache;
    if (workspace > peak_workspace) peak_workspace = workspace;
    if (derived > peak_derived) peak_derived = derived;
    if (derived_plus_wal > peak_derived_plus_wal) peak_derived_plus_wal = derived_plus_wal;
  }
  return {
    sample_count: samples.length,
    limit_bytes,
    peak_main_bytes: peak_main,
    peak_wal_bytes: peak_wal,
    peak_shm_bytes: peak_shm,
    peak_journal_bytes: peak_journal,
    peak_temp_bytes: peak_temp,
    peak_query_cache_bytes: peak_query_cache,
    peak_workspace_bytes: peak_workspace,
    peak_derived_bytes: peak_derived,
    peak_derived_plus_wal_bytes: peak_derived_plus_wal,
    derived_within_budget: peak_derived <= limit_bytes,
  };
}

export async function inspect_deployment(root) {
  const files = {};
  let staged_bytes = 0;
  let staged_files = 0;
  for await (const { relative, directory } of staged_entries(root)) {
    if (directory) continue;
    const file = path.join(root, relative);
    staged_bytes += (await stat(file)).size;
    staged_files += 1;
    const key = relative.replaceAll("\\", "/");
    if (key !== "app.exe" && key !== "resources/app.asar") {
      files[key] = await file_sha256(file);
    }
  }
  for (const name of ["builtin", "fonts", "workspace"]) {
    assert(
      Object.keys(files).some((file) => file.startsWith(`resources/${name}/`)),
      `发行资源缺失: ${name}`,
    );
  }
  assert(files["resources/pdf-print.css"] && files["version.txt"], "发行包缺少必需元数据资源");
  assert(
    Object.keys(files).some((file) => file.startsWith("locales/")),
    "发行包缺少 locales",
  );
  return {
    exe_sha256: await file_sha256(path.join(root, "app.exe")),
    asar_sha256: await file_sha256(path.join(root, "resources", "app.asar")),
    resources_sha256: digest(files),
    staged_files,
    staged_bytes,
    files,
  };
}

function is_inside_root(target, root) {
  const normalized_root = root.toLowerCase();
  const normalized_target = target.toLowerCase();
  return normalized_target.startsWith(`${normalized_root}${path.sep}`);
}

export async function verify_q6n1_assets(
  assets_manifest_file,
  expected_manifest_sha256,
  temp_root,
) {
  assert(
    typeof assets_manifest_file === "string" && path.isAbsolute(assets_manifest_file),
    "assets_manifest.file 必须是绝对路径",
  );
  const actual_manifest_sha256 = await file_sha256(assets_manifest_file);
  if (expected_manifest_sha256) {
    assert(SHA_PATTERN.test(expected_manifest_sha256), "assets_manifest.sha256 格式无效");
    assert.equal(actual_manifest_sha256, expected_manifest_sha256, "Q6-N1 资产清单 SHA-256 不匹配");
  }
  const assets = await read_json(assets_manifest_file);
  assert.equal(assets.protocol, Q6N1_PROTOCOL, "资产清单协议必须是 Q6-N1");
  assert.notEqual(
    assets.sample?.sha256,
    FROZEN_INPUT.sha256,
    "Q6-N1 驱动不得混用原 Q6-0 冻结样本标识",
  );

  const sample_path = await realpath(assets.sample.file);
  assert(is_inside_root(sample_path, temp_root), "Q6-N1 样本必须位于批准的隔离目录中");
  assert.equal((await stat(sample_path)).size, assets.sample.bytes, "Q6-N1 样本字节数不匹配");
  assert.equal(await file_sha256(sample_path), assets.sample.sha256, "Q6-N1 样本 SHA-256 不匹配");
  using db = open_immutable(sample_path);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM items").get().n,
    assets.sample.items,
    "Q6-N1 样本条目数不匹配",
  );
  assert.equal(
    db.prepare("PRAGMA integrity_check(1)").get().integrity_check,
    "ok",
    "Q6-N1 样本完整性检查失败",
  );

  const profile_path = await realpath(assets.profile.file);
  assert(is_inside_root(profile_path, temp_root), "Q6-N1 profile 必须位于批准的隔离目录中");
  assert.equal(
    await file_sha256(profile_path),
    assets.profile.sha256,
    "Q6-N1 profile SHA-256 不匹配",
  );
  const profile = await read_json(profile_path);
  assert.equal(profile.sample_sha256, assets.sample.sha256, "profile 与样本 SHA-256 不匹配");
  assert.deepEqual(profile.input_revision, assets.sample.input_revision, "profile 输入修订不匹配");
  assert(
    SHA_PATTERN.test(profile.default_ids_sha) &&
      SHA_PATTERN.test(profile.post_save_default_ids_sha),
    "profile 缺少合法的成员视图哈希",
  );
  assert(
    profile.workspace_metadata && Object.keys(profile.workspace_metadata).length > 0,
    "profile 缺少工作区元数据断言",
  );
  assert(
    Array.isArray(profile.save) &&
      profile.save.length === 3 &&
      typeof profile.marker === "string" &&
      profile.marker !== "",
    "profile 保存用例无效",
  );

  const u0_root = await realpath(assets.u0.sealed_root);
  assert(is_inside_root(u0_root, temp_root), "封存 U0 必须位于批准的隔离目录中");
  const u0_info = await inspect_deployment(u0_root);
  assert.equal(u0_info.exe_sha256, assets.u0.exe_sha256, "封存 U0 app.exe 哈希不匹配");
  assert.equal(u0_info.asar_sha256, assets.u0.asar_sha256, "封存 U0 app.asar 哈希不匹配");
  assert.equal(u0_info.resources_sha256, assets.u0.resources_sha256, "封存 U0 资源哈希不匹配");

  return {
    assets_manifest_sha256: actual_manifest_sha256,
    assets,
    sample_path,
    profile_path,
    profile,
    u0_root,
    u0_info,
  };
}

async function host_state(root) {
  // Take 3 spaced CPU samples after PowerShell startup settles and use their median so the
  // PowerShell launch burst itself does not falsely trip the pre-run CPU guard.
  const command =
    "$ErrorActionPreference='Stop'; Start-Sleep -Milliseconds 500; $cpus=@(); for($i=0;$i -lt 3;$i++){ if($i -gt 0){ Start-Sleep -Milliseconds 500 }; $c=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter \"Name='_Total'\"; $cpus+=[int]$c.PercentProcessorTime }; $sorted=$cpus | Sort-Object; $o=Get-CimInstance Win32_OperatingSystem; $m=Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory; @{available=[long]$o.FreePhysicalMemory*1024; commit=[long]$m.CommittedBytes; commit_limit=[long]$m.CommitLimit; cpu_percent=[int]$sorted[1]; cpu_samples=$cpus} | ConvertTo-Json -Compress";
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { timeout: 20_000, windowsHide: true },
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

/**
 * Wait briefly before launching the app when a transient post-copy / Defender CPU spike occurs,
 * then still enforce `require_host` strictly before any run begins. Never retries a launched run.
 */
async function wait_host_ready(root, limits, max_wait_ms = 30_000) {
  const start = Date.now();
  let state = await host_state(root);
  while (state.cpu_percent > limits.max_cpu_percent && Date.now() - start < max_wait_ms) {
    console.log(
      `[q6n1] pre-run host CPU ${state.cpu_percent}% > ${limits.max_cpu_percent}%, waiting 3s to settle...`,
    );
    await delay(3_000);
    state = await host_state(root);
  }
  require_host(state, limits);
  return { state, settle_wait_ms: Date.now() - start };
}

function require_host(host, limits) {
  assert(
    host.available >= limits.min_available,
    `可用内存不足: ${host.available} < ${limits.min_available}`,
  );
  assert(
    host.commit_limit - host.commit >= limits.min_commit_headroom,
    `提交余量不足: ${host.commit_limit - host.commit} < ${limits.min_commit_headroom}`,
  );
  assert(host.free_disk >= limits.min_disk, `可用磁盘不足: ${host.free_disk} < ${limits.min_disk}`);
  assert(
    host.cpu_percent <= limits.max_cpu_percent,
    `主机 CPU 占用过高: ${host.cpu_percent}% > ${limits.max_cpu_percent}%`,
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

function run_identity(root, builds, sample_sha256, job) {
  return {
    evidence: root,
    build: builds[job.role].asar_sha256,
    input: sample_sha256,
    role: job.role,
    pair: job.pair,
  };
}

export async function preflight_q6n1(run_manifest, { temp_root, measure_host = host_state } = {}) {
  assert.equal(process.platform, "win32", "Q6-N1 仅支持 Windows");
  assert.equal(run_manifest.protocol, Q6N1_PROTOCOL, "运行清单 protocol 必须是 Q6-N1");
  assert(
    run_manifest.mode === "diagnosis" || run_manifest.mode === "formal",
    "运行清单 mode 必须是 diagnosis 或 formal",
  );
  const approved_temp = await realpath(
    temp_root ?? path.join(process.env.LOCALAPPDATA, "Temp", "opencode"),
  );
  const evidence_root = path.resolve(run_manifest.evidence);
  assert.equal(
    await realpath(path.dirname(evidence_root)),
    approved_temp,
    "证据根须直接位于批准目录 Temp\\opencode",
  );
  assert(
    path.basename(evidence_root).startsWith(Q6N1_EVIDENCE_PREFIX) && !existsSync(evidence_root),
    "必须是全新的 lg-q6n1-* 证据根",
  );

  const verified_assets = await verify_q6n1_assets(
    run_manifest.assets_manifest?.file,
    run_manifest.assets_manifest?.sha256,
    approved_temp,
  );

  const candidate_spec = run_manifest.candidate;
  assert(
    candidate_spec &&
      path.isAbsolute(candidate_spec.root) &&
      SHA_PATTERN.test(candidate_spec.exe_sha256) &&
      SHA_PATTERN.test(candidate_spec.asar_sha256),
    "候选构建声明不完整",
  );
  assert.equal(candidate_spec.builder, "electron-builder", "候选必须由 electron-builder 产出");
  const candidate_root = await realpath(candidate_spec.root);
  assert(
    is_inside_root(candidate_root, approved_temp),
    "候选必须位于批准隔离目录，不能直接使用安装目录或 build\\release",
  );
  const candidate_info = await inspect_deployment(candidate_root);
  assert.equal(candidate_info.exe_sha256, candidate_spec.exe_sha256, "候选 app.exe 哈希不匹配");
  assert.equal(candidate_info.asar_sha256, candidate_spec.asar_sha256, "候选 app.asar 哈希不匹配");
  assert.notEqual(
    candidate_info.asar_sha256,
    verified_assets.u0_info.asar_sha256,
    "候选 app.asar 不得与 U0 相同",
  );

  const resource_comparison = compare_non_asar_resources(
    verified_assets.u0_info.files,
    candidate_info.files,
    candidate_spec.allowed_resource_diffs ?? [],
  );
  assert(
    resource_comparison.runtime_parity_ok,
    `Electron/内置资源发生预期外漂移: ${resource_comparison.runtime_diffs.map((d) => d.file).join(", ")}`,
  );
  assert.equal(
    resource_comparison.unexpected_diffs.length,
    0,
    `存在未声明的非 app.asar 发行文件差异: ${resource_comparison.unexpected_diffs.map((d) => d.file).join(", ")}`,
  );

  const matrix = build_q6n1_matrix({
    scenarios: run_manifest.scenarios ?? SCENARIOS,
    pairs: run_manifest.pairs ?? 1,
  });

  assert(
    ["min_available", "min_commit_headroom", "min_disk", "max_cpu_percent"].every(
      (field) =>
        Number.isSafeInteger(run_manifest.host_limits?.[field]) &&
        run_manifest.host_limits[field] > 0,
    ),
    "host_limits 参数不完整",
  );
  const host = await measure_host(approved_temp);
  require_host(host, run_manifest.host_limits);

  const budget = disk_budget({
    matrix,
    sample_bytes: verified_assets.assets.sample.bytes,
    deployment_bytes: {
      u0: verified_assets.u0_info.staged_bytes,
      candidate: candidate_info.staged_bytes,
    },
    reserves: run_manifest.disk_reserves,
  });
  assert(
    host.free_disk >= budget.required,
    `磁盘空间不足：可用 ${host.free_disk} B，本次矩阵需 ${budget.required} B`,
  );

  const builds = {
    u0: {
      root: verified_assets.u0_root,
      exe_sha256: verified_assets.u0_info.exe_sha256,
      asar_sha256: verified_assets.u0_info.asar_sha256,
      resources_sha256: verified_assets.u0_info.resources_sha256,
      staged_files: verified_assets.u0_info.staged_files,
      staged_bytes: verified_assets.u0_info.staged_bytes,
    },
    candidate: {
      root: candidate_root,
      exe_sha256: candidate_info.exe_sha256,
      asar_sha256: candidate_info.asar_sha256,
      resources_sha256: candidate_info.resources_sha256,
      staged_files: candidate_info.staged_files,
      staged_bytes: candidate_info.staged_bytes,
      builder: candidate_spec.builder,
      note: candidate_spec.note ?? null,
    },
  };

  return {
    evidence_root,
    verified_assets,
    builds,
    resource_comparison: {
      matched: resource_comparison.matched,
      diff_count: resource_comparison.diff_count,
      diffs: resource_comparison.diffs,
      runtime_parity_ok: resource_comparison.runtime_parity_ok,
    },
    matrix,
    host,
    budget,
  };
}

function summarize_single_run(report) {
  const steady_main =
    report.result?.steady?.extended?.main ?? report.result?.steady?.base?.main ?? null;
  const steady_tree =
    report.result?.steady?.extended?.tree ?? report.result?.steady?.base?.tree ?? null;
  const phases_ms = Object.fromEntries(
    Object.entries(report.phases ?? {}).map(([name, entry]) => [
      name,
      Math.round((entry?.ms ?? 0) * 100) / 100,
    ]),
  );
  const latency = report.result?.latency
    ? Object.fromEntries(
        Object.entries(report.result.latency).map(([action, stat_entry]) => [
          action,
          {
            p50_ms: Math.round(stat_entry.median * 100) / 100,
            p95_ms: Math.round(stat_entry.p95 * 100) / 100,
            median_ms: Math.round(stat_entry.median * 100) / 100,
            max_ms: Math.round(stat_entry.max * 100) / 100,
          },
        ]),
      )
    : null;
  return {
    job: report.job,
    status: report.status,
    quit_ms: report.quit_ms != null ? Math.round(report.quit_ms * 100) / 100 : null,
    phases_ms,
    latency,
    steady_state: report.result?.steady?.state ?? null,
    steady_main_median_bytes: steady_main?.median ?? null,
    steady_tree_median_bytes: steady_tree?.median ?? null,
    observed_peak_main_bytes: report.observed_peak?.main?.private_bytes ?? null,
    observed_peak_tree_bytes: report.observed_peak?.tree?.private_bytes ?? null,
    peak_gate: report.peak_gate,
    disk_summary: report.disk_summary,
    residue: report.residue,
    model: report.model,
    sampling_gaps: report.sampling_gaps,
  };
}

export function build_q6n1_summary({ run_manifest, preflight, reports, post_checks }) {
  const runs = reports.map(summarize_single_run);
  const by_key = new Map(
    runs.map((entry) => [`${entry.job.scenario}:p${entry.job.pair}:${entry.job.role}`, entry]),
  );
  const scenarios = [...new Set(preflight.matrix.map((job) => job.scenario))];
  const pairs = [...new Set(preflight.matrix.map((job) => job.pair))];
  const comparisons = [];
  for (const scenario of scenarios) {
    for (const pair of pairs) {
      const u0 = by_key.get(`${scenario}:p${pair}:u0`);
      const cand = by_key.get(`${scenario}:p${pair}:candidate`);
      if (!u0 || !cand) continue;
      const pct = (a, b) =>
        a && a > 0 && b != null ? Math.round(((b - a) / a) * 10000) / 100 : null;
      comparisons.push({
        scenario,
        pair,
        steady_tree_median_bytes: {
          u0: u0.steady_tree_median_bytes,
          candidate: cand.steady_tree_median_bytes,
          delta_bytes:
            u0.steady_tree_median_bytes != null && cand.steady_tree_median_bytes != null
              ? cand.steady_tree_median_bytes - u0.steady_tree_median_bytes
              : null,
          delta_pct: pct(u0.steady_tree_median_bytes, cand.steady_tree_median_bytes),
        },
        observed_peak_tree_bytes: {
          u0: u0.observed_peak_tree_bytes,
          candidate: cand.observed_peak_tree_bytes,
          delta_bytes:
            u0.observed_peak_tree_bytes != null && cand.observed_peak_tree_bytes != null
              ? cand.observed_peak_tree_bytes - u0.observed_peak_tree_bytes
              : null,
          delta_pct: pct(u0.observed_peak_tree_bytes, cand.observed_peak_tree_bytes),
          peak_gate: "unresolved",
        },
        open_ms: {
          u0: u0.phases_ms.open ?? null,
          candidate: cand.phases_ms.open ?? null,
          delta_ms:
            u0.phases_ms.open != null && cand.phases_ms.open != null
              ? Math.round((cand.phases_ms.open - u0.phases_ms.open) * 100) / 100
              : null,
          delta_pct: pct(u0.phases_ms.open, cand.phases_ms.open),
        },
        phases_ms: { u0: u0.phases_ms, candidate: cand.phases_ms },
        latency: scenario === "t1" ? { u0: u0.latency, candidate: cand.latency } : null,
        disk_derived_peak_bytes: {
          u0: u0.disk_summary.peak_derived_bytes,
          candidate: cand.disk_summary.peak_derived_bytes,
          candidate_within_budget: cand.disk_summary.derived_within_budget,
        },
      });
    }
  }
  return {
    protocol: Q6N1_PROTOCOL,
    mode: run_manifest.mode,
    generated_at: new Date().toISOString(),
    evidence_root: preflight.evidence_root,
    assets_manifest_sha256: preflight.verified_assets.assets_manifest_sha256,
    sample_sha256: preflight.verified_assets.assets.sample.sha256,
    profile_sha256: preflight.verified_assets.assets.profile.sha256,
    builds: preflight.builds,
    resource_comparison: preflight.resource_comparison,
    all_runs_valid: runs.every((r) => r.status === "captured" || r.status === "unresolved"),
    all_derived_disk_within_budget: runs.every((r) => r.disk_summary.derived_within_budget),
    post_checks,
    comparisons,
    runs,
  };
}

async function run_single_job({ root, run_manifest, preflight, expected, job, binding }) {
  const dir = path.join(root, `${job.scenario}-p${job.pair}-${job.role}`);
  const project = path.join(dir, "input.lg");
  const build = preflight.builds[job.role];
  const sample_file = preflight.verified_assets.sample_path;
  const sample_sha256 = preflight.verified_assets.assets.sample.sha256;
  const profile = preflight.verified_assets.profile;
  const identity = run_identity(root, preflight.builds, sample_sha256, job);
  const phases = {};
  const disk = [];
  const boundaries = {};
  const report = {
    protocol: Q6N1_PROTOCOL,
    mode: run_manifest.mode,
    job,
    identity,
    phases,
    disk,
    boundaries,
  };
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
    console.log(`[q6n1] starting ${job.scenario} pair=${job.pair} role=${job.role}`);
    await copyFile(sample_file, project);
    assert.equal(await file_sha256(project), sample_sha256, "工程副本哈希与冻结 S1 不一致");
    const ready = await wait_host_ready(root, run_manifest.host_limits);
    report.environment_before = ready.state;
    report.host_settle_wait_ms = ready.settle_wait_ms;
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
    console.log(
      `[q6n1] ${job.scenario} p${job.pair} ${job.role} opened in ${Math.round(phases.open.ms)} ms`,
    );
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
        const elapsed = performance.now() - time;
        phases[name] = { start, end: Date.now(), ms: elapsed };
        console.log(
          `[q6n1] ${job.scenario} p${job.pair} ${job.role} ${name}: ${Math.round(elapsed * 100) / 100} ms`,
        );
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
    if (!stopped) {
      await finish();
      // Verify T2 database integrity and clean WAL shutdown after exit.
      using db = open_immutable(project, { after_exit: true });
      assert.equal(db.prepare("PRAGMA integrity_check(1)").get().integrity_check, "ok");
    }
    assert.equal(host.renderer_queries(), 0, "存在未纳入负载的 renderer 校对请求");
    report.model = host.model_log();
    if (job.scenario === "t1") {
      assert.equal(report.model.requests, 0, "T1 不应访问本地模型桩");
      assert.equal(report.model.unexpected, 0, "T1 存在意外模型请求");
      if (profile.warning_summary) {
        const expected_warning_by_code = Object.fromEntries(
          profile.warning_summary.entries.map(({ code, count }) => [code, count]),
        );
        assert.deepEqual(
          result.reader.warnings,
          {
            total_count: profile.warning_summary.total_count,
            count_by_code: expected_warning_by_code,
          },
          "T1 warningSummary 与独立参考 profile.json 不一致",
        );
      }
    } else {
      assert.equal(report.model.unexpected, 0, "T2 存在意外模型请求");
      assert.equal(report.model.finished, true, "T2 本地模型交互未完成");
      assert.equal(report.model.saw_marker, true, "T2 本地模型未收到工作区标记");
    }
    report.environment_after = await host_state(root);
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
    report.disk_summary = summarize_disk_samples(disk);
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
    report.disk_summary = summarize_disk_samples(disk);
    throw error;
  } finally {
    capture.abort();
    await sampler_disk;
    try {
      await host?.dispose();
    } finally {
      report.residue = await disk_state(dir, project);
      await save_wx(path.join(dir, "result.json"), report);
    }
  }
  assert(
    report.status === "captured" || report.status === "unresolved",
    "测量无效，留证并停止，不自动重试",
  );
  return { result, report };
}

async function main() {
  const [mode, manifest_file, permission] = process.argv.slice(2);
  assert(
    ["--preflight", "--run"].includes(mode) && manifest_file,
    "用法: node buildtools/q6/q6n1.mjs (--preflight | --run) <manifest.json> [manifest_sha256]",
  );
  const run_manifest = await read_json(manifest_file);
  const preflight = await preflight_q6n1(run_manifest);
  console.log(
    JSON.stringify(
      {
        protocol: Q6N1_PROTOCOL,
        mode: run_manifest.mode,
        evidence_root: preflight.evidence_root,
        builds: preflight.builds,
        resource_comparison: preflight.resource_comparison,
        matrix: preflight.matrix,
        host: preflight.host,
        budget: preflight.budget,
      },
      null,
      2,
    ),
  );
  if (mode !== "--run") return;
  assert.equal(
    permission,
    await file_sha256(manifest_file),
    "必须显式传入本次已批准 Q6-N1 运行清单的 SHA-256",
  );

  const root = preflight.evidence_root;
  await mkdir(root);
  const expected = workspace_expected(
    preflight.verified_assets.sample_path,
    preflight.verified_assets.profile.workspace_metadata,
  );
  await save_wx(path.join(root, "manifest.json"), {
    protocol: Q6N1_PROTOCOL,
    run_manifest,
    assets_manifest_sha256: preflight.verified_assets.assets_manifest_sha256,
    builds: preflight.builds,
    resource_comparison: preflight.resource_comparison,
    matrix: preflight.matrix,
    host: preflight.host,
    budget: preflight.budget,
  });

  const baselines = new Map();
  const reports = [];
  for (const job of preflight.matrix) {
    const key = `${job.role}:${job.pair}`;
    const binding =
      job.scenario === "t1"
        ? undefined
        : await read_warning_binding(
            baselines.get(key),
            run_identity(
              root,
              preflight.builds,
              preflight.verified_assets.assets.sample.sha256,
              job,
            ),
            preflight.verified_assets.profile.input_revision,
          );
    const { result, report } = await run_single_job({
      root,
      run_manifest,
      preflight,
      expected,
      job,
      binding,
    });
    reports.push(report);
    if (job.scenario === "t1") {
      const file = path.join(root, `t1-p${job.pair}-${job.role}-warning.json`);
      await save_wx(file, result.binding);
      baselines.set(key, { file, sha256: await file_sha256(file) });
    }
  }

  // Post-run source integrity checks: frozen S1 and sealed U0 must remain untouched.
  const sample_sha_after = await file_sha256(preflight.verified_assets.sample_path);
  assert.equal(
    sample_sha_after,
    preflight.verified_assets.assets.sample.sha256,
    "冻结源样本 S1 在运行后发生变化",
  );
  const u0_asar_after = await file_sha256(
    path.join(preflight.builds.u0.root, "resources", "app.asar"),
  );
  assert.equal(u0_asar_after, preflight.builds.u0.asar_sha256, "封存 U0 app.asar 在运行后发生变化");
  const post_checks = {
    sample_intact: true,
    u0_intact: true,
  };

  const summary = build_q6n1_summary({ run_manifest, preflight, reports, post_checks });
  await save_wx(path.join(root, "summary.json"), summary);
  console.log(`[q6n1] COMPLETE summary -> ${path.join(root, "summary.json")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
