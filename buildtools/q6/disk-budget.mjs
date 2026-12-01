import assert from "node:assert/strict";

function bytes(value, name) {
  assert(Number.isSafeInteger(value) && value >= 0, `Invalid byte count: ${name}`);
  return value;
}

/** Same-volume budget for a serial matrix whose staged copies and evidence are retained. */
export function disk_budget({ matrix, sample_bytes, deployment_bytes, reserves }) {
  assert(matrix.length > 0);
  const staged_by_role = Object.create(null);
  let staged = 0;
  for (const { role } of matrix) {
    const size = bytes(deployment_bytes[role], role) + bytes(sample_bytes, "sample");
    staged_by_role[role] = bytes((staged_by_role[role] ?? 0) + size, role);
    staged += size;
  }
  const retained_per_run = bytes(reserves?.retained_per_run, "retained_per_run");
  const active_run_extra = bytes(reserves?.active_run_extra, "active_run_extra");
  const free_floor = bytes(reserves?.free_floor, "free_floor");
  assert(
    retained_per_run > 0 && active_run_extra > 0 && free_floor > 0,
    "Disk reserves must be nonzero",
  );
  const retained = retained_per_run * matrix.length;
  const required = bytes(staged + retained + active_run_extra + free_floor, "required");
  return {
    runs: matrix.length,
    staged,
    staged_by_role,
    retained,
    active_run_extra,
    free_floor,
    required,
  };
}
