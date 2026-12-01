import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  digest,
  distribution,
  SCENARIOS,
  TIMING,
  warning_binding,
  require_warning_binding,
} from "./protocol.mjs";

const QUERY = "/api/proofreading/query";
const ACTIONS = Object.freeze([
  "window",
  "row_ids_range",
  "row_index",
  "items_by_row_ids",
  "context",
  "filter_panel",
  "filter",
]);

function pick_revision(result) {
  const r = result.sectionRevisions;
  const result_revision = { items: r?.items, quality: r?.quality, proofreading: r?.proofreading };
  assert(Object.values(result_revision).every(Number.isSafeInteger), "校对响应不含完整修订");
  return result_revision;
}

function summarize_warning(reply) {
  const { total_count, entries } = reply.warningSummary;
  const count_by_code = Object.fromEntries(entries.map(({ code, count }) => [code, count]));
  assert.equal(Object.keys(count_by_code).length, entries.length);
  assert(Object.values(count_by_code).every((n) => Number.isSafeInteger(n) && n > 0));
  assert.equal(
    Object.values(count_by_code).reduce((sum, count) => sum + count, 0),
    total_count,
  );
  return { total_count, count_by_code };
}

export async function run_workload({
  scenario,
  identity,
  request,
  timed,
  observe,
  action_profile,
  workspace,
  binding,
  verify_saved,
}) {
  assert(SCENARIOS.includes(scenario));
  const query = (action, fields = {}) => request(QUERY, { action, ...fields });
  const measure = (name, operation) => timed(name, operation);
  const result = { scenario, identity };
  // Neither cold workspace nor its reset can touch proofreading before the production export.
  if (scenario === "t2-cold") {
    assert(workspace, "缺少本地确定性工作区驱动");
    const warning = require_warning_binding(binding, identity, action_profile.input_revision);
    const exported = await measure("workspace_export", () => workspace.export());
    result.steady = await observe("workspace_export");
    result.workspace = await workspace.verify(exported, warning);
    await measure("workspace_reset", () => workspace.reset(exported));
    return result;
  }

  const sync = await measure("sync", () => query("sync"));
  const filters = sync.defaultFilters;
  const revision = pick_revision(sync);
  if (action_profile.input_revision)
    assert.deepEqual(revision, action_profile.input_revision, "打开后输入修订与预冻结值不同");
  assert(filters && Array.isArray(sync.syncState?.files), "校对同步响应不完整");
  const list_query = {
    filters,
    keyword: "",
    scope: "all",
    is_regex: false,
    sort_state: null,
    window_count: action_profile.window_count,
  };
  const { view } = await measure("first_list", () => query("list", { query: list_query }));
  const members = view.window_rows.map((row) => row.row_id);
  assert(members.length > 0 && members.every((id) => typeof id === "string"));
  const first = await measure("first_window", () =>
    query("window", { view_id: view.view_id, start: 0, count: list_query.window_count }),
  );
  assert.deepEqual(
    first.window.rows.map((row) => row.row_id),
    members,
  );
  const warning = await measure("warning_summary", () => query("warning_summary"));
  assert.deepEqual(pick_revision(warning), revision);
  const summary = summarize_warning(warning);
  const panel = await measure("first_panel", () => query("filter_panel", { filters }));
  assert(Array.isArray(panel.filterPanel?.available_outcomes));
  result.reader = {
    rows: view.row_count,
    first_ids_sha: digest(members),
    warnings: summary,
    revision,
  };

  if (scenario === "t2-after") {
    assert(workspace, "缺少本地确定性工作区驱动");
    const expected = require_warning_binding(binding, identity, revision);
    assert.deepEqual(summary, expected, "同一未编辑输入的 reader 警告与 T1 基线不同");
    const exported = await measure("workspace_export", () => workspace.export());
    result.steady = await observe("workspace_export");
    result.workspace = await workspace.verify(exported, expected);
    await measure("workspace_reset", () => workspace.reset(exported));
    return result;
  }

  // Freeze cases before the run; no data-dependent tuning after looking at latencies.
  const cases = action_profile.hot;
  assert.deepEqual(Object.keys(cases).sort(), [...ACTIONS].sort());
  result.latency = {};
  for (const action of ACTIONS) {
    assert.equal(cases[action].length, TIMING.repetitions + TIMING.warmups);
    const samples = [];
    for (const [index, spec] of cases[action].entries()) {
      const { parameters, expected } = spec;
      assert(expected && Object.keys(expected).length > 0, "热查询缺少独立的命中校验");
      const body = {
        ...(["window", "row_ids_range", "row_index"].includes(action)
          ? { view_id: view.view_id }
          : {}),
        ...parameters,
      };
      const start = performance.now();
      const response = await query(action === "filter" ? "list" : action, body);
      const elapsed = performance.now() - start;
      for (const [field, value] of Object.entries(expected)) {
        assert.deepEqual(
          field.split(".").reduce((data, key) => data?.[key], response),
          value,
          `查询结果不匹配: ${action}.${field}`,
        );
      }
      if (index >= TIMING.warmups) samples.push(elapsed);
    }
    result.latency[action] = { samples, ...distribution(samples) };
  }

  const changes = action_profile.save;
  assert(Array.isArray(changes) && changes.length > 0);
  assert(
    changes.every(({ item_id, dst }) => Number.isSafeInteger(item_id) && typeof dst === "string"),
  );
  const membership = async (active) => {
    const hash = createHash("sha256").update("[");
    const batch = 4096;
    for (let start = 0; start < active.row_count; start += batch) {
      const count = Math.min(batch, active.row_count - start);
      const { row_ids } = await query("row_ids_range", { view_id: active.view_id, start, count });
      assert.equal(row_ids.length, count);
      hash.update(start === 0 ? "" : ",").update(JSON.stringify(row_ids).slice(1, -1));
    }
    return hash.update("]").digest("hex");
  };
  // The separately frozen canonical membership must not be generated from the run being checked.
  // The filter sequence can replace the active view. Capture the default again before saving.
  const { view: before_save } = await measure("pre_save_view", () =>
    query("list", { query: list_query }),
  );
  assert.deepEqual(
    before_save.window_rows.map((row) => row.row_id),
    members,
  );
  if (action_profile.default_ids_sha)
    assert.equal(await membership(before_save), action_profile.default_ids_sha);
  const save_positions = await Promise.all(
    changes.map(async ({ item_id }) => {
      const { row_index } = await query("row_index", {
        view_id: before_save.view_id,
        row_id: String(item_id),
      });
      assert(
        Number.isSafeInteger(row_index) && row_index >= 0 && row_index < before_save.row_count,
      );
      return row_index;
    }),
  );
  await measure("save", () =>
    request("/api/proofreading/items/update", {
      changes,
      expected_section_revisions: { items: revision.items, proofreading: revision.proofreading },
    }),
  );
  await measure("post_save_verify", async () => {
    const read_old = (start, count) =>
      query("window", { view_id: before_save.view_id, start, count });
    const old = await read_old(0, list_query.window_count);
    assert.equal(old.window.view_id, before_save.view_id);
    assert.equal(old.window.row_count, before_save.row_count);
    assert.deepEqual(
      old.window.rows.map((row) => row.row_id),
      members,
    );
    for (const [index, { item_id, dst }] of changes.entries()) {
      const { window } = await read_old(save_positions[index], 1);
      assert.equal(window.view_id, before_save.view_id);
      assert.equal(window.rows[0]?.row_id, String(item_id));
      assert.equal(window.rows[0]?.item?.dst, dst, "旧视图没有读到新译文");
    }
    if (action_profile.default_ids_sha)
      assert.equal(await membership(before_save), action_profile.default_ids_sha);
    const reread = await measure("saved_rows", () =>
      query("items_by_row_ids", { row_ids: changes.map(({ item_id }) => String(item_id)) }),
    );
    assert.deepEqual(
      new Map(reread.rows.map((row) => [row.item_id, row.dst])),
      new Map(changes.map((row) => [row.item_id, row.dst])),
    );
    const search = await measure("saved_marker_list", () =>
      query("list", {
        query: { ...list_query, keyword: action_profile.marker, scope: "dst" },
      }),
    );
    assert.equal(search.view.row_count, changes.length);
    assert.deepEqual(
      search.view.window_rows.map((row) => row.row_id).sort(),
      changes.map((row) => String(row.item_id)).sort(),
    );
    if (action_profile.post_save_default_ids_sha) {
      const { view: updated } = await query("list", { query: list_query });
      assert.equal(await membership(updated), action_profile.post_save_default_ids_sha);
    }
  });
  result.steady = await observe("post_save_verify");
  await verify_saved(changes); // Compare persistent data after normal exit; this hook owns shutdown.
  result.binding = warning_binding(identity, summary, revision);
  return result;
}
