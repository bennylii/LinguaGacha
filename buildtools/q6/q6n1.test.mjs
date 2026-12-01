import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { file_sha256, FROZEN_INPUT } from "./protocol.mjs";
import {
  build_q6n1_matrix,
  build_q6n1_summary,
  compare_non_asar_resources,
  inspect_deployment,
  preflight_q6n1,
  Q6N1_PROTOCOL,
  Q6N1_SCHEMA_V2_DERIVED_DISK_LIMIT_BYTES,
  summarize_disk_samples,
} from "./q6n1.mjs";

async function create_fake_deployment(root, overrides = {}) {
  const base_files = {
    "app.exe": "exe-v0",
    "version.txt": "0.0.0",
    "electron.dll": "dll-v0",
    "locales/en-US.pak": "en-pak-v0",
    "resources/app.asar": "asar-u0",
    "resources/pdf-print.css": "body{}",
    "resources/builtin/skill.md": "skill-v0",
    "resources/fonts/font.woff2": "font-v0",
    "resources/workspace/bootstrap.mjs": "ws-v0",
    "cli.exe": "cli-v0",
    ...overrides,
  };
  for (const [relative, content] of Object.entries(base_files)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
  return inspect_deployment(root);
}

async function create_fake_sample(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL);");
    db.prepare("INSERT INTO items (id, data) VALUES (?, ?)").run(
      1,
      JSON.stringify({ src: "a", dst: "b" }),
    );
    db.prepare("INSERT INTO items (id, data) VALUES (?, ?)").run(
      2,
      JSON.stringify({ src: "c", dst: "d" }),
    );
  } finally {
    db.close();
  }
}

