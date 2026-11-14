import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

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
    expect(natural_plan).toContain("USING INDEX query_row_natural");
    expect(natural_plan).toContain("COVERING INDEX query_row_outcome_code");
    // 默认筛选带指定术语，因此术语子查询走部分索引；没带术语时才退回 query_glossary_row。
    expect(natural_plan).toMatch(/COVERING INDEX query_glossary_(entry_miss|row)/);

    const no_glossary_plan = adapter
      .explain_list_query({
        filters: { glossary_entry_ids: [], include_without_glossary_miss: false },
        sort_state: null,
      })
      .join("\n");
    // 去掉术语条件后仍是索引顺序扫描，不能退化为临时 B-tree 排序。
    expect(no_glossary_plan).not.toContain("TEMP B-TREE");
    expect(no_glossary_plan).not.toContain("query_glossary");

    const file_plan = adapter
      .explain_list_query({
        filters: {},
        sort_state: { column_id: "file", direction: "ascending" },
      })
      .join("\n");
    expect(file_plan).toContain("USING INDEX query_row_path_sort");

    const status_plan = adapter
      .explain_list_query({
        filters: {},
        sort_state: { column_id: "status", direction: "ascending" },
      })
      .join("\n");
    expect(status_plan).toContain("USING INDEX query_row_status_sort");

    const warning_plan = adapter.explain_warning_summary().join("\n");
    expect(warning_plan).toContain("USING COVERING INDEX query_warning_code_key");

    // 带文件筛选时仍应保持自然序索引序扫描，不引入临时排序；file_key 作为残差条件过滤。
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
    expect(file_filter_plan).toMatch(/USING (COVERING )?INDEX query_row_(natural|file)/);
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
  });
});
