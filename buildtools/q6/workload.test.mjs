import { expect, it, vi } from "vitest";
import { warning_binding } from "./protocol.mjs";
import { run_workload } from "./workload.mjs";

const identity = {
  evidence: "smoke",
  build: "test-build",
  input: "test-input",
  role: "u0",
  pair: 1,
};
const revision = { items: 1, quality: 0, proofreading: 2 };
const warning = { total_count: 0, count_by_code: {} };
const binding = warning_binding(identity, warning, revision);

it.each(["t2-cold", "t2-after"])("%s 只在规定入口导出，完成后验证并重置", async (scenario) => {
  const actions = [];
  const request = vi.fn(async (_path, { action }) => {
    const row = { row_id: "1" };
    return {
      sync: { defaultFilters: {}, syncState: { files: [] }, sectionRevisions: revision },
      list: { view: { view_id: "v", window_rows: [row], row_count: 1 } },
      window: { window: { rows: [row] } },
      warning_summary: {
        warningSummary: { total_count: 0, entries: [] },
        sectionRevisions: revision,
      },
      filter_panel: { filterPanel: { available_outcomes: [] } },
    }[action];
  });
  const exported = { root: "own workspace" };
  const workspace = { export: vi.fn(() => exported), verify: vi.fn(), reset: vi.fn() };
  const options = {
    scenario,
    identity,
    request,
    workspace,
    binding,
    action_profile: { input_revision: revision, window_count: 1 },
    async timed(name, fn) {
      actions.push(name);
      return fn();
    },
    observe(phase) {
      actions.push(`observe:${phase}`);
    },
  };
  await run_workload(options);
  const calls =
    scenario === "t2-cold" ? [] : ["sync", "list", "window", "warning_summary", "filter_panel"];
  expect(request.mock.calls.map(([, { action }]) => action)).toEqual(calls);
  expect(actions.slice(-3)).toEqual([
    "workspace_export",
    "observe:workspace_export",
    "workspace_reset",
  ]);
  expect(workspace.verify).toHaveBeenCalledWith(exported, warning);
  expect(workspace.reset).toHaveBeenCalledWith(exported);

  workspace.export.mockClear();
  await expect(
    run_workload({ ...options, identity: { ...identity, build: "other" } }),
  ).rejects.toThrow("基线");
  expect(workspace.export).not.toHaveBeenCalled();
});
