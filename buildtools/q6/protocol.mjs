import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";

export const FROZEN_INPUT = Object.freeze({
  items: 917_793,
  bytes: 347_926_528,
  sha256: "65b613af15f7ae8246877dd47e0ea418170d3aa2d392b481124e46029c6c5769",
});
export const SCENARIOS = Object.freeze(["t1", "t2-cold", "t2-after"]);
export const TIMING = Object.freeze({ main: 50, tree: 100, warmups: 2, repetitions: 30 });

export function pair_plan() {
  return SCENARIOS.flatMap((scenario) =>
    [
      ["u0", "candidate"],
      ["candidate", "u0"],
      ["u0", "candidate"],
    ].flatMap((order, index) => order.map((role) => ({ scenario, pair: index + 1, role }))),
  );
}

export function distribution(samples) {
  assert(samples.length > 0 && samples.every(Number.isFinite), "无有效样本");
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    count: sorted.length,
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
    min: sorted[0],
  };
}

export function summarize_window(samples, done, extended = false, interval = TIMING.tree) {
  assert(Number.isFinite(done) && [TIMING.main, TIMING.tree].includes(interval));
  const start = done + (extended ? 100_000 : 40_000);
  const end = start + 20_000;
  const slots = new Map();
  for (const tick of samples) {
    if (!tick.complete || tick.scheduled_ms < start || tick.scheduled_ms >= end) continue;
    assert(!slots.has(tick.scheduled_ms), "重复计入同一 tick");
    assert(Number.isFinite(tick.at_ms) && Number.isFinite(tick.private_bytes));
    // 迟到的采样不能填补旧槽，也不能算入已经结束的窗口。
    if (
      tick.at_ms >= tick.scheduled_ms &&
      tick.at_ms < Math.min(end, tick.scheduled_ms + interval)
    ) {
      slots.set(tick.scheduled_ms, tick);
    }
  }
  const points = [...slots.values()].sort((a, b) => a.at_ms - b.at_ms);
  const coverage = points.length / ((end - start) / interval);
  const timestamps = [start, ...points.map((tick) => tick.at_ms), end];
  const max_gap_ms = Math.max(...timestamps.slice(1).map((t, i) => t - timestamps[i]));
  const values = points.map((tick) => tick.private_bytes);
  if (coverage < 0.95 || max_gap_ms > 500) {
    return { state: "invalid", start, end, coverage, max_gap_ms };
  }
  const { median, min, max } = distribution(values);
  const x = points.map((tick) => (tick.at_ms - start) / 10_000);
  const mean_x = x.reduce((a, b) => a + b, 0) / x.length;
  const mean_y = values.reduce((a, b) => a + b, 0) / x.length;
  const slope_10s =
    x.reduce((sum, value, i) => sum + (value - mean_x) * (values[i] - mean_y), 0) /
    x.reduce((sum, value) => sum + (value - mean_x) ** 2, 0);
  const range = max - min;
  return {
    state:
      median > 0 && range <= median * 0.05 && Math.abs(slope_10s) <= median * 0.01
        ? "stable"
        : "unstable",
    start,
    end,
    coverage,
    max_gap_ms,
    median,
    range,
    slope_10s,
  };
}

export async function observe_steady({ done, wait_until, read_samples }) {
  const at = async (extended) => {
    await wait_until(done + (extended ? 120_000 : 60_000));
    const { tree, main } = await read_samples();
    return {
      tree: summarize_window(tree, done, extended),
      main: summarize_window(main, done, extended, TIMING.main),
    };
  };
  const base = await at(false);
  if (base.tree.state === "invalid" || base.main.state === "invalid")
    return { state: "invalid", base };
  if (base.tree.state === "stable" && base.main.state === "stable")
    return { state: "stable", base };
  const extended = await at(true);
  const state = [extended.tree.state, extended.main.state];
  return {
    state: state.includes("invalid")
      ? "invalid"
      : state.every((s) => s === "stable")
        ? "stable"
        : "unresolved",
    base,
    extended,
  };
}

export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}

export function digest(value) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

export async function file_sha256(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

export function warning_binding(identity, warning, revision) {
  // Scope root and build explicitly; round-number alone can't identify a warning baseline.
  const key = {
    evidence: identity.evidence,
    role: identity.role,
    pair: identity.pair,
    build: identity.build,
    input: identity.input,
    revision,
  };
  assert(
    [key.evidence, key.role, key.build, key.input].every(
      (s) => typeof s === "string" && s.length > 0,
    ),
  );
  assert(Number.isSafeInteger(key.pair) && key.pair > 0);
  assert(
    ["items", "quality", "proofreading"].every((name) => Number.isSafeInteger(revision?.[name])),
  );
  return { key, warning, sha256: digest({ key, warning }) };
}

export function require_warning_binding(binding, identity, revision) {
  const expected = warning_binding(identity, binding?.warning, revision);
  assert.equal(
    binding?.sha256,
    expected.sha256,
    "警告基线并非同证据根、角色、构建和输入修订，或内容已改变",
  );
  assert.deepEqual(binding.key, expected.key);
  return binding.warning;
}

export async function read_warning_binding(entry, identity, revision) {
  assert(entry, "缺少本轮已完成的 T1 警告基线");
  // Hash the same bytes that will be decoded, not a separate read of the path.
  const bytes = await readFile(entry.file);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    entry.sha256,
    "T1 基线文件哈希不一致",
  );
  const binding = JSON.parse(bytes);
  require_warning_binding(binding, identity, revision);
  return binding;
}
