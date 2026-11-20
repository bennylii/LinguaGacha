import {
  build_proofreading_row_id,
  compress_proofreading_text,
  resolve_proofreading_status_sort_rank,
  proofreading_page_status,
  resolve_proofreading_outcomes,
  type ProofreadingEvaluatedRecord,
  type ProofreadingItemText,
  type ProofreadingClientItem,
  type ProofreadingVisibleItem,
} from "./proofreading-types";
import type { PDFPageRecord } from "../pdf";

export type ProofreadingSortState = {
  column_id: string;
  direction: "ascending" | "descending";
};

/** 查询只持有常驻评估事实的引用，正文在文本查询或响应边界按需读取。 */
export type ProofreadingRowRecord =
  | { kind: "item"; row_id: string; item: ProofreadingEvaluatedRecord }
  | { kind: "page"; row_id: string; record: PDFPageRecord };

/** 排序回调按条目返回完整正文，调用方负责按评估修订解析；排序只保留当前列字符串。 */
export type ProofreadingItemTextLookup = (item_id: number) => ProofreadingItemText;

const PROOFREADING_TEXT_SORTER = new Intl.Collator("zh-Hans-CN");

/** 文本比较固定 locale，文件排列位置由工程文件索引提供。 */
export function compare_proofreading_text(left: string, right: string): number {
  return PROOFREADING_TEXT_SORTER.compare(left, right);
}

/** 文本与页面使用各自记录中的文件归属。 */
export function read_proofreading_row_file_path(row: ProofreadingRowRecord): string {
  return row.kind === "item" ? row.item.file_path : row.record.file_path;
}

/** 文件筛选只依赖工程路径和页面固定为空的内部路径。 */
export function read_proofreading_row_file_ref(row: ProofreadingRowRecord): {
  kind: "item" | "page";
  file_path: string;
  internal_file_path: string | null;
} {
  return row.kind === "item"
    ? {
        kind: "item",
        file_path: row.item.file_path,
        internal_file_path: row.item.internal_file_path,
      }
    : { kind: "page", file_path: row.record.file_path, internal_file_path: null };
}

/** 页面处置映射为共享校对状态，文本沿用已保存状态。 */
function read_proofreading_row_status(row: ProofreadingRowRecord): string {
  return row.kind === "item"
    ? row.item.status
    : proofreading_page_status(row.record.page.translation);
}

/** 状态排序先按固定业务顺序，再按同 rank 的文本比较。 */
export function compare_proofreading_status_order(left: string, right: string): number {
  return (
    resolve_proofreading_status_sort_rank(left) - resolve_proofreading_status_sort_rank(right) ||
    compare_proofreading_text(left, right)
  );
}

/** 页面没有文本质量评估记录，已翻译页进入无警告集合。 */
export function resolve_proofreading_row_outcomes(row: ProofreadingRowRecord): string[] {
  return resolve_proofreading_outcomes(
    row.kind === "item"
      ? row.item
      : {
          status: read_proofreading_row_status(row),
          warnings: [],
        },
  );
}

/** 自然顺序的稳定字段；页面没有 item_id，以行身份兜底。 */
export type ProofreadingNaturalOrderRow = {
  kind: "item" | "page";
  row_id: string;
  file_path: string;
  position: number;
  item_id: number | null;
};

/** 自然顺序统一为工程文件顺序、路径比较器、行号/页码和稳定身份。 */
export function compare_proofreading_natural_order(
  left: ProofreadingNaturalOrderRow,
  right: ProofreadingNaturalOrderRow,
  file_order: ReadonlyMap<string, number>,
): number {
  const file_result =
    (file_order.get(left.file_path) ?? Number.MAX_SAFE_INTEGER) -
    (file_order.get(right.file_path) ?? Number.MAX_SAFE_INTEGER);
  if (file_result !== 0) return file_result;
  const path_result = compare_proofreading_text(left.file_path, right.file_path);
  if (path_result !== 0) return path_result;
  const position_result = left.position - right.position;
  if (position_result !== 0) return position_result;
  if (
    left.kind === "item" &&
    right.kind === "item" &&
    left.item_id !== null &&
    right.item_id !== null
  ) {
    return left.item_id - right.item_id;
  }
  return compare_proofreading_text(left.row_id, right.row_id);
}

