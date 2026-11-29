import { expect, it } from "vitest";
import {
  abandonInProgress,
  buildReviewPlan,
  createReviewProgress,
  nextReviewUnit,
  summarizeReviewProgress,
} from "../builtin/skills/proofreading/scripts/review-progress.mjs";

function create_progress(...attempts) {
  const entries = attempts.map((_, index) => ({
    item_id: index + 1,
    file_path: "synthetic.txt",
    row_number: index + 1,
    status: "PROCESSED",
    src: `原文${index + 1}`,
    dst: `译文${index + 1}`,
  }));
  const meta = { files: [] };
  const progress = createReviewProgress(buildReviewPlan(entries, meta, []), "synthetic");
  progress.in_progress = entries.map((entry) => entry.item_id);
  progress.attempts = Object.fromEntries(
    entries.map((entry, index) => [entry.item_id, attempts[index]]),
  );
  return { progress, next: (current) => nextReviewUnit(current, entries, meta, []) };
}

it("耗尽的未决条目计入覆盖且不再次入队", () => {
  const { progress, next } = create_progress(2);
  const selected = next(progress);
  expect(selected).toMatchObject({ status: "needs_abandon", unit: { item_ids: [1] } });
  const settled = abandonInProgress(progress, "缺上下文", selected.unit.item_ids);
  expect(summarizeReviewProgress(settled)).toEqual({
    scope_count: 1,
    reviewed_count: 1,
    remaining_count: 0,
    incomplete_item_ids: [],
    unresolved_count: 1,
  });
  expect(next(settled)).toMatchObject({ status: "complete", unit: { item_ids: [] } });
});

it("混合批只结算耗尽的条目，重复结算不重复记录", () => {
  const { progress, next } = create_progress(2, 1);
  const selected = next(progress);
  expect(selected).toMatchObject({ status: "needs_abandon", unit: { item_ids: [1] } });
  const settled = abandonInProgress(progress, "缺上下文", selected.unit.item_ids);
  const repeated = abandonInProgress(settled, "不覆盖原原因", [1, 2]);
  expect(repeated.unresolved).toEqual([{ item_id: 1, reason: "缺上下文", missing: "" }]);
  expect(summarizeReviewProgress(repeated)).toMatchObject({
    reviewed_count: 1,
    remaining_count: 1,
    incomplete_item_ids: [2],
    unresolved_count: 1,
  });
  expect(next(repeated)).toMatchObject({ status: "unit", unit: { item_ids: [2] } });
});