describe("Q6-N1 独立驱动", () => {
  it("按场景优先与 AB/BA/AB 交替构造诊断与正式矩阵，并强制 T2 先配对 T1", () => {
    expect(build_q6n1_matrix({ scenarios: ["t2-cold", "t1"], pairs: 1 })).toEqual([
      { scenario: "t1", pair: 1, role: "u0" },
      { scenario: "t1", pair: 1, role: "candidate" },
      { scenario: "t2-cold", pair: 1, role: "u0" },
      { scenario: "t2-cold", pair: 1, role: "candidate" },
    ]);

    const formal = build_q6n1_matrix({ pairs: 3 });
    expect(formal).toHaveLength(18);
    expect(formal.slice(0, 6).map((j) => `${j.pair}:${j.role}`)).toEqual([
      "1:u0",
      "1:candidate",
      "2:candidate",
      "2:u0",
      "3:u0",
      "3:candidate",
    ]);

    expect(() => build_q6n1_matrix({ scenarios: ["t2-cold"], pairs: 1 })).toThrow(/配套 T1/);
    expect(() => build_q6n1_matrix({ scenarios: ["t1", "t1"], pairs: 1 })).toThrow(/重复场景/);
    expect(() => build_q6n1_matrix({ scenarios: ["t1"], pairs: 0 })).toThrow(/正整数/);
  });

  it("非 app.asar 资源比对允许显式声明的源码产物差异，但拒绝未声明差异与运行时/内置资产漂移", () => {
    const u0 = {
      "electron.dll": "aaa",
      "locales/zh-CN.pak": "bbb",
      "resources/builtin/a.md": "ccc",
      "resources/fonts/a.woff2": "ddd",
      "resources/pdf-print.css": "eee",
      "version.txt": "fff",
      "cli.exe": "111",
      "resources/workspace/bootstrap.mjs": "222",
    };

    const identical = compare_non_asar_resources(u0, { ...u0 });
    expect(identical.matched).toBe(true);
    expect(identical.runtime_parity_ok).toBe(true);
    expect(identical.unexpected_diffs).toEqual([]);

    const declared = compare_non_asar_resources(
      u0,
      { ...u0, "cli.exe": "999", "resources/workspace/bootstrap.mjs": "888" },
      ["cli.exe", "resources/workspace/bootstrap.mjs"],
    );
    expect(declared.matched).toBe(false);
    expect(declared.diff_count).toBe(2);
    expect(declared.unexpected_diffs).toEqual([]);
    expect(declared.runtime_parity_ok).toBe(true);

    const undeclared = compare_non_asar_resources(u0, { ...u0, "cli.exe": "999" }, []);
    expect(undeclared.unexpected_diffs.map((d) => d.file)).toEqual(["cli.exe"]);

    const runtime_drift = compare_non_asar_resources(
      u0,
      { ...u0, "resources/builtin/a.md": "zzz" },
      ["resources/builtin/a.md"],
    );
    expect(runtime_drift.runtime_parity_ok).toBe(false);
    expect(runtime_drift.runtime_diffs.map((d) => d.file)).toEqual(["resources/builtin/a.md"]);
  });

  it("磁盘统计按 768 MiB schema v2 上限汇总派生缓存与临时盘量", () => {
    const ok = summarize_disk_samples([
      {
        main: 300_000_000,
        wal: 10_000,
        shm: 32_768,
        journal: null,
        temp: 20_000_000,
        query_cache: 150_000_000,
        workspace: 0,
      },
      {
        main: 300_000_000,
        wal: 50_000,
        shm: 32_768,
        journal: null,
        temp: 40_000_000,
        query_cache: 200_000_000,
        workspace: 500_000_000,
      },
    ]);
    expect(ok.limit_bytes).toBe(Q6N1_SCHEMA_V2_DERIVED_DISK_LIMIT_BYTES);
    expect(ok.peak_derived_bytes).toBe(240_000_000);
    expect(ok.peak_workspace_bytes).toBe(500_000_000);
    expect(ok.derived_within_budget).toBe(true);

    const over = summarize_disk_samples([
      {
        main: 300_000_000,
        wal: 0,
        shm: 0,
        journal: null,
        temp: 100_000_000,
        query_cache: 750_000_000,
        workspace: 0,
      },
    ]);
    expect(over.derived_within_budget).toBe(false);
  });

  it("preflight 校验 Q6-N1 资产清单、候选哈希与隔离边界，拒绝冒用 Q6-0 协议", async () => {
    const temp_root = await mkdtemp(path.join(tmpdir(), "q6n1-test-"));
    try {
      const assets_dir = path.join(temp_root, "assets");
      const u0_dir = path.join(assets_dir, "u0-win-unpacked");
      const cand_dir = path.join(temp_root, "candidate-win-unpacked");
      await mkdir(assets_dir, { recursive: true });

      const sample_file = path.join(assets_dir, "s1.lg");
      await create_fake_sample(sample_file);
      const sample_sha = await file_sha256(sample_file);
      const sample_bytes = (await readFile(sample_file)).byteLength;

      const u0_info = await create_fake_deployment(u0_dir);
      const cand_info = await create_fake_deployment(cand_dir, {
        "app.exe": "exe-cand",
        "resources/app.asar": "asar-cand",
        "cli.exe": "cli-cand",
      });

      const profile_file = path.join(assets_dir, "profile.json");
      const profile = {
        sample_sha256: sample_sha,
        input_revision: { items: 1, quality: 1, proofreading: 1 },
        default_ids_sha: "a".repeat(64),
        post_save_default_ids_sha: "b".repeat(64),
        workspace_metadata: { name: "test" },
        save: [
          { item_id: 1, dst: "x1" },
          { item_id: 2, dst: "x2" },
          { item_id: 3, dst: "x3" },
        ],
        marker: "M",
      };
      await writeFile(profile_file, JSON.stringify(profile), "utf8");
      const profile_sha = await file_sha256(profile_file);

      const assets_manifest_file = path.join(assets_dir, "q6n1-assets-manifest.json");
      await writeFile(
        assets_manifest_file,
        JSON.stringify({
          protocol: Q6N1_PROTOCOL,
          u0: {
            sealed_root: u0_dir,
            exe_sha256: u0_info.exe_sha256,
            asar_sha256: u0_info.asar_sha256,
            resources_sha256: u0_info.resources_sha256,
          },
          sample: {
            file: sample_file,
            bytes: sample_bytes,
            sha256: sample_sha,
            items: 2,
            input_revision: profile.input_revision,
          },
          profile: {
            file: profile_file,
            sha256: profile_sha,
          },
        }),
        "utf8",
      );
      const assets_manifest_sha = await file_sha256(assets_manifest_file);

      const run_manifest = {
        protocol: Q6N1_PROTOCOL,
        mode: "diagnosis",
        evidence: path.join(temp_root, "lg-q6n1-diag-test"),
        scenarios: ["t1", "t2-cold"],
        pairs: 1,
        assets_manifest: {
          file: assets_manifest_file,
          sha256: assets_manifest_sha,
        },
        candidate: {
          root: cand_dir,
          builder: "electron-builder",
          exe_sha256: cand_info.exe_sha256,
          asar_sha256: cand_info.asar_sha256,
          allowed_resource_diffs: ["cli.exe"],
        },
        host_limits: {
          min_available: 1024,
          min_commit_headroom: 1024,
          min_disk: 1024,
          max_cpu_percent: 90,
        },
        disk_reserves: {
          retained_per_run: 1024,
          active_run_extra: 1024,
          free_floor: 1024,
        },
      };

      const fake_host = async () => ({
        time: Date.now(),
        available: 4 * 1024 ** 3,
        commit: 1024 ** 3,
        commit_limit: 8 * 1024 ** 3,
        free_disk: 50 * 1024 ** 3,
        cpu_percent: 10,
      });

      const result = await preflight_q6n1(run_manifest, {
        temp_root,
        measure_host: fake_host,
      });
      expect(result.matrix).toHaveLength(4);
      expect(result.resource_comparison.diff_count).toBe(1);
      expect(result.resource_comparison.runtime_parity_ok).toBe(true);

      await expect(
        preflight_q6n1(
          { ...run_manifest, protocol: "Q6-0/2026-11-17" },
          { temp_root, measure_host: fake_host },
        ),
      ).rejects.toThrow(/Q6-N1/);

      await expect(
        preflight_q6n1(
          {
            ...run_manifest,
            candidate: { ...run_manifest.candidate, allowed_resource_diffs: [] },
          },
          { temp_root, measure_host: fake_host },
        ),
      ).rejects.toThrow(/未声明的非 app\.asar/);
    } finally {
      await rm(temp_root, { recursive: true, force: true });
    }
  });

  it("summary 汇总使用 distribution.median 输出 p50_ms 与配对内存/磁盘对比", () => {
    const fake_report = (role, tree_median, filter_median, filter_p95, derived_peak) => ({
      job: { scenario: "t1", pair: 1, role },
      status: "captured",
      quit_ms: 300,
      phases: { open: { ms: role === "u0" ? 10_000 : 10_500 } },
      observed_peak: {
        main: { private_bytes: 500_000_000 },
        tree: { private_bytes: role === "u0" ? 2_000_000_000 : 1_200_000_000 },
      },
      peak_gate: "unresolved",
      disk_summary: {
        peak_derived_bytes: derived_peak,
        derived_within_budget: derived_peak <= Q6N1_SCHEMA_V2_DERIVED_DISK_LIMIT_BYTES,
      },
      residue: { wal: null },
      model: { requests: 0, unexpected: 0 },
      sampling_gaps: {},
      result: {
        steady: {
          state: "stable",
          base: {
            main: { median: 400_000_000 },
            tree: { median: tree_median },
          },
        },
        latency: {
          filter: { median: filter_median, p95: filter_p95, max: filter_p95 * 1.2 },
        },
      },
    });

    const summary = build_q6n1_summary({
      run_manifest: { mode: "diagnosis" },
      preflight: {
        evidence_root: "C:\\temp\\lg-q6n1-diag-test",
        verified_assets: {
          assets_manifest_sha256: "a".repeat(64),
          assets: {
            sample: { sha256: "b".repeat(64) },
            profile: { sha256: "c".repeat(64) },
          },
        },
        builds: { u0: {}, candidate: {} },
        resource_comparison: { matched: true, diff_count: 0, diffs: [], runtime_parity_ok: true },
        matrix: [
          { scenario: "t1", pair: 1, role: "u0" },
          { scenario: "t1", pair: 1, role: "candidate" },
        ],
      },
      reports: [
        fake_report("u0", 1_000_000_000, 68.14, 102.63, 200_000),
        fake_report("candidate", 600_000_000, 745.16, 3618.19, 500_000_000),
      ],
      post_checks: { sample_intact: true, u0_intact: true },
    });

    expect(summary.all_runs_valid).toBe(true);
    expect(summary.all_derived_disk_within_budget).toBe(true);
    expect(summary.comparisons).toHaveLength(1);
    expect(summary.comparisons[0].steady_tree_median_bytes.delta_pct).toBe(-40);
    expect(summary.comparisons[0].latency.u0.filter.p50_ms).toBe(68.14);
    expect(summary.comparisons[0].latency.candidate.filter.p50_ms).toBe(745.16);
  });

  it("保持原 Q6-0 formal.mjs 锁定边界未被修改", async () => {
    const formal_source = await readFile(path.join(import.meta.dirname, "formal.mjs"), "utf8");
    expect(formal_source).toContain('manifest.protocol, "Q6-0/2026-11-17"');
    expect(formal_source).toContain("FROZEN_INPUT");
    expect(formal_source).toContain("require_formal_readiness()");
    expect(FROZEN_INPUT.sha256).toBe(
      "65b613af15f7ae8246877dd47e0ea418170d3aa2d392b481124e46029c6c5769",
    );
  });
});