/** 查询行映射到共享自然顺序字段，页面与条目共用同一比较器。 */
export function to_proofreading_natural_order_row(
  row: ProofreadingRowRecord,
): ProofreadingNaturalOrderRow {
  return row.kind === "item"
    ? {
        kind: "item",
        row_id: row.row_id,
        file_path: row.item.file_path,
        position: row.item.row_number,
        item_id: row.item.item_id,
      }
    : {
        kind: "page",
        row_id: row.row_id,
        file_path: row.record.file_path,
        position: row.record.page.page,
        item_id: null,
      };
}

/** 自然顺序比较器把查询记录收窄到与缓存适配器一致的字段。 */
function compare_natural_rows(
  left: ProofreadingRowRecord,
  right: ProofreadingRowRecord,
  file_order: ReadonlyMap<string, number>,
): number {
  return compare_proofreading_natural_order(
    to_proofreading_natural_order_row(left),
    to_proofreading_natural_order_row(right),
    file_order,
  );
}

/** 页面原文列显示页码，译文列只提供预览入口。 */
function read_row_column_text(
  row: ProofreadingRowRecord,
  column: "src" | "dst",
  column_text_by_item_id: Map<number, string>,
): string {
  // 映射只在 src/dst 排序时填充，item 行必须命中对应排序列。
  if (row.kind === "item") return column_text_by_item_id.get(row.item.item_id)!;
  return column === "src" ? String(row.record.page.page).padStart(12, "0") : "";
}

/**
 * 临时行引用只排序一次，同列值始终沿自然顺序兜底。
 * 正文排序只在本次调用内保留当前排序列的字符串，返回后不进入 reader 状态。
 */
export function sort_proofreading_rows(
  rows: ProofreadingRowRecord[],
  sort_state: ProofreadingSortState | null,
  file_order: ReadonlyMap<string, number>,
  read_item_text: ProofreadingItemTextLookup,
): ProofreadingRowRecord[] {
  const column_text_by_item_id = new Map<number, string>();
  const sort_column = sort_state?.column_id;
  if (sort_column === "src" || sort_column === "dst") {
    for (const row of rows) {
      if (row.kind === "item") {
        column_text_by_item_id.set(row.item.item_id, read_item_text(row.item.item_id)[sort_column]);
      }
    }
  }
  return rows.sort((left, right) => {
    let result = 0;
    if (sort_state?.column_id === "file") {
      result = compare_proofreading_text(
        read_proofreading_row_file_path(left),
        read_proofreading_row_file_path(right),
      );
    } else if (sort_state?.column_id === "status") {
      const left_status = read_proofreading_row_status(left);
      const right_status = read_proofreading_row_status(right);
      result = compare_proofreading_status_order(left_status, right_status);
    } else if (sort_column === "src" || sort_column === "dst") {
      result = compare_proofreading_text(
        read_row_column_text(left, sort_column, column_text_by_item_id),
        read_row_column_text(right, sort_column, column_text_by_item_id),
      );
    }
    if (result !== 0) return result * (sort_state?.direction === "descending" ? -1 : 1);
    return compare_natural_rows(left, right, file_order);
  });
}

/**
 * 构建公开条目并压缩文本；复制姓名与证据数组以隔离窗口消费者。
 */
export function create_proofreading_client_item(
  item: ProofreadingEvaluatedRecord,
  text: ProofreadingItemText,
): ProofreadingClientItem {
  return structuredClone({
    item_id: item.item_id,
    file_path: item.file_path,
    internal_file_path: item.internal_file_path,
    row_number: item.row_number,
    src: text.src,
    dst: text.dst,
    name_src: text.name_src,
    name_dst: text.name_dst,
    status: item.status,
    warnings: item.warnings,
    glossary_applications: item.glossary_applications,
    row_id: build_proofreading_row_id(item.item_id),
    compressed_src: compress_proofreading_text(text.src),
    compressed_dst: compress_proofreading_text(text.dst),
  });
}

/**
 * 列表窗口输出保留压缩文本字段，渲染层可直接复用虚拟表所需的轻量行模型。
 */
export function build_proofreading_visible_items(
  items: ProofreadingClientItem[],
): ProofreadingVisibleItem[] {
  return items.map((item) => {
    return {
      kind: "item",
      row_id: item.row_id,
      item,
      compressed_src: item.compressed_src,
      compressed_dst: item.compressed_dst,
    };
  });
}
