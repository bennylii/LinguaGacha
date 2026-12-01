import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import type { PDFDocumentRecord, PDFPageTranslation } from "../../shared/pdf";
import type { GlossaryApplication } from "../../shared/quality/glossary";
import type { QualitySnapshot } from "../../shared/quality/quality-rule-state";
import type { TextProcessingConfig } from "../../shared/text/text-processing";
import {
  build_proofreading_page_row_id,
  PROOFREADING_STATUS_ORDER,
  type ProofreadingEvaluatedRecord,
  type ProofreadingFilterOptions,
  type ProofreadingItemRecord,
  type ProofreadingItemText,
  type ProofreadingSearchScope,
  type ProofreadingTextIdentity,
  type ProofreadingTextSource,
  type ProofreadingWarning,
  type ProofreadingWarningCode,
} from "../../shared/proofreading/proofreading-types";
import {
  createProofreadingReader,
  type ProofreadingSyncHeader,
} from "../../shared/proofreading/proofreading-reader";
import {
  compare_proofreading_text,
  type ProofreadingSortState,
} from "../../shared/proofreading/list";
import {
  PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION,
  ProofreadingQueryAdapter,
  create_proofreading_query_schema_v2,
  type ProofreadingQueryAdapterFile,
  type ProofreadingQueryAdapterListQuery,
  type ProofreadingQueryAdapterPageTextSource,
  type ProofreadingQueryAdapterSearchQuery,
  type ProofreadingQueryAdapterTextSortLimits,
  type ProofreadingQueryAdapterViewQuery,
} from "./proofreading-query-adapter";

type FixtureItem = {
  item: ProofreadingItemRecord;
  warnings: ProofreadingWarning[];
  glossary_applications: GlossaryApplication[];
};

const FILES: ProofreadingQueryAdapterFile[] = [
  { file_path: "b.pdf", kind: "page" },
  { file_path: "a.txt", kind: "item" },
  { file_path: "empty.txt", kind: "item" },
  { file_path: "z.txt", kind: "item" },
];

const PAGE_ROW_ID = (page: number) => build_proofreading_page_row_id("b.pdf", page);

/** 术语证据固定同一规则身份，便于同时验证面板计数和缺失筛选。 */
function glossary_application(args: {
  entry_id: string;
  src: string;
  dst: string;
  applied: boolean;
}): GlossaryApplication {
  return {
    entry_id: args.entry_id,
    src: args.src,
    dst: args.dst,
    case_sensitive: true,
    fields: [{ source_field: "src", target_field: "dst", applied: args.applied }],
  };
}

const GLOSSARY_HP_MISS = glossary_application({
  entry_id: "hp",
  src: "HP",
  dst: "生命值",
  applied: false,
});
const GLOSSARY_HP_APPLIED = glossary_application({
  entry_id: "hp",
  src: "HP",
  dst: "生命值",
  applied: true,
});
const GLOSSARY_POTION_APPLIED = glossary_application({
  entry_id: "potion",
  src: "potion",
  dst: "药水",
  applied: true,
});

const GLOSSARY_WARNING: ProofreadingWarning = { code: "GLOSSARY", target_field: "dst" };
const TEXT_PRESERVE_WARNING: ProofreadingWarning = {
  code: "TEXT_PRESERVE",
  target_field: "dst",
  source_fragments: ["HP"],
  translation_fragments: ["生命"],
};

function create_item(args: {
  item_id: number;
  file_path: string;
  internal_file_path?: string | null;
  row_number: number;
  src: string;
  dst: string;
  status: string;
}): ProofreadingItemRecord {
  return {
    item_id: args.item_id,
    file_path: args.file_path,
    internal_file_path: args.internal_file_path ?? null,
    row_number: args.row_number,
    src: args.src,
    dst: args.dst,
    name_src: null,
    name_dst: null,
    status: args.status,
    file_type: "TXT",
  };
}

/** 混合夹具覆盖多 warning、术语缺失/落实、空正文、未知状态和页面处置。 */
function create_fixture(): FixtureItem[] {
  return [
    {
      item: create_item({
        item_id: 10,
        file_path: "a.txt",
        internal_file_path: "chapter-1.txt",
        row_number: 1,
        src: "HP potion",
        dst: "生命药水",
        status: "PROCESSED",
      }),
      warnings: [GLOSSARY_WARNING, TEXT_PRESERVE_WARNING],
      glossary_applications: [GLOSSARY_HP_MISS, GLOSSARY_POTION_APPLIED],
    },
    {
      item: create_item({
        item_id: 11,
        file_path: "a.txt",
        internal_file_path: "chapter-2.txt",
        row_number: 1,
        src: "   ",
        dst: "空",
        status: "PROCESSED",
      }),
      warnings: [],
      glossary_applications: [GLOSSARY_HP_APPLIED],
    },
    {
      item: create_item({
        item_id: 12,
        file_path: "a.txt",
        internal_file_path: "chapter-1.txt",
        row_number: 2,
        src: "unfinished",
        dst: "",
        status: "NONE",
      }),
      warnings: [],
      glossary_applications: [GLOSSARY_HP_MISS],
    },
    {
      item: create_item({
        item_id: 15,
        file_path: "a.txt",
        internal_file_path: "chapter-2.txt",
        row_number: 3,
        src: "HP shield",
        dst: "盾",
        status: "PROCESSED",
      }),
      warnings: [GLOSSARY_WARNING],
      glossary_applications: [GLOSSARY_HP_MISS],
    },
    {
      item: create_item({
        item_id: 13,
        file_path: "z.txt",
        row_number: 1,
        src: "custom",
        dst: "custom",
        status: "CUSTOM",
      }),
      warnings: [],
      glossary_applications: [],
    },
  ];
}

function create_status_fixture(statuses: readonly string[], start_item_id = 40): FixtureItem[] {
  return statuses.map((status, index) => ({
    item: create_item({
      item_id: start_item_id + index,
      file_path: "z.txt",
      row_number: index + 1,
      src: `src-${status}`,
      dst: `dst-${status}`,
      status,
    }),
    warnings: [],
    glossary_applications: [],
  }));
}

/** 生成超过选择性预取上限的确定性条目；用于覆盖宽自然序回退路径。 */
function create_wide_items(args: {
  count: number;
  file_path: string;
  start_item_id?: number;
  row_number_offset?: number;
}): FixtureItem[] {
  return Array.from({ length: args.count }, (_, index) => ({
    item: create_item({
      item_id: (args.start_item_id ?? 1) + index,
      file_path: args.file_path,
      row_number: (args.row_number_offset ?? 0) + index + 1,
      src: `src-${args.file_path}-${index}`,
      dst: `dst-${args.file_path}-${index}`,
      status: "PROCESSED",
    }),
    warnings: [],
    glossary_applications: [],
  }));
}

/**
 * 上下文夹具覆盖跨内部路径同位置、稀疏 ID、空目标、长空白区、文件首尾和相邻页面。
 * 自然序按位置再按条目 ID；空正文不进入候选，但扫描时仍占用位置。
 */
function create_context_fixture(): {
  entries: FixtureItem[];
  files: ProofreadingQueryAdapterFile[];
} {
  const entries: FixtureItem[] = [
    { internal: "part-a.txt", item_id: 1050, row_number: 1, src: "A1" },
    { internal: "part-b.txt", item_id: 1051, row_number: 1, src: "B1" },
    { internal: "part-a.txt", item_id: 900000, row_number: 2, src: "   " },
    { internal: "part-a.txt", item_id: 1052, row_number: 3, src: "A3" },
    { internal: "part-b.txt", item_id: 1053, row_number: 3, src: "   " },
    { internal: "part-b.txt", item_id: 1054, row_number: 4, src: "B4" },
    { internal: "part-c.txt", item_id: 1055, row_number: 5, src: "C5" },
    ...Array.from({ length: 30 }, (_, index) => ({
      internal: "part-c.txt",
      item_id: 1056 + index,
      row_number: 6 + index,
      src: "   ",
    })),
    { internal: "part-c.txt", item_id: 1086, row_number: 36, src: "C36" },
    { internal: "part-c.txt", item_id: 1087, row_number: 37, src: "C37" },
  ].map((entry) => ({
    item: create_item({
      item_id: entry.item_id,
      file_path: "multi.txt",
      internal_file_path: entry.internal,
      row_number: entry.row_number,
      src: entry.src,
      dst: `译${entry.item_id}`,
      status: "PROCESSED",
    }),
    warnings: [],
    glossary_applications: [],
  }));
  entries.push({
    item: create_item({
      item_id: 2000,
      file_path: "other.txt",
      row_number: 1,
      src: "O1",
      dst: "译2000",
      status: "PROCESSED",
    }),
    warnings: [],
    glossary_applications: [],
  });
  return {
    entries,
    files: [
      { file_path: "multi.txt", kind: "item" },
      { file_path: "other.txt", kind: "item" },
      { file_path: "b.pdf", kind: "page" },
    ],
  };
}

function create_pages(): PDFDocumentRecord[] {
  const translations: PDFPageTranslation[] = [
    null,
    { kind: "translate", markdown: "needle" },
    { kind: "keep", reason: "封面" },
    { kind: "omit", reason: "空页" },
    { kind: "translate", markdown: "" },
  ];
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

function create_quality(): QualitySnapshot {
  return {
    glossary: { enabled: false, mode: "off", revision: 0, entries: [] },
    pre_replacement: { enabled: false, mode: "off", revision: 0, entries: [] },
    post_replacement: { enabled: false, mode: "off", revision: 0, entries: [] },
    text_preserve: { enabled: false, mode: "off", revision: 0, entries: [] },
  };
}

const PROCESSING_CONFIG: TextProcessingConfig = {
  source_language: "JA",
  target_language: "ZH",
};

function to_item_text(item: ProofreadingItemRecord): ProofreadingItemText {
  return { src: item.src, dst: item.dst, name_src: item.name_src, name_dst: item.name_dst };
}

function to_evaluated_record(entry: FixtureItem): ProofreadingEvaluatedRecord {
  return {
    item_id: entry.item.item_id,
    file_path: entry.item.file_path,
    internal_file_path: entry.item.internal_file_path,
    row_number: entry.item.row_number,
    status: entry.item.status,
    file_type: entry.item.file_type,
    source_blank: entry.item.src.trim() === "",
    warnings: entry.warnings,
    glossary_applications: entry.glossary_applications,
  };
}

/** 手动提供同一份评估事实，避免测试依赖评估器输出细节。 */
function create_reader_oracle(
  entries: readonly FixtureItem[],
  pages: PDFDocumentRecord[],
  files: readonly ProofreadingQueryAdapterFile[] = FILES,
) {
  const text_by_id = new Map<number, ProofreadingItemText>();
  for (const entry of entries) text_by_id.set(entry.item.item_id, to_item_text(entry.item));
  const reader = createProofreadingReader({
    text_source: {
      readItemText: (item_id) => text_by_id.get(item_id) ?? null,
    },
  });
  const header: ProofreadingSyncHeader = {
    projectId: "adapter.lg",
    revisions: { files: 0, items: 1, quality: 1, proofreading: 0 },
    total_item_count: entries.length,
    quality: create_quality(),
    processingConfig: PROCESSING_CONFIG,
  };
  const builder = reader.begin_evaluated_full(header);
  try {
    builder.append(
      entries.map((entry) => entry.item),
      {
        evaluations: entries.map((entry) => ({
          item_id: entry.item.item_id,
          evaluation: {
            warnings: entry.warnings,
            glossary_applications: entry.glossary_applications,
          },
        })),
      },
    );
    builder.commit();
  } finally {
    builder.dispose();
  }
  reader.sync_files(
    files.map((file) => ({
      rel_path: file.file_path,
      file_type: file.kind === "page" ? "PDF" : "TXT",
    })),
    1,
  );
  const sync = reader.sync_pages(pages, 1);
  return { reader, sync };
}

type AdapterTextOptions = {
  text_source?: ProofreadingTextSource;
  text_identity?: ProofreadingTextIdentity;
  page_text_source?: ProofreadingQueryAdapterPageTextSource;
  text_sort_limits?: ProofreadingQueryAdapterTextSortLimits;
};

function create_adapter(
  db: DatabaseSync,
  entries: readonly FixtureItem[],
  pages: PDFDocumentRecord[],
  files: readonly ProofreadingQueryAdapterFile[] = FILES,
  text_options: AdapterTextOptions = {},
): ProofreadingQueryAdapter {
  create_proofreading_query_schema_v2(db);
  const adapter = new ProofreadingQueryAdapter({
    db,
    generation_id: "generation-1",
    files,
    ...text_options,
  });
  adapter.append_items(entries.map(to_evaluated_record));
  adapter.append_pages(
    pages.flatMap(({ file_path, document }) => document.pages.map((page) => ({ file_path, page }))),
  );
  adapter.commit({
    expected_rows: entries.length + pages.reduce((sum, doc) => sum + doc.document.pages.length, 0),
    expected_items: entries.length,
    expected_pages: pages.reduce((sum, doc) => sum + doc.document.pages.length, 0),
  });
  return adapter;
}

/** 测试正文端口与服务端口同形：正文按键读取，页面只暴露已翻译 markdown。 */
function create_text_ports(
  entries: readonly FixtureItem[],
  pages: PDFDocumentRecord[] = [],
): Required<AdapterTextOptions> {
  const text_by_id = new Map<number, ProofreadingItemText>();
  for (const entry of entries) text_by_id.set(entry.item.item_id, to_item_text(entry.item));
  const page_text_by_key = new Map<string, string>();
  for (const { file_path, document } of pages) {
    for (const page of document.pages) {
      if (page.translation?.kind === "translate") {
        page_text_by_key.set(`${file_path}\u0000${page.page}`, page.translation.markdown);
      }
    }
  }
  return {
    text_source: {
      readItemText: (item_id) => text_by_id.get(item_id) ?? null,
    },
    text_identity: {
      projectId: "adapter.lg",
      revisions: { files: 0, items: 1, quality: 1, proofreading: 0 },
    },
    page_text_source: {
      readPageText: (file_path, page) => page_text_by_key.get(`${file_path}\u0000${page}`) ?? null,
    },
    text_sort_limits: {},
  };
}

function create_search(
  keywords: readonly string[],
  options: {
    scope?: ProofreadingSearchScope;
    is_regex?: boolean;
    case_sensitive?: boolean;
  } = {},
): ProofreadingQueryAdapterSearchQuery {
  const search: ProofreadingQueryAdapterSearchQuery = {
    keywords: [...keywords],
    scope: options.scope ?? "all",
    is_regex: options.is_regex ?? false,
  };
  return options.case_sensitive === undefined
    ? search
    : { ...search, case_sensitive: options.case_sensitive };
}

function read_reader_search_view(
  reader: ReturnType<typeof createProofreadingReader>,
  filters: ProofreadingFilterOptions,
  keyword: string,
  options: {
    scope?: ProofreadingSearchScope;
    is_regex?: boolean;
    sort_state?: ProofreadingSortState | null;
    window_count?: number;
  } = {},
) {
  return reader.read_list_view({
    filters,
    keyword,
    scope: options.scope ?? "all",
    is_regex: options.is_regex ?? false,
    sort_state: options.sort_state ?? null,
    window_count: options.window_count ?? 100,
  });
}

function read_adapter_window_ids(
  adapter: ProofreadingQueryAdapter,
  query: ProofreadingQueryAdapterViewQuery,
  batch_size = 2,
): string[] {
  return adapter.create_list_view(query, batch_size).row_ids;
}

function count_temp_text_sort_tables(db: DatabaseSync): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM sqlite_temp_master WHERE type = 'table' AND name LIKE 'query_text_sort_run_%'",
    )
    .get();
  return Number(row?.count ?? 0);
}

function read_reader_ids(
  reader: ReturnType<typeof createProofreadingReader>,
  filters: ProofreadingFilterOptions,
  sort_state: ProofreadingSortState | null = null,
): string[] {
  return reader
    .read_list_view({
      filters,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state,
      window_count: 100,
    })
    .window_rows.map((row) => row.row_id);
}

function read_reader_view(
  reader: ReturnType<typeof createProofreadingReader>,
  filters: ProofreadingFilterOptions,
  options: {
    sort_state?: ProofreadingSortState | null;
    window_start?: number;
    window_count?: number;
    window_anchor?: { row_id: string; offset: number };
  } = {},
): { view_id: string; row_count: number; window_start: number; row_ids: string[] } {
  const query: Parameters<typeof reader.read_list_view>[0] = {
    filters,
    keyword: "",
    scope: "all",
    is_regex: false,
    sort_state: options.sort_state ?? null,
  };
  if (options.window_start !== undefined) query.window_start = options.window_start;
  if (options.window_count !== undefined) query.window_count = options.window_count;
  if (options.window_anchor !== undefined) query.window_anchor = options.window_anchor;
  const view = reader.read_list_view(query);
  return {
    view_id: view.view_id,
    row_count: view.row_count,
    window_start: view.window_start,
    row_ids: view.window_rows.map((row) => row.row_id),
  };
}

function with_filters(
  defaults: ProofreadingFilterOptions,
  patch: Partial<ProofreadingFilterOptions>,
): ProofreadingFilterOptions {
  return { ...defaults, ...patch };
}

const ALL_OUTCOMES = [
  "NONE",
  "NO_WARNING",
  "RULE_SKIPPED",
  "EXCLUDED",
  "GLOSSARY",
  "TEXT_PRESERVE",
  "CUSTOM",
];

const NATURAL_IDS = [
  PAGE_ROW_ID(1),
  PAGE_ROW_ID(2),
  PAGE_ROW_ID(3),
  PAGE_ROW_ID(4),
  PAGE_ROW_ID(5),
  "10",
  "11",
  "12",
  "15",
  "13",
];

const DEFAULT_IDS = [PAGE_ROW_ID(1), PAGE_ROW_ID(2), PAGE_ROW_ID(5), "10", "11", "12", "15"];

const TEXT_FILES: ProofreadingQueryAdapterFile[] = [
  { file_path: "b.pdf", kind: "page" },
  { file_path: "a.txt", kind: "item" },
];

function create_text_item(args: {
  item_id: number;
  row_number: number;
  src: string;
  dst: string;
  name_src?: string | null;
  name_dst?: string | null;
}): FixtureItem {
  const item = create_item({
    item_id: args.item_id,
    file_path: "a.txt",
    row_number: args.row_number,
    src: args.src,
    dst: args.dst,
    status: "PROCESSED",
  });
  item.name_src = args.name_src ?? null;
  item.name_dst = args.name_dst ?? null;
  return { item, warnings: [], glossary_applications: [] };
}

/** 文本夹具同时覆盖搜索字段、大小写、姓名与正文排序的同值兜底。 */
function create_text_fixture(): FixtureItem[] {
  return [
    create_text_item({
      item_id: 101,
      row_number: 1,
      src: "beta",
      dst: "delta",
      name_src: "Alice",
      name_dst: "爱丽丝",
    }),
    create_text_item({ item_id: 102, row_number: 2, src: "alpha", dst: "alpha" }),
    create_text_item({ item_id: 103, row_number: 3, src: "beta", dst: "delta" }),
    create_text_item({ item_id: 104, row_number: 4, src: "", dst: "", name_src: "Needle" }),
    create_text_item({ item_id: 105, row_number: 5, src: "aardvark", dst: "charlie" }),
    create_text_item({ item_id: 106, row_number: 6, src: "gamma", dst: "alpha" }),
    create_text_item({ item_id: 107, row_number: 7, src: "delta", dst: "bravo" }),
  ];
}

