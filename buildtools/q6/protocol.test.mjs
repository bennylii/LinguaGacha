import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  distribution,
  file_sha256,
  observe_steady,
  pair_plan,
  read_warning_binding,
  require_warning_binding,
  TIMING,
  warning_binding,
} from "./protocol.mjs";

function ticks(start, interval, length = 20_000, value = () => 1000) {
  return Array.from({ length: length / interval }, (_, i) => ({
    scheduled_ms: start + i * interval,
    at_ms: start + i * interval,
    private_bytes: value(i * interval),
    complete: true,
  }));
}
const done = 987_654;
const both = (offset, value) => ({
  main: ticks(done + offset, TIMING.main, 20_000, value),
  tree: ticks(done + offset, TIMING.tree, 20_000, value),
});

describe("正式驱动冻结约束", () => {
  it("三个场景各 AB/BA/AB；p95 不替代中位数", () => {
    const plan = pair_plan();
    expect(plan).toHaveLength(18);
    for (const [i, name] of ["t1", "t2-cold", "t2-after"].entries()) {
      expect(plan.slice(i * 6, i * 6 + 6)).toEqual(
        ["u0", "candidate", "candidate", "u0", "u0", "candidate"].map((role, index) => ({
          scenario: name,
          role,
          pair: Math.floor(index / 2) + 1,
        })),
      );
    }
    expect(distribution(Array.from({ length: 30 }, (_, i) => i + 1))).toEqual({
      count: 30,
      min: 1,
      median: 15.5,
      p95: 29,
      max: 30,
    });
  });

  it("只在基础窗口不稳定时延长一次，并保留基础证据", async () => {
    const wait_until = vi.fn();
    const base = both(40_000, (ms) => 1000 + ms / 500); // 极差 < 5%，十秒斜率 > 1%。
    const extended = both(100_000);
    const read_samples = vi.fn().mockResolvedValueOnce(base).mockResolvedValueOnce(extended);
    const got = await observe_steady({ done, wait_until, read_samples });
    expect(got).toMatchObject({
      state: "stable",
      base: { tree: { state: "unstable" } },
      extended: { tree: { median: 1000, state: "stable" } },
    });
    expect(wait_until.mock.calls).toEqual([[done + 60_000], [done + 120_000]]);
    const noisy = await observe_steady({
      done,
      wait_until: () => {},
      read_samples: () => ({
        main: [...base.main, ...both(100_000, (ms) => 1000 + ms / 500).main],
        tree: [...base.tree, ...both(100_000, (ms) => 1000 + ms / 500).tree],
      }),
    });
    expect(noisy.state).toBe("unresolved");
  });

  it("即使总覆盖足够也拒绝超过 500 ms 的缺口；缺测不换窗口", async () => {
    const base = both(40_000);
    base.tree.splice(50, 5);
    const wait_until = vi.fn();
    const got = await observe_steady({ done, wait_until, read_samples: () => base });
    expect(got).toMatchObject({
      state: "invalid",
      base: { tree: { coverage: 0.975, max_gap_ms: 600 } },
    });
    expect(wait_until).toHaveBeenCalledOnce();
  });

  it("拒绝把迟到 tick 算作采样，也拒绝重复计数", async () => {
    const base = both(40_000);
    base.main = base.main.map((tick) => ({ ...tick, at_ms: tick.at_ms + TIMING.main }));
    expect(
      (await observe_steady({ done, wait_until: () => {}, read_samples: () => base })).state,
    ).toBe("invalid");
    base.tree.push(base.tree[0]);
    await expect(
      observe_steady({ done, wait_until: () => {}, read_samples: () => base }),
    ).rejects.toThrow("重复");
  });

  it("冷工作区只能读取同根同构建同副本修订的未编辑警告，拒绝篡改", () => {
    const id = { evidence: "E1", build: "B1", role: "u0", pair: 1, input: "I1" };
    const revision = { items: 5, quality: 2, proofreading: 4 };
    const warning = { total_count: 1, count_by_code: { GLOSSARY: 1 } };
    const binding = warning_binding(id, warning, revision);
    expect(require_warning_binding(binding, id, revision)).toEqual(warning);
    for (const changed of [
      { evidence: "E2" },
      { build: "B2" },
      { input: "I2" },
      { role: "candidate" },
      { pair: 2 },
    ]) {
      expect(() => require_warning_binding(binding, { ...id, ...changed }, revision)).toThrow(
        "基线",
      );
    }
    expect(() => require_warning_binding(binding, id, { ...revision, items: 6 })).toThrow("基线");
    expect(() =>
      require_warning_binding({ ...binding, warning: { total_count: 0 } }, id, revision),
    ).toThrow("基线");
  });

  it("先核对从磁盘实际读取的基线字节，再核对归属", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "q6-binding-"));
    const file = path.join(dir, "baseline.json");
    const identity = {
      evidence: "same-run",
      build: "build",
      role: "u0",
      pair: 1,
      input: "fixture",
    };
    const revision = { items: 0, quality: 3, proofreading: 2 };
    const binding = warning_binding(identity, { total_count: 0, count_by_code: {} }, revision);
    try {
      const text = JSON.stringify(binding);
      await writeFile(file, text);
      const entry = { file, sha256: await file_sha256(file) };
      await expect(read_warning_binding(entry, identity, revision)).resolves.toEqual(binding);
      await expect(read_warning_binding(entry, { ...identity, pair: 2 }, revision)).rejects.toThrow(
        "基线",
      );
      await expect(read_warning_binding(undefined, identity, revision)).rejects.toThrow("缺少");
      await writeFile(file, text + "\n");
      await expect(read_warning_binding(entry, identity, revision)).rejects.toThrow("文件哈希");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
