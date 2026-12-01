import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { PDFDocumentRecord, PDFPageTranslation } from "../../shared/pdf";
import type { QualitySnapshot } from "../../shared/quality/quality-rule-state";
import type { TextProcessingConfig } from "../../shared/text/text-processing";
import { create_item } from "../../domain/item";
import {
  build_proofreading_page_row_id,
  PROOFREADING_OUTCOME_GROUPS,
  type ProofreadingFilterOptions,
  type ProofreadingItemRecord,
  type ProofreadingItemText,
  type ProofreadingTextSource,
} from "../../shared/proofreading/proofreading-types";
import type { ProofreadingSyncHeader } from "../../shared/proofreading/proofreading-reader";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import { ProjectDatabase } from "./database-operations";
import { ProjectItemTextReader } from "./project-item-text-reader";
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
    source: {
      readItemText: (item_id) => by_id.get(item_id) ?? null,
      readItemTexts: (item_ids) => {
        const found = new Map<number, ProofreadingItemText>();
        for (const item_id of item_ids) {
          const text = by_id.get(item_id);
          if (text !== undefined) found.set(item_id, text);
        }
        return found;
      },
    },
    update: (item) =>
      by_id.set(item.item_id, {
        src: item.src,
        dst: item.dst,
        name_src: item.name_src,
        name_dst: item.name_dst,
      }),
  };
}

function create_processed_items(count: number): ProofreadingItemRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    item_id: index + 1,
    file_path: "a.txt",
    internal_file_path: null,
    row_number: index + 1,
    src: `S${index + 1}`,
    dst: `译${index + 1}`,
    name_src: null,
    name_dst: null,
    status: "PROCESSED",
    file_type: "TXT",
  }));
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