function create_text_pages(): PDFDocumentRecord[] {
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

const TEXT_NATURAL_IDS = [
  PAGE_ROW_ID(1),
  PAGE_ROW_ID(2),
  "101",
  "102",
  "103",
  "104",
  "105",
  "106",
  "107",
];

const TEXT_SRC_ASC = [
  "104",
  PAGE_ROW_ID(1),
  PAGE_ROW_ID(2),
  "105",
  "102",
  "101",
  "103",
  "107",
  "106",
];

const TEXT_SRC_DESC = [
  "106",
  "107",
  "101",
  "103",
  "102",
  "105",
  PAGE_ROW_ID(2),
  PAGE_ROW_ID(1),
  "104",
];

const TEXT_DST_ASC = [
  PAGE_ROW_ID(1),
  PAGE_ROW_ID(2),
  "104",
  "102",
  "106",
  "107",
  "105",
  "101",
  "103",
];

const TEXT_DST_DESC = [
  "101",
  "103",
  "105",
  "107",
  "102",
  "106",
  PAGE_ROW_ID(1),
  PAGE_ROW_ID(2),
  "104",
];

describe("proofreading-query-adapter", () => {
  it("默认筛选、自然序和文件/状态排序与 reader 完整结果一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);

    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(
      PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION,
    );
    expect(db.prepare("PRAGMA synchronous").get()?.synchronous).toBe(0);
    expect(adapter.read_default_filters()).toEqual({
      outcomes: [
        "NO_WARNING",
        "FOREIGN_CHAR_RESIDUE",
        "SIMILARITY",
        "LINE_COUNT_MISMATCH",
        "GLOSSARY",
        "TEXT_PRESERVE",
        "PUNCTUATION_MISMATCH",
        "ERROR",
        "NONE",
      ],
      files: { mode: "default" },
      glossary_entry_ids: ["hp"],
      include_without_glossary_miss: true,
    });
    expect(adapter.read_default_filters()).toEqual(sync.defaultFilters);

    const defaults = sync.defaultFilters;
    expect(adapter.read_row_ids({ filters: {}, sort_state: null })).toEqual(DEFAULT_IDS);
    expect(adapter.read_row_count({ filters: {}, sort_state: null })).toBe(DEFAULT_IDS.length);
    expect(read_reader_ids(reader, defaults)).toEqual(DEFAULT_IDS);

    const all_filters = with_filters(defaults, { outcomes: ALL_OUTCOMES });
    expect(adapter.read_row_ids({ filters: all_filters, sort_state: null })).toEqual(NATURAL_IDS);
    expect(read_reader_ids(reader, all_filters)).toEqual(NATURAL_IDS);

    const file_ascending: ProofreadingSortState = { column_id: "file", direction: "ascending" };
    const file_descending: ProofreadingSortState = { column_id: "file", direction: "descending" };
    const file_ascending_ids = ["10", "11", "12", "15", ...[1, 2, 3, 4, 5].map(PAGE_ROW_ID), "13"];
    const file_descending_ids = ["13", ...[1, 2, 3, 4, 5].map(PAGE_ROW_ID), "10", "11", "12", "15"];
    expect(adapter.read_row_ids({ filters: all_filters, sort_state: file_ascending })).toEqual(
      file_ascending_ids,
    );
    expect(adapter.read_row_ids({ filters: all_filters, sort_state: file_descending })).toEqual(
      file_descending_ids,
    );
    expect(read_reader_ids(reader, all_filters, file_ascending)).toEqual(file_ascending_ids);
    expect(read_reader_ids(reader, all_filters, file_descending)).toEqual(file_descending_ids);

    const status_ascending: ProofreadingSortState = {
      column_id: "status",
      direction: "ascending",
    };
    const status_descending: ProofreadingSortState = {
      column_id: "status",
      direction: "descending",
    };
    const status_ascending_ids = [
      PAGE_ROW_ID(1),
      "12",
      PAGE_ROW_ID(2),
      PAGE_ROW_ID(5),
      "10",
      "11",
      "15",
      PAGE_ROW_ID(4),
      PAGE_ROW_ID(3),
      "13",
    ];
    const status_descending_ids = [
      "13",
      PAGE_ROW_ID(3),
      PAGE_ROW_ID(4),
      PAGE_ROW_ID(2),
      PAGE_ROW_ID(5),
      "10",
      "11",
      "15",
      PAGE_ROW_ID(1),
      "12",
    ];
    expect(adapter.read_row_ids({ filters: all_filters, sort_state: status_ascending })).toEqual(
      status_ascending_ids,
    );
    expect(adapter.read_row_ids({ filters: all_filters, sort_state: status_descending })).toEqual(
      status_descending_ids,
    );
    expect(read_reader_ids(reader, all_filters, status_ascending)).toEqual(status_ascending_ids);
    expect(read_reader_ids(reader, all_filters, status_descending)).toEqual(status_descending_ids);
  });

  it("文件列排序跨批次保持方向，并在同路径内沿自然序推进", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });

    for (const direction of ["ascending", "descending"] as const) {
      const sort_state: ProofreadingSortState = { column_id: "file", direction };
      const expected = read_reader_view(reader, filters, {
        sort_state,
        window_count: 100,
      }).row_ids;
      // 批大小为 2，确保方向与同秩自然序都要跨游标批次保持。
      const actual = adapter.create_list_view(
        { filters, sort_state, window_count: 100 },
        2,
      ).row_ids;
      expect(actual, direction).toEqual(expected);
      expect(actual.length, direction).toBeGreaterThan(2);
    }
  });

  it("大文件选择与海量身份读取不生成超限 SQL", () => {
    using db = new DatabaseSync(":memory:");
    const file_count = 1_000;
    const files: ProofreadingQueryAdapterFile[] = [];
    const entries: FixtureItem[] = [];
    for (let index = 0; index < file_count; index += 1) {
      const file_path = `file-${String(index).padStart(4, "0")}.txt`;
      files.push({ file_path, kind: "item" });
      entries.push({
        item: create_item({
          item_id: index + 1,
          file_path,
          row_number: 1,
          src: `src-${index}`,
          dst: `dst-${index}`,
          status: "PROCESSED",
        }),
        warnings: [],
        glossary_applications: [],
      });
    }
    const adapter = create_adapter(db, entries, [], files);
    const selection = {
      mode: "selected" as const,
      values: files.map((file) => ({
        file_path: file.file_path,
        internal_file_path: null,
      })),
    };
    const filters: Partial<ProofreadingFilterOptions> = {
      outcomes: ALL_OUTCOMES,
      files: selection,
    };
    const row_ids = adapter.read_row_ids({ filters, sort_state: null });
    expect(row_ids).toHaveLength(file_count);
    expect(row_ids.slice(0, 3)).toEqual(["1", "2", "3"]);
    expect(row_ids.at(-1)).toBe(String(file_count));

    // 40k 个不存在的文件路径必须在进入 SQL 前解析为空集合。
    const missing_paths = Array.from({ length: 40_000 }, (_, index) => `missing-${index}.txt`);
    expect(
      adapter.read_warning_page({
        warning_types: ["GLOSSARY"],
        file_paths: missing_paths,
        offset: 0,
        limit: 10,
      }),
    ).toEqual({ total_item_count: 0, rows: [] });

    // 40k 个行身份按块读取；缺失身份忽略，重复身份按输入出现。
    const missing_row_ids = Array.from({ length: 40_000 }, (_, index) => String(1_000_000 + index));
    const records = adapter.read_items_by_row_ids([
      "1",
      ...missing_row_ids,
      String(file_count),
      "1",
    ]);
    expect(records.map((record) => record.item_id)).toEqual([1, file_count, 1]);
    expect(records[0]).toEqual(to_evaluated_record(entries[0]!));
  });

  it("多结果去重、文件/内部路径、术语 miss 和空正文筛选与 reader 一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const all_filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });

    const cases: Array<{
      name: string;
      filters: Partial<ProofreadingFilterOptions>;
      expected: string[];
    }> = [
      {
        name: "同一文本的双 warning 不重复",
        filters: { outcomes: ["GLOSSARY", "TEXT_PRESERVE"] },
        expected: ["10", "15"],
      },
      {
        name: "未完成结果包含页面和文本",
        filters: { outcomes: ["NONE"] },
        expected: [PAGE_ROW_ID(1), "12"],
      },
      {
        name: "内部路径只选中声明章节",
        filters: {
          ...all_filters,
          files: {
            mode: "selected",
            values: [{ file_path: "a.txt", internal_file_path: "chapter-1.txt" }],
          },
        },
        expected: ["10", "12"],
      },
      {
        name: "另一内部路径保持独立",
        filters: {
          ...all_filters,
          files: {
            mode: "selected",
            values: [{ file_path: "a.txt", internal_file_path: "chapter-2.txt" }],
          },
        },
        expected: ["11", "15"],
      },
      {
        name: "页面文件使用空内部路径",
        filters: {
          ...all_filters,
          files: {
            mode: "selected",
            values: [{ file_path: "b.pdf", internal_file_path: null }],
          },
        },
        expected: [1, 2, 3, 4, 5].map(PAGE_ROW_ID),
      },
      {
        name: "无匹配文件返回空集",
        filters: {
          ...all_filters,
          files: {
            mode: "selected",
            values: [{ file_path: "empty.txt", internal_file_path: null }],
          },
        },
        expected: [],
      },
      {
        name: "指定缺失术语包含无 warning 的 miss 条目",
        filters: {
          ...all_filters,
          glossary_entry_ids: ["hp"],
          include_without_glossary_miss: false,
        },
        expected: ["10", "12", "15"],
      },
      {
        name: "空术语列表且不保留无缺失时结果为空",
        filters: {
          ...all_filters,
          glossary_entry_ids: [],
          include_without_glossary_miss: false,
        },
        expected: [],
      },
      {
        name: "保留无缺失条目时页面和已落实条目进入结果",
        filters: {
          ...all_filters,
          glossary_entry_ids: [],
          include_without_glossary_miss: true,
        },
        expected: [1, 2, 3, 4, 5].map(PAGE_ROW_ID).concat("11", "13"),
      },
    ];

    for (const test_case of cases) {
      const reader_filters = with_filters(sync.defaultFilters, test_case.filters);
      expect(
        adapter.read_row_ids({
          filters: test_case.filters,
          sort_state: null,
        }),
        test_case.name,
      ).toEqual(test_case.expected);
      expect(read_reader_ids(reader, reader_filters), test_case.name).toEqual(test_case.expected);
    }

    const items = adapter.read_items_by_row_ids(["15", "10", PAGE_ROW_ID(2), "999", "11"]);
    expect(items).toEqual([
      to_evaluated_record(entries[3]!),
      to_evaluated_record(entries[0]!),
      to_evaluated_record(entries[1]!),
    ]);
    expect(items[2]?.source_blank).toBe(true);
    expect(adapter.read_items_by_row_ids([PAGE_ROW_ID(2), "999"])).toEqual([]);
  });

  it("选择性 outcome 预取去重、复用文件与术语条件，并在发布时跳过重复计数", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const prepare = vi.spyOn(db, "prepare");
    const normalize_sql = (sql: string) => sql.replace(/\s+/g, " ").trim();
    const prefetch_queries = () =>
      prepare.mock.calls.filter(([sql]) => {
        const text = normalize_sql(sql);
        return (
          (text.includes("INDEXED BY query_row_outcome_code") ||
            text.includes("INDEXED BY query_glossary_entry_miss")) &&
          text.includes("JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key")
        );
      }).length;
    const glossary_prefetch_queries = () =>
      prepare.mock.calls.filter(([sql]) => {
        const text = normalize_sql(sql);
        return (
          text.includes("INDEXED BY query_glossary_entry_miss") &&
          text.includes("JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key")
        );
      }).length;
    const filtered_count_queries = () =>
      prepare.mock.calls.filter(([sql]) =>
        normalize_sql(sql).includes("SELECT COUNT(*) AS count FROM query_row rp"),
      ).length;

    const cases: Array<{
      name: string;
      filters: Partial<ProofreadingFilterOptions>;
      expected: string[];
      driver?: "outcome" | "glossary";
    }> = [
      {
        name: "重叠结果按行去重",
        filters: { outcomes: ["GLOSSARY", "TEXT_PRESERVE", "GLOSSARY"] },
        expected: ["10", "15"],
        driver: "outcome",
      },
      {
        name: "复用文件与内部路径条件",
        filters: {
          outcomes: ["GLOSSARY", "TEXT_PRESERVE"],
          files: {
            mode: "selected",
            values: [{ file_path: "a.txt", internal_file_path: "chapter-1.txt" }],
          },
        },
        expected: ["10"],
        driver: "outcome",
      },
      {
        name: "复用术语 miss 条件",
        filters: {
          outcomes: ALL_OUTCOMES,
          glossary_entry_ids: ["hp"],
          include_without_glossary_miss: false,
        },
        expected: ["10", "12", "15"],
        driver: "glossary",
      },
      {
        name: "命中为空时发布空视图",
        filters: {
          outcomes: ["GLOSSARY"],
          files: {
            mode: "selected",
            values: [{ file_path: "z.txt", internal_file_path: null }],
          },
        },
        expected: [],
        driver: "outcome",
      },
    ];

    for (const test_case of cases) {
      const prefetch_before = prefetch_queries();
      const glossary_prefetch_before = glossary_prefetch_queries();
      const count_before = filtered_count_queries();
      // 批大小为 1，确认预取成员仍按自然序分块写入。
      const view = adapter.create_list_view(
        { filters: test_case.filters, sort_state: null, window_count: 100 },
        1,
      );
      expect(view.row_ids, test_case.name).toEqual(test_case.expected);
      expect(view.row_count, test_case.name).toBe(test_case.expected.length);
      expect(prefetch_queries(), test_case.name).toBe(prefetch_before + 1);
      if (test_case.driver === "glossary") {
        expect(glossary_prefetch_queries(), test_case.name).toBe(glossary_prefetch_before + 1);
      }
      // 预取已给出成员数，发布不再执行整代筛选计数。
      expect(filtered_count_queries(), test_case.name).toBe(count_before);
      const reader_filters = with_filters(sync.defaultFilters, test_case.filters);
      expect(read_reader_ids(reader, reader_filters), test_case.name).toEqual(test_case.expected);
    }
  });

  it("相同查询身份且事实未变化时复用活动视图，事实或查询变化后重建", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });
    const query: ProofreadingQueryAdapterViewQuery = {
      filters,
      sort_state: null,
      window_start: 0,
      window_count: 3,
    };
    const view_count = () =>
      Number(db.prepare("SELECT COUNT(*) AS count FROM query_view").get()?.count ?? 0);

    const first = adapter.create_list_view(query, 1);
    expect(adapter.read_reusable_list_view(query)).toEqual(first);
    expect(view_count()).toBe(1);

    // 窗口位置不属于查询身份，复用视图按本次请求切片。
    const shifted = adapter.read_reusable_list_view({
      ...query,
      window_start: 1,
      window_count: 2,
    });
    expect(shifted).toMatchObject({ view_id: first.view_id, window_start: 1 });
    expect(shifted?.row_ids).toEqual(first.row_ids.slice(1, 3));

    // 筛选或排序变化不能复用同一批成员。
    expect(
      adapter.read_reusable_list_view({
        ...query,
        filters: with_filters(sync.defaultFilters, { outcomes: ["GLOSSARY"] }),
      }),
    ).toBeNull();
    expect(
      adapter.read_reusable_list_view({
        ...query,
        sort_state: { column_id: "file", direction: "descending" },
      }),
    ).toBeNull();

    // 行事实推进后当前身份失效，下一次发布退役旧视图。
    adapter.apply_item_delta(to_evaluated_record(entries[0]!));
    expect(adapter.read_reusable_list_view(query)).toBeNull();
    const rebuilt = adapter.create_list_view(query, 1);
    expect(rebuilt.view_id).not.toBe(first.view_id);
    expect(adapter.read_list_window({ view_id: first.view_id, start: 0, count: 3 })).toEqual({
      view_id: "",
      row_count: 0,
      window_start: 0,
      row_ids: [],
    });

    // 正文身份只约束需要正文的搜索/排序查询。
    using search_db = new DatabaseSync(":memory:");
    const search_adapter = create_adapter(
      search_db,
      entries,
      pages,
      FILES,
      create_text_ports(entries, pages),
    );
    const search_query: ProofreadingQueryAdapterViewQuery = {
      filters,
      sort_state: null,
      search: create_search(["HP"]),
      window_count: 100,
    };
    const search_view = search_adapter.create_list_view(search_query);
    expect(search_adapter.read_reusable_list_view(search_query)).toEqual(search_view);
    search_adapter.update_text_identity({
      projectId: "adapter.lg",
      revisions: { files: 0, items: 2, quality: 1, proofreading: 0 },
    });
    expect(search_adapter.read_reusable_list_view(search_query)).toBeNull();
  });

  it("全选 outcome 时排序与搜索跳过预取，选择性结果集在排序与搜索中复用预取并保持结果一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const prepare = vi.spyOn(db, "prepare");
    const prefetch_queries = () =>
      prepare.mock.calls.filter(([sql]) => {
        const text = sql.replace(/\s+/g, " ").trim();
        return (
          text.includes("INDEXED BY query_row_outcome_code") &&
          text.includes("JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key")
        );
      }).length;
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });

    const sort_state: ProofreadingSortState = { column_id: "file", direction: "descending" };
    const sorted = adapter.create_list_view({ filters, sort_state, window_count: 100 });
    expect(sorted.row_ids).toEqual(
      read_reader_view(reader, filters, { sort_state, window_count: 100 }).row_ids,
    );
    // 全选 outcome 时不收窄结果集，文件降序直接走覆盖索引分组批写，不触发 outcome 预取。
    expect(prefetch_queries()).toBe(0);

    // 选择性 outcome（如仅警告）在文件/状态排序下复用预取并在内存定序，结果与 oracle 一致。
    const selective_filters = with_filters(sync.defaultFilters, {
      outcomes: ["GLOSSARY", "TEXT_PRESERVE"],
    });
    const selective_file_sorted = adapter.create_list_view({
      filters: selective_filters,
      sort_state,
      window_count: 100,
    });
    expect(selective_file_sorted.row_ids).toEqual(
      read_reader_view(reader, selective_filters, { sort_state, window_count: 100 }).row_ids,
    );
    expect(prefetch_queries()).toBe(1);

    const status_sort: ProofreadingSortState = { column_id: "status", direction: "descending" };
    const selective_status_sorted = adapter.create_list_view({
      filters: selective_filters,
      sort_state: status_sort,
      window_count: 100,
    });
    expect(selective_status_sorted.row_ids).toEqual(
      read_reader_view(reader, selective_filters, {
        sort_state: status_sort,
        window_count: 100,
      }).row_ids,
    );
    expect(prefetch_queries()).toBe(2);

    using search_db = new DatabaseSync(":memory:");
    const search_adapter = create_adapter(
      search_db,
      entries,
      pages,
      FILES,
      create_text_ports(entries, pages),
    );
    const search_prepare = vi.spyOn(search_db, "prepare");
    const search_prefetch_queries = () =>
      search_prepare.mock.calls.filter(([sql]) => {
        const text = sql.replace(/\s+/g, " ").trim();
        return (
          text.includes("INDEXED BY query_row_outcome_code") &&
          text.includes("JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key")
        );
      }).length;
    const search = create_search(["HP"]);
    const searched = search_adapter.create_list_view({
      filters,
      sort_state: null,
      search,
      window_count: 100,
    });
    expect(searched.row_ids).toEqual(
      read_reader_search_view(reader, filters, "HP", { window_count: 100 }).window_rows.map(
        (row) => row.row_id,
      ),
    );
    expect(search_prefetch_queries()).toBe(0);

    // 选择性 outcome 叠加搜索时复用预取候选，避免扫整代。
    const selective_searched = search_adapter.create_list_view({
      filters: selective_filters,
      sort_state: null,
      search,
      window_count: 100,
    });
    expect(selective_searched.row_ids).toEqual(
      read_reader_search_view(reader, selective_filters, "HP", {
        window_count: 100,
      }).window_rows.map((row) => row.row_id),
    );
    expect(search_prefetch_queries()).toBe(1);
  });

  it("纯 SQL 选择性视图在自然序、文件排序与状态排序下一次落盘并与 reader 一致，失败可回滚重试", () => {
    using db = new DatabaseSync(":memory:");
    const base_entries = create_fixture();
    const extended_entries: FixtureItem[] = [
      ...base_entries,
      {
        item: create_item({
          item_id: 901,
          file_path: "empty.txt",
          row_number: 1,
          src: "HP custom beta",
          dst: "custom beta",
          status: "CUSTOM_BETA",
        }),
        warnings: [GLOSSARY_WARNING],
        glossary_applications: [],
      },
      {
        item: create_item({
          item_id: 902,
          file_path: "a.txt",
          row_number: 99,
          src: "HP custom alpha",
          dst: "custom alpha",
          status: "CUSTOM_ALPHA",
        }),
        warnings: [GLOSSARY_WARNING],
        glossary_applications: [],
      },
    ];
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(extended_entries, pages);
    const adapter = create_adapter(db, extended_entries, pages);
    const prepare = vi.spyOn(db, "prepare");
    const normalize_sql = (sql: string) => sql.replace(/\s+/g, " ").trim();

    const filter_cases: Array<{
      name: string;
      filters: ProofreadingFilterOptions;
      single_outcome?: boolean;
    }> = [
      {
        name: "单 outcome 免探针与 DISTINCT",
        filters: with_filters(sync.defaultFilters, { outcomes: ["GLOSSARY"] }),
        single_outcome: true,
      },
      {
        name: "多 outcome 去重合并",
        filters: with_filters(sync.defaultFilters, { outcomes: ["GLOSSARY", "TEXT_PRESERVE"] }),
      },
      {
        name: "术语缺失索引驱动",
        filters: with_filters(sync.defaultFilters, {
          outcomes: ALL_OUTCOMES,
          glossary_entry_ids: ["hp"],
          include_without_glossary_miss: false,
        }),
      },
    ];
    const sort_cases: Array<ProofreadingSortState | null> = [
      null,
      { column_id: "file", direction: "ascending" },
      { column_id: "file", direction: "descending" },
      { column_id: "status", direction: "ascending" },
      { column_id: "status", direction: "descending" },
    ];

    for (const filter_case of filter_cases) {
      for (const sort_state of sort_cases) {
        prepare.mockClear();
        const view = adapter.create_list_view({
          filters: filter_case.filters,
          sort_state,
          window_count: 100,
        });
        const expected = read_reader_view(reader, filter_case.filters, {
          sort_state,
          window_count: 100,
        });
        expect(view.row_ids, `${filter_case.name} / ${JSON.stringify(sort_state)}`).toEqual(
          expected.row_ids,
        );
        expect(view.row_count).toBe(expected.row_count);

        const sqls = prepare.mock.calls.map(([sql]) => normalize_sql(sql));
        const sql_inserts = sqls.filter(
          (sql) =>
            sql.startsWith("INSERT INTO query_view_member") && sql.includes("ROW_NUMBER() OVER"),
        );
        const row_inserts = sqls.filter(
          (sql) =>
            sql.startsWith("INSERT INTO query_view_member") && sql.includes("VALUES (?, ?, ?)"),
        );
        expect(sql_inserts).toHaveLength(1);
        expect(row_inserts).toHaveLength(0);
        if (filter_case.single_outcome) {
          expect(sql_inserts[0]).not.toContain("DISTINCT");
          expect(sqls.some((sql) => sql.includes("LIMIT 32769"))).toBe(false);
        }
      }
    }

    // 选择性驱动与文件条件交集为空时，纯 SQL 单次落盘直接发布空视图。
    const empty_filters = with_filters(sync.defaultFilters, {
      outcomes: ["GLOSSARY"],
      files: { mode: "selected", values: [{ file_path: "z.txt", internal_file_path: null }] },
    });
    const empty_view = adapter.create_list_view({
      filters: empty_filters,
      sort_state: null,
      window_count: 100,
    });
    expect(empty_view.row_count).toBe(0);
    expect(empty_view.row_ids).toEqual([]);

    // 纯 SQL 写入失败时整批回滚，移除故障后同一候选可继续写完并发布。
    const single_filters = with_filters(sync.defaultFilters, { outcomes: ["GLOSSARY"] });
    const candidate = adapter.begin_list_view({
      filters: single_filters,
      sort_state: { column_id: "status", direction: "descending" },
      window_count: 100,
    });
    db.exec(`CREATE TRIGGER fail_selective_insert BEFORE INSERT ON query_view_member
      BEGIN SELECT RAISE(ABORT, 'injected_selective_failure'); END`);
    expect(() => candidate.append_batch()).toThrow();
    expect(candidate.is_complete()).toBe(false);
    db.exec("DROP TRIGGER fail_selective_insert");

    const written = candidate.append_batch();
    const expected_after_retry = read_reader_view(reader, single_filters, {
      sort_state: { column_id: "status", direction: "descending" },
      window_count: 100,
    });
    expect(written).toBe(expected_after_retry.row_count);
    expect(candidate.is_complete()).toBe(true);
    expect(candidate.publish().row_ids).toEqual(expected_after_retry.row_ids);
  });

  it("超过预取上限的宽结果集回退整代扫描并保持成员一致", () => {
    // 场景 1：单个 outcome 本身超 32,768，按 outcome_counts O(1) 跳过探针与去重计数。
    using single_db = new DatabaseSync(":memory:");
    const single_count = 32_769;
    const single_entries: FixtureItem[] = [
      ...Array.from({ length: single_count }, (_, index) => ({
        item: create_item({
          item_id: index + 1,
          file_path: "z.txt",
          row_number: index + 1,
          src: `src-${index}`,
          dst: `dst-${index}`,
          status: "PROCESSED",
        }),
        warnings: [GLOSSARY_WARNING],
        glossary_applications: [],
      })),
      {
        item: create_item({
          item_id: single_count + 1,
          file_path: "z.txt",
          row_number: single_count + 1,
          src: "clean",
          dst: "clean",
          status: "PROCESSED",
        }),
        warnings: [],
        glossary_applications: [],
      },
    ];
    const single_adapter = create_adapter(single_db, single_entries, []);
    const single_prepare = vi.spyOn(single_db, "prepare");
    const normalize_sql = (sql: string) => sql.replace(/\s+/g, " ").trim();
    const count_calls = (spy: typeof single_prepare, predicate: (sql: string) => boolean) =>
      spy.mock.calls.filter(([sql]) => predicate(normalize_sql(sql))).length;

    const single_view = single_adapter.create_list_view({
      filters: { outcomes: ["GLOSSARY"] },
      sort_state: null,
      window_count: 100,
    });
    expect(single_view.row_count).toBe(single_count);
    expect(single_view.row_ids).toHaveLength(100);
    expect(single_view.row_ids[0]).toBe("1");
    expect(single_view.row_ids.at(-1)).toBe("100");
    expect(
      count_calls(single_prepare, (sql) =>
        sql.includes("SELECT DISTINCT o.row_key FROM query_row_outcome o"),
      ),
    ).toBe(0);

    // 场景 2：两个 outcome 各自 <= 32,768 但并集超限，探针截停并回退覆盖索引扫描。
    using union_db = new DatabaseSync(":memory:");
    const half = 20_000;
    const union_entries: FixtureItem[] = [
      ...Array.from({ length: half }, (_, index) => ({
        item: create_item({
          item_id: index + 1,
          file_path: "z.txt",
          row_number: index + 1,
          src: `src-a-${index}`,
          dst: `dst-a-${index}`,
          status: "PROCESSED",
        }),
        warnings: [GLOSSARY_WARNING],
        glossary_applications: [],
      })),
      ...Array.from({ length: half }, (_, index) => ({
        item: create_item({
          item_id: half + index + 1,
          file_path: "z.txt",
          row_number: half + index + 1,
          src: `src-b-${index}`,
          dst: `dst-b-${index}`,
          status: "PROCESSED",
        }),
        warnings: [TEXT_PRESERVE_WARNING],
        glossary_applications: [],
      })),
      {
        item: create_item({
          item_id: half * 2 + 1,
          file_path: "z.txt",
          row_number: half * 2 + 1,
          src: "clean",
          dst: "clean",
          status: "PROCESSED",
        }),
        warnings: [],
        glossary_applications: [],
      },
    ];
    const union_adapter = create_adapter(union_db, union_entries, []);
    const union_prepare = vi.spyOn(union_db, "prepare");
    const union_view = union_adapter.create_list_view({
      filters: { outcomes: ["GLOSSARY", "TEXT_PRESERVE"] },
      sort_state: null,
      window_count: 100,
    });
    expect(union_view.row_count).toBe(half * 2);
    expect(union_view.row_ids).toHaveLength(100);
    expect(union_view.row_ids[0]).toBe("1");
    expect(union_view.row_ids.at(-1)).toBe("100");
    // 探针发现并集超过上限后不再执行预取回表；多警告计数按 query_row_outcome 去重统计一次。
    expect(
      count_calls(union_prepare, (sql) =>
        sql.includes("SELECT DISTINCT o.row_key FROM query_row_outcome o"),
      ),
    ).toBe(1);
    expect(
      count_calls(
        union_prepare,
        (sql) =>
          sql.includes("SELECT rp.file_order AS file_order") &&
          sql.includes("JOIN query_row rp ON rp.generation_key = ? AND rp.row_key = k.row_key"),
      ),
    ).toBe(0);
    expect(
      count_calls(union_prepare, (sql) =>
        sql.includes("SELECT COUNT(DISTINCT o.row_key) AS count FROM query_row_outcome o"),
      ),
    ).toBe(1);
  }, 60_000);

  it("行计数从 outcome 成员去重后关联行事实，与完整有序身份一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const defaults = sync.defaultFilters;
    const prepare = vi.spyOn(db, "prepare");
    const normalize_sql = (sql: string) => sql.replace(/\s+/g, " ").trim();

    const cases: Array<{ name: string; filters: Partial<ProofreadingFilterOptions> }> = [
      { name: "默认筛选", filters: {} },
      { name: "全部 outcome", filters: { outcomes: ALL_OUTCOMES } },
      {
        name: "重叠 outcome 按行去重",
        filters: { outcomes: ["GLOSSARY", "TEXT_PRESERVE", "GLOSSARY"] },
      },
      { name: "空 outcome 选择", filters: { outcomes: [] } },
      {
        name: "文件内部路径",
        filters: {
          outcomes: ALL_OUTCOMES,
          files: {
            mode: "selected",
            values: [{ file_path: "a.txt", internal_file_path: "chapter-1.txt" }],
          },
        },
      },
      {
        name: "无匹配文件",
        filters: {
          outcomes: ALL_OUTCOMES,
          files: {
            mode: "selected",
            values: [{ file_path: "empty.txt", internal_file_path: null }],
          },
        },
      },
      {
        name: "术语缺失",
        filters: {
          outcomes: ALL_OUTCOMES,
          glossary_entry_ids: ["hp"],
          include_without_glossary_miss: false,
        },
      },
      {
        name: "保留无缺失并含页面",
        filters: {
          outcomes: ALL_OUTCOMES,
          glossary_entry_ids: [],
          include_without_glossary_miss: true,
        },
      },
      {
        name: "空术语且不保留",
        filters: {
          outcomes: ALL_OUTCOMES,
          glossary_entry_ids: [],
          include_without_glossary_miss: false,
        },
      },
      {
        name: "未知术语",
        filters: {
          outcomes: ALL_OUTCOMES,
          glossary_entry_ids: ["not-synced"],
          include_without_glossary_miss: false,
        },
      },
    ];

    for (const test_case of cases) {
      const ids = adapter.read_row_ids({ filters: test_case.filters, sort_state: null });
      expect(
        adapter.read_row_count({ filters: test_case.filters, sort_state: null }),
        test_case.name,
      ).toBe(ids.length);
      expect(
        read_reader_ids(reader, with_filters(defaults, test_case.filters)),
        test_case.name,
      ).toEqual(ids);
    }

    const count_shapes = prepare.mock.calls
      .map(([sql]) => normalize_sql(sql))
      .filter((sql) => sql.includes("SELECT COUNT(*) AS count FROM ("));
    expect(count_shapes.length).toBeGreaterThan(0);
    expect(
      count_shapes.every(
        (sql) =>
          sql.includes("SELECT DISTINCT o.row_key AS row_key FROM query_row_outcome o") ||
          sql.includes("SELECT DISTINCT g.row_key AS row_key FROM query_glossary g"),
      ),
    ).toBe(true);
    expect(
      prepare.mock.calls.some(([sql]) =>
        normalize_sql(sql).includes(
          "SELECT COUNT(*) AS count FROM query_row rp WHERE rp.generation_key = ? AND EXISTS",
        ),
      ),
    ).toBe(false);
  });

  it("警告摘要、警告分页和筛选面板条件与 reader 一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const defaults = sync.defaultFilters;

    const warning_summary = {
      total_count: 3,
      entries: [
        { code: "GLOSSARY" as const, count: 2 },
        { code: "TEXT_PRESERVE" as const, count: 1 },
      ],
    };
    expect(adapter.read_warning_summary()).toEqual(warning_summary);
    expect(reader.read_warning_summary()).toEqual(warning_summary);

    const warning_queries: Array<{
      name: string;
      query: {
        warning_types: ProofreadingWarningCode[];
        statuses?: string[];
        file_paths?: string[];
        offset: number;
        limit: number;
      };
      expected: string[];
      total: number;
    }> = [
      {
        name: "自然序第一页",
        query: { warning_types: ["GLOSSARY"], offset: 0, limit: 1 },
        expected: ["10"],
        total: 2,
      },
      {
        name: "自然序第二页",
        query: { warning_types: ["GLOSSARY"], offset: 1, limit: 1 },
        expected: ["15"],
        total: 2,
      },
      {
        name: "状态范围不含成功条目",
        query: { warning_types: ["GLOSSARY"], statuses: ["NONE"], offset: 0, limit: 10 },
        expected: [],
        total: 0,
      },
      {
        name: "文件筛选无 warning 条目",
        query: {
          warning_types: ["GLOSSARY"],
          file_paths: ["b.pdf"],
          offset: 0,
          limit: 10,
        },
        expected: [],
        total: 0,
      },
      {
        name: "文件筛选保留文本条目",
        query: {
          warning_types: ["GLOSSARY"],
          file_paths: ["a.txt"],
          offset: 0,
          limit: 10,
        },
        expected: ["10", "15"],
        total: 2,
      },
    ];
    for (const test_case of warning_queries) {
      const adapter_page = adapter.read_warning_page(test_case.query);
      expect(
        adapter_page.rows.map((row) => String(row.item_id)),
        test_case.name,
      ).toEqual(test_case.expected);
      expect(adapter_page.total_item_count, test_case.name).toBe(test_case.total);
      const reader_page = reader.read_warning_page({
        ...test_case.query,
        keywords: [],
        scope: "all",
      });
      expect(
        reader_page.items.map((item) => item.row_id),
        test_case.name,
      ).toEqual(test_case.expected);
      expect(reader_page.total_item_count, test_case.name).toBe(test_case.total);
    }
    expect(
      adapter.read_warning_page({ warning_types: ["GLOSSARY"], offset: 0, limit: 10 }).rows,
    ).toEqual([to_evaluated_record(entries[0]!), to_evaluated_record(entries[3]!)]);

    const baseline_panel = {
      available_outcomes: [
        "NO_WARNING",
        "FOREIGN_CHAR_RESIDUE",
        "SIMILARITY",
        "LINE_COUNT_MISMATCH",
        "GLOSSARY",
        "TEXT_PRESERVE",
        "PUNCTUATION_MISMATCH",
        "ERROR",
        "NONE",
        "EXCLUDED",
        "DUPLICATED",
        "RULE_SKIPPED",
        "LANGUAGE_SKIPPED",
        "CUSTOM",
      ],
      outcome_count_by_code: {
        NONE: 2,
        NO_WARNING: 3,
        RULE_SKIPPED: 1,
        EXCLUDED: 1,
        GLOSSARY: 2,
        TEXT_PRESERVE: 1,
        CUSTOM: 1,
      },
      glossary_term_entries: [{ entry_id: "hp", src: "HP", dst: "生命值", count: 2 }],
      without_glossary_miss_count: 4,
    };
    expect(adapter.read_filter_panel({})).toEqual(baseline_panel);
    expect(reader.build_filter_panel({ filters: defaults })).toEqual(baseline_panel);

    const chapter_2_filters: Partial<ProofreadingFilterOptions> = {
      files: {
        mode: "selected",
        values: [{ file_path: "a.txt", internal_file_path: "chapter-2.txt" }],
      },
    };
    const chapter_2_panel = {
      ...baseline_panel,
      outcome_count_by_code: { NO_WARNING: 1, GLOSSARY: 1 },
      glossary_term_entries: [{ entry_id: "hp", src: "HP", dst: "生命值", count: 1 }],
      without_glossary_miss_count: 1,
    };
    expect(adapter.read_filter_panel(chapter_2_filters)).toEqual(chapter_2_panel);
    expect(
      reader.build_filter_panel({ filters: with_filters(defaults, chapter_2_filters) }),
    ).toEqual(chapter_2_panel);

    const glossary_only_filters: Partial<ProofreadingFilterOptions> = {
      outcomes: ["GLOSSARY"],
    };
    const glossary_only_panel = {
      ...baseline_panel,
      without_glossary_miss_count: 0,
    };
    expect(adapter.read_filter_panel(glossary_only_filters)).toEqual(glossary_only_panel);
    expect(
      reader.build_filter_panel({ filters: with_filters(defaults, glossary_only_filters) }),
    ).toEqual(glossary_only_panel);

    const none_filters: Partial<ProofreadingFilterOptions> = { outcomes: ["NONE"] };
    const none_panel = {
      ...baseline_panel,
      glossary_term_entries: [],
      without_glossary_miss_count: 1,
    };
    expect(adapter.read_filter_panel(none_filters)).toEqual(none_panel);
    expect(reader.build_filter_panel({ filters: with_filters(defaults, none_filters) })).toEqual(
      none_panel,
    );

    const glossary_ignored_filters: Partial<ProofreadingFilterOptions> = {
      glossary_entry_ids: [],
      include_without_glossary_miss: false,
    };
    expect(adapter.read_filter_panel(glossary_ignored_filters)).toEqual(baseline_panel);
    expect(
      reader.build_filter_panel({ filters: with_filters(defaults, glossary_ignored_filters) }),
    ).toEqual(baseline_panel);
  });

  it("面板无文件筛选用结果行减术语缺失计数，文件筛选保留逐行聚合", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const defaults = sync.defaultFilters;
    const normalize_sql = (sql: string) => sql.replace(/\s+/g, " ").trim();
    const prepare = vi.spyOn(db, "prepare");
    const sqls = () => prepare.mock.calls.map(([sql]) => normalize_sql(sql));
    const count_shape = () =>
      sqls().filter(
        (sql) =>
          sql.includes("FROM query_row_outcome o") &&
          sql.includes("COUNT(DISTINCT o.row_key) AS count"),
      );
    const miss_index_shape = () =>
      sqls().filter((sql) => sql.includes("INDEXED BY query_glossary_row_miss"));
    const scan_shape = () =>
      sqls().filter((sql) => sql.includes("COALESCE(SUM(CASE WHEN rp.kind_rank = 1"));

    const mixed_filters: Partial<ProofreadingFilterOptions> = {
      outcomes: ["NONE", "NO_WARNING", "GLOSSARY", "TEXT_PRESERVE"],
    };
    expect(adapter.read_filter_panel(mixed_filters)).toEqual(
      reader.build_filter_panel({ filters: with_filters(defaults, mixed_filters) }),
    );
    expect(count_shape()).toHaveLength(1);
    expect(miss_index_shape()).toHaveLength(2);
    expect(scan_shape()).toHaveLength(0);

    prepare.mockClear();
    const selected_filters: Partial<ProofreadingFilterOptions> = {
      outcomes: ["NONE", "NO_WARNING"],
      files: { mode: "selected", values: [{ file_path: "b.pdf", internal_file_path: null }] },
    };
    expect(adapter.read_filter_panel(selected_filters)).toEqual(
      reader.build_filter_panel({ filters: with_filters(defaults, selected_filters) }),
    );
    expect(count_shape()).toHaveLength(0);
    expect(miss_index_shape()).toHaveLength(1);
    expect(scan_shape()).toHaveLength(1);
  });

  it("warning 连续分页缓存命中行键，随机页、增量与文件重排后重新查询且保持自然顺序", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const adapter = create_adapter(db, entries, create_pages());
    const prepare = vi.spyOn(db, "prepare");
    const query = { warning_types: ["GLOSSARY", "TEXT_PRESERVE"], offset: 0, limit: 1 };
    const first = adapter.read_warning_page(query);
    expect(first.rows.map((row) => row.item_id)).toEqual([10]);
    expect(first.total_item_count).toBe(2);
    const second = adapter.read_warning_page({ ...query, offset: 1 });
    expect(second.rows.map((row) => row.item_id)).toEqual([15]);
    const member_fetch_queries = () =>
      prepare.mock.calls.filter(([sql]) => {
        const normalized = sql.replace(/\s+/g, " ");
        return (
          normalized.includes("SELECT rp.row_key AS row_key FROM ( SELECT DISTINCT o.row_key") &&
          normalized.includes("INDEXED BY query_row_outcome_code")
        );
      }).length;
    // 连续分页复用首轮 outcome 索引缓存的行键，第二页不再重复扫描成员或重算总数。
    expect(member_fetch_queries()).toBe(1);
    expect(adapter.read_warning_page({ ...query, offset: 0 }).rows).toEqual(first.rows);
    expect(member_fetch_queries()).toBe(2);
    const original = to_evaluated_record(entries[0]!);
    adapter.apply_item_delta({ ...original, warnings: [], glossary_applications: [] });
    expect(adapter.read_warning_page({ ...query, offset: 1 })).toEqual({
      total_item_count: 1,
      rows: [],
    });
    expect(member_fetch_queries()).toBe(3);
    adapter.apply_item_delta(original);
    adapter.read_warning_page(query);
    adapter.sync_files([...FILES].reverse());
    prepare.mockClear();
    expect(
      adapter.read_warning_page({ ...query, offset: 1 }).rows.map((row) => row.item_id),
    ).toEqual([15]);
    expect(member_fetch_queries()).toBe(1);
    const changed_filter = adapter.read_warning_page({
      ...query,
      warning_types: ["TEXT_PRESERVE"],
      offset: 1,
    });
    expect(changed_filter).toEqual({ total_item_count: 1, rows: [] });
    expect(member_fetch_queries()).toBe(2);
  });

  it("warning 游标以完整自然序续读，不按 item_id 大小或上一页长度猜测", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    entries[0]!.item.row_number = 8;
    entries[3]!.item.row_number = 8;
    entries.push({ ...entries[0]!, item: { ...entries[0]!.item, item_id: 9 } });
    const adapter = create_adapter(db, entries, []);
    const query = { warning_types: ["GLOSSARY"], offset: 0, limit: 1 };
    const ids = [];
    for (let offset = 0; offset < 3; offset += 1) {
      const page = adapter.read_warning_page({ ...query, offset, limit: offset === 2 ? 5 : 1 });
      expect(page.total_item_count).toBe(3);
      ids.push(...page.rows.map((row) => row.item_id));
    }
    expect(ids).toEqual([9, 10, 15]);
  });

  it("warning 页成员按自然序游标加 EXISTS 选择，密集多 outcome 与文件筛选同序", () => {
    using db = new DatabaseSync(":memory:");
    const entries: FixtureItem[] = Array.from({ length: 1_200 }, (_, index) => {
      const file_path = index % 2 === 0 ? "a.txt" : "z.txt";
      const warnings: ProofreadingWarning[] = [
        index % 2 === 0
          ? { code: "GLOSSARY", target_field: "dst" }
          : { code: "PUNCTUATION_MISMATCH", target_field: "dst" },
      ];
      if (index % 3 === 0 && index % 2 !== 0) {
        warnings.push({ code: "GLOSSARY", target_field: "dst" });
      }
      return {
        item: create_item({
          item_id: index + 1,
          file_path,
          row_number: Math.floor(index / 4) + 1,
          src: `src-${index}`,
          dst: `dst-${index}`,
          status: "PROCESSED",
        }),
        warnings,
        glossary_applications: [],
      };
    });
    const { reader } = create_reader_oracle(entries, []);
    const adapter = create_adapter(db, entries, []);
    const prepare = vi.spyOn(db, "prepare");
    const warning_types: ProofreadingWarningCode[] = ["GLOSSARY", "PUNCTUATION_MISMATCH"];
    const reader_query = {
      warning_types,
      keywords: [],
      scope: "all" as const,
      statuses: ["PROCESSED"],
    };
    const expected_all = reader.read_warning_page({
      ...reader_query,
      offset: 0,
      limit: entries.length,
    });
    expect(expected_all.total_item_count).toBe(entries.length);

    const collect_ids = (
      read_page: (offset: number, limit: number) => readonly { row_id: string }[],
    ): string[] => {
      const ids: string[] = [];
      for (let offset = 0; offset < expected_all.total_item_count; offset += 100) {
        ids.push(...read_page(offset, 100).map((row) => row.row_id));
      }
      return ids;
    };
    const expected_ids = expected_all.items.map((item) => item.row_id);
    expect(
      collect_ids((offset, limit) =>
        adapter
          .read_warning_page({ warning_types, offset, limit })
          .rows.map((row) => ({ row_id: String(row.item_id) })),
      ),
    ).toEqual(expected_ids);

    const expected_file_ids = reader.read_warning_page({
      ...reader_query,
      file_paths: ["a.txt"],
      offset: 0,
      limit: entries.length,
    });
    expect(
      adapter
        .read_warning_page({
          warning_types,
          file_paths: ["a.txt"],
          offset: 0,
          limit: entries.length,
        })
        .rows.map((row) => String(row.item_id)),
    ).toEqual(expected_file_ids.items.map((item) => item.row_id));

    const member_sqls = prepare.mock.calls
      .map(([sql]) => sql.replace(/\s+/g, " ").trim())
      .filter(
        (sql) =>
          sql.startsWith("SELECT rp.row_key AS row_key") && sql.includes("ORDER BY rp.file_order"),
      );
    // 全量 12 连续页只执行 1 次 outcome 索引成员拉取，文件筛选再执行 1 次，共 2 次。
    expect(member_sqls).toHaveLength(2);
    for (const sql of member_sqls) {
      expect(sql).toContain("INDEXED BY query_row_outcome_code");
      expect(sql).not.toContain("GROUP BY");
    }
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${member_sqls[0]!.replaceAll("?", "NULL")}`)
      .all()
      .map((row) => String(row.detail))
      .join("\n");
    expect(plan).toContain("COVERING INDEX query_row_outcome_code");
  });

  it("面板按实际分面依赖复用，返回值隔离且事务回滚不污染计数", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const adapter = create_adapter(db, entries, create_pages());
    const prepare = vi.spyOn(db, "prepare");
    const outcome_queries = () =>
      prepare.mock.calls.filter(([sql]) => sql.includes("GROUP BY outcome_key")).length;
    const term_queries = () =>
      prepare.mock.calls.filter(([sql]) => sql.includes("GROUP BY g.entry_key")).length;
    const baseline = adapter.read_filter_panel({});
    const expected = structuredClone(baseline);
    baseline.outcome_count_by_code["GLOSSARY"] = -1;
    baseline.glossary_term_entries[0]!.src = "mutated";
    baseline.available_outcomes.length = 0;
    expect(
      adapter.read_filter_panel({ glossary_entry_ids: [], include_without_glossary_miss: false }),
    ).toEqual(expected);
    expect(outcome_queries()).toBe(0);
    expect(term_queries()).toBe(1);
    const overlap = adapter.read_filter_panel({
      outcomes: ["GLOSSARY", "TEXT_PRESERVE", "GLOSSARY"],
    });
    expect(overlap.glossary_term_entries).toEqual(expected.glossary_term_entries);
    expect(adapter.read_filter_panel({ outcomes: ["TEXT_PRESERVE", "GLOSSARY"] })).toEqual(overlap);
    expect(outcome_queries()).toBe(0);
    expect(term_queries()).toBe(2);
    const changed = {
      ...to_evaluated_record(entries[0]!),
      status: "NONE",
      warnings: [],
      glossary_applications: [],
    };
    expect(() => adapter.apply_item_deltas([changed, { ...changed, item_id: 999 }])).toThrow();
    expect(adapter.read_filter_panel({})).toEqual(expected);
    expect(outcome_queries()).toBe(0);
    adapter.apply_item_delta(changed);
    const fresh = adapter.read_filter_panel({});
    expect(fresh.outcome_count_by_code["GLOSSARY"]).toBe(1);
    expect(fresh.glossary_term_entries[0]!.count).toBe(1);
    expect(fresh.without_glossary_miss_count).toBe(expected.without_glossary_miss_count + 1);
    expect(outcome_queries()).toBe(1);
  });

  it("页面增删改、文件同步和新代不会复用旧面板", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages);
    const before = adapter.read_filter_panel({});
    const first = pages[0]!.document.pages[0]!;
    adapter.apply_page_delta({
      file_path: "b.pdf",
      page: { ...first, translation: { kind: "translate", markdown: "translated" } },
    });
    const changed = adapter.read_filter_panel({});
    expect(changed).not.toEqual(before);
    adapter.delete_pages([{ file_path: "b.pdf", page: first.page }]);
    expect(adapter.read_filter_panel({})).not.toEqual(changed);
    adapter.replace_pages([{ file_path: "b.pdf", page: first }]);
    const expected = create_reader_oracle(entries, [
      { ...pages[0]!, document: { ...pages[0]!.document, pages: [first] } },
    ]);
    expect(adapter.read_filter_panel({})).toEqual(
      expected.reader.build_filter_panel({ filters: expected.sync.defaultFilters }),
    );
    const prepare = vi.spyOn(db, "prepare");
    adapter.sync_files([...FILES].reverse());
    adapter.read_filter_panel({});
    expect(prepare.mock.calls.some(([sql]) => sql.includes("GROUP BY outcome_key"))).toBe(true);
    const next = new ProofreadingQueryAdapter({ db, generation_id: "generation-2", files: FILES });
    next.append_items([]);
    next.commit();
    expect(next.read_filter_panel({}).outcome_count_by_code).toEqual({});
  });

  it("面板大文件选择的 JSON 参数不碰撞且集合重排可复用", () => {
    using db = new DatabaseSync(":memory:");
    const entries = Array.from({ length: 1100 }, (_, index) => ({
      item: create_item({
        item_id: index + 1,
        file_path: `file-${index}.txt`,
        row_number: 1,
        src: "src",
        dst: "dst",
        status: "PROCESSED",
      }),
      warnings: index < 550 ? [GLOSSARY_WARNING] : [],
      glossary_applications: index < 550 ? [GLOSSARY_HP_MISS] : [],
    }));
    const files = entries.map(({ item }) => ({ file_path: item.file_path, kind: "item" as const }));
    const adapter = create_adapter(db, entries, [], files);
    const selected = (start: number, end: number): Partial<ProofreadingFilterOptions> => ({
      files: {
        mode: "selected",
        values: files
          .slice(start, end)
          .map(({ file_path }) => ({ file_path, internal_file_path: null })),
      },
    });
    const left = adapter.read_filter_panel(selected(0, 550));
    const right = adapter.read_filter_panel(selected(550, 1100));
    expect(left.outcome_count_by_code["GLOSSARY"]).toBe(550);
    expect(right.outcome_count_by_code["NO_WARNING"]).toBe(550);
    expect(right.glossary_term_entries).toEqual([]);
    const selection = selected(0, 550);
    if (selection.files?.mode !== "selected") throw new Error("expected selected files");
    selection.files = { mode: "selected", values: [...selection.files.values].reverse() };
    const prepare = vi.spyOn(db, "prepare");
    expect(adapter.read_filter_panel(selection)).toEqual(left);
    expect(prepare.mock.calls.some(([sql]) => sql.includes("GROUP BY o.outcome_key"))).toBe(false);
  });

  it("面板缓存淘汰旧分面，超大术语结果不驻留但完整返回", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    entries[0]!.glossary_applications = [
      { ...GLOSSARY_HP_MISS, entry_id: "large", src: "中".repeat(1_100_000) },
    ];
    const adapter = create_adapter(db, entries, []);
    const prepare = vi.spyOn(db, "prepare");
    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(
        adapter
          .read_filter_panel({})
          .glossary_term_entries.find((term) => term.entry_id === "large")!.src,
      ).toHaveLength(1_100_000);
    }
    expect(prepare.mock.calls.filter(([sql]) => sql.includes("GROUP BY g.entry_key"))).toHaveLength(
      2,
    );
    // 淘汰使用普通大小结果；超大分面本来就不驻留，不能拿它构造 LRU 压力。
    adapter.apply_item_delta(to_evaluated_record(create_fixture()[0]!));
    const baseline = adapter.read_filter_panel({ outcomes: ["NONE"] });
    const outcomes = ["NONE", "CUSTOM", "GLOSSARY", "NO_WARNING", "TEXT_PRESERVE"];
    for (let mask = 0; mask < 32; mask += 1) {
      adapter.read_filter_panel({
        outcomes: outcomes.filter((_, index) => (mask & (1 << index)) !== 0),
      });
    }
    prepare.mockClear();
    expect(adapter.read_filter_panel({ outcomes: ["NONE"] })).toEqual(baseline);
    expect(prepare.mock.calls.some(([sql]) => sql.includes("GROUP BY g.entry_key"))).toBe(true);
  });

  it("未完成候选拒绝读取，提交后拒绝追加，计数不符时回滚", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    create_proofreading_query_schema_v2(db);
    const adapter = new ProofreadingQueryAdapter({
      db,
      generation_id: "generation-1",
      files: FILES,
    });
    expect(() => adapter.read_row_ids({ filters: {}, sort_state: null })).toThrow();
    expect(() => adapter.read_warning_summary()).toThrow();

    adapter.append_items(entries.map(to_evaluated_record));
    expect(() =>
      adapter.commit({
        expected_rows: entries.length + 1,
        expected_items: entries.length,
      }),
    ).toThrow();
    expect(() => adapter.read_row_ids({ filters: {}, sort_state: null })).toThrow();

    adapter.commit({
      expected_rows: entries.length,
      expected_items: entries.length,
      expected_pages: 0,
    });
    expect(() => adapter.append_items(entries.map(to_evaluated_record))).toThrow();
    expect(adapter.read_items_by_row_ids(["10"])).toEqual([to_evaluated_record(entries[0]!)]);
  });

  it("代表性列表和警告摘要查询使用预期索引", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages);

    const natural_plan = adapter.explain_list_query({ filters: {}, sort_state: null }).join("\n");
    // 默认筛选由覆盖索引直接完成 outcome_mask 位掩码判断，无需逐行回表或 outcome 子查询。
    expect(natural_plan).toContain("COVERING INDEX query_row_natural");
    expect(natural_plan).not.toContain("TEMP B-TREE");

    // 仅选 1 个术语（而本代存在 2 个不同缺失术语）时保留部分覆盖索引子查询。
    using two_term_db = new DatabaseSync(":memory:");
    const two_term_entries: FixtureItem[] = [
      ...entries,
      {
        item: create_item({
          item_id: 21,
          file_path: "z.txt",
          row_number: 21,
          src: "MP",
          dst: "蓝量",
          status: "PROCESSED",
        }),
        warnings: [GLOSSARY_WARNING],
        glossary_applications: [
          {
            entry_id: "mp",
            src: "MP",
            dst: "法力",
            case_sensitive: false,
            fields: [{ source_field: "src", target_field: "dst", applied: false }],
          },
        ],
      },
    ];
    const two_term_adapter = create_adapter(two_term_db, two_term_entries, pages);
    const partial_glossary_plan = two_term_adapter
      .explain_list_query({
        filters: { glossary_entry_ids: ["hp"], include_without_glossary_miss: true },
        sort_state: null,
      })
      .join("\n");
    expect(partial_glossary_plan).toContain("COVERING INDEX query_row_natural");
    expect(partial_glossary_plan).toMatch(/COVERING INDEX query_glossary_(entry_miss|row)/);

    const no_glossary_plan = adapter
      .explain_list_query({
        filters: { glossary_entry_ids: [], include_without_glossary_miss: false },
        sort_state: null,
      })
      .join("\n");
    // 去掉术语条件后仍是索引顺序扫描，不能退化为临时 B-tree 排序。
    expect(no_glossary_plan).not.toContain("TEMP B-TREE");
    expect(no_glossary_plan).not.toContain("query_glossary");

    const file_asc_plan = adapter
      .explain_list_query({
        filters: {},
        sort_state: { column_id: "file", direction: "ascending" },
      })
      .join("\n");
    // 文件排序按文件分组扫覆盖索引，升序与降序都不引入 TEMP B-TREE。
    expect(file_asc_plan).toMatch(/COVERING INDEX query_row_(file|natural)/);
    expect(file_asc_plan).not.toContain("TEMP B-TREE");

    const file_desc_plan = adapter
      .explain_list_query({
        filters: {},
        sort_state: { column_id: "file", direction: "descending" },
      })
      .join("\n");
    expect(file_desc_plan).toMatch(/COVERING INDEX query_row_(file|natural)/);
    expect(file_desc_plan).not.toContain("TEMP B-TREE");

    const status_plan = adapter
      .explain_list_query({
        filters: {},
        sort_state: { column_id: "status", direction: "ascending" },
      })
      .join("\n");
    expect(status_plan).toContain("USING INDEX query_row_status_sort");

    const warning_plan = adapter.explain_warning_summary().join("\n");
    expect(warning_plan).toContain("USING COVERING INDEX query_warning_code_key");

    // 带文件筛选时按文件分组走覆盖索引，不引入临时排序。
    const file_filter_plan = adapter
      .explain_list_query({
        filters: {
          files: {
            mode: "selected",
            values: [{ file_path: "a.txt", internal_file_path: "chapter-1.txt" }],
          },
        },
        sort_state: null,
      })
      .join("\n");
    expect(file_filter_plan).not.toContain("TEMP B-TREE");
    expect(file_filter_plan).toMatch(/COVERING INDEX query_row_(natural|file)/);
  });

  it("文件对按路径与内部路径分键，排序键在写入前定序", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    create_adapter(db, entries, pages);

    // 文件对按 (file_path, internal_file_path) 分键；同路径的多个内部路径互不覆盖。
    const file_rows = db
      .prepare(
        `SELECT file_path, internal_file_path, file_order, path_rank FROM query_file
         WHERE generation_key = 1 ORDER BY file_key`,
      )
      .all() as {
      file_path: string;
      internal_file_path: string | null;
      file_order: number | bigint;
      path_rank: number | bigint;
    }[];
    expect(file_rows.map((row) => [row.file_path, row.internal_file_path])).toEqual([
      ["a.txt", "chapter-1.txt"],
      ["a.txt", "chapter-2.txt"],
      ["z.txt", null],
      ["b.pdf", null],
    ]);
    // "a.txt" 在 FILES 中只声明一次（索引 1），两个内部路径共享同一 file_order。
    expect(
      new Set(file_rows.filter((row) => row.file_path === "a.txt").map((row) => row.file_order)),
    ).toEqual(new Set([1]));
    // path_rank 覆盖构造时声明的全部路径：a.txt < b.pdf < empty.txt < z.txt。
    expect(file_rows.find((row) => row.file_path === "b.pdf")?.path_rank).toBe(1);
    expect(file_rows.find((row) => row.file_path === "z.txt")?.path_rank).toBe(3);

    // 未声明的文件路径属于调用方契约错误，不能静默写入。
    const undeclared = new ProofreadingQueryAdapter({
      db,
      generation_id: "generation-undeclared",
      files: [{ file_path: "a.txt", kind: "item" }],
    });
    expect(() =>
      undeclared.append_items([
        to_evaluated_record({
          ...entries[4]!,
          item: { ...entries[4]!.item, file_path: "missing.txt" },
        }),
      ]),
    ).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_file_not_declared",
        }),
      }),
    );
  });

  it("代表性的 row_key 映射覆盖条目数值身份与页面可重建身份", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages);

    // 条目行复用 item_id 作为 row_key，页面行使用负整数键且不与条目冲突。
    const row_rows = db
      .prepare(
        `SELECT r.row_key AS row_key, r.kind_rank AS kind_rank, f.file_path AS file_path,
           r.position AS position
         FROM query_row r JOIN query_file f
           ON f.generation_key = r.generation_key AND f.file_key = r.file_key
         WHERE r.generation_key = 1 ORDER BY r.row_key`,
      )
      .all() as {
      row_key: number | bigint;
      kind_rank: number | bigint;
      file_path: string;
      position: number | bigint;
    }[];
    expect(
      row_rows.filter((row) => Number(row.kind_rank) === 1).map((row) => Number(row.row_key)),
    ).toEqual([-5, -4, -3, -2, -1]);
    expect(
      row_rows.filter((row) => Number(row.kind_rank) === 0).map((row) => Number(row.row_key)),
    ).toEqual([10, 11, 12, 13, 15]);

    // 页面公开身份按 (file_path, position) 重建，条目身份是数值 item_id 文本。
    expect(adapter.read_row_ids({ filters: {}, sort_state: null })).toEqual(DEFAULT_IDS);
    expect(adapter.read_items_by_row_ids(["010", "10", "0", "-1"])).toEqual([
      to_evaluated_record(entries[0]!),
    ]);
  });

  it("扩展状态身份键稳定，状态排序按码表秩与 reader 一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_status_fixture(["Z_CUSTOM", "M_CUSTOM", "A_CUSTOM"]);
    const { reader, sync } = create_reader_oracle(entries, []);
    const adapter = create_adapter(db, entries, []);
    const base = PROOFREADING_STATUS_ORDER.length;

    // 身份键按首次出现分配，提交只改排序秩；互换场景不再搬动正文行。
    const status_rows = (
      db
        .prepare(
          `SELECT status_key, sort_rank, status FROM query_status
           WHERE generation_key = 1 AND status_key >= ? ORDER BY status_key`,
        )
        .all(base) as {
        status_key: number | bigint;
        sort_rank: number | bigint;
        status: string;
      }[]
    ).map((row) => [Number(row.status_key), Number(row.sort_rank), row.status]);
    expect(status_rows).toEqual([
      [base, base + 2, "Z_CUSTOM"],
      [base + 1, base + 1, "M_CUSTOM"],
      [base + 2, base, "A_CUSTOM"],
    ]);

    expect(adapter.read_items_by_row_ids(["40", "41", "42"]).map((row) => row.status)).toEqual([
      "Z_CUSTOM",
      "M_CUSTOM",
      "A_CUSTOM",
    ]);

    const filters = { outcomes: ["Z_CUSTOM", "M_CUSTOM", "A_CUSTOM"] };
    const ascending: ProofreadingSortState = { column_id: "status", direction: "ascending" };
    const descending: ProofreadingSortState = { column_id: "status", direction: "descending" };
    expect(adapter.read_row_ids({ filters, sort_state: ascending })).toEqual(["42", "41", "40"]);
    expect(read_reader_ids(reader, with_filters(sync.defaultFilters, filters), ascending)).toEqual([
      "42",
      "41",
      "40",
    ]);
    expect(adapter.read_row_ids({ filters, sort_state: descending })).toEqual(["40", "41", "42"]);
    expect(read_reader_ids(reader, with_filters(sync.defaultFilters, filters), descending)).toEqual(
      ["40", "41", "42"],
    );
  });

  it("写入失败回滚内存键分配，重试后文件、状态与结果保持完整", () => {
    using db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(db);
    const adapter = new ProofreadingQueryAdapter({
      db,
      generation_id: "generation-retry",
      files: FILES,
    });
    const retry_item = to_evaluated_record({
      item: create_item({
        item_id: 30,
        file_path: "z.txt",
        row_number: 1,
        src: "retry",
        dst: "retry",
        status: "RETRY_CUSTOM",
      }),
      warnings: [GLOSSARY_WARNING, TEXT_PRESERVE_WARNING],
      glossary_applications: [GLOSSARY_HP_MISS],
    });

    // 同一批重复 row_key 会让整批回滚，包括先写入的文件/状态/结果/证据键。
    expect(() => adapter.append_items([retry_item, retry_item])).toThrow();
    for (const table of [
      "query_file",
      "query_status",
      "query_outcome",
      "query_warning_code",
      "query_glossary_entry",
      "query_row",
      "query_row_outcome",
      "query_warning",
      "query_glossary",
    ]) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, table).toBe(0);
    }

    adapter.append_items([retry_item]);
    adapter.commit({ expected_rows: 1, expected_items: 1, expected_pages: 0 });
    expect(adapter.read_items_by_row_ids(["30"])).toEqual([retry_item]);
    expect(
      db.prepare("SELECT status FROM query_status WHERE generation_key = 1").get()?.status,
    ).toBe("RETRY_CUSTOM");
  });

  it("比较器相等的文件路径共享排序秩，文件列升降序与 reader 一致", () => {
    using db = new DatabaseSync(":memory:");
    const files: ProofreadingQueryAdapterFile[] = [
      { file_path: "é.txt", kind: "item" },
      { file_path: "e\u0301.txt", kind: "item" },
    ];
    expect(compare_proofreading_text(files[0]!.file_path, files[1]!.file_path)).toBe(0);
    const entries = [
      {
        item: create_item({
          item_id: 1,
          file_path: files[0]!.file_path,
          row_number: 1,
          src: "first",
          dst: "first",
          status: "PROCESSED",
        }),
        warnings: [],
        glossary_applications: [],
      },
      {
        item: create_item({
          item_id: 2,
          file_path: files[1]!.file_path,
          row_number: 1,
          src: "second",
          dst: "second",
          status: "PROCESSED",
        }),
        warnings: [],
        glossary_applications: [],
      },
    ];
    const { reader, sync } = create_reader_oracle(entries, [], files);
    const adapter = create_adapter(db, entries, [], files);

    const ranks = (
      db
        .prepare("SELECT path_rank FROM query_file WHERE generation_key = 1 ORDER BY file_key")
        .all() as {
        path_rank: number | bigint;
      }[]
    ).map((row) => Number(row.path_rank));
    expect(ranks).toEqual([0, 0]);

    const ascending: ProofreadingSortState = { column_id: "file", direction: "ascending" };
    const descending: ProofreadingSortState = { column_id: "file", direction: "descending" };
    expect(adapter.read_row_ids({ filters: {}, sort_state: ascending })).toEqual(["1", "2"]);
    expect(adapter.read_row_ids({ filters: {}, sort_state: descending })).toEqual(["1", "2"]);
    expect(read_reader_ids(reader, sync.defaultFilters, ascending)).toEqual(["1", "2"]);
    expect(read_reader_ids(reader, sync.defaultFilters, descending)).toEqual(["1", "2"]);
  });

  it("全部为扩展状态时提交只更新状态码表，不重写正文行", () => {
    using db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(db);
    const adapter = new ProofreadingQueryAdapter({
      db,
      generation_id: "generation-unknown",
      files: FILES,
    });
    const entries = create_status_fixture(["Z_CUSTOM", "M_CUSTOM", "A_CUSTOM", "B_CUSTOM"]);
    adapter.append_items(entries.map(to_evaluated_record));

    db.exec(`CREATE TABLE query_row_update_probe (count INTEGER NOT NULL);
      CREATE TABLE query_status_update_probe (count INTEGER NOT NULL);
      CREATE TRIGGER probe_query_row_update AFTER UPDATE ON query_row
      BEGIN INSERT INTO query_row_update_probe VALUES (1); END;
      CREATE TRIGGER probe_query_status_update AFTER UPDATE ON query_status
      BEGIN INSERT INTO query_status_update_probe VALUES (1); END;`);
    adapter.commit({
      expected_rows: entries.length,
      expected_items: entries.length,
      expected_pages: 0,
    });

    expect(db.prepare("SELECT COUNT(*) AS count FROM query_row_update_probe").get()?.count).toBe(0);
    const status_updates = Number(
      db.prepare("SELECT COUNT(*) AS count FROM query_status_update_probe").get()?.count,
    );
    expect(status_updates).toBeGreaterThan(0);
    expect(status_updates).toBeLessThanOrEqual(entries.length);
  });

  it("候选批次按预取、纯 SQL 批写与正文扫描分层设定上限", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages, FILES, create_text_ports(entries, pages));
    const filters: Partial<ProofreadingFilterOptions> = { outcomes: ALL_OUTCOMES };
    const selective_filters: Partial<ProofreadingFilterOptions> = { outcomes: ["GLOSSARY"] };
    const search = create_search(["A"]);
    const expect_batch = (
      query: Parameters<ProofreadingQueryAdapter["begin_list_view"]>[0],
      batch_size: number,
    ): void => {
      const candidate = adapter.begin_list_view(query);
      expect(candidate.batch_size).toBe(batch_size);
      candidate.cancel();
    };

    // 纯 SQL 路径（自然序、文件、状态）使用 16,384；选择性预取使用 32,768；正文搜索/排序保持 1,024。
    expect_batch({ filters, sort_state: null }, 16_384);
    expect_batch({ filters, sort_state: { column_id: "file", direction: "ascending" } }, 16_384);
    expect_batch({ filters, sort_state: { column_id: "status", direction: "ascending" } }, 16_384);
    expect_batch({ filters: selective_filters, sort_state: null }, 32_768);
    expect_batch(
      { filters: selective_filters, sort_state: { column_id: "file", direction: "descending" } },
      32_768,
    );
    expect_batch({ filters, sort_state: null, search }, 1_024);
    expect_batch({ filters: selective_filters, sort_state: null, search }, 1_024);
    expect_batch({ filters, sort_state: { column_id: "src", direction: "ascending" } }, 1_024);
    expect_batch(
      { filters: selective_filters, sort_state: { column_id: "dst", direction: "descending" } },
      1_024,
    );
  });

  it("同步列表入口的默认批次被候选上限钳制，搜索仍按 1,024 行写入", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_wide_items({ count: 2_500, file_path: "z.txt" });
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages, FILES, create_text_ports(entries, pages));
    const prepare = vi.spyOn(db, "prepare");
    const normalize_sql = (sql: string) => sql.replace(/\s+/g, " ").trim();
    const filters: Partial<ProofreadingFilterOptions> = { outcomes: ALL_OUTCOMES };
    const insert_count = () =>
      prepare.mock.calls
        .map(([sql]) => normalize_sql(sql))
        .filter((sql) => sql.startsWith("INSERT INTO query_view_member")).length;

    // 不传批次的同步入口原默认 20,000，已超过搜索路径自身的 1,024 上限。
    const keyword = "-1";
    const expected_matches = entries.filter((entry) =>
      `${entry.item.src}\n${entry.item.dst}`.includes(keyword),
    ).length;
    const search_view = adapter.create_list_view({
      filters,
      sort_state: null,
      search: create_search([keyword]),
      window_count: 100,
    });
    expect(expected_matches).toBeGreaterThan(1_024);
    expect(search_view.row_count).toBe(expected_matches);
    expect(insert_count()).toBe(Math.ceil(expected_matches / 1_024));

    // 显式更大的批次同样被候选上限钳制，调用方不能绕开小批路径。
    prepare.mockClear();
    const explicit = adapter.create_list_view(
      { filters, sort_state: null, search: create_search([keyword]), window_count: 100 },
      20_000,
    );
    expect(explicit.row_count).toBe(expected_matches);
    expect(insert_count()).toBe(Math.ceil(expected_matches / 1_024));
  });

  it("活动视图窗口、行范围、行索引和锚点与 reader 一致且按 ordinal 读取", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const filters = { outcomes: ALL_OUTCOMES };

    const candidate = adapter.begin_list_view({
      filters,
      sort_state: null,
      window_start: 2,
      window_count: 3,
    });
    expect(candidate.append_batch(3)).toBe(3);
    expect(adapter.read_list_window({ view_id: candidate.view_id, start: 0, count: 10 })).toEqual({
      view_id: "",
      row_count: 0,
      window_start: 0,
      row_ids: [],
    });
    expect(adapter.read_row_ids_range({ view_id: candidate.view_id, start: 0, count: 10 })).toEqual(
      [],
    );
    expect(
      adapter.resolve_row_index({ view_id: candidate.view_id, row_id: NATURAL_IDS[0]! }),
    ).toBeUndefined();
    while (candidate.append_batch(3) > 0) {
      // 消费者按批次推进，候选只有在 publish 后才可见。
    }
    expect(candidate.is_complete()).toBe(true);

    const view = candidate.publish();
    expect(view).toEqual({
      view_id: candidate.view_id,
      row_count: NATURAL_IDS.length,
      window_start: 2,
      row_ids: NATURAL_IDS.slice(2, 5),
    });
    const reader_view = read_reader_view(reader, with_filters(sync.defaultFilters, filters), {
      window_start: 2,
      window_count: 3,
    });
    expect(view.row_ids).toEqual(reader_view.row_ids);
    expect(view.row_count).toBe(reader_view.row_count);
    expect(view.window_start).toBe(reader_view.window_start);

    expect(adapter.read_row_ids_range({ view_id: view.view_id, start: 4, count: 5 })).toEqual(
      NATURAL_IDS.slice(4, 9),
    );
    expect(reader.read_row_ids_range({ view_id: reader_view.view_id, start: 4, count: 5 })).toEqual(
      NATURAL_IDS.slice(4, 9),
    );
    expect(adapter.read_row_ids_range({ view_id: view.view_id, start: -3, count: 2 })).toEqual(
      NATURAL_IDS.slice(0, 2),
    );
    expect(adapter.read_row_ids_range({ view_id: view.view_id, start: 20, count: 2 })).toEqual([]);
    expect(
      reader.read_row_ids_range({ view_id: reader_view.view_id, start: 20, count: 2 }),
    ).toEqual([]);

    NATURAL_IDS.forEach((row_id, index) => {
      expect(adapter.resolve_row_index({ view_id: view.view_id, row_id })).toBe(index);
      expect(reader.resolve_row_index({ view_id: reader_view.view_id, row_id })).toBe(index);
    });
    expect(adapter.resolve_row_index({ view_id: view.view_id, row_id: "999" })).toBeUndefined();
    expect(
      adapter.resolve_row_index({ view_id: view.view_id, row_id: PAGE_ROW_ID(99) }),
    ).toBeUndefined();

    const anchor = { row_id: "15", offset: 2 };
    const anchored = adapter.create_list_view(
      { filters, sort_state: null, window_anchor: anchor, window_count: 3 },
      4,
    );
    const reader_anchored = read_reader_view(reader, with_filters(sync.defaultFilters, filters), {
      window_anchor: anchor,
      window_count: 3,
    });
    expect(anchored.window_start).toBe(6);
    expect(anchored.row_ids).toEqual(["11", "12", "15"]);
    expect(anchored.row_ids).toEqual(reader_anchored.row_ids);
    expect(anchored.window_start).toBe(reader_anchored.window_start);

    const missing_anchor = adapter.create_list_view(
      {
        filters,
        sort_state: null,
        window_start: 4,
        window_anchor: { row_id: "999", offset: 2 },
        window_count: 3,
      },
      4,
    );
    expect(missing_anchor.window_start).toBe(4);
    expect(missing_anchor.row_ids).toEqual(NATURAL_IDS.slice(4, 7));

    // 锚点视图已被后续视图退役；成员只按 view_id 自身校验，避免误读当前活动指针。
    const anchored_row = db
      .prepare("SELECT view_key, status FROM query_view WHERE view_id = ?")
      .get(anchored.view_id) as { view_key: number | bigint; status: string } | undefined;
    expect(anchored_row?.status).toBe("retired");
    expect(
      db
        .prepare(
          `SELECT MIN(ordinal) AS min_ordinal, MAX(ordinal) AS max_ordinal, COUNT(*) AS count
           FROM query_view_member WHERE view_key = ?`,
        )
        .get(anchored_row?.view_key ?? 0),
    ).toEqual({ min_ordinal: 0, max_ordinal: NATURAL_IDS.length - 1, count: NATURAL_IDS.length });

    const plan = adapter.explain_view_window().join("\n");
    expect(plan).toContain("query_view_member");
    expect(plan).not.toContain("SCAN query_view_member");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("候选分批写入不可见，发布只切换元数据，取消和迟到结果不破坏活动视图", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages);
    const filters = { outcomes: ALL_OUTCOMES };
    const count_members = (view_id: string): number =>
      Number(
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM query_view_member vm
             JOIN query_view v ON v.view_key = vm.view_key WHERE v.view_id = ?`,
          )
          .get(view_id)?.count ?? 0,
      );
    const total_changes = (): number =>
      Number(db.prepare("SELECT total_changes() AS n").get()?.n ?? 0);

    const base = adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 4);
    const base_ids = base.row_ids;
    const candidate = adapter.begin_list_view({
      filters,
      sort_state: null,
      window_count: 100,
    });
    expect(() => adapter.begin_list_view({ filters, sort_state: null, window_count: 100 })).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_exists",
        }),
      }),
    );
    expect(candidate.append_batch(2)).toBe(2);
    expect(count_members(candidate.view_id)).toBe(2);
    expect(adapter.read_list_window({ view_id: candidate.view_id, start: 0, count: 5 })).toEqual({
      view_id: "",
      row_count: 0,
      window_start: 0,
      row_ids: [],
    });
    expect(adapter.read_row_ids_range({ view_id: candidate.view_id, start: 0, count: 5 })).toEqual(
      [],
    );
    expect(
      adapter.resolve_row_index({ view_id: candidate.view_id, row_id: NATURAL_IDS[0]! }),
    ).toBeUndefined();
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);

    db.exec(`CREATE TABLE view_member_insert_probe (count INTEGER NOT NULL);
      CREATE TABLE view_member_update_probe (count INTEGER NOT NULL);
      CREATE TABLE view_member_delete_probe (count INTEGER NOT NULL);
      CREATE TRIGGER probe_view_member_insert AFTER INSERT ON query_view_member
      BEGIN INSERT INTO view_member_insert_probe VALUES (1); END;
      CREATE TRIGGER probe_view_member_update AFTER UPDATE ON query_view_member
      BEGIN INSERT INTO view_member_update_probe VALUES (1); END;
      CREATE TRIGGER probe_view_member_delete AFTER DELETE ON query_view_member
      BEGIN INSERT INTO view_member_delete_probe VALUES (1); END;`);
    while (candidate.append_batch(3) > 0) {
      // 完成候选。
    }
    expect(candidate.is_complete()).toBe(true);
    const changes_before_publish = total_changes();
    const published = candidate.publish();
    const changes_during_publish = total_changes() - changes_before_publish;
    expect(published.row_ids).toEqual(base_ids);
    expect(changes_during_publish).toBe(3);
    expect(
      Number(
        db.prepare("SELECT COUNT(*) AS count FROM view_member_insert_probe").get()?.count ?? 0,
      ),
    ).toBeGreaterThan(0);
    expect(
      Number(
        db.prepare("SELECT COUNT(*) AS count FROM view_member_update_probe").get()?.count ?? 0,
      ),
    ).toBe(0);
    expect(
      Number(
        db.prepare("SELECT COUNT(*) AS count FROM view_member_delete_probe").get()?.count ?? 0,
      ),
    ).toBe(0);
    expect(adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 })).toEqual({
      view_id: "",
      row_count: 0,
      window_start: 0,
      row_ids: [],
    });
    expect(
      adapter.resolve_row_index({ view_id: base.view_id, row_id: NATURAL_IDS[0]! }),
    ).toBeUndefined();
    expect(
      adapter.read_list_window({ view_id: published.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);

    const late = adapter.begin_list_view({ filters, sort_state: null, window_count: 100 });
    late.append_batch(2);
    expect(late.cancel()).toBe(true);
    expect(() => late.append_batch(1)).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_not_current",
        }),
      }),
    );
    const replacement = adapter.begin_list_view({
      filters,
      sort_state: null,
      window_count: 100,
    });
    while (replacement.append_batch(3) > 0) {
      // 完成替换候选。
    }
    const replacement_view = replacement.publish();
    expect(() => late.publish()).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_not_current",
        }),
      }),
    );
    expect(
      adapter.read_list_window({ view_id: replacement_view.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);
    expect(
      adapter.read_list_window({ view_id: published.view_id, start: 0, count: 100 }).view_id,
    ).toBe("");

    const collect_all = (view_id: string): number => {
      let removed = 0;
      for (;;) {
        const result = adapter.collect_view(view_id, 2);
        removed += result.deleted_members;
        if (result.view_removed) return removed;
        if (result.deleted_members === 0) {
          throw new Error(`view was not collected: ${view_id}`);
        }
      }
    };
    // 活动视图和未知视图都不能被回收；旧视图结算后才可分批删除成员。
    expect(() => adapter.collect_view(replacement_view.view_id, 2)).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_not_collectable",
        }),
      }),
    );
    expect(adapter.collect_view("missing-view", 2)).toEqual({
      deleted_members: 0,
      view_removed: false,
    });
    expect(collect_all(base.view_id)).toBe(base_ids.length);
    expect(collect_all(late.view_id)).toBe(2);
    expect(count_members(base.view_id)).toBe(0);
    expect(
      adapter.read_list_window({ view_id: replacement_view.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);
  });

  it("宽自然序视图按批 INSERT…SELECT 写入，跨批保持自然序且空结果不写成员", () => {
    using db = new DatabaseSync(":memory:");
    const pages = create_pages();
    // 4 个 a.txt 条目共用两个位置，验证同位置按 row_key 兜底。
    const tied_items: FixtureItem[] = [9003, 9004, 9001, 9002].map((item_id, index) => ({
      item: create_item({
        item_id,
        file_path: "a.txt",
        row_number: Math.floor(index / 2) + 1,
        src: `tied-${item_id}`,
        dst: `tied-${item_id}`,
        status: "PROCESSED",
      }),
      warnings: [],
      glossary_applications: [],
    }));
    // 页面 + 并列条目 + 批量条目合计超过 20,000，真实触发整代自然序回退。
    const entries = [
      ...tied_items,
      ...create_wide_items({ count: 19_992, file_path: "z.txt", start_item_id: 10_000 }),
    ];
    const expected_ids = [
      ...pages[0]!.document.pages.map((page) => PAGE_ROW_ID(page.page)),
      "9003",
      "9004",
      "9001",
      "9002",
      ...Array.from({ length: 19_992 }, (_, index) => String(10_000 + index)),
    ];
    const adapter = create_adapter(db, entries, pages);
    const prepare = vi.spyOn(db, "prepare");
    const normalize_sql = (sql: string) => sql.replace(/\s+/g, " ").trim();
    const filters: Partial<ProofreadingFilterOptions> = { outcomes: ALL_OUTCOMES };

    const candidate = adapter.begin_list_view({ filters, sort_state: null, window_count: 100 });
    expect(candidate.batch_size).toBe(16_384);
    expect(candidate.append_batch(7)).toBe(7);
    expect(candidate.append_batch(8)).toBe(8);
    expect(candidate.append_batch(9)).toBe(9);
    // 显式传入更大的批次也不能绕过候选自己的 16,384 行上限。
    expect(candidate.append_batch(20_000)).toBe(16_384);
    expect(candidate.append_batch(20_000)).toBe(expected_ids.length - 24 - 16_384);
    expect(candidate.is_complete()).toBe(true);
    expect(candidate.append_batch(1)).toBe(0);

    const insert_sql = prepare.mock.calls
      .map(([sql]) => normalize_sql(sql))
      .filter((sql) => sql.startsWith("INSERT INTO query_view_member"));
    expect(insert_sql).toHaveLength(5);
    for (const sql of insert_sql) {
      expect(sql).toContain(
        "ROW_NUMBER() OVER ( ORDER BY batch.file_order, batch.position, batch.kind_rank, batch.row_key ) - 1",
      );
      expect(sql).toContain(
        "ORDER BY rp.file_order ASC, rp.position ASC, rp.kind_rank ASC, rp.row_key ASC LIMIT ?",
      );
      expect(sql).not.toContain("VALUES (?, ?, ?)");
    }
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${insert_sql[0]!.replaceAll("?", "NULL")}`)
      .all()
      .map((row) => String(row.detail))
      .join("\n");
    expect(plan).toContain("query_row_natural");
    expect(plan).not.toContain("TEMP B-TREE");

    const view = candidate.publish();
    expect(view.row_count).toBe(expected_ids.length);
    expect(view.row_ids).toEqual(expected_ids.slice(0, 100));
    expect(
      adapter.read_row_ids_range({ view_id: view.view_id, start: 0, count: expected_ids.length }),
    ).toEqual(expected_ids);

    const empty = adapter.begin_list_view({
      filters: {
        outcomes: ALL_OUTCOMES,
        files: { mode: "selected", values: [{ file_path: "empty.txt", internal_file_path: null }] },
      },
      sort_state: null,
      window_count: 100,
    });
    expect(empty.is_complete()).toBe(true);
    expect(empty.append_batch(4)).toBe(0);
    expect(empty.publish().row_count).toBe(0);
  });

  it("自然序批写中断时整批回滚，移除故障后可继续并发布", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_wide_items({ count: 20_001, file_path: "z.txt" });
    const adapter = create_adapter(db, entries, []);
    const filters: Partial<ProofreadingFilterOptions> = { outcomes: ALL_OUTCOMES };
    const member_count = (view_id: string): number =>
      Number(
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM query_view_member vm
             JOIN query_view v ON v.view_key = vm.view_key WHERE v.view_id = ?`,
          )
          .get(view_id)?.count ?? 0,
      );
    const candidate_row_count = (view_id: string): number =>
      Number(
        db.prepare("SELECT row_count FROM query_view WHERE view_id = ?").get(view_id)?.row_count ??
          -1,
      );
    const candidate = adapter.begin_list_view({ filters, sort_state: null, window_count: 100 });

    db.exec(`CREATE TRIGGER fail_member_insert BEFORE INSERT ON query_view_member
      BEGIN SELECT RAISE(ABORT, 'injected member insert failure'); END;`);
    expect(() => candidate.append_batch(3)).toThrow(
      expect.objectContaining({
        code: "runtime.internal_invariant",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_append_view_batch_failed",
        }),
      }),
    );
    expect(member_count(candidate.view_id)).toBe(0);
    expect(candidate_row_count(candidate.view_id)).toBe(0);

    db.exec("DROP TRIGGER fail_member_insert");
    expect(candidate.append_batch(3)).toBe(3);
    expect(member_count(candidate.view_id)).toBe(3);
    expect(candidate_row_count(candidate.view_id)).toBe(3);

    // 成员已插入但候选计数更新失败时，插入与计数必须一起回滚。
    db.exec(`CREATE TRIGGER fail_candidate_count BEFORE UPDATE OF row_count ON query_view
      WHEN OLD.status = 'candidate'
      BEGIN SELECT RAISE(ABORT, 'injected candidate count failure'); END;`);
    expect(() => candidate.append_batch(3)).toThrow(
      expect.objectContaining({
        code: "runtime.internal_invariant",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_append_view_batch_failed",
        }),
      }),
    );
    expect(member_count(candidate.view_id)).toBe(3);
    expect(candidate_row_count(candidate.view_id)).toBe(3);

    db.exec("DROP TRIGGER fail_candidate_count");
    while (candidate.append_batch(1_000) > 0) {
      // 从已提交的游标继续，不重复已回滚的批次。
    }
    const view = candidate.publish();
    expect(view.row_count).toBe(20_001);
    expect(view.row_ids).toEqual(Array.from({ length: 100 }, (_, index) => String(index + 1)));
  });

  it("发布拒绝缺员、额外成员、序号缺口和构建后事实变化并保留活动视图", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages);
    const filters: Partial<ProofreadingFilterOptions> = { outcomes: ALL_OUTCOMES };
    const build = () => {
      const candidate = adapter.begin_list_view({
        filters,
        sort_state: null,
        window_count: 100,
      });
      while (candidate.append_batch(3) > 0) {
        // 构建完整候选。
      }
      const view_key = Number(
        db.prepare("SELECT view_key FROM query_view WHERE view_id = ?").get(candidate.view_id)
          ?.view_key ?? 0,
      );
      const count = Number(
        db
          .prepare("SELECT COUNT(*) AS count FROM query_view_member WHERE view_key = ?")
          .get(view_key)?.count ?? 0,
      );
      return { candidate, view_key, count };
    };
    const member_count = (view_key: number): number =>
      Number(
        db
          .prepare("SELECT COUNT(*) AS count FROM query_view_member WHERE view_key = ?")
          .get(view_key)?.count ?? 0,
      );

    const duplicate = build();
    const first_member = db
      .prepare("SELECT row_key FROM query_view_member WHERE view_key = ? AND ordinal = 0")
      .get(duplicate.view_key) as { row_key: number | bigint } | undefined;
    expect(first_member).toBeDefined();
    // 唯一索引阻止重复 row_key 被静默忽略；失败语句不改变候选成员。
    expect(() =>
      db
        .prepare("INSERT INTO query_view_member (view_key, ordinal, row_key) VALUES (?, ?, ?)")
        .run(duplicate.view_key, duplicate.count, first_member!.row_key),
    ).toThrow();
    expect(member_count(duplicate.view_key)).toBe(duplicate.count);
    const active = duplicate.candidate.publish();
    expect(active.row_ids).toEqual(NATURAL_IDS);

    const missing = build();
    db.prepare("DELETE FROM query_view_member WHERE view_key = ? AND ordinal = 0").run(
      missing.view_key,
    );
    expect(() => missing.candidate.publish()).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_member_invalid",
        }),
      }),
    );
    expect(
      adapter.read_list_window({ view_id: active.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(NATURAL_IDS);

    const extra = build();
    db.prepare("INSERT INTO query_view_member (view_key, ordinal, row_key) VALUES (?, ?, ?)").run(
      extra.view_key,
      extra.count,
      999_999,
    );
    expect(() => extra.candidate.publish()).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_member_invalid",
        }),
      }),
    );

    // 删除首行并在尾部补一行：总数不变，但 ordinal 不再从 0 连续到 count - 1。
    const gap = build();
    db.prepare("DELETE FROM query_view_member WHERE view_key = ? AND ordinal = 0").run(
      gap.view_key,
    );
    db.prepare("INSERT INTO query_view_member (view_key, ordinal, row_key) VALUES (?, ?, ?)").run(
      gap.view_key,
      gap.count,
      999_998,
    );
    expect(() => gap.candidate.publish()).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_member_invalid",
        }),
      }),
    );

    const stale = build();
    adapter.apply_item_delta({ ...to_evaluated_record(entries[0]!), status: "CUSTOM" });
    expect(() => stale.candidate.publish()).toThrow(
      expect.objectContaining({
        code: "data.revision_conflict",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_data_changed",
        }),
      }),
    );
    expect(
      adapter.read_list_window({ view_id: active.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(NATURAL_IDS);
  });

  it("内容增量保留活动视图，页面删除剪除并重排序号，文件结构变化使视图失效", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const filters = { outcomes: ALL_OUTCOMES };
    const reader_filters = with_filters(sync.defaultFilters, filters);
    const reader_view = read_reader_view(reader, reader_filters, { window_count: 100 });
    const view = adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 3);
    expect(view.row_ids).toEqual(reader_view.row_ids);

    const updated_entry = {
      item: {
        ...entries[2]!.item,
        status: "PROCESSED",
      },
      warnings: [GLOSSARY_WARNING],
      glossary_applications: [GLOSSARY_HP_MISS],
    };
    const updated_record = to_evaluated_record(updated_entry);
    adapter.apply_item_delta(updated_record);
    expect(
      adapter.read_list_window({ view_id: view.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(view.row_ids);
    expect(adapter.read_items_by_row_ids(["12"])).toEqual([updated_record]);
    expect(adapter.read_row_count({ filters: { outcomes: ["NONE"] }, sort_state: null })).toBe(1);
    expect(adapter.read_row_ids_range({ view_id: view.view_id, start: 0, count: 100 })).toContain(
      "12",
    );

    const page_two = create_pages()[0]!.document.pages[1]!;
    expect(
      adapter.apply_page_delta({
        file_path: "b.pdf",
        page: { ...page_two, translation: { kind: "keep", reason: "封面" } },
      }),
    ).toBe(true);
    expect(
      adapter.read_list_window({ view_id: view.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(view.row_ids);
    expect(
      db
        .prepare(
          `SELECT s.status AS status FROM query_row r
           JOIN query_file f ON f.generation_key = r.generation_key AND f.file_key = r.file_key
           JOIN query_status s ON s.generation_key = r.generation_key AND s.status_key = r.status_key
           WHERE r.generation_key = 1 AND r.kind_rank = 1 AND f.file_path = 'b.pdf' AND r.position = 2`,
        )
        .get()?.status,
    ).toBe("RULE_SKIPPED");

    const source_pages = create_pages();
    const reduced_pages: PDFDocumentRecord[] = [
      {
        file_path: source_pages[0]!.file_path,
        document: {
          ...source_pages[0]!.document,
          pages: source_pages[0]!.document.pages.filter(
            (page) => page.page !== 2 && page.page !== 4,
          ),
        },
      },
    ];
    const deleted = adapter.delete_pages([
      { file_path: "b.pdf", page: 2 },
      { file_path: "b.pdf", page: 4 },
    ]);
    expect(deleted).toEqual({
      deleted_pages: 2,
      pruned_view_members: 2,
      view_id: view.view_id,
    });
    const expected_after_delete = NATURAL_IDS.filter(
      (row_id) => row_id !== PAGE_ROW_ID(2) && row_id !== PAGE_ROW_ID(4),
    );
    expect(adapter.read_list_window({ view_id: view.view_id, start: 0, count: 100 })).toEqual({
      view_id: view.view_id,
      row_count: expected_after_delete.length,
      window_start: 0,
      row_ids: expected_after_delete,
    });
    expect(adapter.read_row_ids_range({ view_id: view.view_id, start: 5, count: 100 })).toEqual(
      expected_after_delete.slice(5),
    );

    const reader_sync = reader.sync_pages(reduced_pages, 2);
    expect(reader_sync.revisions.pdf).toBe(2);
    const reader_after_delete = reader.read_list_window({
      view_id: reader_view.view_id,
      start: 0,
      count: 100,
    });
    expect(reader_after_delete.row_count).toBe(expected_after_delete.length);
    expect(reader_after_delete.rows.map((row) => row.row_id)).toEqual(expected_after_delete);

    const page5_index = expected_after_delete.indexOf(PAGE_ROW_ID(5));
    expect(adapter.resolve_row_index({ view_id: view.view_id, row_id: PAGE_ROW_ID(5) })).toBe(
      page5_index,
    );
    expect(reader.resolve_row_index({ view_id: reader_view.view_id, row_id: PAGE_ROW_ID(5) })).toBe(
      page5_index,
    );

    const view_key = Number(
      db.prepare("SELECT view_key FROM query_view WHERE view_id = ?").get(view.view_id)?.view_key ??
        0,
    );
    expect(
      db
        .prepare(
          `SELECT MIN(ordinal) AS min_ordinal, MAX(ordinal) AS max_ordinal, COUNT(*) AS count
           FROM query_view_member WHERE view_key = ?`,
        )
        .get(view_key),
    ).toEqual({
      min_ordinal: 0,
      max_ordinal: expected_after_delete.length - 1,
      count: expected_after_delete.length,
    });

    const interrupted = adapter.begin_list_view({
      filters,
      sort_state: null,
      window_count: 100,
    });
    expect(interrupted.append_batch(2)).toBe(2);
    // 文件结构变化同时撤销活动视图与未发布候选，迟到批次和发布都不能恢复旧结构。
    expect(adapter.invalidate_active_view()).toBe(view.view_id);
    expect(() => interrupted.append_batch(1)).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_not_current",
        }),
      }),
    );
    expect(() => interrupted.publish()).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_not_current",
        }),
      }),
    );
    expect(
      db.prepare("SELECT status FROM query_view WHERE view_id = ?").get(interrupted.view_id)
        ?.status,
    ).toBe("discarded");
    expect(
      db.prepare("SELECT candidate_view_key FROM query_view_state WHERE singleton = 1").get()
        ?.candidate_view_key,
    ).toBeNull();
    expect(adapter.read_list_window({ view_id: view.view_id, start: 0, count: 10 })).toEqual({
      view_id: "",
      row_count: 0,
      window_start: 0,
      row_ids: [],
    });
    expect(adapter.read_row_ids_range({ view_id: view.view_id, start: 0, count: 10 })).toEqual([]);
    expect(adapter.resolve_row_index({ view_id: view.view_id, row_id: "15" })).toBeUndefined();

    reader.sync_files(
      FILES.map((file) => ({
        rel_path: file.file_path,
        file_type: file.kind === "page" ? "PDF" : "TXT",
      })),
      3,
    );
    expect(reader.read_list_window({ view_id: reader_view.view_id, start: 0, count: 10 })).toEqual({
      view_id: "",
      start: 0,
      row_count: 0,
      rows: [],
    });
  });

  it("文件重排和移除只更新排列，旧文件行、计数与上下文和 reader 一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const filters = { outcomes: ALL_OUTCOMES };
    const reader_filters = with_filters(sync.defaultFilters, filters);

    const reordered: ProofreadingQueryAdapterFile[] = [
      { file_path: "z.txt", kind: "item" },
      { file_path: "a.txt", kind: "item" },
      { file_path: "empty.txt", kind: "item" },
    ];
    reader.sync_files(
      reordered.map((file) => ({
        rel_path: file.file_path,
        file_type: file.kind === "page" ? "PDF" : "TXT",
      })),
      2,
    );
    adapter.sync_files(reordered);

    // 已移除但仍有行的 b.pdf 排在声明文件之后，路径顺序和页面位置保持 reader 自然序。
    expect(
      adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 3).row_ids,
    ).toEqual(read_reader_view(reader, reader_filters, { window_count: 100 }).row_ids);

    const counts = adapter.read_file_counts();
    expect(
      counts
        .filter((count) => count.file_path === "a.txt")
        .map(({ internal_file_path, count }) => [internal_file_path, count]),
    ).toEqual([
      ["chapter-1.txt", 2],
      ["chapter-2.txt", 2],
    ]);
    expect(counts.find((count) => count.file_path === "z.txt")).toMatchObject({
      kind_rank: 0,
      count: 1,
    });
    expect(counts.find((count) => count.file_path === "b.pdf")).toMatchObject({
      kind_rank: 1,
      count: 5,
    });
    expect(counts.some((count) => count.file_path === "empty.txt")).toBe(false);

    // 空正文目标自身保留，两侧跳过空正文且在文件边界停止。
    for (const row_id of ["10", "11", "15", "13", PAGE_ROW_ID(1)]) {
      expect(
        adapter.read_context_records(row_id, 10).map((record) => String(record.item_id)),
      ).toEqual(reader.read_context_items({ row_id }).map((item) => item.row_id));
    }
  });

  it("上下文按外层路径合并跨内部路径邻项，窄结果与独立预期一致", () => {
    using db = new DatabaseSync(":memory:");
    const { entries, files } = create_context_fixture();
    const adapter = create_adapter(db, entries, create_pages(), files);
    const ids = (row_id: string, radius = 10) =>
      adapter.read_context_records(row_id, radius).map((record) => record.item_id);

    // 目标 1055 的前邻跨两个内部路径，空白项和 30 行空白区被跳过，文件边界阻止跨文件。
    expect(adapter.read_context_records("1055", 10)).toEqual([
      { item_id: 1050, row_number: 1 },
      { item_id: 1051, row_number: 1 },
      { item_id: 1052, row_number: 3 },
      { item_id: 1054, row_number: 4 },
      { item_id: 1055, row_number: 5 },
      { item_id: 1086, row_number: 36 },
      { item_id: 1087, row_number: 37 },
    ]);
    // 空正文目标自身保留，两侧仍只取非空正文条目。
    expect(ids("900000")).toEqual([1050, 1051, 900000, 1052, 1054, 1055, 1086, 1087]);
    // 同位置跨内部路径按条目身份稳定排序，目标只出现在自身位置。
    expect(ids("1051")).toEqual([1050, 1051, 1052, 1054, 1055, 1086, 1087]);
    // 文件首尾不越界，半径只限制单侧候选数量。
    expect(ids("1050")).toEqual([1050, 1051, 1052, 1054, 1055, 1086, 1087]);
    expect(ids("1087")).toEqual([1050, 1051, 1052, 1054, 1055, 1086, 1087]);
    expect(ids("1055", 1)).toEqual([1054, 1055, 1086]);
    expect(ids("1055", 0)).toEqual([1055]);
    // 页面、缺失、非法和负数身份均返回空结果。
    for (const row_id of [PAGE_ROW_ID(1), "999999", "missing", "0", "-1", "1.5", "01055"]) {
      expect(adapter.read_context_records(row_id, 10)).toEqual([]);
    }

    const { reader } = create_reader_oracle(entries, create_pages(), files);
    for (const row_id of ["1050", "1055", "1087", "900000", "999999", PAGE_ROW_ID(1)]) {
      expect(adapter.read_context_records(row_id, 10).map((record) => record.item_id)).toEqual(
        reader.read_context_items({ row_id }).map((item) => Number(item.row_id)),
      );
    }
  });

  it("上下文邻项按文件键范围读取，不再整代 JOIN 或展开评估证据", () => {
    using db = new DatabaseSync(":memory:");
    const { entries, files } = create_context_fixture();
    const adapter = create_adapter(db, entries, create_pages(), files);
    const prepare = vi.spyOn(db, "prepare");

    const records = adapter.read_context_records("1055", 10);
    expect(Object.keys(records[0]!)).toEqual(["item_id", "row_number"]);

    // 只观察实际执行的两条邻项 SQL；查询计划不绑定完整 planner 文本。
    const neighbor_sql = prepare.mock.calls
      .map(([sql]) => sql)
      .filter(
        (sql) =>
          sql.includes("FROM query_row") &&
          sql.includes("file_key = ?") &&
          sql.includes("source_blank = 0"),
      );
    expect(neighbor_sql).toHaveLength(2);
    for (const sql of neighbor_sql) {
      const parameter_count = (sql.match(/\?/g) ?? []).length;
      const details = (
        db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...Array.from({ length: parameter_count }, () => 0)) as { detail: string }[]
      ).map((row) => row.detail);
      expect(details.some((detail) => detail.includes("query_row_file"))).toBe(true);
      expect(details.some((detail) => detail.includes("SCAN query_row"))).toBe(false);
    }
    prepare.mockRestore();
  });

  it("新代复制旧页面并删除旧代，结果与 reader 全量重建一致", () => {
    using db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(db);
    const entries = create_fixture();
    const pages = create_pages();
    const page_records = pages.flatMap(({ file_path, document }) =>
      document.pages.map((page) => ({ file_path, page })),
    );
    const filters = { outcomes: ALL_OUTCOMES };

    const first = new ProofreadingQueryAdapter({
      db,
      generation_id: "generation-1",
      files: FILES,
    });
    first.append_items(entries.map(to_evaluated_record));
    first.append_pages(page_records);
    first.commit({ expected_items: entries.length, expected_pages: page_records.length });
    const first_panel = first.read_filter_panel({});
    const first_generation = first.read_generation().generation_key;
    const first_view = first.create_list_view({ filters, sort_state: null, window_count: 100 }, 2);
    expect(first_view.row_ids).toEqual(NATURAL_IDS);

    // 新代只追加文本行，页面从旧代复制后再提交，避免重新读取页面正文。
    const second = new ProofreadingQueryAdapter({
      db,
      generation_id: "generation-2",
      files: FILES,
    });
    second.append_items(entries.map(to_evaluated_record));
    expect(second.copy_pages_from(first_generation)).toBe(page_records.length);
    second.commit({ expected_items: entries.length, expected_pages: page_records.length });

    expect(first.invalidate_active_view()).toBe(first_view.view_id);
    expect(first.collect_view(first_view.view_id, 1000).view_removed).toBe(true);
    first.delete_generation(first_generation);
    expect(db.prepare("SELECT COUNT(*) AS count FROM query_generation").get()?.count).toBe(1);
    expect(
      db
        .prepare("SELECT COUNT(*) AS count FROM query_row WHERE generation_key = ?")
        .get(first_generation)?.count,
    ).toBe(0);

    expect(
      second.create_list_view({ filters, sort_state: null, window_count: 100 }, 2).row_ids,
    ).toEqual(first_view.row_ids);
    // 复制的页面结果行仍计入新代面板；首次面板复用构建期累计计数。
    expect(second.read_filter_panel({})).toEqual(first_panel);
  });

  it("文字搜索沿用共享匹配语义并覆盖原文/译文/姓名/页面/非法正则", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture();
    const pages = create_text_pages();
    const { reader, sync } = create_reader_oracle(entries, pages, TEXT_FILES);
    const ports = create_text_ports(entries, pages);
    const adapter = create_adapter(db, entries, pages, TEXT_FILES, ports);
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });

    const cases: Array<{
      name: string;
      search: ProofreadingQueryAdapterSearchQuery;
      expected: string[];
      reader_keyword?: string;
    }> = [
      {
        name: "原文默认不区分大小写",
        search: create_search(["ALPHA"], { scope: "src" }),
        expected: ["102"],
        reader_keyword: "ALPHA",
      },
      {
        name: "译文只匹配译文和译名",
        search: create_search(["alpha"], { scope: "dst" }),
        expected: ["102", "106"],
        reader_keyword: "alpha",
      },
      {
        name: "原文范围包含源姓名",
        search: create_search(["needle"], { scope: "src" }),
        expected: ["104"],
        reader_keyword: "needle",
      },
      {
        name: "译文范围包含译名",
        search: create_search(["爱丽"], { scope: "dst" }),
        expected: ["101"],
        reader_keyword: "爱丽",
      },
      {
        name: "全部范围合并姓名与页面正文",
        search: create_search(["needle"]),
        expected: [PAGE_ROW_ID(1), "104"],
        reader_keyword: "needle",
      },
      {
        name: "译文范围只匹配已翻译页面",
        search: create_search(["needle"], { scope: "dst" }),
        expected: [PAGE_ROW_ID(1)],
        reader_keyword: "needle",
      },
      {
        name: "正则按共享规则编译一次",
        search: create_search(["^a"], { scope: "src", is_regex: true }),
        expected: ["101", "102", "105"],
        reader_keyword: "^a",
      },
      {
        name: "多个关键字取任一命中并保持自然序",
        search: create_search(["gamma", "delta"], { scope: "src" }),
        expected: ["106", "107"],
      },
      {
        name: "大小写敏感时不再匹配大写输入",
        search: create_search(["ALPHA"], { scope: "src", case_sensitive: true }),
        expected: [],
      },
    ];

    for (const test_case of cases) {
      const actual = read_adapter_window_ids(adapter, {
        filters,
        sort_state: null,
        search: test_case.search,
        window_count: 100,
      });
      expect(actual, test_case.name).toEqual(test_case.expected);
      if (test_case.reader_keyword !== undefined) {
        const reader_view = read_reader_search_view(reader, filters, test_case.reader_keyword, {
          scope: test_case.search.scope,
          is_regex: test_case.search.is_regex,
        });
        expect(
          reader_view.window_rows.map((row) => row.row_id),
          test_case.name,
        ).toEqual(test_case.expected);
      }
    }

    const invalid_regex = adapter.create_list_view({
      filters,
      sort_state: null,
      search: create_search(["["], { is_regex: true }),
      window_count: 100,
    });
    expect(invalid_regex.row_ids).toEqual(TEXT_NATURAL_IDS);
    expect(invalid_regex.invalid_regex_message).toBeTypeOf("string");
    const reader_invalid = read_reader_search_view(reader, filters, "[", { is_regex: true });
    expect(invalid_regex.invalid_regex_message).toBe(reader_invalid.invalid_regex_message);
    expect(reader_invalid.window_rows.map((row) => row.row_id)).toEqual(TEXT_NATURAL_IDS);
  });

  it("src/dst 升降序使用共享比较器，同值沿自然序兜底并与 reader 一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture();
    const pages = create_text_pages();
    const { reader, sync } = create_reader_oracle(entries, pages, TEXT_FILES);
    const ports = create_text_ports(entries, pages);
    const adapter = create_adapter(db, entries, pages, TEXT_FILES, ports);
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });

    const cases: Array<{ name: string; sort_state: ProofreadingSortState; expected: string[] }> = [
      {
        name: "原文升序",
        sort_state: { column_id: "src", direction: "ascending" },
        expected: TEXT_SRC_ASC,
      },
      {
        name: "原文降序",
        sort_state: { column_id: "src", direction: "descending" },
        expected: TEXT_SRC_DESC,
      },
      {
        name: "译文升序",
        sort_state: { column_id: "dst", direction: "ascending" },
        expected: TEXT_DST_ASC,
      },
      {
        name: "译文降序",
        sort_state: { column_id: "dst", direction: "descending" },
        expected: TEXT_DST_DESC,
      },
    ];

    for (const test_case of cases) {
      expect(
        read_adapter_window_ids(adapter, {
          filters,
          sort_state: test_case.sort_state,
          window_count: 100,
        }),
        test_case.name,
      ).toEqual(test_case.expected);
      expect(
        read_reader_view(reader, filters, {
          sort_state: test_case.sort_state,
          window_count: 100,
        }).row_ids,
        test_case.name,
      ).toEqual(test_case.expected);
    }

    const dst_ascending: ProofreadingSortState = { column_id: "dst", direction: "ascending" };
    const search = create_search(["beta"], { scope: "src" });
    expect(
      read_adapter_window_ids(adapter, {
        filters,
        sort_state: dst_ascending,
        search,
        window_count: 100,
      }),
    ).toEqual(["101", "103"]);
    expect(
      read_reader_search_view(reader, filters, "beta", {
        scope: "src",
        sort_state: dst_ascending,
      }).window_rows.map((row) => row.row_id),
    ).toEqual(["101", "103"]);
  });

  it("分块运行表经多轮归并发布并清理临时工作区", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture();
    const pages = create_text_pages();
    const { reader, sync } = create_reader_oracle(entries, pages, TEXT_FILES);
    const ports = create_text_ports(entries, pages);
    const adapter = create_adapter(db, entries, pages, TEXT_FILES, {
      ...ports,
      text_sort_limits: {
        chunk_rows: 2,
        merge_fan_in: 2,
        scan_budget_rows: 3,
        max_workspace_rows: 100,
        max_workspace_chars: 1_000,
      },
    });
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });
    const base = adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 2);
    const base_ids = base.row_ids;

    const candidate = adapter.begin_list_view({
      filters,
      sort_state: { column_id: "dst", direction: "ascending" },
      window_count: 100,
    });
    const view_key = Number(
      db.prepare("SELECT view_key FROM query_view WHERE view_id = ?").get(candidate.view_id)
        ?.view_key ?? 0,
    );
    const table_name = `query_text_sort_run_${view_key}`;
    const read_scan_runs = (): { row_count: number | bigint }[] =>
      db
        .prepare(
          `SELECT COUNT(*) AS row_count FROM temp.${table_name} GROUP BY run_id ORDER BY run_id`,
        )
        .all() as { row_count: number | bigint }[];
    let saw_multiple_runs = false;
    let max_scan_run_rows = 0;
    for (let index = 0; index < 3; index += 1) {
      expect(candidate.append_batch(3)).toBe(3);
      const runs = read_scan_runs();
      if (runs.length > 1) saw_multiple_runs = true;
      for (const run of runs) {
        max_scan_run_rows = Math.max(max_scan_run_rows, Number(run.row_count));
      }
    }
    expect(saw_multiple_runs).toBe(true);
    // 扫描批为 3、块上限为 2 时，每个运行表仍必须按 chunk_rows 截断。
    expect(max_scan_run_rows).toBe(2);
    while (candidate.append_batch(2) > 0) {
      // 继续归并直到候选可发布。
    }
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);

    const published = candidate.publish();
    expect(published.row_count).toBe(TEXT_DST_ASC.length);
    expect(published.row_ids).toEqual(TEXT_DST_ASC);
    expect(
      read_reader_view(reader, filters, {
        sort_state: { column_id: "dst", direction: "ascending" },
        window_count: 100,
      }).row_ids,
    ).toEqual(TEXT_DST_ASC);
    expect(count_temp_text_sort_tables(db)).toBe(0);
  });

  it("超出工作区行预算时丢弃候选、保留活动视图并清理临时表", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture().slice(0, 6);
    const { sync } = create_reader_oracle(entries, [], [{ file_path: "a.txt", kind: "item" }]);
    const ports = create_text_ports(entries);
    const adapter = create_adapter(db, entries, [], [{ file_path: "a.txt", kind: "item" }], {
      ...ports,
      text_sort_limits: {
        chunk_rows: 2,
        merge_fan_in: 2,
        scan_budget_rows: 2,
        max_workspace_rows: 6,
        max_workspace_chars: 1_000,
      },
    });
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });
    const base = adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 2);
    const base_ids = base.row_ids;
    const candidate = adapter.begin_list_view({
      filters,
      sort_state: { column_id: "src", direction: "ascending" },
      window_count: 100,
    });
    for (let index = 0; index < 3; index += 1) {
      expect(candidate.append_batch(2)).toBe(2);
    }

    expect(() => candidate.append_batch(2)).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_text_sort_budget_exceeded",
          rows: 10,
          max_rows: 6,
        }),
      }),
    );
    expect(count_temp_text_sort_tables(db)).toBe(0);
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);
    expect(candidate.cancel()).toBe(false);
  });

  it("单条输入超过字符预算时在首块写入前失败且不留下工作区", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture().slice(0, 2);
    const { sync } = create_reader_oracle(entries, [], [{ file_path: "a.txt", kind: "item" }]);
    const ports = create_text_ports(entries);
    const adapter = create_adapter(db, entries, [], [{ file_path: "a.txt", kind: "item" }], {
      ...ports,
      text_sort_limits: {
        chunk_rows: 1,
        merge_fan_in: 2,
        scan_budget_rows: 1,
        max_workspace_rows: 100,
        max_workspace_chars: 3,
      },
    });
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });
    const base = adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 2);
    const base_ids = base.row_ids;
    const candidate = adapter.begin_list_view({
      filters,
      sort_state: { column_id: "src", direction: "ascending" },
      window_count: 100,
    });

    expect(() => candidate.append_batch(1)).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_text_sort_budget_exceeded",
          chars: 4,
          max_chars: 3,
        }),
      }),
    );
    expect(count_temp_text_sort_tables(db)).toBe(0);
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);
  });

  it("取消信号在构建或发布前终止候选且不替换活动视图", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture();
    const pages = create_text_pages();
    const { sync } = create_reader_oracle(entries, pages, TEXT_FILES);
    const ports = create_text_ports(entries, pages);
    const adapter = create_adapter(db, entries, pages, TEXT_FILES, ports);
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });
    const base = adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 2);
    const base_ids = base.row_ids;

    const controller = new AbortController();
    const candidate = adapter.begin_list_view({
      filters,
      sort_state: { column_id: "src", direction: "ascending" },
      abort_signal: controller.signal,
      window_count: 100,
    });
    expect(candidate.append_batch(1)).toBe(1);
    controller.abort();
    expect(() => candidate.append_batch(1)).toThrow(
      expect.objectContaining({
        code: "runtime.cancelled",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_cancelled",
        }),
      }),
    );
    expect(count_temp_text_sort_tables(db)).toBe(0);
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);

    const publish_controller = new AbortController();
    const ready = adapter.begin_list_view({
      filters,
      sort_state: { column_id: "src", direction: "ascending" },
      abort_signal: publish_controller.signal,
      window_count: 100,
    });
    while (ready.append_batch(2) > 0) {
      // 让候选完成后再测试发布前取消。
    }
    publish_controller.abort();
    expect(() => ready.publish()).toThrow(
      expect.objectContaining({
        code: "runtime.cancelled",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_cancelled",
        }),
      }),
    );
    expect(count_temp_text_sort_tables(db)).toBe(0);
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);

    const already_aborted = new AbortController();
    already_aborted.abort();
    expect(() =>
      adapter.begin_list_view({
        filters,
        sort_state: null,
        abort_signal: already_aborted.signal,
        window_count: 100,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "runtime.cancelled",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_cancelled",
        }),
      }),
    );
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);
  });

  it("普通视图候选在取消或数据前进后丢弃并可分批回收", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_fixture();
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages);
    const filters = { outcomes: ALL_OUTCOMES };
    const collect_all = (view_id: string): number => {
      let removed = 0;
      for (;;) {
        const collected = adapter.collect_view(view_id, 2);
        removed += collected.deleted_members;
        if (collected.view_removed) return removed;
        if (collected.deleted_members === 0) {
          throw new Error(`view was not collected: ${view_id}`);
        }
      }
    };

    const abort_controller = new AbortController();
    const cancelled = adapter.begin_list_view({
      filters,
      sort_state: null,
      abort_signal: abort_controller.signal,
      window_count: 100,
    });
    expect(cancelled.append_batch(2)).toBe(2);
    abort_controller.abort();
    expect(() => cancelled.append_batch(1)).toThrow(
      expect.objectContaining({
        code: "runtime.cancelled",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_cancelled",
        }),
      }),
    );
    expect(adapter.read_collectable_view_ids()).toContain(cancelled.view_id);
    expect(collect_all(cancelled.view_id)).toBe(2);
    expect(adapter.read_collectable_view_ids()).not.toContain(cancelled.view_id);

    // 普通视图同样以 data_version 拒绝混读；丢弃候选必须进入可回收集合。
    const stale = adapter.begin_list_view({ filters, sort_state: null, window_count: 100 });
    expect(stale.append_batch(2)).toBe(2);
    adapter.apply_item_delta({
      ...to_evaluated_record(entries[0]!),
      status: "CUSTOM",
    });
    expect(() => stale.append_batch(1)).toThrow(
      expect.objectContaining({
        code: "data.revision_conflict",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_data_changed",
        }),
      }),
    );
    expect(adapter.read_collectable_view_ids()).toContain(stale.view_id);
    expect(collect_all(stale.view_id)).toBe(2);
    expect(adapter.read_collectable_view_ids()).not.toContain(stale.view_id);
  });

  it("候选构建期间内容变化或正文源缺源时拒绝混读和迟到发布", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture().slice(0, 4);
    const files: ProofreadingQueryAdapterFile[] = [{ file_path: "a.txt", kind: "item" }];
    const { sync } = create_reader_oracle(entries, [], files);
    const ports = create_text_ports(entries);
    let text_ready = true;
    const adapter = create_adapter(db, entries, [], files, {
      text_source: {
        readItemText: (item_id) =>
          text_ready ? ports.text_source.readItemText(item_id, ports.text_identity) : null,
      },
      text_identity: ports.text_identity,
      text_sort_limits: { chunk_rows: 1, scan_budget_rows: 1, merge_fan_in: 2 },
    });
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });
    const base = adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 2);
    const base_ids = base.row_ids;
    const sort_state: ProofreadingSortState = { column_id: "src", direction: "ascending" };

    const candidate = adapter.begin_list_view({ filters, sort_state, window_count: 100 });
    expect(candidate.append_batch(1)).toBe(1);
    adapter.apply_item_delta({ ...to_evaluated_record(entries[0]!), status: "CUSTOM" });
    expect(() => candidate.append_batch(1)).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_data_changed",
        }),
      }),
    );
    expect(count_temp_text_sort_tables(db)).toBe(0);
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);

    const drift = adapter.begin_list_view({ filters, sort_state, window_count: 100 });
    expect(drift.append_batch(1)).toBe(1);
    text_ready = false;
    expect(() => drift.append_batch(1)).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_item_text_missing",
        }),
      }),
    );
    text_ready = true;
    expect(count_temp_text_sort_tables(db)).toBe(0);

    const late = adapter.begin_list_view({ filters, sort_state, window_count: 100 });
    while (late.append_batch(1) > 0) {
      // 让候选完整构建后再推进内容版本。
    }
    adapter.apply_item_delta({ ...to_evaluated_record(entries[1]!), status: "CUSTOM" });
    expect(() => late.publish()).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_candidate_data_changed",
        }),
      }),
    );
    expect(
      adapter.read_list_window({ view_id: base.view_id, start: 0, count: 100 }).row_ids,
    ).toEqual(base_ids);
  });

  it("缺少正文端口时拒绝文字查询，非法正则仍按非过滤语义返回", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture();
    const pages = create_text_pages();
    const { sync } = create_reader_oracle(entries, pages, TEXT_FILES);
    const adapter = create_adapter(db, entries, pages, TEXT_FILES);
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });
    const sort_state: ProofreadingSortState = { column_id: "src", direction: "ascending" };

    expect(() =>
      adapter.create_list_view({
        filters,
        sort_state: null,
        search: create_search(["alpha"]),
        window_count: 100,
      }),
    ).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_text_source_missing",
        }),
      }),
    );
    expect(() => adapter.create_list_view({ filters, sort_state, window_count: 100 })).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_text_source_missing",
        }),
      }),
    );

    const query: ProofreadingQueryAdapterListQuery = {
      filters,
      sort_state: null,
      search: create_search(["alpha"]),
    };
    expect(() => adapter.read_row_ids(query)).toThrow(
      expect.objectContaining({
        code: "request.validation_failed",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_text_query_requires_view",
          operation: "read_row_ids",
        }),
      }),
    );
    expect(() => adapter.read_row_count(query)).toThrow(
      expect.objectContaining({
        code: "request.validation_failed",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_text_query_requires_view",
          operation: "read_row_count",
        }),
      }),
    );

    const invalid_regex = adapter.create_list_view({
      filters,
      sort_state: null,
      search: create_search(["["], { is_regex: true }),
      window_count: 100,
    });
    expect(invalid_regex.row_ids).toEqual(TEXT_NATURAL_IDS);
    expect(invalid_regex.invalid_regex_message).toBeTypeOf("string");

    const item_only = create_text_ports(entries);
    using page_db = new DatabaseSync(":memory:");
    const page_less = create_adapter(page_db, entries, pages, TEXT_FILES, {
      text_source: item_only.text_source,
      text_identity: item_only.text_identity,
    });
    expect(() =>
      page_less.create_list_view({
        filters,
        sort_state: null,
        search: create_search(["needle"], { scope: "dst" }),
        window_count: 100,
      }),
    ).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_page_text_source_missing",
        }),
      }),
    );
  });

  it("拒绝不兼容版本或损坏结构，且不覆盖既有版本号", () => {
    using old_db = new DatabaseSync(":memory:");
    old_db.exec("PRAGMA user_version=1");
    expect(() => create_proofreading_query_schema_v2(old_db)).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_schema_version_mismatch",
          actual_version: 1,
          expected_version: PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION,
        }),
      }),
    );
    expect(old_db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);

    using valid_db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(valid_db);
    // 已是 v2 的库重复打开只校验，不重写版本号。
    create_proofreading_query_schema_v2(valid_db);
    expect(valid_db.prepare("PRAGMA user_version").get()?.user_version).toBe(
      PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION,
    );

    using missing_table_db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(missing_table_db);
    missing_table_db.exec("DROP TABLE query_glossary");
    expect(() => create_proofreading_query_schema_v2(missing_table_db)).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_schema_incomplete",
        }),
      }),
    );
    expect(missing_table_db.prepare("PRAGMA user_version").get()?.user_version).toBe(
      PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION,
    );

    using wrong_column_db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(wrong_column_db);
    wrong_column_db.exec("DROP TABLE query_warning");
    wrong_column_db.exec("CREATE TABLE query_warning (generation_id TEXT NOT NULL)");
    expect(() => create_proofreading_query_schema_v2(wrong_column_db)).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_schema_column_mismatch",
          table: "query_warning",
        }),
      }),
    );

    using missing_index_db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(missing_index_db);
    missing_index_db.exec("DROP INDEX query_glossary_entry_miss");
    expect(() => create_proofreading_query_schema_v2(missing_index_db)).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_schema_index_missing",
        }),
      }),
    );
    expect(missing_index_db.prepare("PRAGMA user_version").get()?.user_version).toBe(
      PROOFREADING_QUERY_ADAPTER_SCHEMA_VERSION,
    );

    using missing_view_table_db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(missing_view_table_db);
    missing_view_table_db.exec("DROP TABLE query_view_member");
    expect(() => create_proofreading_query_schema_v2(missing_view_table_db)).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_schema_incomplete",
        }),
      }),
    );

    using missing_view_index_db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(missing_view_index_db);
    missing_view_index_db.exec("DROP INDEX query_view_member_row");
    expect(() => create_proofreading_query_schema_v2(missing_view_index_db)).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_schema_index_missing",
        }),
      }),
    );

    using missing_view_state_db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(missing_view_state_db);
    missing_view_state_db.exec("DELETE FROM query_view_state");
    expect(() => create_proofreading_query_schema_v2(missing_view_state_db)).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_view_state_missing",
        }),
      }),
    );

    // 缺少 outcome_mask 的旧缓存表触发列校验失败，重建而非静默复用。
    using missing_mask_db = new DatabaseSync(":memory:");
    create_proofreading_query_schema_v2(missing_mask_db);
    missing_mask_db.exec("DROP INDEX query_row_natural");
    missing_mask_db.exec("DROP INDEX query_row_file");
    missing_mask_db.exec("ALTER TABLE query_row DROP COLUMN outcome_mask");
    expect(() => create_proofreading_query_schema_v2(missing_mask_db)).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_schema_column_mismatch",
          table: "query_row",
        }),
      }),
    );
  });

  it("outcome_mask 覆盖内置结果码，自定义结果码与混合筛选无损回退 EXISTS 并与 reader 一致", () => {
    using db = new DatabaseSync(":memory:");
    const base_entries = create_fixture();
    const custom_entry: FixtureItem = {
      item: create_item({
        item_id: 99,
        file_path: "z.txt",
        row_number: 99,
        src: "custom-src",
        dst: "custom-dst",
        status: "CUSTOM_STATE",
      }),
      warnings: [],
      glossary_applications: [],
    };
    const entries = [...base_entries, custom_entry];
    const pages = create_pages();
    const { reader, sync } = create_reader_oracle(entries, pages);
    const adapter = create_adapter(db, entries, pages);
    const defaults = sync.defaultFilters;

    const custom_only: Partial<ProofreadingFilterOptions> = { outcomes: ["CUSTOM_STATE"] };
    const mixed: Partial<ProofreadingFilterOptions> = {
      outcomes: ["GLOSSARY", "CUSTOM_STATE"],
    };
    for (const filters of [custom_only, mixed]) {
      const expected = read_reader_ids(reader, with_filters(defaults, filters));
      expect(adapter.read_row_ids({ filters, sort_state: null })).toEqual(expected);
      expect(adapter.read_row_count({ filters, sort_state: null })).toBe(expected.length);
      expect(
        adapter.create_list_view({ filters, sort_state: null, window_count: 100 }).row_ids,
      ).toEqual(expected);
      expect(adapter.read_filter_panel(filters)).toEqual(
        reader.build_filter_panel({ filters: with_filters(defaults, filters) }),
      );
    }
    const mixed_plan = adapter.explain_list_query({ filters: mixed, sort_state: null }).join("\n");
    expect(mixed_plan).toContain("query_row_outcome");
  });

  it("文件分组游标在同 path_rank、多内部路径部分/全选与文件降序下与 reader 严格一致", () => {
    using db = new DatabaseSync(":memory:");
    const files: ProofreadingQueryAdapterFile[] = [
      { file_path: "alpha.txt", kind: "item" },
      { file_path: "ALPHA.txt", kind: "item" },
      { file_path: "multi.xlsx", kind: "item" },
    ];
    const entries: FixtureItem[] = [
      {
        item: create_item({
          item_id: 1,
          file_path: "alpha.txt",
          row_number: 1,
          src: "a1",
          dst: "a1",
          status: "PROCESSED",
        }),
        warnings: [],
        glossary_applications: [],
      },
      {
        item: create_item({
          item_id: 2,
          file_path: "ALPHA.txt",
          row_number: 1,
          src: "A1",
          dst: "A1",
          status: "PROCESSED",
        }),
        warnings: [GLOSSARY_WARNING],
        glossary_applications: [],
      },
      {
        item: create_item({
          item_id: 3,
          file_path: "multi.xlsx",
          internal_file_path: "sheet-1",
          row_number: 2,
          src: "m1",
          dst: "m1",
          status: "PROCESSED",
        }),
        warnings: [],
        glossary_applications: [],
      },
      {
        item: create_item({
          item_id: 4,
          file_path: "multi.xlsx",
          internal_file_path: "sheet-2",
          row_number: 1,
          src: "m2",
          dst: "m2",
          status: "PROCESSED",
        }),
        warnings: [TEXT_PRESERVE_WARNING],
        glossary_applications: [],
      },
      {
        item: create_item({
          item_id: 5,
          file_path: "multi.xlsx",
          internal_file_path: "sheet-3",
          row_number: 3,
          src: "m3",
          dst: "m3",
          status: "PROCESSED",
        }),
        warnings: [],
        glossary_applications: [],
      },
    ];
    const { reader, sync } = create_reader_oracle(entries, [], files);
    const adapter = create_adapter(db, entries, [], files);
    const defaults = sync.defaultFilters;

    const filter_cases: Array<Partial<ProofreadingFilterOptions>> = [
      { outcomes: ALL_OUTCOMES },
      {
        outcomes: ALL_OUTCOMES,
        files: {
          mode: "selected",
          values: [
            { file_path: "multi.xlsx", internal_file_path: "sheet-1" },
            { file_path: "multi.xlsx", internal_file_path: "sheet-2" },
          ],
        },
      },
      {
        outcomes: ALL_OUTCOMES,
        files: {
          mode: "selected",
          values: [
            { file_path: "multi.xlsx", internal_file_path: "sheet-1" },
            { file_path: "multi.xlsx", internal_file_path: "sheet-2" },
            { file_path: "multi.xlsx", internal_file_path: "sheet-3" },
          ],
        },
      },
    ];
    const sorts: Array<ProofreadingSortState | null> = [
      null,
      { column_id: "file", direction: "ascending" },
      { column_id: "file", direction: "descending" },
    ];
    for (const filters of filter_cases) {
      for (const sort_state of sorts) {
        const expected = read_reader_view(reader, with_filters(defaults, filters), {
          sort_state,
          window_count: 100,
        }).row_ids;
        expect(adapter.read_row_ids({ filters, sort_state })).toEqual(expected);
        // 批大小为 2，覆盖跨组续读与组内游标推进。
        expect(
          adapter.create_list_view({ filters, sort_state, window_count: 100 }, 2).row_ids,
        ).toEqual(expected);
        const plan = adapter.explain_list_query({ filters, sort_state }).join("\n");
        expect(plan).not.toContain("TEMP B-TREE");
      }
    }
  });

  it("搜索、正文排序与警告搜索优先调用 readItemTexts 批量读取正文", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture().map((entry, index) =>
      index === 0 ? { ...entry, warnings: [GLOSSARY_WARNING] } : entry,
    );
    const pages = create_text_pages();
    const { sync } = create_reader_oracle(entries, pages, TEXT_FILES);
    const ports = create_text_ports(entries, pages);
    const readItemText = vi.fn(ports.text_source.readItemText);
    const readItemTexts = vi.fn(
      (item_ids: readonly number[], identity: ProofreadingTextIdentity) => {
        const map = new Map<number, ProofreadingItemText>();
        for (const item_id of item_ids) {
          const value = ports.text_source.readItemText(item_id, identity);
          if (value !== null) map.set(item_id, value);
        }
        return map;
      },
    );
    const adapter = create_adapter(db, entries, pages, TEXT_FILES, {
      text_source: { readItemText, readItemTexts },
      text_identity: ports.text_identity,
      page_text_source: ports.page_text_source,
    });
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });

    adapter.create_list_view({
      filters,
      sort_state: null,
      search: create_search(["alpha"]),
      window_count: 100,
    });
    expect(readItemTexts).toHaveBeenCalledTimes(1);
    expect(readItemText).not.toHaveBeenCalled();

    readItemTexts.mockClear();
    adapter.create_list_view({
      filters,
      sort_state: { column_id: "src", direction: "ascending" },
      window_count: 100,
    });
    expect(readItemTexts).toHaveBeenCalledTimes(1);
    expect(readItemText).not.toHaveBeenCalled();

    readItemTexts.mockClear();
    adapter.read_warning_page({
      warning_types: ["GLOSSARY"],
      search: create_search(["alpha"]),
      offset: 0,
      limit: 10,
    });
    expect(readItemTexts).toHaveBeenCalled();
    expect(readItemText).not.toHaveBeenCalled();
  });

  it("单选内置非 PROCESSED 状态走 query_row_status_sort 覆盖索引，且视图成员读混合条目与页面严格一致", () => {
    using db = new DatabaseSync(":memory:");
    const entries = [
      ...create_fixture(),
      ...create_status_fixture(["RULE_SKIPPED", "LANGUAGE_SKIPPED", "RULE_SKIPPED"], 40),
    ];
    const pages = create_pages();
    const adapter = create_adapter(db, entries, pages);
    const { reader } = create_reader_oracle(entries, pages);
    const defaults = adapter.read_default_filters();

    for (const status of ["RULE_SKIPPED", "LANGUAGE_SKIPPED", "NONE"] as const) {
      const filters = with_filters(defaults, { outcomes: [status] });
      const expected = read_reader_ids(reader, filters);
      expect(expected.length).toBeGreaterThan(0);
      const plan = adapter.explain_list_query({ filters, sort_state: null }).join("\n");
      expect(plan).toContain("COVERING INDEX query_row_status_sort");
      expect(plan).not.toContain("TEMP B-TREE");
      expect(
        adapter.create_list_view({ filters, sort_state: null, window_count: 100 }).row_ids,
      ).toEqual(expected);
      // 步进批大小 1 覆盖 status 游标续读与无回表视图成员读取（含页面负 row_key 回退）。
      expect(
        adapter.create_list_view({ filters, sort_state: null, window_count: 100 }, 1).row_ids,
      ).toEqual(expected);
      expect(
        adapter.create_list_view(
          {
            filters,
            sort_state: { column_id: "status", direction: "descending" },
            window_count: 100,
          },
          1,
        ).row_ids,
      ).toEqual(expected);
    }

    // 混合条目（正 row_key）与页面（负 row_key）的全量视图成员读取保持严格一致。
    const all_filters = with_filters(defaults, { outcomes: ALL_OUTCOMES });
    const all_expected = read_reader_ids(reader, all_filters);
    const all_view = adapter.create_list_view({
      filters: all_filters,
      sort_state: null,
      window_count: 100,
    });
    expect(all_view.row_ids).toEqual(all_expected);
    expect(
      adapter.read_row_ids_range({
        view_id: all_view.view_id,
        start: 0,
        count: all_expected.length,
      }),
    ).toEqual(all_expected);
  });

  it("字面量搜索优先走 readItemTextsForLiteralSearch，特殊字符与正则回退 readItemTexts，缺失条目显式报错", () => {
    using db = new DatabaseSync(":memory:");
    const entries = create_text_fixture().map((entry, index) =>
      index === 0 ? { ...entry, warnings: [GLOSSARY_WARNING] } : entry,
    );
    const pages = create_text_pages();
    const { reader, sync } = create_reader_oracle(entries, pages, TEXT_FILES);
    const ports = create_text_ports(entries, pages);
    const text_by_id = new Map(
      entries.map((entry) => [
        entry.item.item_id,
        {
          src: entry.item.src,
          dst: entry.item.dst,
          name_src: entry.item.name_src,
          name_dst: entry.item.name_dst,
        },
      ]),
    );
    let force_missing_id: number | null = null;
    const readItemText = vi.fn(() => null);
    const readItemTexts = vi.fn((item_ids: readonly number[]) => {
      const map = new Map<number, ProofreadingItemText>();
      for (const id of item_ids) {
        const text = text_by_id.get(id);
        if (text !== undefined) map.set(id, text);
      }
      return map;
    });
    const readItemTextsForLiteralSearch = vi.fn(
      (
        item_ids: readonly number[],
        prefilter: { keywords: readonly string[]; case_sensitive: boolean },
      ) => {
        if (force_missing_id !== null) {
          return {
            candidates: new Map<number, ProofreadingItemText>(),
            missing_item_id: force_missing_id,
          };
        }
        const candidates = new Map<number, ProofreadingItemText>();
        for (const id of item_ids) {
          const text = text_by_id.get(id);
          if (text === undefined) continue;
          const raw = JSON.stringify(text);
          const haystack = prefilter.case_sensitive ? raw : raw.toLowerCase();
          if (prefilter.keywords.some((keyword) => haystack.includes(keyword))) {
            candidates.set(id, text);
          }
        }
        return { candidates, missing_item_id: null };
      },
    );
    const adapter = create_adapter(db, entries, pages, TEXT_FILES, {
      text_source: { readItemText, readItemTexts, readItemTextsForLiteralSearch },
      text_identity: ports.text_identity,
      page_text_source: ports.page_text_source,
    });
    const filters = with_filters(sync.defaultFilters, { outcomes: ALL_OUTCOMES });

    const safe_search = create_search(["alpha"]);
    const view = adapter.create_list_view({
      filters,
      sort_state: null,
      search: safe_search,
      window_count: 100,
    });
    expect(readItemTextsForLiteralSearch).toHaveBeenCalledTimes(1);
    expect(readItemTexts).not.toHaveBeenCalled();
    expect(view.row_ids).toEqual(
      read_reader_search_view(reader, filters, "alpha").window_rows.map((row) => row.row_id),
    );

    // 搜索 + 正文排序复用预过滤结果并保持排序一致。
    readItemTextsForLiteralSearch.mockClear();
    const sorted_search = adapter.create_list_view({
      filters,
      sort_state: { column_id: "src", direction: "descending" },
      search: safe_search,
      window_count: 100,
    });
    expect(readItemTextsForLiteralSearch).toHaveBeenCalledTimes(1);
    expect(sorted_search.row_ids).toEqual(
      read_reader_search_view(reader, filters, "alpha", {
        sort_state: { column_id: "src", direction: "descending" },
      }).window_rows.map((row) => row.row_id),
    );

    // 警告搜索命中预过滤。
    readItemTextsForLiteralSearch.mockClear();
    adapter.read_warning_page({
      warning_types: ["GLOSSARY"],
      search: safe_search,
      offset: 0,
      limit: 10,
    });
    expect(readItemTextsForLiteralSearch).toHaveBeenCalledTimes(1);

    // 含需 JSON 转义字符或正则模式时回退常规批量读取。
    readItemTextsForLiteralSearch.mockClear();
    readItemTexts.mockClear();
    adapter.create_list_view({
      filters,
      sort_state: null,
      search: create_search(['"alpha"']),
      window_count: 100,
    });
    adapter.create_list_view({
      filters,
      sort_state: null,
      search: create_search(["alpha"], { is_regex: true }),
      window_count: 100,
    });
    expect(readItemTextsForLiteralSearch).not.toHaveBeenCalled();
    expect(readItemTexts).toHaveBeenCalledTimes(2);

    // 缺失正文 id 仍显式抛内部不变量异常。
    force_missing_id = 42;
    expect(() =>
      adapter.create_list_view({
        filters,
        sort_state: null,
        search: safe_search,
        window_count: 100,
      }),
    ).toThrow(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_adapter_item_text_missing",
          item_id: 42,
        }),
      }),
    );
  });
});
