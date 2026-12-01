import { expect, it } from "vitest";
import { disk_budget } from "./disk-budget.mjs";
import { pair_plan } from "./protocol.mjs";

it("accounts for 18 retained copies, per-run evidence, one active serial run and the free-space floor", () => {
  const args = {
    matrix: pair_plan(),
    sample_bytes: 100,
    deployment_bytes: { u0: 200, candidate: 300 },
    reserves: { retained_per_run: 10, active_run_extra: 50, free_floor: 20 },
  };
  expect(disk_budget(args)).toEqual({
    runs: 18,
    staged: 6300,
    staged_by_role: { u0: 2700, candidate: 3600 },
    retained: 180,
    active_run_extra: 50,
    free_floor: 20,
    required: 6550,
  });
  expect(() =>
    disk_budget({ ...args, reserves: { ...args.reserves, active_run_extra: 0 } }),
  ).toThrow("nonzero");
  expect(() => disk_budget({ ...args, deployment_bytes: { u0: 200 } })).toThrow("candidate");
});
