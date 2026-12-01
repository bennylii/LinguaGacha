// A disposable fixture only. This command cannot take a project path or start a formal run.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { freemem } from "node:os";
import { start_app } from "./electron.mjs";
import { open_immutable, verify_saved_rows, workspace_expected } from "./fixture.mjs";
import { file_sha256, read_warning_binding, SCENARIOS, TIMING } from "./protocol.mjs";
import { run_workload } from "./workload.mjs";
import { create_workspace_driver } from "./workspace.mjs";

const [deployment_arg, label, only] = process.argv.slice(2);
assert(deployment_arg && /^[a-z0-9-]+$/u.test(label) && (!only || SCENARIOS.includes(only)));
const temp = await realpath(path.join(process.env.LOCALAPPDATA, "Temp", "opencode"));
const deployment = await realpath(deployment_arg);
assert(
  deployment.toLowerCase().startsWith(`${temp.toLowerCase()}${path.sep}`),
  "只能使用已隔离的发行副本",
);
function require_headroom() {
  const available = freemem() / 1024 ** 3;
  assert(
    available >= 1.5,
    `主机压力过高，暂停小样本验证（可用 ${(available * 1024).toFixed(1)} MiB，要求 ≥1536 MiB）`,
  );
}
require_headroom();
const root = await mkdtemp(path.join(temp, `lg-q6-driver-smoke-${label}-`));
console.log(`SMOKE evidence: ${root}`);
const fixture = path.join(root, "fixture.lg");
const src = path.join(root, "fixture.txt");
const texts = ["The first sentence.", "Another distinct sentence.", "Last fixture phrase."];
await writeFile(src, texts.join("\n"));
const seed_dir = path.join(root, "seed");
await mkdir(seed_dir);
const seed = await start_app(seed_dir, path.resolve(deployment), { sample: false });
try {
  await seed.request("/api/session/project/create", {
    path: fixture,
    source_paths: [src],
    languages: { source_language: "EN", target_language: "ZH" },
  });
  await seed.request("/api/session/project/close", {});
  await seed.quit();
} finally {
  await seed.dispose();
}

const metadata = { source_language: "EN", target_language: "ZH" };
const expected = workspace_expected(fixture, metadata);
const input = await file_sha256(fixture);
const build = await file_sha256(path.join(deployment, "resources", "app.asar"));
const identity = { evidence: path.basename(root), build, input, role: label, pair: 1 };
const repeat = (parameters, expected_result) =>
  Array.from({ length: TIMING.warmups + TIMING.repetitions }, () => ({
    parameters,
    expected: expected_result,
  }));
const profile = {
  window_count: 3,
  marker: "Q6SMOKEMARKER",
  save: [{ item_id: 1, dst: "Q6SMOKEMARKER" }],
  hot: {
    window: repeat({ start: 0, count: 3 }, { "window.row_count": 3 }),
    row_ids_range: repeat({ start: 0, count: 3 }, { row_ids: ["1", "2", "3"] }),
    row_index: repeat({ row_id: "2" }, { row_index: 1 }),
    items_by_row_ids: repeat({ row_ids: ["2"] }, { "rows.0.item_id": 2 }),
    context: repeat({ row_id: "2" }, { "rows.length": 3 }),
    filter_panel: repeat({}, { "filterPanel.glossary_term_entries.length": 0 }),
    filter: repeat(
      { query: { filters: { outcomes: ["NONE"], files: { mode: "default" } }, window_count: 3 } },
      { "view.row_count": 3 },
    ),
  },
};
assert.equal(expected.count, 3);

let baseline;
let input_revision;
const results = [];
for (const scenario of SCENARIOS) {
  if (only && scenario !== "t1" && scenario !== only) continue;
  require_headroom();
  const dir = path.join(root, scenario);
  const project = path.join(dir, "project.lg");
  const binding =
    scenario === "t1" ? undefined : await read_warning_binding(baseline, identity, input_revision);
  await mkdir(dir);
  await copyFile(fixture, project);
  assert.equal(await file_sha256(project), input);
  const host = await start_app(dir, path.resolve(deployment), { project, sample: false });
  let closed = false;
  try {
    const actions = [];
    const timed = async (name, use) => {
      actions.push(name);
      return use();
    };
    const workspace = create_workspace_driver({ ...host, expected, timeout_ms: 10_000 });
    const result = await run_workload({
      scenario,
      identity,
      request: host.request,
      timed,
      observe: (phase) => ({ phase, smoke: true, no_performance_claim: true }),
      action_profile: { ...profile, input_revision },
      binding,
      workspace,
      async verify_saved(changes) {
        await host.request("/api/session/project/close", {});
        await host.quit();
        closed = true;
        using db = open_immutable(project, { after_exit: true });
        verify_saved_rows(db, changes);
      },
    });
    assert.equal(host.renderer_queries(), 0, "渲染器触碰了校对负载");
    if (scenario === "t1") {
      const file = path.join(dir, "warning-baseline.json");
      await writeFile(file, JSON.stringify(result.binding), { flag: "wx" });
      baseline = { file, sha256: await file_sha256(file) };
      input_revision = result.binding.key.revision;
    } else
      assert.deepEqual(host.model_log(), {
        ...host.model_log(),
        requests: 2,
        finished: true,
        saw_marker: true,
        unexpected: 0,
      });
    if (!closed) await host.quit();
    await writeFile(path.join(dir, "smoke.json"), JSON.stringify({ actions, ...result }, null, 2));
    results.push({ scenario, model: host.model_log() });
    console.log(JSON.stringify(results.at(-1)));
  } finally {
    await host.dispose();
  }
}
await writeFile(path.join(root, "result.json"), JSON.stringify(results, null, 2));
