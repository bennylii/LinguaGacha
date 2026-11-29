import { describe, expect, it } from "vitest";
import { create_item, build_project_item_public_record } from "../../domain/item";
import {
  create_empty_agent_workspace_intent_batch,
  project_agent_workspace_item,
} from "../project/agent-workspace-write";
import { AgentProofreadingProgress } from "./agent-proofreading-progress";

const item = (id: number) =>
  build_project_item_public_record(
    create_item({
      id,
      src: `原文${id}`,
      dst: `译文${id}`,
      status: "PROCESSED",
      file_path: "review.txt",
      row: id,
    }),
  );

describe("AgentProofreadingProgress", () => {
  it("重发计入两次上限，只结算已发出的条目，耗尽后仍保留后续条目", () => {
    const progress = new AgentProofreadingProgress([1, 2]);
    progress.freeze([item(1), item(2)]);
    expect(() => progress.record(1, "keep")).toThrow();
    expect(progress.next()).toMatchObject({ status: "unit", item_id: 1, attempt: 1 });
    expect(() => progress.record(3, "keep")).toThrow();
    expect(() => progress.record(1, "change")).toThrow();
    expect(progress.next()).toMatchObject({ status: "unit", item_id: 1, attempt: 2 });
    expect(progress.next()).toMatchObject({ status: "exhausted", item_id: 1, attempt: 2 });
    expect(() => progress.record(1, "keep")).toThrow();
    expect(progress.record(1, "unresolved")).toMatchObject({
      covered_count: 1,
      unresolved_count: 1,
    });
    expect(progress.record(1, "unresolved")).toMatchObject({ covered_count: 1 });
    expect(progress.after_round()).toBe(true);
    expect(progress.next()).toMatchObject({ status: "unit", item_id: 2, attempt: 1 });
    expect(progress.after_round()).toBe(false);
    expect(progress.next()).toMatchObject({ status: "stopped", stop_reason: "no_progress" });
  });

  it("仅接受当次发放项的译文修改；被动状态变化不能充当回执", () => {
    const rows = [item(1), item(2)];
    const progress = new AgentProofreadingProgress([1, 2]);
    progress.freeze(rows);
    progress.next();
    const current = rows[0]!;
    const fp = String(project_agent_workspace_item(current).fp);
    const intent = { line: 1, item_id: 1, fp, update: { dst: "新译文" } };
    const batch = { ...create_empty_agent_workspace_intent_batch(), items: [intent] };
    expect(() => progress.check_write({ ...batch, items: [{ ...intent, item_id: 2 }] })).toThrow();
    expect(() =>
      progress.check_write({ ...batch, items: [{ ...intent, update: { status: "NONE" } }] }),
    ).toThrow();
    progress.check_write(batch);
    progress.commit([
      { item_id: 1, current, next: { ...current, status: "NONE" }, patch: { status: "NONE" } },
    ]);
    expect(() => progress.record(1, "change")).toThrow();
    const next = { ...current, dst: "新译文" };
    progress.commit([{ item_id: 1, current, next, patch: { dst: "新译文" } }]);
    progress.verify([next, rows[1]!]);
    expect(progress.next()).toMatchObject({
      status: "confirm_change",
      confirmed_write_count: 1,
      covered_count: 0,
    });
    expect(() => progress.check_write(batch)).toThrow();
    expect(progress.record(1, "change")).toMatchObject({ covered_count: 1 });
    progress.verify([next]);
    expect(progress.next()).toMatchObject({
      status: "stopped",
      stop_reason: "drift",
      covered_count: 1,
    });
  });
});