/** 读取会话库中的视图数量；后台回收进行中可能遇到写事务，交给 `vi.waitFor` 重试。 */
function read_query_view_counts(root: string): { views: number; members: number } {
  const directory = fs.readdirSync(root)[0]!;
  using db = new DatabaseSync(path.join(root, directory, "cache.sqlite"));
  const views = db.prepare("SELECT COUNT(*) AS count FROM query_view").get() as { count: number };
  const members = db.prepare("SELECT COUNT(*) AS count FROM query_view_member").get() as {
    count: number;
  };
  return { views: Number(views.count), members: Number(members.count) };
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
      text_source: { readItemText: () => null, readItemTexts: () => new Map() },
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
      text_source: { readItemText: () => null, readItemTexts: () => new Map() },
    });
    expect(memory.is_available()).toBe(true);
    await memory.dispose();
  });

  it("warning 页按页批量读取正文，不再逐条展开分块", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const batch_calls: number[][] = [];
    const single_calls: number[] = [];
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: (item_id) => {
          single_calls.push(item_id);
          return null;
        },
        readItemTexts: (item_ids) => {
          batch_calls.push([...item_ids]);
          return new Map(
            item_ids.map((item_id) => [
              item_id,
              { src: `源${item_id}`, dst: `译${item_id}`, name_src: null, name_dst: null },
            ]),
          );
        },
      },
      read_files: () => [{ rel_path: "a.txt", file_type: "TXT" }],
    });
    const builder = session.begin_evaluated_full(create_header(items.length));
    try {
      builder.append(items, {
        evaluations: items.map((item, index) => ({
          item_id: item.item_id,
          evaluation: {
            warnings: index === 0 ? [{ code: "GLOSSARY" as const, target_field: "dst" }] : [],
            glossary_applications: [],
          },
        })),
      });
      builder.commit();
    } finally {
      builder.dispose();
    }

    const page = session.read_warning_page({
      warning_types: ["GLOSSARY"],
      keywords: [],
      scope: "all",
      offset: 0,
      limit: 10,
    });
    expect(page.total_item_count).toBe(1);
    expect(page.items.map((item) => [item.item_id, item.src, item.dst])).toEqual([
      [1, "源1", "译1"],
    ]);
    expect(batch_calls).toEqual([[1]]);
    expect(single_calls).toEqual([]);
    await session.dispose();
  });

  it("warning 大页按 500 行分批投影正文", async () => {
    const root = create_temp_dir();
    const items = create_processed_items(501);
    const base = create_text_source(items);
    const batch_calls: number[][] = [];
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: base.source.readItemText,
        readItemTexts: (item_ids, identity) => {
          batch_calls.push([...item_ids]);
          return base.source.readItemTexts!(item_ids, identity);
        },
      },
      read_files: () => [{ rel_path: "a.txt", file_type: "TXT" }],
    });
    const builder = session.begin_evaluated_full(create_header(items.length));
    try {
      builder.append(items, {
        evaluations: items.map((item) => ({
          item_id: item.item_id,
          evaluation: {
            warnings: [{ code: "GLOSSARY" as const, target_field: "dst" }],
            glossary_applications: [],
          },
        })),
      });
      builder.commit();
    } finally {
      builder.dispose();
    }

    const page = session.read_warning_page({
      warning_types: ["GLOSSARY"],
      keywords: [],
      scope: "all",
      offset: 0,
      limit: 501,
    });
    expect(page.items).toHaveLength(501);
    expect(batch_calls.map((batch) => batch.length)).toEqual([500, 1]);
    await session.dispose();
  });

  it("列表窗口按窗口批量读取正文，不再逐条展开分块", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const batch_calls: number[][] = [];
    const single_calls: number[] = [];
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: (item_id) => {
          single_calls.push(item_id);
          return null;
        },
        readItemTexts: (item_ids) => {
          batch_calls.push([...item_ids]);
          return new Map(
            item_ids.map((item_id) => [
              item_id,
              { src: `源${item_id}`, dst: `译${item_id}`, name_src: null, name_dst: null },
            ]),
          );
        },
      },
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
    const view = await session.read_list_view(query);
    const window = session.read_list_window({ view_id: view.view_id, start: 0, count: 100 });
    expect(window.rows.map((row) => row.kind === "item" && row.item.dst)).toEqual([
      "译1",
      "译2",
      "译3",
    ]);
    // 按行 id 回读同样走窗口批量入口，保留请求顺序。
    const selected = session.read_items_by_row_ids({ row_ids: ["3", "1"] });
    expect(selected.map((item) => [item.item_id, item.dst])).toEqual([
      [3, "译3"],
      [1, "译1"],
    ]);
    expect(batch_calls).toEqual([
      [1, 2, 3],
      [1, 2, 3],
      [3, 1],
    ]);
    expect(single_calls).toEqual([]);
    await session.dispose();
  });

  it("窗口与批量行读取按 500 行投影正文，跨批顺序、重复和缺失身份保持输入语义", async () => {
    const root = create_temp_dir();
    const items = create_processed_items(1_200);
    const text = create_text_source(items);
    const batch_calls: number[][] = [];
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: text.source.readItemText,
        readItemTexts: (item_ids, identity) => {
          batch_calls.push([...item_ids]);
          return text.source.readItemTexts!(item_ids, identity);
        },
      },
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

    const view = await session.read_list_view({
      filters: FILTERS,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
      window_count: items.length,
    });
    expect(view.window_rows.map((row) => row.row_id)).toEqual(
      items.map((item) => String(item.item_id)),
    );
    expect(batch_calls.map((call) => call.length)).toEqual([500, 500, 200]);

    batch_calls.length = 0;
    const first_ids = items.slice(0, 501).map((item) => String(item.item_id));
    const selected = session.read_items_by_row_ids({
      row_ids: [...first_ids, "1", "999999", "502"],
    });
    expect(selected.map((item) => String(item.item_id))).toEqual([...first_ids, "1", "502"]);
    expect(batch_calls.map((call) => call.length)).toEqual([500, 3]);
    await session.dispose();
  });

  it("跨批正文缺源时报错，不把缺失批次伪装为空文本", async () => {
    const root = create_temp_dir();
    const items = create_processed_items(501);
    const batch_calls: number[][] = [];
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: () => null,
        readItemTexts: (item_ids) => {
          batch_calls.push([...item_ids]);
          return new Map(
            item_ids.flatMap((item_id) =>
              item_id === 501
                ? []
                : [
                    [
                      item_id,
                      { src: `源${item_id}`, dst: `译${item_id}`, name_src: null, name_dst: null },
                    ] as const,
                  ],
            ),
          );
        },
      },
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

    await expect(
      session.read_list_view({
        filters: FILTERS,
        keyword: "",
        scope: "all",
        is_regex: false,
        sort_state: null,
        window_count: items.length,
      }),
    ).rejects.toMatchObject({
      code: "runtime.internal_invariant",
      diagnostic_context: expect.objectContaining({
        reason: "proofreading_item_text_missing",
        item_id: 501,
      }),
    });
    expect(batch_calls.map((call) => call.length)).toEqual([500, 1]);
    await session.dispose();
  });

  it("上下文仅批读最终成员，保留顺序且不改变当前列表", async () => {
    const root = create_temp_dir();
    const items: ProofreadingItemRecord[] = Array.from({ length: 25 }, (_, index) => ({
      item_id: index + 1,
      file_path: "a.txt",
      internal_file_path: null,
      row_number: index + 1,
      src: `源${index + 1}`,
      dst: `译${index + 1}`,
      name_src: index === 2 ? ["甲", "A"] : null,
      name_dst: index === 2 ? ["A译"] : null,
      status: "PROCESSED",
      file_type: "TXT",
    }));
    const text_by_id = new Map<number, ProofreadingItemText>(
      items.map((item) => [
        item.item_id,
        { src: item.src, dst: item.dst, name_src: item.name_src, name_dst: item.name_dst },
      ]),
    );
    const batch_calls: number[][] = [];
    const single_calls: number[] = [];
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: (item_id) => {
          single_calls.push(item_id);
          return text_by_id.get(item_id) ?? null;
        },
        readItemTexts: (item_ids) => {
          batch_calls.push([...item_ids]);
          return new Map(
            item_ids.flatMap((item_id) => {
              const text = text_by_id.get(item_id);
              return text === undefined ? [] : [[item_id, text] as const];
            }),
          );
        },
      },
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

    const view = await session.read_list_view({
      filters: FILTERS,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
      window_count: 100,
    });
    const window_before = session.read_list_window({ view_id: view.view_id, start: 0, count: 100 });
    expect(window_before.rows).toHaveLength(25);
    batch_calls.length = 0;

    const first = session.read_context_items({ row_id: "13" });
    expect(first.map((item) => [item.row_id, item.row_number])).toEqual(
      Array.from({ length: 21 }, (_, index) => [String(index + 3), index + 3]),
    );
    // 半径只取目标两侧各十条，正文端口不会收到文件中的全部条目。
    expect(batch_calls).toEqual([Array.from({ length: 21 }, (_, index) => index + 3)]);
    expect(single_calls).toEqual([]);

    const second = session.read_context_items({ row_id: "13" });
    (first[0]!.name_src as string[]).push("mutated");
    expect(second[0]!.name_src).toEqual(["甲", "A"]);
    expect(text_by_id.get(3)!.name_src).toEqual(["甲", "A"]);

    const window_after = session.read_list_window({ view_id: view.view_id, start: 0, count: 100 });
    expect(window_after).toEqual(window_before);
    await session.dispose();
  });

  it("上下文正文源只实现单条读取时逐条回退", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const single_calls: number[] = [];
    const text_by_id = new Map(
      items.map((item) => [
        item.item_id,
        { src: item.src, dst: item.dst, name_src: item.name_src, name_dst: item.name_dst },
      ]),
    );
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: (item_id) => {
          single_calls.push(item_id);
          return text_by_id.get(item_id) ?? null;
        },
      },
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

    expect(
      session.read_context_items({ row_id: "2" }).map((item) => [item.row_id, item.src]),
    ).toEqual([
      ["1", "A"],
      ["2", "   "],
      ["3", "C"],
    ]);
    expect(single_calls).toEqual([1, 2, 3]);
    await session.dispose();
  });

  it("上下文批量正文缺源时报错，不伪装为空文本", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const single_calls: number[] = [];
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: (item_id) => {
          single_calls.push(item_id);
          return null;
        },
        readItemTexts: (item_ids) =>
          new Map(
            item_ids.flatMap((item_id) =>
              item_id === 2
                ? []
                : [
                    [
                      item_id,
                      { src: `源${item_id}`, dst: `译${item_id}`, name_src: null, name_dst: null },
                    ] as const,
                  ],
            ),
          ),
      },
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

    expect(() => session.read_context_items({ row_id: "2" })).toThrow(
      expect.objectContaining({
        code: "runtime.internal_invariant",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_item_text_missing",
          item_id: 2,
        }),
      }),
    );
    expect(single_calls).toEqual([]);
    await session.dispose();
  });

  it("正文源只实现单条读取时列表窗口回退逐条读取", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const single_calls: number[] = [];
    const text_by_id = new Map(
      items.map((item) => [
        item.item_id,
        { src: item.src, dst: item.dst, name_src: item.name_src, name_dst: item.name_dst },
      ]),
    );
    const session = await create_session({
      root_dir: root,
      text_source: {
        readItemText: (item_id) => {
          single_calls.push(item_id);
          return text_by_id.get(item_id) ?? null;
        },
      },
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

    const view = await session.read_list_view({
      filters: FILTERS,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
      window_count: 100,
    });
    expect(view.window_rows.map((row) => row.row_id)).toEqual(["1", "2", "3"]);
    expect(single_calls).toEqual([1, 2, 3]);
    await session.dispose();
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
    const panel = session.build_filter_panel({ filters: FILTERS });
    expect(panel.outcome_count_by_code).toEqual({ NO_WARNING: 3, NONE: 2 });
    expect(panel.without_glossary_miss_count).toBe(5);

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
    const reduced_panel = session.build_filter_panel({ filters: FILTERS });
    expect(reduced_panel.outcome_count_by_code).toEqual({ NO_WARNING: 3, NONE: 1 });
    expect(reduced_panel.without_glossary_miss_count).toBe(4);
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

  it("相同查询复用活动视图，事实变化后重建并回收旧视图", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
      read_files: () => [{ rel_path: "a.txt", file_type: "TXT" }],
    });
    const header = create_header(items.length);
    const builder = session.begin_evaluated_full(header);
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
    // 相同查询身份且事实未变化：复用活动视图，不重建成员。
    expect(second.view_id).toBe(first.view_id);
    expect(second.window_rows.map((row) => row.row_id)).toEqual(
      first.window_rows.map((row) => row.row_id),
    );

    // 窗口位置不属于查询身份，同一视图按本次请求计算切片。
    const shifted = await session.read_list_view({
      ...query,
      window_start: 1,
      window_count: 2,
    });
    expect(shifted.view_id).toBe(first.view_id);
    expect(shifted.window_rows.map((row) => row.row_id)).toEqual(["2", "3"]);

    // 行事实推进后必须重建；旧活动视图随之退役并立即失效。
    const updated = { ...items[0]!, dst: "甲改" };
    text.update(updated);
    session.apply_item_delta({
      projectId: header.projectId,
      revisions: { ...header.revisions, items: 2 },
      upsertItems: [updated],
    });
    const rebuilt = await session.read_list_view(query);
    expect(rebuilt.view_id).not.toBe(first.view_id);
    expect(session.read_list_window({ view_id: first.view_id, start: 0, count: 100 }).rows).toEqual(
      [],
    );

    // 只保留当前活动视图的成员，退役视图经后台排水回收。
    await vi.waitFor(
      () => expect(read_query_view_counts(root)).toEqual({ views: 1, members: items.length }),
      { timeout: 10_000 },
    );
  });

  it("单批预取视图在发布前让出，排队的取代请求可以撤销旧候选", async () => {
    const root = create_temp_dir();
    const items = create_processed_items(5_000);
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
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
      window_count: 5,
    };
    const superseded = session.read_list_view(query).then(
      () => null,
      (error: unknown) => error,
    );
    // 单批 5,000 行必须让出一次；排队的新请求在旧候选发布前撤销它。
    await new Promise<void>((resolve) => setImmediate(resolve));
    const latest = await session.read_list_view({ ...query, window_count: 3 });
    const error = await superseded;
    expect(error).toMatchObject({
      code: "runtime.cancelled",
      diagnostic_context: {
        reason: "proofreading_query_session_view_superseded",
      },
    });
    expect(latest.row_count).toBe(items.length);
    expect(latest.window_rows.map((row) => row.row_id)).toEqual(["1", "2", "3"]);

    await vi.waitFor(
      () => expect(read_query_view_counts(root)).toEqual({ views: 1, members: items.length }),
      { timeout: 10_000 },
    );
    const directory = fs.readdirSync(root)[0]!;
    using db = new DatabaseSync(path.join(root, directory, "cache.sqlite"));
    expect(
      db
        .prepare(
          "SELECT MIN(ordinal) AS first_ordinal, MAX(ordinal) AS last_ordinal FROM query_view_member",
        )
        .get(),
    ).toEqual({ first_ordinal: 0, last_ordinal: items.length - 1 });
    expect(
      db.prepare("SELECT candidate_view_key FROM query_view_state WHERE singleton = 1").get(),
    ).toEqual({ candidate_view_key: null });
  });

  it("空结果候选跳过批次让出，仍发布零成员视图", async () => {
    const root = create_temp_dir();
    const items = create_items();
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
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

    const view = await session.read_list_view({
      filters: { ...FILTERS, outcomes: ["CUSTOM"] },
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
      window_count: 5,
    });

    expect(view.row_count).toBe(0);
    expect(view.window_rows).toEqual([]);
    const directory = fs.readdirSync(root)[0]!;
    using db = new DatabaseSync(path.join(root, directory, "cache.sqlite"));
    expect(db.prepare("SELECT COUNT(*) AS count FROM query_view").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM query_view_member").get()).toEqual({
      count: 0,
    });
    expect(
      db.prepare("SELECT candidate_view_key FROM query_view_state WHERE singleton = 1").get(),
    ).toEqual({ candidate_view_key: null });
  });

  it("新查询取代构建中的候选，旧批次取消且不发布", async () => {
    const root = create_temp_dir();
    const items = create_processed_items(20_001);
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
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
    const superseded = session.read_list_view(query).then(
      () => null,
      (error: unknown) => error,
    );
    // 首个请求已写完前两批并在批间让出；新请求此时撤销它并接管构建。
    await new Promise<void>((resolve) => setImmediate(resolve));
    const latest = await session.read_list_view({ ...query, window_count: 5 });
    const error = await superseded;
    expect(error).toMatchObject({
      code: "runtime.cancelled",
      diagnostic_context: {
        reason: "proofreading_query_session_view_superseded",
      },
    });
    expect(latest.row_count).toBe(items.length);
    expect(latest.window_rows.map((row) => row.row_id)).toEqual(["1", "2", "3", "4", "5"]);

    // 被取代的候选交由后台排水回收；最终只保留活动视图与完整成员。
    await vi.waitFor(
      () => expect(read_query_view_counts(root)).toEqual({ views: 1, members: items.length }),
      { timeout: 10_000 },
    );
    const directory = fs.readdirSync(root)[0]!;
    using db = new DatabaseSync(path.join(root, directory, "cache.sqlite"));
    expect(
      db
        .prepare(
          "SELECT MIN(ordinal) AS first_ordinal, MAX(ordinal) AS last_ordinal FROM query_view_member",
        )
        .get(),
    ).toEqual({ first_ordinal: 0, last_ordinal: items.length - 1 });
    expect(
      db.prepare("SELECT candidate_view_key FROM query_view_state WHERE singleton = 1").get(),
    ).toEqual({ candidate_view_key: null });
  });

  it("取消候选后无新列表请求也会分批回收其成员", async () => {
    const root = create_temp_dir();
    const items = create_processed_items(2_500);
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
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
    const active = await session.read_list_view(query);
    // 搜索视图按 1,024 行一批写入；在首批写入后让出时由同身份请求撤销。
    const superseded = session.read_list_view({ ...query, keyword: "S" }).then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const reused = await session.read_list_view(query);
    expect(reused.view_id).toBe(active.view_id);
    expect(reused.window_rows.map((row) => row.row_id)).toEqual(
      active.window_rows.map((row) => row.row_id),
    );
    expect(await superseded).toMatchObject({ code: "runtime.cancelled" });

    // 没有后续列表请求时，会话也应在后台按批回收被取消候选的成员。
    await vi.waitFor(
      () => {
        expect(read_query_view_counts(root)).toEqual({
          views: 1,
          members: items.length,
        });
      },
      { timeout: 10_000 },
    );
  }, 30_000);

  it("常规磁盘水位将旧视图回收延迟到后台排水，高水位（>= 75%）启用同步回压回收", async () => {
    const root = create_temp_dir();
    const native_fs = new SessionDiskOverrideNativeFs();
    const items = create_processed_items(20_001);
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      native_fs,
      text_source: text.source,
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
    await session.read_list_view(query);
    // 常规水位下构建新视图不同步删旧视图，响应返回时不阻塞于大表 DELETE，交由后台按批排水。
    const search = await session.read_list_view({ ...query, keyword: "S" });
    expect(search.row_count).toBe(items.length);
    expect(read_query_view_counts(root)).toEqual({
      views: 2,
      members: items.length * 2,
    });

    await vi.waitFor(
      () => expect(read_query_view_counts(root)).toEqual({ views: 1, members: items.length }),
      { timeout: 10_000 },
    );

    // 磁盘占用达到 75% 高水位线时，启用同步回压回收（小批搜索使用 1,000 行回收预算），剩余仍交后台排水。
    native_fs.main_size_override = Math.floor(PROOFREADING_QUERY_SESSION_DISK_LIMIT_BYTES * 0.75);
    const high_water_search = await session.read_list_view({ ...query, keyword: "S1" });
    expect(high_water_search.row_count).toBeGreaterThan(0);
    expect(read_query_view_counts(root)).toEqual({
      views: 2,
      members: items.length - 1_000 + high_water_search.row_count,
    });

    await vi.waitFor(
      () =>
        expect(read_query_view_counts(root)).toEqual({
          views: 1,
          members: high_water_search.row_count,
        }),
      { timeout: 10_000 },
    );
  }, 60_000);

  it("取消候选结算时复查磁盘，超限按存储故障关闭会话", async () => {
    const root = create_temp_dir();
    const native_fs = new SessionDiskOverrideNativeFs();
    const items = create_processed_items(2_500);
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      native_fs,
      text_source: text.source,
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
    await session.read_list_view(query);
    native_fs.main_size_override = PROOFREADING_QUERY_SESSION_DISK_LIMIT_BYTES + 1;
    const superseded = session.read_list_view({ ...query, keyword: "S" }).then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const successor = await session.read_list_view(query).then(
      () => null,
      (error: unknown) => error,
    );

    // 取消结算本身承担磁盘复查；等待它的接替请求也得到同一存储错误，而不是通用内部错误。
    expect(await superseded).toMatchObject({
      code: "file.io_failed",
      diagnostic_context: expect.objectContaining({
        reason: "proofreading_query_session_disk_limit",
      }),
    });
    expect(successor).toMatchObject({
      code: "file.io_failed",
      diagnostic_context: expect.objectContaining({
        reason: "proofreading_query_session_disk_limit",
      }),
    });
    expect(session.is_available()).toBe(false);
    await vi.waitFor(() => expect(fs.readdirSync(root)).toEqual([]));
  });

  it("取消后的后台回收批次同样复查磁盘并关闭会话", async () => {
    const root = create_temp_dir();
    const native_fs = new SessionDiskOverrideNativeFs();
    const items = create_processed_items(2_500);
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      native_fs,
      text_source: text.source,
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
    await session.read_list_view(query);
    const superseded = session.read_list_view({ ...query, keyword: "S" }).then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await session.read_list_view(query);
    expect(await superseded).toMatchObject({ code: "runtime.cancelled" });

    // 取消结算通过后才提高读数；后台回收在下一宏任务执行，必须再次复查并关闭会话。
    native_fs.main_size_override = PROOFREADING_QUERY_SESSION_DISK_LIMIT_BYTES + 1;
    await vi.waitFor(() => expect(session.is_available()).toBe(false), { timeout: 10_000 });
    await vi.waitFor(() => expect(fs.readdirSync(root)).toEqual([]));
  }, 30_000);

  it("磁盘超限关闭会话、删除会话目录并报告 file.io_failed", async () => {
    const root = create_temp_dir();
    const native_fs = new SessionDiskOverrideNativeFs();
    const session = await create_session({
      root_dir: root,
      native_fs,
      text_source: { readItemText: () => null, readItemTexts: () => new Map() },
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

  it("统计磁盘占用时忽略瞬态 ENOENT 并保留非 ENOENT 错误", async () => {
    const root = create_temp_dir();
    let stat_error_code: "ENOENT" | "EACCES" | null = "ENOENT";
    let missing_temp_entry_seen = false;
    class TransientTempNativeFs extends NativeFs {
      public override read_dirents(directory: string): ReturnType<NativeFs["read_dirents"]> {
        const entries = super.read_dirents(directory);
        if (stat_error_code !== null && path.basename(directory) === "temp") {
          const fake_file = {
            name: "etilqs_transient",
            isDirectory: () => false,
            isFile: () => true,
          } as ReturnType<NativeFs["read_dirents"]>[number];
          const fake_dir = {
            name: "vanished_subdir",
            isDirectory: () => true,
            isFile: () => false,
          } as ReturnType<NativeFs["read_dirents"]>[number];
          return [...entries, fake_file, fake_dir];
        }
        return entries;
      }

      public override stat(target_path: string): ReturnType<NativeFs["stat"]> {
        if (stat_error_code !== null && path.basename(target_path) === "etilqs_transient") {
          missing_temp_entry_seen = true;
          const error = new Error(
            `${stat_error_code}: synthetic stat failure for ${target_path}`,
          ) as NodeJS.ErrnoException;
          error.code = stat_error_code;
          throw error;
        }
        return super.stat(target_path);
      }
    }

    const items = create_processed_items(20);
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      native_fs: new TransientTempNativeFs(),
      text_source: text.source,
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
      window_count: 10,
    };
    const window = await session.read_list_view(query);
    expect(window.row_count).toBe(items.length);
    expect(missing_temp_entry_seen).toBe(true);

    // 非 ENOENT（例如 EACCES）不得被静默吞掉，必须向上传播。
    stat_error_code = "EACCES";
    await expect(session.read_list_view({ ...query, keyword: "S" })).rejects.toThrow();
  });

  it("会话缓存使用非持久同步模式并保持 WAL 自动 checkpoint 与空闲防抖后台回收", async () => {
    const root = create_temp_dir();
    const executed_sql: string[] = [];
    const original_exec = DatabaseSync.prototype.exec;
    const record_spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      executed_sql.push(sql);
      return original_exec.call(this, sql);
    });

    try {
      const items = create_processed_items(200);
      const text = create_text_source(items);
      const session = await create_session({
        root_dir: root,
        text_source: text.source,
        read_files: () => [{ rel_path: "a.txt", file_type: "TXT" }],
      });

      const joined_pragmas = executed_sql.join("\n");
      expect(joined_pragmas).toContain("PRAGMA synchronous=OFF");
      expect(joined_pragmas).not.toContain("PRAGMA synchronous=NORMAL");
      expect(joined_pragmas).toContain("PRAGMA wal_autocheckpoint=1000");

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
        window_count: 50,
      };
      await session.read_list_view(query);
      await session.read_list_view({ ...query, keyword: "S1" });
      // 刚完成切换后的即时宏任务仍在空闲防抖窗口内，不抢占紧邻交互请求。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(read_query_view_counts(root).views).toBe(2);

      // 空闲后后台排水自动清空退役视图。
      await vi.waitFor(() => expect(read_query_view_counts(root).views).toBe(1), {
        timeout: 10_000,
      });
    } finally {
      record_spy.mockRestore();
    }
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

  it("连续六轮真实编辑、提交与混合查询后旧视图成员完全回收且 .lg 完好无副文件残留", async () => {
    const root = create_temp_dir();
    const project_dir = create_temp_dir();
    const lg_path = path.join(project_dir, "rounds.lg");
    const database = new ProjectDatabase("1.0.0");
    let reader: ProjectItemTextReader | null = null;
    try {
      await database.create_project(lg_path, "rounds");
      const total = 1_200;
      const domain_items = Array.from({ length: total }, (_, index) => {
        const id = index + 1;
        return create_item({
          id,
          src: `src-${id}`,
          dst: `dst-init-${id}`,
          file_path: id <= 600 ? "a.txt" : "b.txt",
          row: id <= 600 ? id : id - 600,
          status: id % 20 === 0 ? "RULE_SKIPPED" : "PROCESSED",
        });
      });
      await database.transaction(lg_path, (writer) => writer.set_items(lg_path, domain_items));

      reader = new ProjectItemTextReader(lg_path);
      const files = [
        { rel_path: "a.txt", file_type: "TXT" },
        { rel_path: "b.txt", file_type: "TXT" },
      ] as const;
      const session = await create_session({
        root_dir: root,
        text_source: reader,
        read_files: () => files,
      });
      const records: ProofreadingItemRecord[] = domain_items.map((item) => ({
        item_id: item.id!,
        file_path: item.file_path,
        internal_file_path: null,
        row_number: item.row,
        src: item.src,
        dst: item.dst,
        name_src: null,
        name_dst: null,
        status: item.status,
        file_type: "TXT",
      }));
      const header = {
        ...create_header(total, { files: 1, items: 1, quality: 1, proofreading: 0 }),
        projectId: lg_path,
      };
      const builder = session.begin_evaluated_full(header);
      try {
        builder.append(records, {
          evaluations: records.map((item) => ({
            item_id: item.item_id,
            evaluation: { warnings: [], glossary_applications: [] },
          })),
        });
        builder.commit();
      } finally {
        builder.dispose();
      }

      const all_filters: ProofreadingFilterOptions = {
        ...FILTERS,
        outcomes: PROOFREADING_OUTCOME_GROUPS.flatMap((group) => [...group.outcome_codes]),
      };
      const default_query = {
        filters: all_filters,
        keyword: "",
        scope: "all" as const,
        is_regex: false,
        sort_state: null,
        window_count: 50,
      };
      let previous_view = await session.read_list_view(default_query);
      expect(previous_view.row_count).toBe(total);

      const expected_final_dst = new Map<number, string>();
      for (let round = 1; round <= 6; round += 1) {
        const marker = `ROUND_MARKER_${round}`;
        const touched_ids = [1, 2, round * 10 + 1, 600 + round];
        const updated_domain = touched_ids.map((id) => {
          const base = domain_items[id - 1]!;
          const dst = `译文_${marker}_id_${id}`;
          const status =
            round % 2 === 0 && id === 2 ? ("RULE_SKIPPED" as const) : ("PROCESSED" as const);
          const next = { ...base, dst, status };
          domain_items[id - 1] = next;
          expected_final_dst.set(id, dst);
          return next;
        });
        await database.transaction(lg_path, (writer) => writer.set_items(lg_path, domain_items));
        reader.invalidate();

        const updated_records: ProofreadingItemRecord[] = updated_domain.map((item) => ({
          item_id: item.id!,
          file_path: item.file_path,
          internal_file_path: null,
          row_number: item.row,
          src: item.src,
          dst: item.dst,
          name_src: null,
          name_dst: null,
          status: item.status,
          file_type: "TXT",
        }));
        session.apply_item_delta({
          projectId: lg_path,
          revisions: { files: 1, items: round + 1, quality: 1, proofreading: 0 },
          upsertItems: updated_records,
        });

        // 旧视图成员保持稳定，但窗口正文实时反映 .lg 新提交译文。
        const old_window = session.read_list_window({
          view_id: previous_view.view_id,
          start: 0,
          count: 20,
        });
        expect(old_window.row_count).toBe(previous_view.row_count);
        const row1 = old_window.rows.find((row) => row.row_id === "1");
        if (row1 !== undefined) {
          expect(row1.kind).toBe("item");
          if (row1.kind === "item") expect(row1.item.dst).toBe(`译文_${marker}_id_1`);
        }

        // 轮换查询类型：字面量检索、单选 RULE_SKIPPED 覆盖索引、译文降序、文件筛选、默认列表。
        const next_query =
          round === 1 || round === 6
            ? { ...default_query, keyword: marker, scope: "dst" as const }
            : round === 2
              ? { ...default_query, filters: { ...all_filters, outcomes: ["RULE_SKIPPED"] } }
              : round === 3
                ? {
                    ...default_query,
                    sort_state: { column_id: "dst" as const, direction: "descending" as const },
                  }
                : round === 4
                  ? {
                      ...default_query,
                      filters: {
                        ...all_filters,
                        files: {
                          mode: "selected" as const,
                          values: [{ file_path: "b.txt", internal_file_path: null }],
                        },
                      },
                    }
                  : default_query;
        const next_view = await session.read_list_view(next_query);
        if (round === 1 || round === 6) {
          expect(next_view.row_count).toBe(touched_ids.length);
        } else if (round === 4) {
          expect(next_view.row_count).toBe(600);
        }
        // 每轮完成后后台回收应清空所有退役视图成员，无跨轮堆积。
        await vi.waitFor(
          () => {
            expect(read_query_view_counts(root)).toEqual({
              views: 1,
              members: next_view.row_count,
            });
          },
          { timeout: 10_000 },
        );
        previous_view = next_view;
      }

      // 正常关闭会话与数据库后，临时查询目录彻底删除且 .lg 无 WAL/SHM 副文件残留。
      await session.dispose();
      reader.close();
      reader = null;
      await database.close_project(lg_path);
      expect(fs.readdirSync(root)).toEqual([]);
      expect(fs.existsSync(`${lg_path}-wal`)).toBe(false);
      expect(fs.existsSync(`${lg_path}-shm`)).toBe(false);

      // 重开 .lg 验证六轮提交全部完整保留。
      const persisted = await database.read(lg_path, (accessor) => accessor.get_all_items(lg_path));
      expect(persisted).toHaveLength(total);
      for (const [id, dst] of expected_final_dst) {
        expect(persisted.find((item) => item.id === id)?.dst).toBe(dst);
      }
    } finally {
      reader?.close();
      await database.close();
    }
  }, 30_000);

  it("视图构建批间让出时关闭会话立即取消并清理目录与副文件", async () => {
    const root = create_temp_dir();
    const items = create_processed_items(20_001);
    const text = create_text_source(items);
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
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

    const started_at = Date.now();
    const pending = session
      .read_list_view({
        filters: FILTERS,
        keyword: "",
        scope: "all",
        is_regex: false,
        sort_state: null,
        window_count: 100,
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await session.dispose();
    const error = await pending;
    expect(Date.now() - started_at).toBeLessThan(10_000);
    expect(error).toMatchObject({ code: "runtime.cancelled" });
    expect(session.is_available()).toBe(false);
    expect(fs.readdirSync(root)).toEqual([]);
  }, 15_000);

  it("视图构建批间让出时文件重排与 PDF 页面增量取消旧候选并按新顺序重建且零残留成员", async () => {
    const root = create_temp_dir();
    const items = Array.from({ length: 20_001 }, (_, index) => {
      const id = index + 1;
      const in_b = id > 10_000;
      return {
        item_id: id,
        file_path: in_b ? "b.txt" : "a.txt",
        internal_file_path: null,
        row_number: in_b ? id - 10_000 : id,
        src: `S-${id}`,
        dst: `D-${id}`,
        name_src: null,
        name_dst: null,
        status: "PROCESSED",
        file_type: "TXT",
      } satisfies ProofreadingItemRecord;
    });
    const text = create_text_source(items);
    let current_files = [
      { rel_path: "a.txt", file_type: "TXT" },
      { rel_path: "b.txt", file_type: "TXT" },
      { rel_path: "c.pdf", file_type: "PDF" },
    ];
    const session = await create_session({
      root_dir: root,
      text_source: text.source,
      read_files: () => current_files,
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
      window_count: 5,
    };
    const interrupted = session.read_list_view(query).then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    // 构建中途重排文件（b.txt 移到最前）并增量同步 PDF 页面。
    current_files = [
      { rel_path: "b.txt", file_type: "TXT" },
      { rel_path: "a.txt", file_type: "TXT" },
      { rel_path: "c.pdf", file_type: "PDF" },
    ];
    session.sync_files(current_files, 2);
    const pdf_docs: PDFDocumentRecord[] = [
      {
        file_path: "c.pdf",
        document: {
          digest: "pdf-1",
          pages: [
            {
              page: 1,
              width: 300,
              height: 300,
              rotation: 0,
              label: null,
              translation: { kind: "translate", markdown: "page-one" },
              reviewed: false,
              notes: "",
            },
          ],
        },
      },
    ];
    session.sync_pages(pdf_docs, 1);

    expect(await interrupted).toMatchObject({ code: "runtime.cancelled" });

    const rebuilt = await session.read_list_view(query);
    expect(rebuilt.row_count).toBe(items.length + 1);
    expect(rebuilt.window_rows.map((row) => row.row_id)).toEqual([
      "10001",
      "10002",
      "10003",
      "10004",
      "10005",
    ]);
    const tail = session.read_list_window({
      view_id: rebuilt.view_id,
      start: items.length,
      count: 1,
    });
    expect(tail.rows.map((row) => row.row_id)).toEqual([
      build_proofreading_page_row_id("c.pdf", 1),
    ]);

    await vi.waitFor(
      () => {
        expect(read_query_view_counts(root)).toEqual({
          views: 1,
          members: items.length + 1,
        });
      },
      { timeout: 10_000 },
    );
  }, 30_000);
});
