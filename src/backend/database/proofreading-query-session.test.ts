import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import type { PDFDocumentRecord, PDFPageTranslation } from "../../shared/pdf";
import type { QualitySnapshot } from "../../shared/quality/quality-rule-state";
import type { TextProcessingConfig } from "../../shared/text/text-processing";
import {
  build_proofreading_page_row_id,
  type ProofreadingFilterOptions,
  type ProofreadingItemRecord,
  type ProofreadingItemText,
  type ProofreadingTextSource,
} from "../../shared/proofreading/proofreading-types";
import type { ProofreadingSyncHeader } from "../../shared/proofreading/proofreading-reader";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import {
  PROOFREADING_QUERY_SESSION_DISK_LIMIT_BYTES,
  ProofreadingQuerySession,
  recover_proofreading_query_session_residue,
} from "./proofreading-query-session";

const cleanup_roots: string[] = [];
const open_sessions: ProofreadingQuerySession[] = [];

const QUALITY: QualitySnapshot = {
  glossary: { enabled: false, mode: "off", revision: 0, entries: [] },
  pre_replacement: { enabled: false, mode: "off", revision: 0, entries: [] },
  post_replacement: { enabled: false, mode: "off", revision: 0, entries: [] },
  text_preserve: { enabled: false, mode: "off", revision: 0, entries: [] },
};

const PROCESSING_CONFIG: TextProcessingConfig = {
  source_language: "JA",
  target_language: "ZH",
};

const FILTERS: ProofreadingFilterOptions = {
  outcomes: [
    "NONE",
    "NO_WARNING",
    "RULE_SKIPPED",
    "EXCLUDED",
    "GLOSSARY",
    "TEXT_PRESERVE",
    "CUSTOM",
  ],
  files: { mode: "default" },
  glossary_entry_ids: [],
  include_without_glossary_miss: true,
};

/** 测试用绝对磁盘读数替身：只替换主库文件大小，避免写入真实 768 MiB 才能触发上限。 */
class SessionDiskOverrideNativeFs extends NativeFs {
  public main_size_override: number | null = null;

  public override stat(target_path: string): ReturnType<NativeFs["stat"]> {
    if (this.main_size_override !== null && path.basename(target_path) === "cache.sqlite") {
      return { size: this.main_size_override } as ReturnType<NativeFs["stat"]>;
    }
    return super.stat(target_path);
  }
}

function create_temp_dir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-query-session-"));
  cleanup_roots.push(root);
  return root;
}

function create_text_source(items: ProofreadingItemRecord[]): {
  source: ProofreadingTextSource;
  update: (item: ProofreadingItemRecord) => void;
} {
  const by_id = new Map<number, ProofreadingItemText>(
    items.map((item) => [
      item.item_id,
      { src: item.src, dst: item.dst, name_src: item.name_src, name_dst: item.name_dst },
    ]),
  );
  return {
    source: { readItemText: (item_id) => by_id.get(item_id) ?? null },
    update: (item) =>
      by_id.set(item.item_id, {
        src: item.src,
        dst: item.dst,
        name_src: item.name_src,
        name_dst: item.name_dst,
      }),
  };
}

function create_items(): ProofreadingItemRecord[] {
  return [
    {
      item_id: 1,
      file_path: "a.txt",
      internal_file_path: null,
      row_number: 1,
      src: "A",
      dst: "甲",
      name_src: null,
      name_dst: null,
      status: "PROCESSED",
      file_type: "TXT",
    },
    {
      item_id: 2,
      file_path: "a.txt",
      internal_file_path: null,
      row_number: 2,
      src: "   ",
      dst: "空",
      name_src: null,
      name_dst: null,
      status: "PROCESSED",
      file_type: "TXT",
    },
    {
      item_id: 3,
      file_path: "a.txt",
      internal_file_path: null,
      row_number: 3,
      src: "C",
      dst: "丙",
      name_src: null,
      name_dst: null,
      status: "NONE",
      file_type: "TXT",
    },
  ];
}

function create_pages(): PDFDocumentRecord[] {
  const translations: PDFPageTranslation[] = [{ kind: "translate", markdown: "needle" }, null];
  return [
    {
      file_path: "b.pdf",
      document: {
        digest: "source",
        pages: translations.map((translation, index) => ({
          page: index + 1,
          width: 300,
          height: 300,
          rotation: 0,
          label: null,
          translation,
          reviewed: false,
          notes: "",
        })),
      },
    },
  ];
}

