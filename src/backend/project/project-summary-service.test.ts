import type { JsonRecord } from "../../domain/json";
import type { ProjectDatabaseAccess } from "../database/database-operations";
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  add_project_translation_status_count,
  create_project_translation_status_counts,
  type ProjectTranslationStatusCounts,
} from "../../shared/project-translation-stats";
import { create_pdf_fixture } from "../file/pdf/test-support";
import { read_pdf_document } from "../file/pdf/pdf-document";

import { ProjectDatabase } from "../database/database-operations";
import { ProjectSessionState } from "./project-session-state";
import { ProjectSummaryService } from "./project-summary-service";
import type { PDFSummary } from "../../shared/pdf";

it("工作台摘要按数据库提交事实返回文件进度与修订", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-summary-db-"));
  const project = path.join(root, "test.lg");
  const bytes = create_pdf_fixture();
  const document = read_pdf_document(bytes);
  const database = new ProjectDatabase("1.0.0");
  const session = new ProjectSessionState();
  try {
    await database.create_project(project, "test", (writer) => {
      writer.add_asset(project, "book.pdf", bytes, "PDF", document);
      writer.add_asset(project, "script.txt", Buffer.from("こんにちは"), "TXT", null);
      writer.set_items(project, [create_item({})]);
    });
    await session.mark_loaded(project);
    const service = new ProjectSummaryService(session, database);
    expect((await service.read()).snapshot.entries[0]?.progress.completed_count).toBe(0);
    await database.transaction(project, (writer) => {
      writer.write_pdf_page(project, "book.pdf", {
        ...document.pages[0]!,
        translation: { kind: "keep", reason: "封面" },
      });
      writer.set_meta(project, "project_runtime_revision.pdf", 1);
    });
    expect(await service.read()).toMatchObject({
      sectionRevisions: { pdf: 1 },
      snapshot: {
        entries: expect.arrayContaining([
          expect.objectContaining({ progress: expect.objectContaining({ skipped_count: 1 }) }),
        ]),
      },
    });
    await database.transaction(project, (writer) => {
      writer.patch_item_translation_fields(project, [
        { item_id: 1, next: { dst: "译文", name_dst: null, status: "PROCESSED" } },
      ]);
      writer.set_meta(project, "project_runtime_revision.items", 2);
    });
    expect((await service.read()).sectionRevisions.items).toBe(2);
    expect((await service.read_translation_stats()).stats.completed_count).toBe(1);
    await database.transaction(project, (writer) => {
      writer.delete_asset(project, "book.pdf");
      writer.set_meta(project, "project_runtime_revision.files", 1);
      writer.set_meta(project, "project_runtime_revision.pdf", 2);
    });
    expect(await service.read()).toMatchObject({
      sectionRevisions: { files: 1, pdf: 2, items: 2 },
      snapshot: { entries: [{ rel_path: "script.txt", progress: { completed_count: 1 } }] },
    });
    expect(await database.read_pdf_summaries(project)).toEqual({});
  } finally {
    await database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// query service 测试只关心公开读取结果，item helper 提供稳定的最小项目行。
function create_item(overrides: JsonRecord): JsonRecord {
  return {
    id: 1,
    src: "こんにちは",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row: 0,
    file_type: "TXT",
    file_path: "script.txt",
    status: "NONE",
    skip_internal_filter: false,
    ...overrides,
  };
}

describe("ProjectSummaryService", () => {
  it("从数据库返回项目摘要与 revision", async () => {
    const { service } = await create_service([
      create_item({ id: 1, status: "PROCESSED" }),
      create_item({ id: 2, src: "失敗", status: "ERROR" }),
    ]);

    const result = await service.read();

    expect(result).toMatchObject({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { items: 7 },
    });
  });

  it("项目摘要按 asset sort_order 返回文件顺序", async () => {
    const { service } = await create_service(
      [
        create_item({ id: 1, file_path: "a.txt", src: "A" }),
        create_item({ id: 2, file_path: "b.txt", src: "B" }),
      ],
      [
        { path: "b.txt", sort_order: 0, file_type: "TXT" },
        { path: "a.txt", sort_order: 1, file_type: "TXT" },
      ],
    );

    const result = await service.read();

    expect(result).toMatchObject({
      snapshot: {
        entries: [
          { rel_path: "b.txt", sort_index: 0, progress: { total_count: 1 } },
          { rel_path: "a.txt", sort_index: 1, progress: { total_count: 1 } },
        ],
      },
    });
  });

  it("工程完成率包含成功与跳过，失败和待处理计入总量", async () => {
    const { service } = await create_service(
      [
        create_item({ id: 1, status: "PROCESSED" }),
        create_item({ id: 2, src: "跳过", status: "EXCLUDED" }),
        create_item({ id: 3, file_path: "waiting.txt", status: "NONE" }),
        create_item({ id: 4, src: "翻译失败", status: "ERROR" }),
      ],
      [
        { path: "script.txt", sort_order: 0, file_type: "TXT" },
        { path: "waiting.txt", sort_order: 1, file_type: "TXT" },
      ],
    );

    const result = await service.read_translation_stats();
    expect(result).toMatchObject({
      projectPath: "E:/Project/demo.lg",
      stats: {
        total_items: 4,
        completed_count: 1,
        skipped_count: 1,
        failed_count: 1,
        pending_count: 1,
        completion_percent: 50,
      },
    });
    expect((await service.read()).snapshot.entries.map((entry) => entry.progress)).toEqual([
      {
        unit: "line",
        total_count: 3,
        completed_count: 1,
        skipped_count: 1,
        failed_count: 1,
        pending_count: 0,
        completion_percent: 67,
      },
      {
        unit: "line",
        total_count: 1,
        completed_count: 0,
        skipped_count: 0,
        failed_count: 0,
        pending_count: 1,
        completion_percent: 0,
      },
    ]);
  });

  it("工程统计包含无文件路径条目，工作台只按资产列文件", async () => {
    const { service } = await create_service([
      create_item({ id: 1, file_path: "", status: "PROCESSED" }),
      create_item({ id: 2, file_path: "script.txt", status: "NONE" }),
    ]);

    expect((await service.read_translation_stats()).stats).toMatchObject({
      total_items: 2,
      completed_count: 1,
      pending_count: 1,
    });
    expect((await service.read()).snapshot.entries).toMatchObject([
      { rel_path: "script.txt", progress: { total_count: 1, pending_count: 1 } },
    ]);
  });

  it("零条目文本资产仍返回全零进度", async () => {
    const { service } = await create_service(
      [],
      [
        { path: "empty.txt", sort_order: 0, file_type: "TXT" },
        { path: "book.pdf", sort_order: 1, file_type: "PDF" },
      ],
      {
        "book.pdf": { pages: 2, translated_pages: 1, omitted_pages: 1, kept_pages: 0 },
      },
    );

    const entries = (await service.read()).snapshot.entries;
    expect(entries[0]).toEqual({
      rel_path: "empty.txt",
      file_type: "TXT",
      sort_index: 0,
      progress: {
        unit: "line",
        total_count: 0,
        completed_count: 0,
        skipped_count: 0,
        failed_count: 0,
        pending_count: 0,
        completion_percent: 0,
      },
    });
    expect(entries[1]?.progress.total_count).toBe(2);
  });

  it("PDF 按原页汇总译稿、确认保留和省略，失败状态不适用", async () => {
    const { service } = await create_service(
      [],
      [{ path: "book.pdf", sort_order: 0, file_type: "PDF" }],
      {
        "book.pdf": { pages: 4, translated_pages: 1, omitted_pages: 1, kept_pages: 1 },
      },
    );
    expect((await service.read()).snapshot.entries).toEqual([
      {
        rel_path: "book.pdf",
        file_type: "PDF",
        sort_index: 0,
        progress: {
          unit: "page",
          total_count: 4,
          completed_count: 1,
          skipped_count: 2,
          failed_count: null,
          pending_count: 1,
          completion_percent: 75,
        },
      },
    ]);
    expect((await service.read_translation_stats()).stats.total_items).toBe(0);
  });

  // 轻量数据库桩只覆盖文件到进度的映射；SQL 分组由访问层测试覆盖。
  async function create_service(
    items: Record<string, unknown>[],
    asset_records: Array<{ path: string; sort_order: number; file_type: string }> = [
      { path: "script.txt", sort_order: 0, file_type: "TXT" },
    ],
    pdf_summaries: Record<string, PDFSummary> = {},
  ): Promise<{
    service: ProjectSummaryService;
  }> {
    const status_counts = build_status_counts(items);
    const database = {
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        return callback(this as unknown as ProjectDatabaseAccess);
      },
      get_all_meta: () => ({
        "project_runtime_revision.items": 7,
      }),
      get_all_asset_records: () => asset_records,
      read_pdf_summaries: () => pdf_summaries,
      read_item_status_counts: () => status_counts,
    } as unknown as ProjectDatabase;
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded("E:/Project/demo.lg");
    return {
      service: new ProjectSummaryService(session_state, database),
    };
  }
});

/** 测试桩按共享分类器生成与 SQL 聚合相同形状的文件桶。 */
function build_status_counts(
  items: readonly Record<string, unknown>[],
): Map<string, ProjectTranslationStatusCounts> {
  const counts_by_file = new Map<string, ProjectTranslationStatusCounts>();
  for (const item of items) {
    const file_path = String(item.file_path ?? "");
    const counts = counts_by_file.get(file_path) ?? create_project_translation_status_counts();
    add_project_translation_status_count(counts, String(item.status ?? "NONE"));
    counts_by_file.set(file_path, counts);
  }
  return counts_by_file;
}
