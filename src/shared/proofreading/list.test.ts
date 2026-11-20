import { describe, expect, it } from "vitest";

import {
  sort_proofreading_rows,
  type ProofreadingItemTextLookup,
  type ProofreadingRowRecord,
} from "./list";
import type { ProofreadingItemText } from "./proofreading-types";

/** 构造查询使用的常驻行引用，正文由测试源单独提供。 */
function create_row(item_id: number, file_path: string, row_number: number): ProofreadingRowRecord {
  return {
    kind: "item",
    row_id: String(item_id),
    item: {
      item_id,
      file_path,
      internal_file_path: null,
      row_number,
      status: "NONE",
      file_type: "TXT",
      source_blank: true,
      warnings: [],
      glossary_applications: [],
    },
  };
}

/** 测试源按行身份返回正文，排序只读取当前列。 */
function create_text_lookup(dst_by_id: ReadonlyMap<number, string>): ProofreadingItemTextLookup {
  return (item_id): ProofreadingItemText => ({
    src: "",
    dst: dst_by_id.get(item_id) ?? "",
    name_src: null,
    name_dst: null,
  });
}

describe("校对列表", () => {
  it("按指定列排序并用文件与行号稳定处理同值项", () => {
    const items = [create_row(1, "b.txt", 1), create_row(2, "a.txt", 2), create_row(3, "a.txt", 1)];
    const text = create_text_lookup(
      new Map([
        [1, "A"],
        [2, "A"],
        [3, "B"],
      ]),
    );

    expect(
      sort_proofreading_rows(
        items,
        {
          column_id: "dst",
          direction: "ascending",
        },
        new Map([
          ["b.txt", 0],
          ["a.txt", 1],
        ]),
        text,
      ).map((row) => Number(row.row_id)),
    ).toEqual([1, 2, 3]);
  });

  it("按当前排序列读取正文，不混用另一列", () => {
    // 两列顺序相反，确认排序读取的是当前列而不是另一列。
    const text: ProofreadingItemTextLookup = (item_id) => ({
      src: item_id === 1 ? "B" : "A",
      dst: item_id === 1 ? "A" : "B",
      name_src: null,
      name_dst: null,
    });
    const create_rows = () => [create_row(1, "a.txt", 1), create_row(2, "a.txt", 2)];
    const file_order = new Map([["a.txt", 0]]);

    expect(
      sort_proofreading_rows(
        create_rows(),
        { column_id: "src", direction: "ascending" },
        file_order,
        text,
      ).map((row) => Number(row.row_id)),
    ).toEqual([2, 1]);
    expect(
      sort_proofreading_rows(
        create_rows(),
        { column_id: "dst", direction: "ascending" },
        file_order,
        text,
      ).map((row) => Number(row.row_id)),
    ).toEqual([1, 2]);
  });
});
