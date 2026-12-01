import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ProjectDatabase } from "../database/database-operations";
import type { JsonRecord } from "../../domain/json";
import { ProjectStatusCountsWorkerClient } from "./project-status-counts-worker-client";
import type { BackendWorkerExecution } from "./worker-execution";

let directory: string;
let project_path: string;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "lg-status-counts-worker-"));
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: path.resolve("src/backend/worker/project-status-counts-worker-entry.ts"),
        formats: ["es"],
        fileName: () => "project-status-counts-worker-entry.mjs",
      },
      rolldownOptions: { external: [/^node:/u], platform: "node" },
    },
  });
  project_path = path.join(directory, "status.lg");
  const database = new ProjectDatabase("1.0.0");
  try {
    await database.create_project(project_path, "status", (writer) => {
      writer.add_asset(project_path, "a.txt", Buffer.from("A"), "TXT", null);
      writer.add_asset(project_path, "b.txt", Buffer.from("B"), "TXT", null);
      writer.set_items(project_path, [
        create_item(1, "a.txt", "PROCESSED"),
        create_item(2, "a.txt", "ERROR"),
        create_item(3, "b.txt", "NONE"),
        create_item(4, "", "EXCLUDED"),
      ]);
      writer.set_meta(project_path, "project_runtime_revision.items", 4);
    });
  } finally {
    await database.close();
  }
}, 30_000);

afterAll(async () => {
  if (directory !== undefined) await fs.promises.rm(directory, { recursive: true, force: true });
});

describe.each(["worker_threads", "in_process"] as const)("工作台状态计数读取：%s", (mode) => {
  it("只读连接返回与 items revision 对齐的文件桶", async () => {
    const client = new ProjectStatusCountsWorkerClient({ execution: execution(mode) });
    try {
      const snapshot = await client.read(project_path);
      expect(snapshot.revision).toBe(4);
      const counts = new Map(snapshot.counts);
      expect(counts.get("a.txt")).toMatchObject({
        total_count: 2,
        completed_count: 1,
        failed_count: 1,
      });
      expect(counts.get("b.txt")).toMatchObject({ total_count: 1, pending_count: 1 });
      expect(counts.get("")).toMatchObject({ total_count: 1, skipped_count: 1 });
    } finally {
      await client.dispose();
    }
  });
});

function execution(mode: "worker_threads" | "in_process"): BackendWorkerExecution {
  if (mode === "in_process") return { kind: mode };
  return {
    kind: "worker_threads",
    workUnitWorkerEntryUrl: new URL("file:///unused-work-unit.js"),
    planningWorkerEntryUrl: new URL("file:///unused-planning.js"),
    gamePrepareWorkerEntryUrl: new URL("file:///unused-game-prepare.js"),
    computeWorkerEntryUrl: new URL("file:///unused-compute.js"),
    projectStatusCountsWorkerEntryUrl: pathToFileURL(
      path.join(directory, "project-status-counts-worker-entry.mjs"),
    ),
  };
}

function create_item(id: number, file_path: string, status: string): JsonRecord {
  return {
    id,
    src: `原文${id.toString()}`,
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row: id,
    file_type: "TXT",
    file_path,
    status,
    skip_internal_filter: false,
  };
}
