import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { NativeFs, default_native_fs } from "../../native/native-fs";
import type { GlossaryApplication } from "../../shared/quality/glossary";
import type {
  ProofreadingEvaluatedRecord,
  ProofreadingWarning,
} from "../../shared/proofreading/proofreading-types";
import {
  PROOFREADING_QUERY_CACHE_DISK_LIMIT_BYTES,
  PROOFREADING_QUERY_CACHE_SCHEMA_VERSION,
  ProofreadingQueryCache,
  type ProofreadingQueryCacheIdentity,
} from "./proofreading-query-cache";

const cleanup_roots: string[] = [];
const open_caches: ProofreadingQueryCache[] = [];

/** 测试用 WAL 读数替身：只替换 `stat`，仍使用真实文件系统与其他 NativeFs 行为。 */
class WalSizeOverrideNativeFs extends NativeFs {
  public wal_size_override: number | null = null;
  public wal_size_reads = 0; // 正数表示剩余替换次数，-1 表示一直替换。

  public override stat(target_path: string): ReturnType<NativeFs["stat"]> {
    if (
      this.wal_size_override !== null &&
      target_path.endsWith("-wal") &&
      (this.wal_size_reads === -1 || this.wal_size_reads > 0)
    ) {
      if (this.wal_size_reads > 0) this.wal_size_reads -= 1;
      return { size: this.wal_size_override } as ReturnType<NativeFs["stat"]>;
    }
    return super.stat(target_path);
  }
}

/** 测试用绝对磁盘读数替身：只替换主库文件大小，避免写入真实 448 MiB 才能触发上限。 */
class DiskSizeOverrideNativeFs extends NativeFs {
  public main_size_override: number | null = null;

  public override stat(target_path: string): ReturnType<NativeFs["stat"]> {
    if (this.main_size_override !== null && path.basename(target_path) === "cache.sqlite") {
      return { size: this.main_size_override } as ReturnType<NativeFs["stat"]>;
    }
    return super.stat(target_path);
  }
}

function create_temp_dir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-query-cache-"));
  cleanup_roots.push(root);
  return root;
}

function create_identity(session = "s1", revision = 1): ProofreadingQueryCacheIdentity {
  return { session_key: session, identity_json: JSON.stringify({ revision }) };
}

function create_item(args: {
  item_id: number;
  status?: string;
  warnings?: ProofreadingWarning[];
  glossary_applications?: GlossaryApplication[];
  source_blank?: boolean;
}): ProofreadingEvaluatedRecord {
  return {
    item_id: args.item_id,
    file_path: "a.txt",
    internal_file_path: null,
    row_number: args.item_id,
    status: args.status ?? "PROCESSED",
    file_type: "TXT",
    source_blank: args.source_blank ?? false,
    warnings: args.warnings ?? [],
    glossary_applications: args.glossary_applications ?? [],
  };
}

function create_cache(
  directory: string,
  identity: ProofreadingQueryCacheIdentity = create_identity(),
  signal?: AbortSignal,
  native_fs: NativeFs = default_native_fs,
): ProofreadingQueryCache {
  const cache = new ProofreadingQueryCache({
    directory,
    identity,
    native_fs,
    ...(signal === undefined ? {} : { signal }),
  });
  open_caches.push(cache);
  return cache;
}

/** 机制测试需要观察连接级事务状态与注入磁盘错误；生产代码仍保持连接私有。 */
function connection(cache: ProofreadingQueryCache): DatabaseSync {
  return (cache as unknown as { db: DatabaseSync }).db;
}

/** 写入并发布一代，返回 generation_id。 */
function publish_full(
  cache: ProofreadingQueryCache,
  identity: ProofreadingQueryCacheIdentity,
  items: ProofreadingEvaluatedRecord[],
): string {
  const generation_id = cache.begin_generation(identity);
  cache.write_batch({
    generation_id,
    sequence: 0,
    identity,
    batch: { items },
  });
  cache.publish({ generation_id, expected_total: items.length, identity });
  return generation_id;
}

