import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { canonical, digest } from "./protocol.mjs";

export const MARKER = "Q6_WORKSPACE_FIXTURE_OK";
export const SCRIPT = `console.log(${JSON.stringify(MARKER)});`;

// Stream JSONL by chunk instead of readline so Node 24's async iterator cannot hit ERR_USE_AFTER_CLOSE on multi-chunk files.
async function* records(file) {
  const input = createReadStream(file, { encoding: "utf8" });
  let carry = "";
  try {
    for await (const chunk of input) {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf("\n", start);
        if (nl === -1) break;
        const line = carry + chunk.slice(start, nl);
        carry = "";
        start = nl + 1;
        yield JSON.parse(line.endsWith("\r") ? line.slice(0, -1) : line);
      }
      carry += chunk.slice(start);
    }
    if (carry.length > 0) {
      yield JSON.parse(carry.endsWith("\r") ? carry.slice(0, -1) : carry);
    }
  } finally {
    input.destroy();
  }
}

export function item_fingerprint(row) {
  const tuple = [
    "item",
    row.item_id,
    row.src,
    row.dst,
    row.name_src,
    row.name_dst,
    row.file_path,
    row.row_number,
    row.status,
  ];
  return BigInt(`0x${digest(tuple)}`)
    .toString(36)
    .padStart(4, "0")
    .slice(-4);
}

function display_name(name) {
  const value = Array.isArray(name) ? name[0] : name;
  return typeof value === "string" ? value : "";
}

export async function verify_export(root, expected, expected_warning) {
  const entries = records(path.join(root, "items", "entries.jsonl"));
  const extra = records(path.join(root, "items", "extra.jsonl"));
  let count = 0;
  const ids = new Set();
  try {
    // The expected stream comes from an independent projection of the immutable fixture, not the export.
    for await (const source of expected.rows()) {
      const id = source.item_id;
      assert(Number.isSafeInteger(id) && id > 0 && !ids.has(id), "夹具条目身份不完整");
      ids.add(id);
      const row = {
        item_id: id,
        src: source.src,
        dst: source.dst,
        name_src: display_name(source.name_src),
        name_dst: display_name(source.name_dst),
        file_path: source.file_path,
        row_number: source.row_number,
        status: source.status,
      };
      const [entry, details] = await Promise.all([entries.next(), extra.next()]);
      assert(
        !entry.done &&
          !details.done &&
          digest(entry.value) === digest({ ...row, fp: item_fingerprint(row) }),
        `工作区条目不一致: ${id}`,
      );
      assert(
        digest(details.value) === digest({ item_id: id, extra_field: source.extra_field ?? "" }),
        `工作区 extra 不一致: ${id}`,
      );
      count++;
    }
    assert((await entries.next()).done && (await extra.next()).done, "导出有额外条目");
  } finally {
    await Promise.allSettled([entries.return(), extra.return()]);
  }
  assert.equal(count, expected.count);

  const count_by_code = Object.create(null);
  const warned = new Set();
  for await (const { item_id, warnings } of records(path.join(root, "items", "warnings.jsonl"))) {
    assert(
      ids.has(item_id) && !warned.has(item_id) && Array.isArray(warnings) && warnings.length > 0,
      "警告条目身份不一致",
    );
    warned.add(item_id);
    for (const code of new Set(warnings.map((entry) => entry.code))) {
      assert(typeof code === "string" && code.length > 0);
      count_by_code[code] = (count_by_code[code] ?? 0) + 1;
    }
  }
  const total_count = Object.values(count_by_code).reduce((a, b) => a + b, 0);
  assert.equal(
    digest({ total_count, count_by_code }),
    digest(expected_warning),
    "导出警告与同构建 T1 基线不一致",
  );
  const meta = JSON.parse(await readFile(path.join(root, "project_meta.json"), "utf8"));
  for (const [key, value] of Object.entries(expected.metadata)) {
    assert.equal(digest(meta[key]), digest(canonical(value)), `工作区工程元数据不一致: ${key}`);
  }
  return { count, total_count, warning_items: warned.size, count_by_code };
}

export function create_workspace_driver({
  request,
  workspace_parent,
  expected,
  model_log,
  timeout_ms = 600_000,
}) {
  const snapshot = () => request("/api/agent/snapshot");
  async function directories() {
    try {
      return (await readdir(workspace_parent, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }
  return {
    async export() {
      const before = await snapshot();
      assert.equal(before.state, "idle");
      assert(/^[A-Za-z0-9_-]+$/u.test(before.chatId), "会话身份无效");
      assert(
        (await directories()).every((id) => id === before.chatId),
        "不是独立的工作区目录",
      );
      const root = path.join(workspace_parent, before.chatId);
      const snapshot_file = path.join(root, "project_meta.json");
      await assert.rejects(lstat(snapshot_file), { code: "ENOENT" });
      const ack = await request("/api/agent/message", {
        chatId: before.chatId,
        commandId: randomUUID(),
        text: "Q6 workspace fixture",
        attachments: [],
      });
      assert.equal(ack.status, "accepted");
      const deadline = performance.now() + timeout_ms;
      do {
        const state = await snapshot();
        assert.equal(state.chatId, before.chatId, "导出期间对话改变");
        assert(!state.pendingDecision, "固定桩不应触发人工授权");
        if (state.state === "idle" && state.revision > ack.revision && model_log().finished) {
          assert(model_log().saw_marker, "固定工作区脚本没有成功回包");
          assert.equal((await lstat(root)).isSymbolicLink(), false);
          assert.deepEqual(await directories(), [state.chatId]);
          assert((await lstat(snapshot_file)).isFile());
          return { root, chat_id: state.chatId };
        }
        await delay(150);
      } while (performance.now() < deadline);
      throw new Error("Workspace export did not complete");
    },
    verify(exported, warning) {
      return verify_export(exported.root, expected, warning);
    },
    async reset(exported) {
      await request("/api/agent/reset", {});
      const after = await snapshot();
      assert(after.chatId !== exported.chat_id && after.state === "idle");
      assert(!(await directories()).includes(exported.chat_id));
      await assert.rejects(lstat(exported.root), { code: "ENOENT" });
    },
  };
}
