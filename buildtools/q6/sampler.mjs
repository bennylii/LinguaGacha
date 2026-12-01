import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export async function read_samples(file) {
  const text = await readFile(file, "utf8");
  if (text === "") return { main: [], tree: [] }; // The writer may have created the file but not flushed the header yet.
  const [header, ...lines] = text.split("\n");
  if (!header.startsWith("stream,scheduled_ms,at_ms,"))
    throw new Error("Unknown sampler file format");
  lines.pop(); // 正在追加时不读取尚未完整写出的行。
  const streams = { main: [], tree: [] };
  for (const line of lines) {
    const [stream, scheduled, at, cost, complete, bytes, working, cpu, read, write, members] = line
      .trimEnd()
      .split(",");
    if (!Object.hasOwn(streams, stream) || members === undefined)
      throw new Error("Invalid sampler row");
    const identities = members === "" ? [] : members.split(";");
    if (new Set(identities).size !== identities.length)
      throw new Error("Duplicate process identity");
    const numbers = [scheduled, at, cost, bytes, working, cpu, read, write].map(Number);
    if (!numbers.every((n) => Number.isSafeInteger(n) && n >= 0) || !["0", "1"].includes(complete))
      throw new Error("Invalid sampler values");
    const [
      scheduled_ms,
      at_ms,
      cost_ms,
      private_bytes,
      working_bytes,
      cpu_ms,
      read_bytes,
      write_bytes,
    ] = numbers;
    streams[stream].push({
      scheduled_ms,
      at_ms,
      cost_ms,
      complete: complete === "1",
      private_bytes,
      working_bytes,
      cpu_ms,
      read_bytes,
      write_bytes,
      identities,
    });
  }
  return streams;
}

/** Describes observed coverage only, including the unsampled edges of an interval. */
export function sample_gaps(points, start, end, interval) {
  assert(Number.isFinite(start) && Number.isFinite(end) && end >= start);
  let complete = 0;
  let incomplete = 0;
  let late = 0;
  const times = [];
  for (const tick of points) {
    if (tick.at_ms < start || tick.at_ms >= end) continue;
    if (!tick.complete) incomplete++;
    else if (
      tick.at_ms < tick.scheduled_ms ||
      tick.at_ms + tick.cost_ms >= tick.scheduled_ms + interval
    )
      late++;
    else {
      complete++;
      times.push(tick.at_ms);
    }
  }
  let tail = start;
  let max_gap_ms = 0;
  for (const time of times.sort((a, b) => a - b)) {
    max_gap_ms = Math.max(max_gap_ms, time - tail);
    tail = time;
  }
  return { complete, incomplete, late, max_gap_ms: Math.max(max_gap_ms, end - tail) };
}