afterEach(() => {
  for (const cache of open_caches.splice(0)) {
    try {
      cache.close();
    } catch {
      // 已关闭或已失效的连接无需在测试收尾中再报错。
    }
  }
  for (const root of cleanup_roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("ProofreadingQueryCache", () => {
  it("建库写入冻结 schema 版本、会话身份与 PRAGMA", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const cache = create_cache(dir, identity);

    expect(cache.read_status()).toEqual({
      schema_version: PROOFREADING_QUERY_CACHE_SCHEMA_VERSION,
      session_key: identity.session_key,
      identity_json: identity.identity_json,
      state: "empty",
      active_generation: null,
      item_count: 0,
      batch_count: 0,
    });

    const db = connection(cache);
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(db.prepare("PRAGMA page_size").get()?.page_size).toBe(4096);
    expect(db.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint).toBe(1000);
    expect(db.prepare("PRAGMA cache_size").get()?.cache_size).toBe(-16384);
    expect(db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(5000);
    expect(db.prepare("PRAGMA journal_size_limit").get()?.journal_size_limit).toBe(
      64 * 1024 * 1024,
    );
  });

  it("版本不符即删库重建，不复用旧内容", () => {
    const dir = create_temp_dir();
    const file = path.join(dir, "cache.sqlite");
    using db = new DatabaseSync(file);
    db.exec("PRAGMA user_version=999");
    db.exec("CREATE TABLE stale (x INTEGER)");
    db.exec("INSERT INTO stale VALUES (42)");
    db.close();

    const cache = create_cache(dir, create_identity());
    expect(cache.read_status().schema_version).toBe(PROOFREADING_QUERY_CACHE_SCHEMA_VERSION);
    using opened = new DatabaseSync(file);
    expect(
      opened.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'stale'").get()
        ?.count,
    ).toBe(0);
  });

  it("会话身份不符即重建为空，不把旧代当当前身份", () => {
    const dir = create_temp_dir();
    const first = create_cache(dir, create_identity("s1"));
    publish_full(first, create_identity("s1"), [create_item({ item_id: 1 })]);
    expect(first.read_status().active_generation).not.toBeNull();
    first.close();

    const second = create_cache(dir, create_identity("s2"));
    expect(second.read_status()).toMatchObject({
      session_key: "s2",
      state: "empty",
      active_generation: null,
    });
  });

  it("同一会话可用新评估身份构建候选代，发布后才切换活动代与身份", () => {
    const dir = create_temp_dir();
    const revision_1 = create_identity("s1", 1);
    const revision_2 = create_identity("s1", 2);
    const cache = create_cache(dir, revision_1);
    const first = publish_full(cache, revision_1, [create_item({ item_id: 1 })]);

    const candidate = cache.begin_generation(revision_2);
    expect(cache.read_status()).toMatchObject({
      state: "building",
      active_generation: first,
      identity_json: revision_1.identity_json,
    });
    cache.write_batch({
      generation_id: candidate,
      sequence: 0,
      identity: revision_2,
      batch: { items: [create_item({ item_id: 2 })] },
    });
    cache.publish({ generation_id: candidate, expected_total: 1, identity: revision_2 });

    expect(cache.read_status()).toMatchObject({
      state: "active",
      active_generation: candidate,
      identity_json: revision_2.identity_json,
    });
    expect(cache.read_item(first, 1)).not.toBeNull(); // retired 代等待使用者结算
    expect(cache.read_item(candidate, 2)).not.toBeNull();
  });

  it("候选批次必须携带候选自身身份，不能拿新身份写旧候选", () => {
    const dir = create_temp_dir();
    const revision_1 = create_identity("s1", 1);
    const revision_2 = create_identity("s1", 2);
    const cache = create_cache(dir, revision_1);
    const generation_id = cache.begin_generation(revision_1);

    expect(() =>
      cache.write_batch({
        generation_id,
        sequence: 0,
        identity: revision_2,
        batch: { items: [create_item({ item_id: 1 })] },
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "runtime.internal_invariant",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_generation_identity_mismatch",
        }),
      }),
    );

    cache.write_batch({
      generation_id,
      sequence: 0,
      identity: revision_1,
      batch: { items: [create_item({ item_id: 1 })] },
    });
    expect(cache.read_item(generation_id, 1)).not.toBeNull();
  });

  it("发布失败、发布前取消与迟到批次都不改变活动代", () => {
    const dir = create_temp_dir();
    const revision_1 = create_identity("s1", 1);
    const revision_2 = create_identity("s1", 2);
    const cache = create_cache(dir, revision_1);
    const active = publish_full(cache, revision_1, [create_item({ item_id: 1 })]);

    const failed = cache.begin_generation(revision_2);
    cache.write_batch({
      generation_id: failed,
      sequence: 0,
      identity: revision_2,
      batch: { items: [create_item({ item_id: 2 })] },
    });
    expect(() =>
      cache.publish({ generation_id: failed, expected_total: 2, identity: revision_2 }),
    ).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_item_count_mismatch",
        }),
      }),
    );
    expect(cache.read_status().active_generation).toBe(active);
    expect(cache.read_item(failed, 2)).not.toBeNull();
    cache.discard_generation(failed);

    const cancelled = cache.begin_generation(revision_2);
    cache.write_batch({
      generation_id: cancelled,
      sequence: 0,
      identity: revision_2,
      batch: { items: [create_item({ item_id: 3 })] },
    });
    const controller = new AbortController();
    controller.abort();
    expect(() =>
      cache.publish({
        generation_id: cancelled,
        expected_total: 1,
        identity: revision_2,
        signal: controller.signal,
      }),
    ).toThrow();
    expect(cache.read_status().active_generation).toBe(active);
    cache.discard_generation(cancelled);

    // 候选已丢弃后的迟到批次只被拒绝，活动代仍可读。
    expect(() =>
      cache.write_batch({
        generation_id: cancelled,
        sequence: 0,
        identity: revision_2,
        batch: { items: [create_item({ item_id: 4 })] },
      }),
    ).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_generation_not_building",
        }),
      }),
    );
    expect(cache.read_item(active, 1)).not.toBeNull();
  });

  it("批次边界取消保留已写批次，活动代保持可读", () => {
    const dir = create_temp_dir();
    const revision_1 = create_identity("s1", 1);
    const revision_2 = create_identity("s1", 2);
    const cache = create_cache(dir, revision_1);
    const active = publish_full(cache, revision_1, [create_item({ item_id: 1 })]);

    const candidate = cache.begin_generation(revision_2);
    cache.write_batch({
      generation_id: candidate,
      sequence: 0,
      identity: revision_2,
      batch: { items: [create_item({ item_id: 2 })] },
    });
    const controller = new AbortController();
    controller.abort();
    expect(() =>
      cache.write_batch({
        generation_id: candidate,
        sequence: 1,
        identity: revision_2,
        batch: { items: [create_item({ item_id: 3 })] },
        signal: controller.signal,
      }),
    ).toThrow();
    expect(cache.read_item(candidate, 2)).not.toBeNull();
    expect(cache.read_item(candidate, 3)).toBeNull();
    expect(cache.read_item(active, 1)).not.toBeNull();

    cache.discard_generation(candidate);
    expect(cache.read_item(candidate, 2)).toBeNull();
    expect(cache.read_item(active, 1)).not.toBeNull();
  });

  it("事务执行失败回滚整批，批序不被推进且活动代不受影响", () => {
    const dir = create_temp_dir();
    const revision_1 = create_identity("s1", 1);
    const revision_2 = create_identity("s1", 2);
    const cache = create_cache(dir, revision_1);
    const active = publish_full(cache, revision_1, [create_item({ item_id: 1 })]);
    const candidate = cache.begin_generation(revision_2);

    expect(() =>
      cache.write_batch({
        generation_id: candidate,
        sequence: 0,
        identity: revision_2,
        batch: { items: [create_item({ item_id: 2 }), create_item({ item_id: 2 })] },
      }),
    ).toThrow();
    expect(cache.read_item(candidate, 2)).toBeNull();
    expect(cache.read_status().active_generation).toBe(active);

    // 若批序被推进，下面这个 sequence=0 会被拒绝。
    cache.write_batch({
      generation_id: candidate,
      sequence: 0,
      identity: revision_2,
      batch: { items: [create_item({ item_id: 2 })] },
    });
    expect(cache.read_item(candidate, 2)).not.toBeNull();
    expect(cache.read_item(active, 1)).not.toBeNull();
  });

  it("磁盘满映射 file.io_failed，候选整批回滚且旧活动代保持完整", () => {
    const dir = create_temp_dir();
    const revision_1 = create_identity("s1", 1);
    const revision_2 = create_identity("s1", 2);
    const cache = create_cache(dir, revision_1);
    const active = publish_full(cache, revision_1, [create_item({ item_id: 1 })]);
    const candidate = cache.begin_generation(revision_2);
    const db = connection(cache);
    const page_count = Number(db.prepare("PRAGMA page_count").get()?.page_count);
    db.exec(`PRAGMA max_page_count=${page_count + 5}`);

    const large_item = create_item({
      item_id: 2,
      warnings: [
        {
          code: "FOREIGN_CHAR_RESIDUE",
          target_field: "dst",
          fragments: ["x".repeat(300_000)],
        },
      ],
    });
    expect(() =>
      cache.write_batch({
        generation_id: candidate,
        sequence: 0,
        identity: revision_2,
        batch: { items: [large_item] },
      }),
    ).toThrowError(expect.objectContaining({ code: "file.io_failed" }));
    expect(cache.read_item(candidate, 2)).toBeNull();
    expect(cache.read_status().active_generation).toBe(active);
    expect(cache.read_item(active, 1)).not.toBeNull();

    // 恢复容量后同一候选仍可按原批序重试，证明失败批没有留下半批。
    db.exec("PRAGMA max_page_count=1000000");
    cache.write_batch({
      generation_id: candidate,
      sequence: 0,
      identity: revision_2,
      batch: { items: [create_item({ item_id: 2 })] },
    });
    expect(cache.read_item(candidate, 2)).not.toBeNull();
  });

  it("绝对磁盘上限超限时关闭并删除自有文件，抛 file.io_failed", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const native_fs = new DiskSizeOverrideNativeFs();
    native_fs.main_size_override = PROOFREADING_QUERY_CACHE_DISK_LIMIT_BYTES + 1;
    const cache = create_cache(dir, identity, undefined, native_fs);
    const generation_id = cache.begin_generation(identity);

    let failure: unknown;
    try {
      cache.write_batch({
        generation_id,
        sequence: 0,
        identity,
        batch: { items: [create_item({ item_id: 1 })] },
      });
    } catch (cause) {
      failure = cause;
    }
    expect(failure).toMatchObject({
      code: "file.io_failed",
      diagnostic_context: {
        reason: "proofreading_query_cache_disk_limit_exceeded",
        limit_bytes: PROOFREADING_QUERY_CACHE_DISK_LIMIT_BYTES,
        committed: true,
      },
    });
    const observed_bytes = (failure as { diagnostic_context: { observed_bytes: number } })
      .diagnostic_context.observed_bytes;
    expect(observed_bytes).toBeGreaterThan(PROOFREADING_QUERY_CACHE_DISK_LIMIT_BYTES);

    // 连接已关闭，三个自有文件均已删除；同一目录可以重新建库。
    expect(fs.existsSync(path.join(dir, "cache.sqlite"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "cache.sqlite-wal"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "cache.sqlite-shm"))).toBe(false);
    expect(() => cache.read_status()).toThrowError(
      expect.objectContaining({ code: "runtime.internal_invariant" }),
    );

    native_fs.main_size_override = null;
    const rebuilt = create_cache(dir, identity);
    expect(rebuilt.read_status()).toMatchObject({
      state: "empty",
      active_generation: null,
    });
  });

  it("真实锁竞争映射 database.busy，释放后可以继续构建", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const file = path.join(dir, "cache.sqlite");
    const cache = create_cache(dir, identity);
    connection(cache).exec("PRAGMA busy_timeout=50");

    const locker = new DatabaseSync(file);
    try {
      locker.exec("BEGIN IMMEDIATE");
      expect(() => cache.begin_generation(identity)).toThrowError(
        expect.objectContaining({ code: "database.busy" }),
      );
      expect(cache.read_status().state).toBe("empty");
    } finally {
      try {
        locker.exec("ROLLBACK");
      } catch {
        // 没有活动事务时无需回滚。
      }
      locker.close();
    }

    const generation_id = cache.begin_generation(identity);
    expect(cache.read_status().state).toBe("building");
    cache.discard_generation(generation_id);
    expect(cache.read_status().state).toBe("empty");
  });

  it("代预算包含 retired 代，候选唯一且回收后释放额度", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const cache = create_cache(dir, identity);
    const db = connection(cache);

    const first_candidate = cache.begin_generation(identity);
    expect(() => cache.begin_generation(identity)).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_candidate_exists",
        }),
      }),
    );
    cache.discard_generation(first_candidate);

    const first = publish_full(cache, identity, [create_item({ item_id: 1 })]);
    const second_candidate = cache.begin_generation(identity);
    expect(() => cache.begin_generation(identity)).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_generation_overflow",
        }),
      }),
    );
    cache.discard_generation(second_candidate);

    const second = publish_full(cache, identity, [create_item({ item_id: 2 })]);
    db.prepare(
      "INSERT INTO view_member (view_id, ordinal, row_id, generation_id) VALUES (?, ?, ?, ?)",
    ).run("v1", 0, "1", first);
    db.prepare(
      "INSERT INTO view_member (view_id, ordinal, row_id, generation_id) VALUES (?, ?, ?, ?)",
    ).run("v1", 1, "2", second);
    expect(() => cache.begin_generation(identity)).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_generation_overflow",
        }),
      }),
    );

    // 活动代与已结算旧代都不能被候选丢弃接口删除。
    expect(() => cache.discard_generation(first)).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_generation_not_building",
        }),
      }),
    );
    expect(() => cache.discard_generation(second)).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_generation_not_building",
        }),
      }),
    );
    expect(cache.read_item(first, 1)).not.toBeNull();
    expect(cache.read_item(second, 2)).not.toBeNull();

    expect(cache.retire_generations()).toBe(1);
    expect(cache.read_item(first, 1)).toBeNull();
    expect(cache.read_item(second, 2)).not.toBeNull();
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM view_member WHERE generation_id = ?").get(first)
        ?.count,
    ).toBe(0);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM view_member WHERE generation_id = ?").get(second)
        ?.count,
    ).toBe(1);

    const third_candidate = cache.begin_generation(identity);
    cache.discard_generation(third_candidate);
    expect(cache.read_status().active_generation).toBe(second);
  });

  it("缺批/重复批/乱序批按批序拒绝，活动代保持可读", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const cache = create_cache(dir, identity);
    const active = publish_full(cache, identity, [create_item({ item_id: 1 })]);
    const generation_id = cache.begin_generation(identity);

    expect(() =>
      cache.write_batch({
        generation_id,
        sequence: 1,
        identity,
        batch: { items: [create_item({ item_id: 2 })] },
      }),
    ).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_batch_sequence_mismatch",
        }),
      }),
    );
    expect(cache.read_item(generation_id, 2)).toBeNull();

    cache.write_batch({
      generation_id,
      sequence: 0,
      identity,
      batch: { items: [create_item({ item_id: 2 })] },
    });
    expect(() =>
      cache.write_batch({
        generation_id,
        sequence: 0,
        identity,
        batch: { items: [create_item({ item_id: 3 })] },
      }),
    ).toThrowError(
      expect.objectContaining({
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_batch_sequence_mismatch",
        }),
      }),
    );
    expect(cache.read_status().active_generation).toBe(active);
    expect(cache.read_item(active, 1)).not.toBeNull();
  });

  it("稀疏警告与术语应用无损还原，含健康条目与空证据", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const cache = create_cache(dir, identity);
    const warning: ProofreadingWarning = {
      code: "FOREIGN_CHAR_RESIDUE",
      target_field: "dst",
      fragments: ["かな"],
    };
    const punctuation: ProofreadingWarning = {
      code: "PUNCTUATION_MISMATCH",
      target_field: "dst",
    };
    const glossary: GlossaryApplication = {
      entry_id: "hp",
      src: "HP",
      dst: "生命值",
      case_sensitive: false,
      fields: [{ source_field: "src", target_field: "dst", applied: false }],
    };
    const items = [
      create_item({
        item_id: 1,
        warnings: [punctuation, warning], // 详情保留输入顺序，代码列按统一词表顺序
        glossary_applications: [glossary],
      }),
      create_item({ item_id: 2 }), // 健康条目：无警告、无术语
    ];
    const generation_id = publish_full(cache, identity, items);

    const stored = cache.read_item(generation_id, 1);
    expect(stored?.warnings).toEqual([punctuation, warning]);
    expect(stored?.glossary_applications).toEqual([glossary]);
    expect(stored?.warning_codes).toEqual(["FOREIGN_CHAR_RESIDUE", "PUNCTUATION_MISMATCH"]);
    expect(stored?.has_glossary_miss).toBe(true);
    expect(stored?.outcome_codes).toEqual(["FOREIGN_CHAR_RESIDUE", "PUNCTUATION_MISMATCH"]);

    const healthy = cache.read_item(generation_id, 2);
    expect(healthy?.warnings).toEqual([]);
    expect(healthy?.glossary_applications).toEqual([]);
    expect(healthy?.outcome_codes).toEqual(["NO_WARNING"]);
    expect(healthy?.has_glossary_miss).toBe(false);
  });

  it("单条增量重写评估行，并可在同一事务内切换到新评估身份", () => {
    const dir = create_temp_dir();
    const revision_1 = create_identity("s1", 1);
    const revision_2 = create_identity("s1", 2);
    const cache = create_cache(dir, revision_1);
    const warning: ProofreadingWarning = {
      code: "PUNCTUATION_MISMATCH",
      target_field: "dst",
    };
    const generation_id = publish_full(cache, revision_1, [
      create_item({ item_id: 1, warnings: [warning] }),
    ]);
    expect(cache.read_item(generation_id, 1)?.warning_codes).toEqual(["PUNCTUATION_MISMATCH"]);

    cache.apply_item_delta({
      expected_identity: revision_1,
      identity: revision_2,
      item: create_item({ item_id: 1, status: "EXCLUDED" }),
    });
    const updated = cache.read_item(generation_id, 1);
    expect(updated?.warnings).toEqual([]);
    expect(updated?.warning_codes).toEqual([]);
    expect(updated?.outcome_codes).toEqual(["EXCLUDED"]);
    expect(cache.read_status().item_count).toBe(1); // 已有行不重复计数
    expect(cache.read_status().identity_json).toBe(revision_2.identity_json);

    // 旧身份已经失效，迟到增量不能把身份写回旧值。
    expect(() =>
      cache.apply_item_delta({
        expected_identity: revision_1,
        identity: revision_2,
        item: create_item({ item_id: 1 }),
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "request.validation_failed",
        diagnostic_context: expect.objectContaining({ reason: "stale_proofreading_query_cache" }),
      }),
    );
  });

  it("close_and_remove 只清理实例拥有的文件和空目录", async () => {
    const root = create_temp_dir();
    const directory = path.join(root, "owned");
    const sibling = path.join(root, "sibling");
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "keep.txt"), "keep");
    const cache = create_cache(directory, create_identity());
    publish_full(cache, create_identity(), [create_item({ item_id: 1 })]);
    fs.writeFileSync(path.join(directory, "keep.txt"), "keep");

    await cache.close_and_remove();
    expect(fs.existsSync(path.join(directory, "cache.sqlite"))).toBe(false);
    expect(fs.existsSync(path.join(directory, "cache.sqlite-wal"))).toBe(false);
    expect(fs.existsSync(path.join(directory, "keep.txt"))).toBe(true);
    expect(fs.existsSync(path.join(sibling, "keep.txt"))).toBe(true);
    expect(fs.existsSync(directory)).toBe(true); // 非空目录不递归删除

    fs.rmSync(path.join(directory, "keep.txt"));
    await cache.close_and_remove();
    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.existsSync(sibling)).toBe(true);
    expect(() => cache.read_status()).toThrowError(
      expect.objectContaining({ code: "runtime.internal_invariant" }),
    );
  });

  it("checkpoint 失败仍关闭连接，后续 close 可重试", () => {
    const dir = create_temp_dir();
    const cache = create_cache(dir, create_identity());
    const db = connection(cache);
    const original_exec = db.exec.bind(db);
    let fail_checkpoint = true;
    db.exec = ((sql: string) => {
      if (fail_checkpoint && sql.includes("wal_checkpoint")) {
        fail_checkpoint = false;
        throw new Error("injected checkpoint failure");
      }
      return original_exec(sql);
    }) as typeof db.exec;

    expect(() => cache.close()).toThrow();
    expect(db.isOpen).toBe(false);
    expect(() => cache.close()).not.toThrow();
  });

  it("关闭失败保留可重试状态，重试成功后才算关闭", () => {
    const dir = create_temp_dir();
    const cache = create_cache(dir, create_identity());
    const db = connection(cache);
    const original_close = db.close.bind(db);
    let fail_close = true;
    db.close = (() => {
      if (fail_close) {
        fail_close = false;
        throw new Error("injected close failure");
      }
      original_close();
    }) as typeof db.close;

    expect(() => cache.close()).toThrow();
    expect(db.isOpen).toBe(true);
    expect(() => cache.close()).not.toThrow();
    expect(db.isOpen).toBe(false);
  });

  it("WAL 超过观察上限时主动 checkpoint 并继续写入", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const native_fs = new WalSizeOverrideNativeFs();
    native_fs.wal_size_override = 64 * 1024 * 1024 + 1;
    native_fs.wal_size_reads = 1;
    const cache = create_cache(dir, identity, undefined, native_fs);
    const generation_id = cache.begin_generation(identity);

    cache.write_batch({
      generation_id,
      sequence: 0,
      identity,
      batch: { items: [create_item({ item_id: 1 })] },
    });

    expect(native_fs.wal_size_reads).toBe(0); // 超限读 + checkpoint 后复读
    expect(cache.read_item(generation_id, 1)).not.toBeNull();
    const wal_path = path.join(dir, "cache.sqlite-wal");
    expect(fs.existsSync(wal_path) ? fs.statSync(wal_path).size : 0).toBeLessThanOrEqual(
      64 * 1024 * 1024,
    );
  });

  it("checkpoint 后仍超过观察上限时有界失败，已提交数据不回滚", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const native_fs = new WalSizeOverrideNativeFs();
    native_fs.wal_size_override = 64 * 1024 * 1024 + 1;
    native_fs.wal_size_reads = 2;
    const cache = create_cache(dir, identity, undefined, native_fs);
    const generation_id = cache.begin_generation(identity);

    expect(() =>
      cache.write_batch({
        generation_id,
        sequence: 0,
        identity,
        batch: { items: [create_item({ item_id: 1 })] },
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "runtime.internal_invariant",
        diagnostic_context: expect.objectContaining({
          reason: "proofreading_query_cache_wal_over_limit",
          committed: true,
        }),
      }),
    );
    expect(cache.read_item(generation_id, 1)).not.toBeNull();
  });

  it("checkpoint 被读事务阻塞时映射 database.busy，并保留已提交批次", () => {
    const dir = create_temp_dir();
    const identity = create_identity();
    const native_fs = new WalSizeOverrideNativeFs();
    native_fs.wal_size_override = 64 * 1024 * 1024 + 1;
    native_fs.wal_size_reads = 1;
    const cache = create_cache(dir, identity, undefined, native_fs);
    connection(cache).exec("PRAGMA busy_timeout=50"); // 让被阻塞的 checkpoint 快速返回，不等待生产 5 秒上限。
    const generation_id = cache.begin_generation(identity);
    const reader = new DatabaseSync(path.join(dir, "cache.sqlite"));
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) AS count FROM cache_meta").get();

      expect(() =>
        cache.write_batch({
          generation_id,
          sequence: 0,
          identity,
          batch: { items: [create_item({ item_id: 1 })] },
        }),
      ).toThrowError(
        expect.objectContaining({
          code: "database.busy",
          diagnostic_context: expect.objectContaining({ committed: true }),
        }),
      );
      expect(cache.read_item(generation_id, 1)).not.toBeNull();
    } finally {
      try {
        reader.exec("COMMIT");
      } catch {
        // 读取失败时事务可能已经结束。
      }
      reader.close();
    }
  });

  it("构造时批次边界取消：已取消信号在建库前中止", () => {
    const dir = create_temp_dir();
    const controller = new AbortController();
    controller.abort();
    expect(() => create_cache(dir, create_identity(), controller.signal)).toThrow();
  });

  it("损坏文件按可观察错误上抛，不静默重写", () => {
    const dir = create_temp_dir();
    fs.writeFileSync(path.join(dir, "cache.sqlite"), "not a sqlite database");
    expect(() => create_cache(dir, create_identity())).toThrowError(
      expect.objectContaining({
        code: "file.invalid_structure",
      }),
    );
  });
});
