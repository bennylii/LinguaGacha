import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { read_samples, sample_gaps } from "./sampler.mjs";
import { distribution } from "./protocol.mjs";

it("reports startup and end gaps rather than hiding missing, incomplete or late ticks", () => {
  const tick = (at_ms, extra = {}) => ({
    scheduled_ms: at_ms,
    at_ms,
    cost_ms: 1,
    complete: true,
    ...extra,
  });
  expect(
    sample_gaps(
      [tick(200), tick(300, { complete: false }), tick(400, { cost_ms: 100 }), tick(500)],
      0,
      1000,
      100,
    ),
  ).toEqual({ complete: 2, incomplete: 1, late: 1, max_gap_ms: 500 });
  expect(sample_gaps([], 100, 700, 100).max_gap_ms).toBe(600);
});

const smoke = String.raw`
const { spawn } = require('node:child_process');
const child = spawn(process.execPath,['-e',${JSON.stringify("const b=Buffer.alloc(12*1024*1024, 42); setTimeout(()=>console.log(b[0]), 30000)")}],{stdio:'ignore'});
console.log(child.pid);
process.stdin.once('data', () => child.kill());
child.on('exit', () => console.log('child-exited'));
process.stdin.resume(); setTimeout(() => {child.kill();process.exit(2)}, 25000).unref();`;

async function until(probe, ms = 10_000) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await delay(40);
  }
  throw new Error("短宿主采样验证超时");
}

it.skipIf(process.platform !== "win32")(
  "绑定独立根及后代，记录同 tick 合计、双采样时钟和退出",
  async () => {
    const directory = await mkdtemp(
      path.join(process.env.LOCALAPPDATA, "Temp", "opencode", "q6-sampler-"),
    );
    const out = path.join(directory, "samples.csv");
    const binding = path.join(directory, "binding.json");
    const stop = path.join(directory, "stop");
    const sampler = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(import.meta.dirname, "sampler.ps1"),
        "-Binding",
        binding,
        "-Out",
        out,
        "-Stop",
        stop,
      ],
      { windowsHide: true },
    );
    const sampler_exit = once(sampler, "exit");
    let diagnostic = "";
    sampler.stderr.on("data", (chunk) => {
      diagnostic += chunk;
    });
    let host;
    let host_exit;
    try {
      await until(
        () =>
          existsSync(out + ".ready") ||
          (sampler.exitCode !== null && Promise.reject(new Error(diagnostic))),
      );
      const launched_ms = Date.now();
      host = spawn(process.execPath, ["-e", smoke], { windowsHide: true });
      host_exit = once(host, "exit");
      const [chunk] = await once(host.stdout, "data");
      const child = Number(String(chunk).trim());
      expect(child).toBeGreaterThan(0);
      await writeFile(
        binding + ".tmp",
        JSON.stringify({ pid: host.pid, exe: process.execPath, launched_ms }),
      );
      await rename(binding + ".tmp", binding);
      const has = (tick, pid) => tick.identities.some((member) => member.startsWith(`${pid}:`));
      const initial = await until(async () => {
        if (sampler.exitCode !== null) throw new Error(diagnostic);
        if (!existsSync(out)) return false;
        const sample = await read_samples(out);
        return (
          sample.tree.filter((tick) => tick.complete && has(tick, child)).length >= 12 && sample
        );
      });
      const both = initial.tree.filter((tick) => tick.complete && has(tick, child));
      const main = new Map(initial.main.map((tick) => [tick.scheduled_ms, tick]));
      expect(
        both.every((tick) => has(tick, host.pid) && tick.identities.length >= 2),
        JSON.stringify({ root: host.pid, child, members: both[0].identities }),
      ).toBe(true);
      expect(both.every((tick) => !has(tick, sampler.pid) && !has(tick, process.pid))).toBe(true);
      for (const tick of both) {
        const parent = main.get(tick.scheduled_ms);
        expect(parent.at_ms).toBe(tick.at_ms);
        expect(parent.identities).toHaveLength(1);
        expect(tick.private_bytes).toBeGreaterThan(parent.private_bytes);
        expect((tick.scheduled_ms - both[0].scheduled_ms) % 100).toBe(0);
      }
      expect(
        initial.main.some(
          (tick, i, all) => i > 0 && tick.scheduled_ms - all[i - 1].scheduled_ms === 50,
        ),
      ).toBe(true);
      const first = both[0];
      expect(first.at_ms).toBeGreaterThanOrEqual(launched_ms);
      expect(first.at_ms - launched_ms).toBeLessThan(1_000);
      const tree_cost = distribution(both.map((tick) => tick.cost_ms));
      const main_cost = distribution(initial.main.map((tick) => tick.cost_ms));
      console.log(
        JSON.stringify({ first_tree_ms: first.at_ms - launched_ms, tree_cost, main_cost }),
      );
      expect(tree_cost.median).toBeLessThan(50);
      expect(main_cost.median).toBeLessThan(25);
      host.stdin.write("stop\n");
      await until(async () =>
        (await read_samples(out)).tree.some(
          (tick) =>
            tick.at_ms > both.at(-1).at_ms &&
            tick.complete &&
            has(tick, host.pid) &&
            !has(tick, child),
        ),
      );
      host.kill();
      await host_exit;
      await until(async () =>
        (await read_samples(out)).tree.some((tick) => !tick.complete && !has(tick, host.pid)),
      );
      await writeFile(stop, "");
      expect((await sampler_exit)[0], diagnostic).toBe(0);
    } finally {
      if (host && host.exitCode === null && host.signalCode === null) {
        host.stdin.write("stop\n");
        await delay(100);
        host.kill();
        await host_exit;
      }
      if (sampler.exitCode === null && sampler.signalCode === null) {
        await writeFile(stop, "");
        await sampler_exit;
      }
      await rm(directory, { recursive: true });
    }
  },
  25_000,
);
