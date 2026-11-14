import { describe, expect, it } from "vitest";

import { ComputeWorkerTaskRunner } from "./compute-worker-task";
import type { ProofreadingSyncInput } from "../../shared/proofreading/proofreading-reader";
import { create_empty_quality_rule_block } from "../project/project-data-reader";

describe("ComputeWorkerTaskRunner", () => {
  it("作业校验身份、批次序号和总数，放弃后释放上下文允许重建", async () => {
    const runner = new ComputeWorkerTaskRunner();
    const header = {
      projectId: "job.lg",
      revisions: { files: 1, items: 1, quality: 1, proofreading: 1 },
      total_item_count: 1,
      quality: create_empty_quality_rule_block(),
      processingConfig: { source_language: "JA" as const, target_language: "ZH" as const },
    };
    await runner.run({ type: "proofreading_begin", input: { job_id: "one", header } });
    await expect(
      runner.run({ type: "proofreading_begin", input: { job_id: "two", header } }),
    ).rejects.toMatchObject({ code: "runtime.internal_invariant" });
    await expect(
      runner.run({
        type: "proofreading_batch",
        input: { job_id: "wrong", sequence: 0, items: [] },
      }),
    ).rejects.toThrow();
    await expect(
      runner.run({ type: "proofreading_batch", input: { job_id: "one", sequence: 1, items: [] } }),
    ).rejects.toThrow();
    await expect(
      runner.run({ type: "proofreading_end", input: { job_id: "one", completed: true } }),
    ).rejects.toThrow();
    await runner.run({ type: "proofreading_begin", input: { job_id: "two", header } });
    await runner.run({ type: "proofreading_end", input: { job_id: "two", completed: false } });
    await runner.run({
      type: "proofreading_begin",
      input: { job_id: "three", header: { ...header, total_item_count: 0 } },
    });
    await runner.run({ type: "proofreading_end", input: { job_id: "three", completed: true } });
  });

  it("校对任务返回条目身份与警告结果", async () => {
    const runner = new ComputeWorkerTaskRunner();
    const input: ProofreadingSyncInput = {
      projectId: "E:/Project/demo.lg",
      revisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
      total_item_count: 1,
      upsertItems: [
        {
          item_id: 1,
          file_path: "script.txt",
          internal_file_path: null,
          row_number: 1,
          src: "HP",
          dst: "カナ",
          name_src: "Alice",
          name_dst: "艾丽丝",
          status: "PROCESSED",
          file_type: "TXT",
        },
      ],
      quality: {
        glossary: { entries: [], enabled: true, mode: "custom", revision: 0 },
        pre_replacement: { entries: [], enabled: true, mode: "custom", revision: 0 },
        post_replacement: { entries: [], enabled: true, mode: "custom", revision: 0 },
        text_preserve: { entries: [], enabled: true, mode: "smart", revision: 0 },
      },
      processingConfig: {
        source_language: "JA",
        target_language: "ZH",
      },
    };
    const { upsertItems, ...header } = input;
    await runner.run({ type: "proofreading_begin", input: { job_id: "job", header } });
    const result = await runner.run({
      type: "proofreading_batch",
      input: { job_id: "job", sequence: 0, items: upsertItems },
    });
    await runner.run({ type: "proofreading_end", input: { job_id: "job", completed: true } });

    expect(result).toEqual({
      evaluations: [
        {
          item_id: 1,
          evaluation: {
            warnings: [{ code: "FOREIGN_CHAR_RESIDUE", target_field: "dst", fragments: ["カナ"] }],

            glossary_applications: [],
          },
        },
      ],
    });
  });
});