function create_header(
  total_item_count: number,
  revisions: ProofreadingSyncHeader["revisions"] = {
    files: 0,
    items: 1,
    quality: 1,
    proofreading: 0,
  },
): ProofreadingSyncHeader {
  return {
    projectId: "E:/Project/demo.lg",
    revisions,
    total_item_count,
    quality: QUALITY,
    processingConfig: PROCESSING_CONFIG,
  };
}

async function create_session(options: {
  root_dir: string | null;
  native_fs?: NativeFs;
  text_source: ProofreadingTextSource;
  read_files?: () => readonly { rel_path: string; file_type: string }[];
}): Promise<ProofreadingQuerySession> {
  const session = await ProofreadingQuerySession.create({
    root_dir: options.root_dir,
    native_fs: options.native_fs ?? default_native_fs,
    text_source: options.text_source,
    read_files: options.read_files ?? (() => []),
  });
  open_sessions.push(session);
  return session;
}

afterEach(async () => {
  for (const session of open_sessions.splice(0)) {
    await session.dispose().catch(() => undefined);
  }
  for (const root of cleanup_roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("proofreading-query-session", () => {
  it("文件会话独占目录并在释放后删除，内存会话不落盘", async () => {
    const root = create_temp_dir();
    const session = await create_session({
      root_dir: root,
      text_source: { readItemText: () => null },
    });
    expect(session.is_available()).toBe(true);
    const directories = fs.readdirSync(root);
    expect(directories).toHaveLength(1);
    expect(directories[0]).toMatch(/^session-\d+-[a-f0-9]{32}$/);
    const session_directory = path.join(root, directories[0]!);
    expect(fs.existsSync(path.join(session_directory, "cache.sqlite"))).toBe(true);
    expect(fs.statSync(path.join(session_directory, "temp")).isDirectory()).toBe(true);

    await session.dispose();
    expect(fs.readdirSync(root)).toEqual([]);

    const memory = await create_session({
      root_dir: null,
      text_source: { readItemText: () => null },
    });
    expect(memory.is_available()).toBe(true);
    await memory.dispose();
  });

  it("全量发布后独立同步文件与页面，增量保留视图且页面删除剪除成员", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const text = create_text_source(items);
    let files = [
      { rel_path: "a.txt", file_type: "TXT" },
      { rel_path: "b.pdf", file_type: "PDF" },
    ];
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
      read_files: () => files,
    });
    const header = create_header(items.length);
    const builder = session.begin_evaluated_full(header);
    try {
      builder.append(items.slice(0, 2), {
        evaluations: items.slice(0, 2).map((item) => ({
          item_id: item.item_id,
          evaluation: { warnings: [], glossary_applications: [] },
        })),
      });
      builder.append(items.slice(2), {
        evaluations: items.slice(2).map((item) => ({
          item_id: item.item_id,
          evaluation: { warnings: [], glossary_applications: [] },
        })),
      });
      const committed = builder.commit();
      // 新工程在全量提交后先发布空文件摘要，随后由独立同步填充事实。
      expect(committed.files).toEqual([]);
      expect(committed.revisions.items).toBe(1);
    } finally {
      builder.dispose();
    }

    const synced_files = session.sync_files(files, 1);
    expect(synced_files.files).toEqual([
      { file_path: "a.txt", internal_file_path: null, kind: "item", count: 3 },
      { file_path: "b.pdf", internal_file_path: null, kind: "page", count: 0 },
    ]);
    const synced_pages = session.sync_pages(create_pages(), 1);
    expect(synced_pages.files.find((file) => file.file_path === "b.pdf")?.count).toBe(2);

    const page_one = build_proofreading_page_row_id("b.pdf", 1);
    const page_two = build_proofreading_page_row_id("b.pdf", 2);
    const view = await session.read_list_view({
      filters: FILTERS,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
      window_count: 100,
    });
    expect(view.window_rows.map((row) => row.row_id)).toEqual(["1", "2", "3", page_one, page_two]);
    expect(session.read_context_items({ row_id: "2" }).map((item) => item.row_id)).toEqual([
      "1",
      "2",
      "3",
    ]);

    const updated = { ...items[1]!, src: "B", dst: "乙" };
    text.update(updated);
    const delta = session.apply_item_delta({
      projectId: header.projectId,
      revisions: { files: 1, items: 2, quality: 1, proofreading: 0 },
      upsertItems: [updated],
    });
    expect(delta.revisions.items).toBe(2);
    // 增量不重建视图，旧窗口按当前正文重新组装。
    expect(
      session.read_list_window({ view_id: view.view_id, start: 0, count: 100 }).rows,
    ).toMatchObject([
      { kind: "item", item: { item_id: 1 } },
      { kind: "item", item: { item_id: 2, dst: "乙" } },
      { kind: "item", item: { item_id: 3 } },
      { kind: "page", row_id: page_one },
      { kind: "page", row_id: page_two },
    ]);
    expect(session.read_context_items({ row_id: "2" }).map((item) => item.row_id)).toEqual([
      "1",
      "2",
      "3",
    ]);

    const reduced_pages: PDFDocumentRecord[] = [
      {
        file_path: "b.pdf",
        document: {
          ...create_pages()[0]!.document,
          pages: create_pages()[0]!.document.pages.slice(0, 1),
        },
      },
    ];
    const reduced = session.sync_pages(reduced_pages, 2);
    expect(reduced.files.find((file) => file.file_path === "b.pdf")?.count).toBe(1);
    // 页面删除从活动视图剪除成员并重排；新页仍只经新视图进入。
    expect(
      session
        .read_list_window({ view_id: view.view_id, start: 0, count: 100 })
        .rows.map((row) => row.row_id),
    ).toEqual(["1", "2", "3", page_one]);
  });

  it("同工程全量重建保留已移除文件的行，并按 reader 自然序排在声明文件之后", async () => {
    const root = create_temp_dir();
    const items = [
      ...create_items(),
      {
        item_id: 4,
        file_path: "c.txt",
        internal_file_path: null,
        row_number: 1,
        src: "D",
        dst: "丁",
        name_src: null,
        name_dst: null,
        status: "PROCESSED",
        file_type: "TXT",
      },
    ];
    const text = create_text_source(items);
    let files = [
      { rel_path: "a.txt", file_type: "TXT" },
      { rel_path: "b.pdf", file_type: "PDF" },
      { rel_path: "c.txt", file_type: "TXT" },
    ];
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
      read_files: () => files,
    });
    const commit_all = (): void => {
      const builder = session.begin_evaluated_full(create_header(items.length));
      try {
        builder.append(items, {
          evaluations: items.map((item) => ({
            item_id: item.item_id,
            evaluation: { warnings: [], glossary_applications: [] },
          })),
        });
        builder.commit();
      } finally {
        builder.dispose();
      }
    };
    const read_row_ids = async (): Promise<string[]> =>
      (
        await session.read_list_view({
          filters: FILTERS,
          keyword: "",
          scope: "all",
          is_regex: false,
          sort_state: null,
          window_count: 100,
        })
      ).window_rows.map((row) => row.row_id);

    commit_all();
    session.sync_files(files, 1);
    session.sync_pages(create_pages(), 1);
    const initial_row_ids = await read_row_ids();

    // 文件列表移除 c.txt 后，旧代仍有该文件的条目行；全量重建仍须补声明该路径。
    files = files.slice(0, 2);
    expect(() => commit_all()).not.toThrow();
    session.sync_files(files, 2);
    expect(await read_row_ids()).toEqual(initial_row_ids);
    expect(initial_row_ids).toEqual([
      "1",
      "2",
      "3",
      build_proofreading_page_row_id("b.pdf", 1),
      build_proofreading_page_row_id("b.pdf", 2),
      "4",
    ]);
  });

  it("全量重建合并构建期间的文件与页面修订，并重放最新文件排列", async () => {
    const root = create_temp_dir();
    const items: ProofreadingItemRecord[] = [
      {
        item_id: 1,
        file_path: "a.txt",
        internal_file_path: null,
        row_number: 1,
        src: "A",
        dst: "甲",
        name_src: null,
        name_dst: null,
        status: "PROCESSED",
        file_type: "TXT",
      },
      {
        item_id: 2,
        file_path: "c.txt",
        internal_file_path: null,
        row_number: 1,
        src: "C",
        dst: "丙",
        name_src: null,
        name_dst: null,
        status: "PROCESSED",
        file_type: "TXT",
      },
    ];
    const text = create_text_source(items);
    let files = [
      { rel_path: "a.txt", file_type: "TXT" },
      { rel_path: "c.txt", file_type: "TXT" },
      { rel_path: "b.pdf", file_type: "PDF" },
    ];
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
      read_files: () => files,
    });
    const append_all = (builder: ReturnType<typeof session.begin_evaluated_full>): void => {
      builder.append(items, {
        evaluations: items.map((item) => ({
          item_id: item.item_id,
          evaluation: { warnings: [], glossary_applications: [] },
        })),
      });
    };
    const initial = session.begin_evaluated_full(
      create_header(items.length, { files: 2, items: 1, quality: 1, proofreading: 0 }),
    );
    try {
      append_all(initial);
      initial.commit();
    } finally {
      initial.dispose();
    }
    session.sync_files(files, 2);
    const pages = create_pages();
    session.sync_pages(pages, 3);
    const query = {
      filters: FILTERS,
      keyword: "",
      scope: "all" as const,
      is_regex: false,
      sort_state: null,
      window_count: 100,
    };
    const page_one = build_proofreading_page_row_id("b.pdf", 1);
    const page_two = build_proofreading_page_row_id("b.pdf", 2);
    expect((await session.read_list_view(query)).window_rows.map((row) => row.row_id)).toEqual([
      "1",
      "2",
      page_one,
      page_two,
    ]);

    const rebuild = session.begin_evaluated_full(
      create_header(items.length, { files: 1, items: 5, quality: 1, proofreading: 0 }),
    );
    try {
      append_all(rebuild);
      // 候选按开始时的排列构建；构建期间文件重排与页面同步各自前进。
      files = [files[1]!, files[0]!, files[2]!];
      session.sync_files(files, 7);
      session.sync_pages(pages, 9);
      const committed = rebuild.commit();
      expect(committed.revisions).toMatchObject({ files: 7, items: 5, pdf: 9 });
      expect(committed.files.map((file) => file.file_path)).toEqual(["c.txt", "a.txt", "b.pdf"]);
    } finally {
      rebuild.dispose();
    }

    const rebuilt_view = await session.read_list_view(query);
    expect(rebuilt_view.window_rows.map((row) => row.row_id)).toEqual([
      "2",
      "1",
      page_one,
      page_two,
    ]);
    expect(rebuilt_view.revisions).toMatchObject({ files: 7, items: 5, pdf: 9 });
  });

  it("连续列表查询回收退役视图成员，旧视图身份立即失效", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const session = await create_session({
      root_dir: root,
      text_source: create_text_source(items).source,
      read_files: () => [{ rel_path: "a.txt", file_type: "TXT" }],
    });
    const builder = session.begin_evaluated_full(create_header(items.length));
    try {
      builder.append(items, {
        evaluations: items.map((item) => ({
          item_id: item.item_id,
          evaluation: { warnings: [], glossary_applications: [] },
        })),
      });
      builder.commit();
    } finally {
      builder.dispose();
    }

    const query = {
      filters: FILTERS,
      keyword: "",
      scope: "all" as const,
      is_regex: false,
      sort_state: null,
      window_count: 100,
    };
    const first = await session.read_list_view(query);
    const second = await session.read_list_view(query);
    expect(second.view_id).not.toBe(first.view_id);
    expect(session.read_list_window({ view_id: first.view_id, start: 0, count: 100 }).rows).toEqual(
      [],
    );

    // 退役视图的成员在发布后同步回收，磁盘只保留当前活动视图。
    const directory = fs.readdirSync(root)[0]!;
    using db = new DatabaseSync(path.join(root, directory, "cache.sqlite"));
    expect(db.prepare("SELECT COUNT(*) AS count FROM query_view").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM query_view_member").get()).toEqual({
      count: items.length,
    });
  });

  it("磁盘超限关闭会话、删除会话目录并报告 file.io_failed", async () => {
    const root = create_temp_dir();
    const native_fs = new SessionDiskOverrideNativeFs();
    const session = await create_session({
      root_dir: root,
      native_fs,
      text_source: { readItemText: () => null },
    });
    native_fs.main_size_override = PROOFREADING_QUERY_SESSION_DISK_LIMIT_BYTES + 1;

    const builder = session.begin_evaluated_full(create_header(0));
    expect(() => builder.commit()).toThrow(
      expect.objectContaining({
        code: "file.io_failed",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_session_disk_limit",
          limit_bytes: PROOFREADING_QUERY_SESSION_DISK_LIMIT_BYTES,
        }),
      }),
    );
    expect(session.is_available()).toBe(false);
    await session.dispose();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("启动残留回收只删除已退出进程的会话目录", async () => {
    const root = create_temp_dir();
    const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
    expect(exited.pid).toBeTypeOf("number");
    const dead_directory = path.join(root, `session-${exited.pid}-deadbeef`);
    const live_directory = path.join(root, `session-${process.pid}-cafebabe`);
    const unrelated_directory = path.join(root, "notes");
    fs.mkdirSync(dead_directory);
    fs.mkdirSync(live_directory);
    fs.mkdirSync(unrelated_directory);
    fs.writeFileSync(path.join(dead_directory, "cache.sqlite"), "x");

    await recover_proofreading_query_session_residue(root, default_native_fs);

    expect(fs.existsSync(dead_directory)).toBe(false);
    expect(fs.existsSync(live_directory)).toBe(true);
    expect(fs.existsSync(unrelated_directory)).toBe(true);
  });
});
