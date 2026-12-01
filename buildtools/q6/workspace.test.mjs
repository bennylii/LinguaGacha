import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { start_local_model, MODEL_ID, MODEL_KEY } from "./loopback.mjs";
import { MARKER, SCRIPT, item_fingerprint, verify_export } from "./workspace.mjs";

it("本地桩只返回固定脚本和第二轮结束事件，拒绝代理路径", async () => {
  const model = await start_local_model();
  const base = `http://${model.address}`;
  const call = (messages) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${MODEL_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL_ID,
        stream: true,
        messages,
        tools: [{ function: { name: "workspace_run" } }],
      }),
    });
  try {
    expect((await fetch(`${base}/anything`)).status).toBe(403);
    const frames = (await (await call([])).text())
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)).choices[0]);
    const tool = frames[1].delta.tool_calls[0];
    expect(tool.function.name).toBe("workspace_run");
    expect(JSON.parse(tool.function.arguments)).toEqual({ script: SCRIPT });
    expect(frames[2].finish_reason).toBe("tool_calls");
    const finish = await call([{ role: "tool", tool_call_id: tool.id, content: MARKER }]);
    expect(await finish.text()).toContain("data: [DONE]");
    expect(model.log()).toEqual({
      requests: 2,
      blocked: 1,
      finished: true,
      saw_marker: true,
      unexpected: 0,
    });
  } finally {
    await model.close();
  }
});

it("逐条核对有序身份、姓名首槽、extra、短指纹和警告分布", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "q6-workspace-"));
  const rows = [
    {
      item_id: 2,
      src: "A",
      dst: "B",
      name_src: ["name", "slot"],
      name_dst: null,
      file_path: "f.txt",
      row_number: 1,
      status: "PROCESSED",
      extra_field: { nested: ["x"] },
    },
  ];
  const entry = {
    item_id: 2,
    src: "A",
    dst: "B",
    name_src: "name",
    name_dst: "",
    file_path: "f.txt",
    row_number: 1,
    status: "PROCESSED",
    fp: "4ix1",
  };
  const warning = { total_count: 2, count_by_code: { GLOSSARY: 1, SIMILARITY: 1 } };
  const expected = { rows: () => rows, count: 1, metadata: { source_language: "EN" } };
  const put = (file, value) => writeFile(path.join(root, file), JSON.stringify(value) + "\n");
  try {
    await mkdir(path.join(root, "items"));
    await put("items/entries.jsonl", entry);
    await put("items/extra.jsonl", { item_id: 2, extra_field: { nested: ["x"] } });
    await put("items/warnings.jsonl", {
      item_id: 2,
      warnings: [{ code: "GLOSSARY" }, { code: "GLOSSARY" }, { code: "SIMILARITY" }],
    });
    await put("project_meta.json", { source_language: "EN" });
    await expect(verify_export(root, expected, warning)).resolves.toMatchObject({
      count: 1,
      total_count: 2,
      warning_items: 1,
    });
    await expect(
      verify_export(root, expected, { total_count: 1, count_by_code: { GLOSSARY: 1 } }),
    ).rejects.toThrow("警告");
    await put("items/extra.jsonl", { item_id: 7, extra_field: { nested: ["x"] } });
    await expect(verify_export(root, expected, warning)).rejects.toThrow("extra");
    await put("items/entries.jsonl", { ...entry, fp: "zzzz" });
    await expect(verify_export(root, expected, warning)).rejects.toThrow("条目");
  } finally {
    await rm(root, { recursive: true });
  }
});

it("多块大体积 JSONL 双流并发核对不会提前关闭迭代器", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "q6-workspace-large-"));
  const total = 4_000;
  const rows = Array.from({ length: total }, (_, index) => ({
    item_id: index + 1,
    src: `Source line ${index + 1} ${"x".repeat(80)}`,
    dst: `译文第 ${index + 1} 行 ${"甲".repeat(20)}`,
    name_src: null,
    name_dst: null,
    file_path: "bulk.txt",
    row_number: index + 1,
    status: "PROCESSED",
    extra_field: "",
  }));
  const entries_text = rows
    .map((row) => {
      const normalized = { ...row, name_src: "", name_dst: "" };
      delete normalized.extra_field;
      return JSON.stringify({ ...normalized, fp: item_fingerprint(normalized) });
    })
    .join("\r\n");
  const extra_text = rows
    .map((row) => JSON.stringify({ item_id: row.item_id, extra_field: "" }))
    .join("\n");
  const expected = { rows: () => rows, count: total, metadata: { source_language: "EN" } };
  const warning = { total_count: 0, count_by_code: {} };
  try {
    await mkdir(path.join(root, "items"));
    await writeFile(path.join(root, "items/entries.jsonl"), `${entries_text}\r\n`, "utf8");
    await writeFile(path.join(root, "items/extra.jsonl"), `${extra_text}\n`, "utf8");
    await writeFile(path.join(root, "items/warnings.jsonl"), "", "utf8");
    await writeFile(
      path.join(root, "project_meta.json"),
      JSON.stringify({ source_language: "EN" }) + "\n",
      "utf8",
    );
    await expect(verify_export(root, expected, warning)).resolves.toEqual({
      count: total,
      total_count: 0,
      warning_items: 0,
      count_by_code: {},
    });
  } finally {
    await rm(root, { recursive: true });
  }
});
