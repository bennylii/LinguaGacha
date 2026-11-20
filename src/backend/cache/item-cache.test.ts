import { plan_project_item_changes } from "../../shared/project/project-item-write-planner";
import { describe, expect, it } from "vitest";

import type { ProjectItemPublicRecord } from "../../domain/item";
import { ItemCache } from "./item-cache";

describe("ItemCache", () => {
  it("批次遵守数量和字节预算，超长单条不截断，嵌套数据不回流缓存", () => {
    const cache = new ItemCache();
    const items = [
      create_item(1, { name_src: ["甲"], extra_field: { nested: ["原值"] } }),
      create_item(2),
      create_item(3, { src: "长".repeat(2000) }),
      create_item(4),
    ];
    cache.replace(items);
    const batches = [...cache.readBatches({ max_items: 2, max_bytes: 2048 }, (item) => item)];
    expect(batches.map((batch) => batch.map((item) => item.item_id))).toEqual([[1, 2], [3], [4]]);
    expect(batches[1]![0]!.src).toBe(items[2]!.src);
    (batches[0]![0]!.name_src as string[]).push("修改");
    (batches[0]![0]!.extra_field as { nested: string[] }).nested[0] = "修改";
    expect(cache.readItem(1)).toMatchObject({
      name_src: ["甲"],
      extra_field: { nested: ["原值"] },
    });
  });

  it("投影在深克隆前执行，被丢弃的不可克隆字段不阻塞批次", () => {
    const cache = new ItemCache();
    const extra_field = {
      callback: () => "not cloneable",
    } as unknown as ProjectItemPublicRecord["extra_field"];
    cache.replace([create_item(1, { src: "HP", extra_field })]);
    const budget = { max_items: 1, max_bytes: 4096 };
    expect(() => [...cache.readBatches(budget, (item) => item)]).toThrow();
    expect([
      ...cache.readBatches(budget, (item) => ({ item_id: item.item_id, src: item.src })),
    ]).toEqual([[{ item_id: 1, src: "HP" }]]);
    expect(cache.readItem(1)?.extra_field).toBe(extra_field);
  });

  it("投影失败会关闭游标且不产出当前批次", () => {
    const cache = new ItemCache();
    cache.replace([create_item(1), create_item(2)]);
    const cursor = cache.readBatches({ max_items: 2, max_bytes: 4096 }, (item) => {
      if (item.item_id === 2) throw new Error("projection failed");
      return { item_id: item.item_id };
    });
    expect(() => cursor.next()).toThrow("projection failed");
    expect(cursor.next()).toEqual({ done: true, value: undefined });
  });

  it("投影缩小输出后仍按完整记录估算批次预算", () => {
    const cache = new ItemCache();
    cache.replace([create_item(1), create_item(2, { src: "长".repeat(2000) }), create_item(3)]);
    const batches = [
      ...cache.readBatches({ max_items: 2, max_bytes: 2048 }, (item) => ({
        item_id: item.item_id,
      })),
    ];
    expect(batches).toEqual([[{ item_id: 1 }], [{ item_id: 2 }], [{ item_id: 3 }]]);
  });

  it("投影结果在交给消费方前深克隆，嵌套姓名不回流缓存", () => {
    const cache = new ItemCache();
    cache.replace([create_item(1, { name_src: ["甲", "乙"] })]);
    const batches = [
      ...cache.readBatches({ max_items: 1, max_bytes: 4096 }, (item) => ({
        item_id: item.item_id,
        name_src: item.name_src,
      })),
    ];
    const name_src = batches[0]![0]!.name_src;
    if (!Array.isArray(name_src)) throw new Error("expected name array");
    name_src.push("修改");
    expect(cache.readItem(1)?.name_src).toEqual(["甲", "乙"]);
  });

  it.each(["delta", "replace", "clear"] as const)(
    "批次读取中 %s 会撤销游标，而非混读新旧数据",
    (operation) => {
      const cache = new ItemCache();
      cache.replace([create_item(1), create_item(2)]);
      const cursor = cache.readBatches({ max_items: 1, max_bytes: 4096 }, (item) => item);
      expect(cursor.next().value).toMatchObject([{ item_id: 1 }]);
      if (operation === "delta")
        cache.applyChange({ mode: "delta", records: [create_item(2, { dst: "新译文" })] });
      else if (operation === "replace") cache.replace([create_item(3)]);
      else cache.clear();
      expect(() => cursor.next()).toThrow(expect.objectContaining({ code: "runtime.cancelled" }));
    },
  );

  it("空缓存不产生批次，游标开始前的替换也会失效", () => {
    const cache = new ItemCache();
    expect([...cache.readBatches({ max_items: 1, max_bytes: 1 }, (item) => item)]).toEqual([]);
    const cursor = cache.readBatches({ max_items: 1, max_bytes: 1 }, (item) => item);
    cache.replace([create_item(1)]);
    expect(() => cursor.next()).toThrow();
  });

  it("局部范围与全量重复协调等价，跳过成员只在显式目标中读取", () => {
    const cache = new ItemCache();
    const items = [
      create_item(1, { src: "同文", status: "NONE", name_src: ["甲", "乙"] }),
      create_item(2, {
        src: "同文",
        status: "DUPLICATED",
        name_src: ["甲", "乙"],
      }),
      create_item(3, { src: "同文", status: "ERROR", name_src: ["甲", "乙"] }),
      create_item(4, { src: "同文", status: "RULE_SKIPPED", name_src: ["甲", "乙"] }),
      create_item(5, { src: "同文", status: "NONE", name_src: ["丙"] }),
      create_item(6, {
        src: "同文",
        status: "NONE",
        name_src: ["甲", "乙"],
        file_path: "other.txt",
      }),
    ];
    cache.replace(items);
    expect(cache.readWriteScope([1])).toEqual([1, 2, 3]);
    expect(cache.readWriteScope([4])).toEqual([1, 2, 3, 4]);
    for (const enabled of [false, true])
      for (const target of items) {
        for (const status of ["NONE", "DUPLICATED", "PROCESSED", "ERROR", "EXCLUDED"] as const) {
          const explicit_changes = [
            { item_id: target.item_id, current: target, next: { ...target, status } },
          ];
          const scope = new Set(cache.readWriteScope([target.item_id]));
          expect(
            plan_project_item_changes({
              items: items.filter((item) => scope.has(item.item_id)),
              explicit_changes,
              duplicate_filter_enabled: enabled,
            }),
          ).toEqual(
            plan_project_item_changes({
              items,
              explicit_changes,
              duplicate_filter_enabled: enabled,
            }),
          );
        }
      }
  });

  it("状态更新、新增、身份变化、删除与整表替换后范围仍然准确", () => {
    const cache = new ItemCache();
    const first = create_item(1, { src: "同文" });
    cache.replace([first, create_item(2, { src: "同文", status: "RULE_SKIPPED" })]);
    expect(cache.readWriteScope([1])).toEqual([1]);
    const delta = (records: ProjectItemPublicRecord[]) =>
      cache.applyChange({ mode: "delta", records: records });
    delta([create_item(2, { src: "同文", status: "PROCESSED" })]);
    expect(cache.readWriteScope([1])).toEqual([1, 2]);
    delta([create_item(3, { src: "同文" })]);
    expect(cache.readWriteScope([1])).toEqual([1, 2, 3]);
    delta([create_item(2, { src: "异文" })]);
    expect(cache.readWriteScope([1])).toEqual([1, 3]);
    cache.replace(cache.readItems().filter((item) => item.item_id !== 3));
    expect(cache.readWriteScope([1])).toEqual([1]);
    cache.replace([first, create_item(4, { src: "同文" })]);
    expect(cache.readWriteScope([1])).toEqual([1, 4]);
    cache.clear();
    expect(cache.readWriteScope([1])).toEqual([1]);
  });

  it("按 item id 和插入顺序维护克隆后的条目索引", () => {
    const cache = new ItemCache();

    cache.replace([
      create_item(1, { file_path: "a.txt", src: "A" }),
      create_item(2, { file_path: "b.txt", src: "B" }),
    ]);
    const first = cache.readItems()[0];
    if (first !== undefined) {
      first["src"] = "changed";
    }

    expect(cache.size()).toBe(2);
    expect(cache.readItem(1)).toMatchObject({ item_id: 1, file_path: "a.txt", src: "A" });
    expect(cache.readItems().map((item) => item["item_id"])).toEqual([1, 2]);
  });

  it("规范行增量更新译文并保留顺序与文件元数据", () => {
    const cache = new ItemCache();
    cache.replace([
      create_item(1, { file_path: "a.txt", src: "A" }),
      create_item(2, { file_path: "a.txt", src: "B" }),
      create_item(3, { file_path: "b.txt", src: "C" }),
    ]);

    cache.applyChange({
      mode: "delta",
      records: [
        create_item(1, { file_path: "a.txt", src: "A", dst: "译文 A", status: "PROCESSED" }),
      ],
    });
    cache.applyChange({
      mode: "delta",
      records: [
        create_item(3, { file_path: "c.txt", src: "C", dst: "译文 C" }),
        create_item(4, { file_path: "c.txt", src: "D", dst: "译文 D" }),
      ],
    });

    expect(cache.readItems().map((item) => item["item_id"])).toEqual([1, 2, 3, 4]);
    expect(cache.readItem(1)?.file_path).toBe("a.txt");
    expect(cache.readItem(1)).toMatchObject({
      item_id: 1,
      file_path: "a.txt",
      src: "A",
      dst: "译文 A",
      status: "PROCESSED",
    });
  });
});

/** 默认文本条目只覆盖用例需要变化的字段。 */
function create_item(
  item_id: number,
  overrides: Partial<ProjectItemPublicRecord> = {},
): ProjectItemPublicRecord {
  return {
    item_id,
    src: "",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: item_id,
    file_type: "TXT",
    file_path: "",
    status: "NONE",
    skip_internal_filter: false,
    ...overrides,
  };
}
