import type { JsonRecord } from "../../domain/json";
import type { ProjectDatabaseAccess } from "../database/database-operations";
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import {
  add_project_translation_status_count,
  create_project_translation_status_counts,
  type ProjectTranslationStatusCounts,
} from "../../shared/project-translation-stats";
import { create_pdf_fixture } from "../file/pdf/test-support";
import { read_pdf_document } from "../file/pdf/pdf-document";

import { ProjectDatabase } from "../database/database-operations";
import {
  read_project_status_counts_snapshot,
  type ProjectStatusCountsSnapshot,
} from "../database/project-status-counts";
import { ProjectStatusCountsWorkerClient } from "../worker/project-status-counts-worker-client";
import { ProjectSessionState } from "./project-session-state";
import { ProjectSummaryService } from "./project-summary-service";
import { ProjectWriteStore } from "./project-write-store";
import { normalize_translation_item_patches } from "./project-write-request";
import type { ProjectStatusCountsReader } from "./project-status-counts-cache";
import type { PDFSummary } from "../../shared/pdf";

it("工作台摘要按数据库提交事实返回文件进度与修订", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-summary-db-"));
  const project = path.join(root, "test.lg");
  const bytes = create_pdf_fixture();
  const document = read_pdf_document(bytes);
  const database = new ProjectDatabase("1.0.0");
  const session = new ProjectSessionState();
  const status_counts_reader = new ProjectStatusCountsWorkerClient({
    execution: { kind: "in_process" },
  });
  try {
    await database.create_project(project, "test", (writer) => {
      writer.add_asset(project, "book.pdf", bytes, "PDF", document);
      writer.add_asset(project, "script.txt", Buffer.from("こんにちは"), "TXT", null);
      writer.set_items(project, [create_item({})]);
    });
    await session.mark_loaded(project);
    const service = new ProjectSummaryService(session, database, status_counts_reader);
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
    await service.dispose();
  } finally {
    await status_counts_reader.dispose();
    await database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("同路径卸载重开后状态计数按新会话从真实数据库重读", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-summary-reopen-db-"));
  const project = path.join(root, "test.lg");
  const database = new ProjectDatabase("1.0.0");
  const session = new ProjectSessionState();
  const status_counts_reader = new ProjectStatusCountsWorkerClient({
    execution: { kind: "in_process" },
  });
  try {
    await database.create_project(project, "test", (writer) => {
      writer.add_asset(project, "a.txt", Buffer.from("A"), "TXT", null);
      writer.set_items(project, [
        create_item({ id: 1, file_path: "a.txt", status: "NONE" }),
        create_item({ id: 2, file_path: "a.txt", status: "NONE" }),
      ]);
      writer.set_meta(project, "project_runtime_revision.items", 1);
    });
    await session.mark_loaded(project);
    const service = new ProjectSummaryService(session, database, status_counts_reader);
    expect((await service.read()).snapshot.entries[0]?.progress.pending_count).toBe(2);

    await database.transaction(project, (writer) => {
      writer.patch_item_translation_fields(project, [
        { item_id: 1, next: { dst: "译文", name_dst: null, status: "PROCESSED" } },
      ]);
      writer.set_meta(project, "project_runtime_revision.items", 2);
    });
    // 卸载等待已派发扫描结算，同路径重开必须按新会话重新读取数据库事实。
    await session.clear();
    await session.mark_loaded(project);
    const reopened = await service.read();
    expect(reopened.sectionRevisions.items).toBe(2);
    expect(reopened.snapshot.entries[0]?.progress).toMatchObject({
      total_count: 2,
      completed_count: 1,
      pending_count: 1,
    });

    // 订阅在装配释放时移除；已派发扫描已经结算，验证释放后不再保留统计订阅。
    await service.dispose();
  } finally {
    await status_counts_reader.dispose();
    await database.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("工作台摘要与真实批次提交交错", () => {
  it.each([1, 4, 5] as const)("%i 次提交穿过工作台读取，不发布混合修订", async (batches) => {
    const observed_revisions: number[] = [];
    let committed = 0;
    const { database, a, service, dispose } = await create_revision_fixture(async (project) => {
      const commit_next = async (): Promise<void> => {
        if (committed === batches) return;
        const next = committed + 1;
        // 生产批次写入口在真实工程队列中提交条目和修订。
        const ack = await writes.apply_translation_item_patches({
          projectPath: project,
          items: normalize_translation_item_patches([
            { item_id: next, dst: `译文 ${next}`, name_dst: null, status: "PROCESSED" },
          ]),
          translationExtras: {},
        });
        expect(ack).toMatchObject({ changed_item_ids: [next], section_revisions: { items: next } });
        committed = next;
      };
      await commit_next(); // 文件快照已读完，独立计数尚未开始。
      const counts = read_project_status_counts_snapshot(project);
      observed_revisions.push(counts.revision);
      // 计数事务已结束但回包未到；下一轮文件快照会越过这份计数的修订。
      await commit_next();
      return counts;
    });
    const writes = new ProjectWriteStore(database, () => undefined, null);
    try {
      const result = service.read();
      if (batches === 5) {
        await expect(result).rejects.toMatchObject({
          code: "data.revision_conflict",
          diagnostic_context: { operation: "workbench_snapshot", attempts: 3 },
        });
        expect(observed_revisions).toEqual([1, 3, 5]);
      } else {
        await expect(result).resolves.toMatchObject({
          sectionRevisions: { items: batches },
          snapshot: {
            entries: [{ progress: { completed_count: batches, pending_count: 5 - batches } }],
          },
        });
        // 只写一次时重读的文件快照能复用首次计数；四批写完则由第三次计数收敛。
        expect(observed_revisions).toEqual(batches === 1 ? [1] : [1, 3, 4]);
      }
      expect(committed).toBe(batches);
      expect(await service.read()).toMatchObject({
        projectPath: a,
        sectionRevisions: { items: batches },
        snapshot: {
          entries: [{ progress: { completed_count: batches, pending_count: 5 - batches } }],
        },
      });
    } finally {
      await dispose();
    }
  });

  it("换代取消穿过真实提交的旧快照，不补扫 A，也不盖过 B", async () => {
    const read_a = Promise.withResolvers<void>();
    const reply_a = Promise.withResolvers<void>();
    const scans: string[] = [];
    const { a, b, session, service, database, dispose } = await create_revision_fixture(
      async (project) => {
        scans.push(project);
        const counts = read_project_status_counts_snapshot(project);
        if (project === a) {
          read_a.resolve();
          await reply_a.promise;
        }
        return counts;
      },
    );
    const old = service.read();
    void old.catch(() => undefined);
    try {
      await Promise.race([read_a.promise, old]);
      const writes = new ProjectWriteStore(database, () => undefined, null);
      const ack = await writes.apply_translation_item_patches({
        projectPath: a,
        items: normalize_translation_item_patches([
          { item_id: 1, dst: "译文", name_dst: null, status: "PROCESSED" },
        ]),
        translationExtras: {},
      });
      expect(ack.section_revisions.items).toBe(1);
      await session.mark_loaded(b);
      expect(await service.read()).toMatchObject({
        projectPath: b,
        sectionRevisions: { items: 0 },
        snapshot: { entries: [{ rel_path: "b.txt", progress: { pending_count: 1 } }] },
      });
      reply_a.resolve();
      await expect(old).rejects.toMatchObject({ code: "runtime.cancelled" });
      expect(scans).toEqual([a, b]);
    } finally {
      reply_a.resolve();
      await old.catch(() => undefined);
      await dispose();
    }
  });

  it("独立计数遭遇真实 SQLite 写锁时保留 database.busy，不按 revision 重试", async () => {
    let scans = 0;
    const { service, dispose } = await create_revision_fixture(async (project) => {
      scans += 1;
      using holder = new DatabaseSync(project);
      holder.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      return read_project_status_counts_snapshot(project);
    });
    try {
      await expect(service.read()).rejects.toMatchObject({
        code: "database.busy",
        diagnostic_context: { operation: "status_counts" },
      });
      expect(scans).toBe(1);
    } finally {
      await dispose();
    }
  }, 15_000);
});

async function create_revision_fixture(read_counts: ProjectStatusCountsReader["read"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-summary-revision-"));
  const a = path.join(root, "a.lg");
  const b = path.join(root, "b.lg");
  const database = new ProjectDatabase("1.0.0");
  const session = new ProjectSessionState();
  const service = new ProjectSummaryService(session, database, { read: read_counts });
  const dispose = async (): Promise<void> => {
    await service.dispose();
    await database.close();
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    for (const [project, asset, item_count] of [
      [a, "a.txt", 5],
      [b, "b.txt", 1],
    ] as const) {
      await database.create_project(project, asset, (writer) => {
        writer.add_asset(project, asset, Buffer.from(asset), "TXT", null);
        writer.set_items(
          project,
          Array.from({ length: item_count }, (_, index) =>
            create_item({ id: index + 1, row: index, file_path: asset, src: `原文 ${index + 1}` }),
          ),
        );
      });
    }
    await session.mark_loaded(a);
    return { a, b, database, session, service, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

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

  it("同一 revision 的工作台与工程统计复用状态计数", async () => {
    const { service, status_counts_reads } = await create_service([
      create_item({ id: 1, status: "PROCESSED" }),
    ]);

    await service.read();
    await service.read_translation_stats();

    expect(status_counts_reads()).toBe(1);
  });

  it("状态计数修订晚于文件快照时重读整份快照再发布", async () => {
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded("E:/Project/demo.lg");
    let database_reads = 0;
    const database = {
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        database_reads += 1;
        const items_revision = database_reads === 1 ? 1 : 2;
        const entries =
          database_reads === 1
            ? [{ path: "a.txt", sort_order: 0, file_type: "TXT" }]
            : [
                { path: "a.txt", sort_order: 0, file_type: "TXT" },
                { path: "b.txt", sort_order: 1, file_type: "TXT" },
              ];
        return callback({
          get_all_meta: () => ({ "project_runtime_revision.items": items_revision }),
          get_all_asset_records: () => entries,
          read_pdf_summaries: () => ({}),
        } as unknown as ProjectDatabaseAccess);
      },
    } as unknown as ProjectDatabase;
    const status_counts = build_status_counts([
      create_item({ id: 1, file_path: "a.txt", status: "PROCESSED" }),
      create_item({ id: 2, file_path: "b.txt", status: "PROCESSED" }),
    ]);
    const status_counts_reader = {
      async read(): Promise<ProjectStatusCountsSnapshot> {
        return { revision: 2, counts: [...status_counts] };
      },
    };
    const service = new ProjectSummaryService(session_state, database, status_counts_reader);

    const result = await service.read();

    expect(database_reads).toBe(2);
    expect(result.sectionRevisions.items).toBe(2);
    expect(result.snapshot.entries.map((entry) => entry.rel_path)).toEqual(["a.txt", "b.txt"]);
    expect(result.snapshot.entries.map((entry) => entry.progress.completed_count)).toEqual([1, 1]);
  });

  it("四个并发工作台请求共享一次过期计数读取和一次补扫", async () => {
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded("E:/Project/demo.lg");
    const database = {
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        return callback({
          get_all_meta: () => ({ "project_runtime_revision.items": 2 }),
          get_all_asset_records: () => [{ path: "a.txt", sort_order: 0, file_type: "TXT" }],
          read_pdf_summaries: () => ({}),
        } as unknown as ProjectDatabaseAccess);
      },
    } as unknown as ProjectDatabase;
    let reads = 0;
    const stale = build_status_counts([create_item({ id: 1, file_path: "a.txt", status: "NONE" })]);
    const current = build_status_counts([
      create_item({ id: 1, file_path: "a.txt", status: "PROCESSED" }),
    ]);
    const status_counts_reader = {
      async read(): Promise<ProjectStatusCountsSnapshot> {
        reads += 1;
        return reads === 1
          ? { revision: 1, counts: [...stale] }
          : { revision: 2, counts: [...current] };
      },
    };
    const service = new ProjectSummaryService(session_state, database, status_counts_reader);

    const results = await Promise.all(Array.from({ length: 4 }, async () => await service.read()));

    expect(reads).toBe(2);
    expect(results.map((result) => result.sectionRevisions.items)).toEqual([2, 2, 2, 2]);
    expect(results.map((result) => result.snapshot.entries[0]?.progress.completed_count)).toEqual([
      1, 1, 1, 1,
    ]);
  });

  it("同路径重开后旧请求在计数返回时退出，且不派发补扫或污染新会话", async () => {
    const project_path = "E:/Project/demo.lg";
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded(project_path);
    let items_revision = 10;
    const database = {
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        return callback({
          get_all_meta: () => ({ "project_runtime_revision.items": items_revision }),
          get_all_asset_records: () => [{ path: "a.txt", sort_order: 0, file_type: "TXT" }],
          read_pdf_summaries: () => ({}),
        } as unknown as ProjectDatabaseAccess);
      },
    } as unknown as ProjectDatabase;
    const first_counts = deferred<ProjectStatusCountsSnapshot>();
    const fresh_counts = build_status_counts([
      create_item({ id: 1, file_path: "a.txt", status: "PROCESSED" }),
    ]);
    let reads = 0;
    const status_counts_reader = {
      read(): Promise<ProjectStatusCountsSnapshot> {
        reads += 1;
        return reads === 1
          ? first_counts.promise
          : Promise.resolve({ revision: 1, counts: [...fresh_counts] });
      },
    };
    const service = new ProjectSummaryService(session_state, database, status_counts_reader);
    const stale_request = service.read();
    await setImmediate();
    expect(reads).toBe(1);

    // 卸载必须等已派发的扫描关闭独立连接后才能完成；换代期间旧请求保持未派发下一次读取。
    const clearing = session_state.clear();
    await setImmediate();
    expect(reads).toBe(1);
    items_revision = 1;
    first_counts.resolve({
      revision: 10,
      counts: [
        ...build_status_counts([
          create_item({ id: 1, file_path: "a.txt", status: "RULE_SKIPPED" }),
        ]),
      ],
    });
    await clearing;

    await expect(stale_request).rejects.toMatchObject({ code: "runtime.cancelled" });
    expect(reads).toBe(1);

    await session_state.mark_loaded(project_path);
    const fresh = await service.read();
    expect(reads).toBe(2);
    expect(fresh.snapshot.entries[0]?.progress.completed_count).toBe(1);
  });

  it("同路径重开后旧工程统计在计数返回时退出，不补扫也不污染新会话", async () => {
    const project_path = "E:/Project/demo.lg";
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded(project_path);
    let items_revision = 10;
    const database = {
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        return callback({
          get_all_meta: () => ({ "project_runtime_revision.items": items_revision }),
          get_all_asset_records: () => [{ path: "a.txt", sort_order: 0, file_type: "TXT" }],
          read_pdf_summaries: () => ({}),
        } as unknown as ProjectDatabaseAccess);
      },
    } as unknown as ProjectDatabase;
    const first_counts = deferred<ProjectStatusCountsSnapshot>();
    const fresh_counts = build_status_counts([
      create_item({ id: 1, file_path: "a.txt", status: "PROCESSED" }),
    ]);
    let reads = 0;
    const status_counts_reader = {
      read(): Promise<ProjectStatusCountsSnapshot> {
        reads += 1;
        return reads === 1
          ? first_counts.promise
          : Promise.resolve({ revision: 1, counts: [...fresh_counts] });
      },
    };
    const service = new ProjectSummaryService(session_state, database, status_counts_reader);
    const stale_request = service.read_translation_stats();
    await setImmediate();
    expect(reads).toBe(1);

    // 卸载等待旧扫描结算；旧会话计数回包后才能完成换代。
    const clearing = session_state.clear();
    await setImmediate();
    items_revision = 1;
    // 旧会话捕获的 minimum 为 10；该结果落后于旧快照，旧实现会继续补扫。
    first_counts.resolve({ revision: 1, counts: [...fresh_counts] });
    await clearing;

    await expect(stale_request).rejects.toMatchObject({ code: "runtime.cancelled" });
    expect(reads).toBe(1);

    await session_state.mark_loaded(project_path);
    const fresh = await service.read_translation_stats();
    expect(fresh.stats.completed_count).toBe(1);
    expect(reads).toBe(2);
    expect((await service.read_translation_stats()).stats.completed_count).toBe(1);
    expect(reads).toBe(2);
  });

  it("状态计数持续落后于文件修订时有界结束", async () => {
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded("E:/Project/demo.lg");
    const database = {
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        return callback({
          get_all_meta: () => ({ "project_runtime_revision.items": 2 }),
          get_all_asset_records: () => [{ path: "a.txt", sort_order: 0, file_type: "TXT" }],
          read_pdf_summaries: () => ({}),
        } as unknown as ProjectDatabaseAccess);
      },
    } as unknown as ProjectDatabase;
    const counts = build_status_counts([
      create_item({ id: 1, file_path: "a.txt", status: "NONE" }),
    ]);
    let reads = 0;
    const status_counts_reader = {
      async read(): Promise<ProjectStatusCountsSnapshot> {
        reads += 1;
        return { revision: 1, counts: [...counts] };
      },
    };
    const service = new ProjectSummaryService(session_state, database, status_counts_reader);

    await expect(service.read()).rejects.toMatchObject({ code: "data.revision_conflict" });
    expect(reads).toBe(3);
  });

  it("同路径卸载重开后按新会话重读，不复用旧会话计数", async () => {
    const project_path = "E:/Project/demo.lg";
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded(project_path);
    let counts = build_status_counts([
      create_item({ id: 1, file_path: "a.txt", status: "NONE" }),
      create_item({ id: 2, file_path: "b.txt", status: "RULE_SKIPPED" }),
    ]);
    const status_counts_reader = {
      read: async (): Promise<ProjectStatusCountsSnapshot> => ({
        revision: 7,
        counts: [...counts],
      }),
    };
    const database = {
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        return callback({
          get_all_meta: () => ({ "project_runtime_revision.items": 7 }),
          get_all_asset_records: () => [
            { path: "a.txt", sort_order: 0, file_type: "TXT" },
            { path: "b.txt", sort_order: 1, file_type: "TXT" },
          ],
          read_pdf_summaries: () => ({}),
        } as unknown as ProjectDatabaseAccess);
      },
    } as unknown as ProjectDatabase;
    const service = new ProjectSummaryService(session_state, database, status_counts_reader);
    const first = await service.read();
    expect(first.snapshot.entries.map((entry) => entry.progress.pending_count)).toEqual([1, 0]);

    counts = build_status_counts([
      create_item({ id: 1, file_path: "a.txt", status: "NONE" }),
      create_item({ id: 2, file_path: "b.txt", status: "NONE" }),
    ]);
    await session_state.clear();
    await session_state.mark_loaded(project_path);
    const reopened = await service.read();
    expect(reopened.snapshot.entries.map((entry) => entry.progress.pending_count)).toEqual([1, 1]);
    expect(reopened.snapshot.entries.map((entry) => entry.progress.skipped_count)).toEqual([0, 0]);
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
    status_counts_reads: () => number;
  }> {
    const status_counts = build_status_counts(items);
    let status_counts_read_count = 0;
    const status_counts_reader = {
      async read(): Promise<ProjectStatusCountsSnapshot> {
        status_counts_read_count += 1;
        return { revision: 7, counts: [...status_counts] };
      },
    };
    const database = {
      async read<T>(_path: string, callback: (reader: ProjectDatabaseAccess) => T): Promise<T> {
        return callback(this as unknown as ProjectDatabaseAccess);
      },
      get_all_meta: () => ({
        "project_runtime_revision.items": 7,
      }),
      get_all_asset_records: () => asset_records,
      read_pdf_summaries: () => pdf_summaries,
    } as unknown as ProjectDatabase;
    const session_state = new ProjectSessionState();
    await session_state.mark_loaded("E:/Project/demo.lg");
    return {
      service: new ProjectSummaryService(session_state, database, status_counts_reader),
      status_counts_reads: () => status_counts_read_count,
    };
  }
});

/** 可控制完成时机的 Promise，用于把会话切换插在一次等待中间。 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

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
