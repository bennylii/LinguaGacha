import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ComputeWorkerClient } from "./compute-worker-client";
import { build_worker_threads_backend_worker_execution_from_desktop_bundle_dir } from "./worker-execution";
import { create_empty_quality_rule_block } from "../project/project-data-reader";
import { prepare_quality_statistics_task_input } from "../../shared/quality/quality-statistics-input";
import {
  evaluateProofreadingSlice,
  type ProofreadingSyncHeader,
  type ProofreadingItemRecord,
} from "../../shared/proofreading/proofreading-reader";

let directory: string;
beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "lg-compute-batches-"));
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: path.resolve("src/backend/worker/compute-worker-entry.ts"),
        formats: ["es"],
        fileName: () => "compute-worker-entry.mjs",
      },
      rolldownOptions: { external: [/^node:/u], platform: "node" },
    },
  });
}, 30_000);
afterAll(async () => {
  if (directory !== undefined) await fs.promises.rm(directory, { recursive: true, force: true });
});

function header(total_item_count = 3): ProofreadingSyncHeader {
  return {
    projectId: "fixture.lg",
    total_item_count,
    revisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
    quality: create_empty_quality_rule_block(),
    processingConfig: { source_language: "JA", target_language: "ZH" },
  };
}
function item(item_id: number, src = "原文"): ProofreadingItemRecord {
  return {
    item_id,
    src,
    dst: "译文",
    name_src: ["甲"],
    name_dst: ["乙"],
    file_type: "TXT",
    file_path: "book.txt",
    internal_file_path: null,
    row_number: item_id,
    status: "PROCESSED",
  };
}
function client(
  mode: "worker_threads" | "in_process",
  entry = "compute-worker-entry.mjs",
): ComputeWorkerClient {
  if (mode === "in_process") return new ComputeWorkerClient({ execution: { kind: mode } });
  const execution =
    build_worker_threads_backend_worker_execution_from_desktop_bundle_dir(directory);
  if (execution.kind !== "worker_threads") throw new Error("Expected thread execution.");
  return new ComputeWorkerClient({
    execution: { ...execution, computeWorkerEntryUrl: pathToFileURL(path.join(directory, entry)) },
  });
}

describe.each(["worker_threads", "in_process"] as const)("校对作业真实执行：%s", (mode) => {
  it("单批预读后吸收本批，整次作业占用 FIFO 且结果完整等价", async () => {
    const worker = client(mode);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    let pulled = 0;
    const input = header();
    const items = [item(1), item(2, "長".repeat(4000)), item(3)];
    const evaluations: ReturnType<typeof evaluateProofreadingSlice>["evaluations"] = [];
    function* batches() {
      for (const row of items) {
        pulled++;
        yield [row];
      }
    }
    const first = worker.runProofreading({
      header: input,
      batches: batches(),
      signal: new AbortController().signal,
      accept: async (_items, result) => {
        if (evaluations.length === 0) {
          entered.resolve();
          await release.promise;
        }
        evaluations.push(...result.evaluations);
        order.push("batch");
      },
    });
    const statistics = worker
      .run(
        {
          type: "quality_rule_statistics",
          input: {
            ...prepare_quality_statistics_task_input({
              rule_key: "glossary",
              entries: [{ entry_id: "term", src: "原文" }],
              items: [{ src: "原文", dst: "译文" }],
            }),
            include_subset_parents: true,
          },
        },
        new AbortController().signal,
      )
      .then(() => order.push("statistics"));
    const second = worker
      .runProofreading({
        header: header(0),
        batches: [],
        accept: () => {
          throw new Error("Empty job must not yield.");
        },
        signal: new AbortController().signal,
      })
      .then(() => order.push("next"));
    try {
      await entered.promise;
      // 首批结果吸收时已预读第二批；预读只多持有一批输入。
      expect(pulled).toBe(2);
      expect(evaluations).toEqual([]);
      release.resolve();
      await Promise.all([first, statistics, second]);
      expect(order).toEqual(["batch", "batch", "batch", "statistics", "next"]);
      expect({ evaluations }).toEqual(evaluateProofreadingSlice({ ...input, upsertItems: items }));
    } finally {
      release.resolve();
      await worker.dispose();
    }
  });

  it("取消等待吸收的作业先收尾在途批次，关闭游标后下一作业仍可执行", async () => {
    const worker = client(mode);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    let closed = false;
    let pulled = 0;
    let accepted = 0;
    let next_pulled = false;
    function* batches() {
      try {
        pulled++;
        yield [item(1)];
        pulled++;
        yield [item(2)];
      } finally {
        closed = true;
      }
    }
    const active = worker.runProofreading({
      header: header(2),
      batches: batches(),
      signal: controller.signal,
      accept: async () => {
        accepted += 1;
        entered.resolve();
        await release.promise;
      },
    });
    const rejected = expect(active).rejects.toMatchObject({ code: "runtime.cancelled" });
    const next = worker.runProofreading({
      header: header(1),
      batches: (function* () {
        next_pulled = true;
        yield [item(3)];
      })(),
      signal: new AbortController().signal,
      accept: () => {},
    });
    try {
      await entered.promise;
      controller.abort();
      expect(next_pulled).toBe(false);
      release.resolve();
      await rejected;
      await next;
      expect(closed).toBe(true);
      // 首批已预读第二批；取消后只吸收已完成的当前批，在途第二批结果被丢弃。
      expect(pulled).toBe(2);
      expect(accepted).toBe(1);
      expect(next_pulled).toBe(true);
    } finally {
      release.resolve();
      await worker.dispose();
    }
  });

  it("在批次回包前取消不吸收迟到结果，并释放规则上下文", async () => {
    const worker = client(mode);
    const sent = Promise.withResolvers<void>();
    const controller = new AbortController();
    let accepted = false;
    const active = worker.runProofreading({
      header: header(1),
      signal: controller.signal,
      batches: (function* () {
        sent.resolve();
        yield [item(1)];
      })(),
      accept: () => {
        accepted = true;
      },
    });
    const rejected = expect(active).rejects.toMatchObject({ code: "runtime.cancelled" });
    try {
      await sent.promise;
      controller.abort();
      await rejected;
      expect(accepted).toBe(false);
      await worker.runProofreading({
        header: header(0),
        batches: [],
        signal: new AbortController().signal,
        accept: () => {},
      });
    } finally {
      await worker.dispose();
    }
  });
});

it("真实计算线程在批次中退出时不发布结果，重建后可继续工作", async () => {
  fs.writeFileSync(
    path.join(directory, "crash-worker.mjs"),
    `
    import { parentPort } from 'node:worker_threads';
    await import('./compute-worker-entry.mjs');
    parentPort.on('message', message => {
      if (message.type === 'run' && message.task.type === 'proofreading_batch' && message.task.input.items[0]?.src === 'crash') process.exit(0);
    });
  `,
  );
  const worker = client("worker_threads", "crash-worker.mjs");
  let accepted = false;
  try {
    await expect(
      worker.runProofreading({
        header: header(1),
        batches: [[item(1, "crash")]],
        signal: new AbortController().signal,
        accept: () => {
          accepted = true;
        },
      }),
    ).rejects.toThrow("Compute worker exited");
    expect(accepted).toBe(false);
    await worker.runProofreading({
      header: header(1),
      batches: [[item(2)]],
      signal: new AbortController().signal,
      accept: () => {
        accepted = true;
      },
    });
    expect(accepted).toBe(true);
  } finally {
    await worker.dispose();
  }
});
