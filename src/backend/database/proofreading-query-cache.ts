import { DatabaseSync } from "node:sqlite";
import path from "node:path";

import { AppError, is_app_error } from "../../shared/error";
import type { GlossaryApplication } from "../../shared/quality/glossary";
import {
  read_proofreading_warning_codes,
  resolve_proofreading_outcomes,
  type ProofreadingEvaluatedRecord,
  type ProofreadingWarning,
} from "../../shared/proofreading/proofreading-types";
import { random_id } from "../../shared/utils/identifier";
import type { NativeFs } from "../../native/native-fs";
import { database_error } from "./database-error";

/**
 * Q3 v1 查询缓存机制与 `448 MiB` 磁盘上限证据；不接入生产查询路径。
 * 当前生产会话见 `proofreading-query-session.ts`，本模块与其测试保留独立回归。
 */

/**
 * 候选 schema 版本：查询缓存可删除重建，不是事实源；版本不符即删库重建，不做迁移兼容（Q3 D4）。
 */
export const PROOFREADING_QUERY_CACHE_SCHEMA_VERSION = 1;

/** 单批写入预算（Q3 D6 冻结值）：条数与估算字节上限，超长单条由调用方按既有预算规则处理。 */
export type ProofreadingQueryCacheBudget = Readonly<{
  max_items: number;
  max_bytes: number;
}>;

export const PROOFREADING_QUERY_CACHE_BUDGET: ProofreadingQueryCacheBudget = Object.freeze({
  max_items: 20_000,
  max_bytes: 16 * 1024 * 1024,
});

/**
 * 会话缓存文件的绝对磁盘上限（Q3 D6 实测回填）：按每会话一个缓存文件、
 * 覆盖 `1 active + 1 building/retired` 两代状态冻结。
 *
 * 实测两代主库文件高水位 `355,450,880` 字节；加 `64 MiB` WAL 与
 * SHM 余量（实测 SHM 高水位 `360,448` 字节）后约 `403.3 MiB`，
 * 向上取整到 64 MiB 边界即 `448 MiB`。
 */
export const PROOFREADING_QUERY_CACHE_DISK_LIMIT_BYTES = 448 * 1024 * 1024;

/** 缓存文件与 WAL 副文件由本类唯一拥有，清理时只删这三项（Q3 D1）。 */
const CACHE_FILE_NAME = "cache.sqlite";
const WAL_SUFFIXES = ["-wal", "-shm"] as const;
const BUSY_TIMEOUT_MS = 5_000;
const PAGE_SIZE = 4_096;
const PAGE_CACHE_BYTES = 16 * 1024 * 1024;
const WAL_AUTOCHECKPOINT_PAGES = 1_000;
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024; // Q3 D6 冻结的 WAL 观察上限。
const MAX_GENERATIONS = 2; // 1 active + 1 building/retired；旧代结算并回收后才释放额度。

// SQLite 扩展码低八位为主码；IO/满/权限/损坏与锁竞争分别映射公开错误码（Q3 D5）。
const SQLITE_PRIMARY_CODE_MASK = 0xff;
const SQLITE_IOERR = 10;
const SQLITE_FULL = 13;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;
const SQLITE_CORRUPT = 11;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const SQLITE_PERM = 3;

/** PRAGMA / SQL 文本集中为冻结数据，避免调用点拼接结构语句。 */
const SQL = Object.freeze({
  pragma: `PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA page_size=${PAGE_SIZE};
PRAGMA cache_size=${-PAGE_CACHE_BYTES / 1024};
PRAGMA busy_timeout=${BUSY_TIMEOUT_MS};
PRAGMA wal_autocheckpoint=${WAL_AUTOCHECKPOINT_PAGES};
PRAGMA journal_size_limit=${WAL_SIZE_LIMIT_BYTES};`,
  create_schema: `CREATE TABLE IF NOT EXISTS cache_meta (
    schema_version INTEGER NOT NULL,
    session_key TEXT NOT NULL,
    identity_json TEXT NOT NULL,
    active_generation TEXT,
    state TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS generation (
    generation_id TEXT PRIMARY KEY,
    identity_json TEXT NOT NULL,
    state TEXT NOT NULL,
    item_count INTEGER NOT NULL,
    batch_count INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS item_projection (
    generation_id TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    file_path TEXT NOT NULL,
    internal_file_path TEXT,
    row_number INTEGER NOT NULL,
    status TEXT NOT NULL,
    file_type TEXT NOT NULL,
    source_blank INTEGER NOT NULL,
    natural_ordinal INTEGER NOT NULL,
    PRIMARY KEY (generation_id, item_id)
  );
  CREATE TABLE IF NOT EXISTS evaluation (
    generation_id TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    outcome_codes TEXT NOT NULL,
    warning_codes TEXT NOT NULL,
    has_glossary_miss INTEGER NOT NULL,
    PRIMARY KEY (generation_id, item_id)
  );
  CREATE TABLE IF NOT EXISTS warning_detail (
    generation_id TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (generation_id, item_id, ordinal)
  );
  CREATE TABLE IF NOT EXISTS glossary_application (
    generation_id TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (generation_id, item_id, ordinal)
  );
  CREATE TABLE IF NOT EXISTS view_member (
    view_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    row_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    PRIMARY KEY (view_id, ordinal),
    UNIQUE (view_id, row_id)
  );`,
  insert_item_projection: `INSERT INTO item_projection
    (generation_id, item_id, file_path, internal_file_path, row_number, status, file_type, source_blank, natural_ordinal)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  insert_evaluation: `INSERT INTO evaluation
    (generation_id, item_id, outcome_codes, warning_codes, has_glossary_miss)
    VALUES (?, ?, ?, ?, ?)`,
  insert_warning_detail: `INSERT INTO warning_detail (generation_id, item_id, ordinal, payload_json) VALUES (?, ?, ?, ?)`,
  insert_glossary_application: `INSERT INTO glossary_application (generation_id, item_id, ordinal, payload_json) VALUES (?, ?, ?, ?)`,
});

export type ProofreadingQueryCacheGenerationState =
  | "building"
  | "active"
  | "retired"
  | "unavailable";

export type ProofreadingQueryCacheStatus = Readonly<{
  schema_version: number;
  session_key: string;
  identity_json: string;
  state: ProofreadingQueryCacheGenerationState | "empty";
  active_generation: string | null;
  item_count: number;
  batch_count: number;
}>;

/** 一批待写入的评估事实；正文和姓名不进入查询缓存。 */
export type ProofreadingQueryCacheBatch = Readonly<{
  items: readonly ProofreadingEvaluatedRecord[];
}>;

/**
 * 会话身份：`session_key` 绑定文件生命周期，`identity_json` 标记一次评估。
 * 同一会话内允许用新 `identity_json` 构建候选代，发布后才切换活动身份。
 */
export type ProofreadingQueryCacheIdentity = Readonly<{
  session_key: string;
  identity_json: string;
}>;

type ProofreadingQueryCacheGeneration = Readonly<{
  identity_json: string;
  state: ProofreadingQueryCacheGenerationState;
  item_count: number;
  batch_count: number;
}>;

type ShutdownOutcome = Readonly<{
  checkpoint_error: unknown | null;
  close_error: unknown | null;
  closed: boolean;
}>;

function read_string(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function read_number(value: unknown, fallback: number): number {
  return typeof value === "number" || typeof value === "bigint" ? Number(value) : fallback;
}

/** 把评估事实投影为可无损还原的紧凑行；稀疏详情只写入非空证据。 */
function project_item(item: ProofreadingEvaluatedRecord) {
  const outcomes = resolve_proofreading_outcomes(item);
  const warning_codes = read_proofreading_warning_codes(item.warnings);
  const has_glossary_miss = item.glossary_applications.some((application) =>
    application.fields.some((field) => !field.applied),
  );
  return {
    item_id: item.item_id,
    file_path: item.file_path,
    internal_file_path: item.internal_file_path,
    row_number: item.row_number,
    status: item.status,
    file_type: item.file_type,
    source_blank: item.source_blank ? 1 : 0,
    outcome_codes: JSON.stringify(outcomes),
    warning_codes: JSON.stringify(warning_codes),
    has_glossary_miss: has_glossary_miss ? 1 : 0,
    warnings: item.warnings as readonly ProofreadingWarning[],
    glossary_applications: item.glossary_applications as readonly GlossaryApplication[],
  };
}

/**
 * 每工程会话专用的磁盘 SQLite 查询缓存（Q3 机制模块）。
 *
 * 责任边界：只拥有构造目录下的 `cache.sqlite` 与 `-wal`/`-shm`，以及文件内的
 * 评估代、投影、稀疏证据和视图成员；不读也不写 `.lg`，不持有正文，不接生产 reader。
 * 正文仍以 `ItemCache`/`.lg` 为权威。
 *
 * 身份边界：文件生命周期绑定 `session_key`；每个评估代保存自己的 `identity_json`。
 * 同一会话内可用新评估身份构建候选代，发布事务完成后才切换活动代与活动身份。
 *
 * 连接策略（Q3 D2）：会话内单一长连接、单一同步写入口；同步 SQL 执行中不检查取消，
 * 取消点只在批次入口与发布事务前，由调用方逐批传入 `signal`。
 */
export class ProofreadingQueryCache {
  private readonly db: DatabaseSync;
  private readonly directory: string;
  private readonly file_path: string;
  private readonly session_key: string;
  private readonly native_fs: NativeFs;
  private readonly budget: ProofreadingQueryCacheBudget;

  public constructor(options: {
    directory: string;
    identity: ProofreadingQueryCacheIdentity;
    native_fs: NativeFs;
    budget?: ProofreadingQueryCacheBudget;
    signal?: AbortSignal;
  }) {
    this.native_fs = options.native_fs;
    this.budget = options.budget ?? PROOFREADING_QUERY_CACHE_BUDGET;
    this.session_key = options.identity.session_key;
    this.directory = options.directory;
    this.file_path = path.join(options.directory, CACHE_FILE_NAME);
    this.native_fs.make_dir(options.directory);
    this.db = this.open_existing_or_rebuild(options.identity, options.signal);
  }

  /**
   * 只在确定可安全重建时删库重建（Q3 D4）：文件不存在、schema 版本不符、
   * `cache_meta` 缺失或会话身份不符。损坏、磁盘满、锁、权限等异常一律包装上抛，
   * 不静默重写文件（§4.3、Q3 D5）。
   */
  private open_existing_or_rebuild(
    identity: ProofreadingQueryCacheIdentity,
    signal?: AbortSignal,
  ): DatabaseSync {
    signal?.throwIfAborted();
    if (!this.native_fs.exists(this.file_path)) return this.rebuild(identity, signal);

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.native_fs.to_native_path(this.file_path), {
        timeout: BUSY_TIMEOUT_MS,
      });
      this.configure(db);
      const version = read_number(db.prepare("PRAGMA user_version").get()?.user_version, -1);
      if (version !== PROOFREADING_QUERY_CACHE_SCHEMA_VERSION) {
        // 版本不符：确定可重建，不读可能不存在的业务表。
        db.close();
        db = null;
        return this.rebuild(identity, signal);
      }
      const has_meta = read_number(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'cache_meta'",
          )
          .get()?.count,
        0,
      );
      const session_key =
        has_meta === 0
          ? ""
          : read_string(db.prepare("SELECT session_key FROM cache_meta").get()?.session_key, "");
      if (has_meta === 0 || session_key !== identity.session_key) {
        // meta 缺失或会话身份不符：确定可重建，先关闭连接再删库。
        db.close();
        db = null;
        return this.rebuild(identity, signal);
      }
      return db;
    } catch (cause) {
      close_preserving_cause(db);
      throw wrap_cache_error(cause, this.file_path, "open");
    }
  }

  private rebuild(identity: ProofreadingQueryCacheIdentity, signal?: AbortSignal): DatabaseSync {
    signal?.throwIfAborted();
    this.remove_owned_files("rebuild");
    let rebuilt: DatabaseSync | null = null;
    try {
      rebuilt = new DatabaseSync(this.native_fs.to_native_path(this.file_path), {
        timeout: BUSY_TIMEOUT_MS,
      });
      this.configure(rebuilt);
      this.create_schema(rebuilt, identity);
      return rebuilt;
    } catch (cause) {
      close_preserving_cause(rebuilt);
      throw wrap_cache_error(cause, this.file_path, "rebuild");
    }
  }

  /** 仅设置连接级 PRAGMA；不能在此写 user_version，否则会覆盖待判定的既有版本（Q3 D4）。 */
  private configure(db: DatabaseSync): void {
    db.exec(SQL.pragma);
    db.exec("PRAGMA foreign_keys=ON");
  }

  private create_schema(db: DatabaseSync, identity: ProofreadingQueryCacheIdentity): void {
    db.exec(SQL.create_schema);
    // user_version 只在新建/重建的 schema 上落戳：既有文件的版本留给打开路径判定。
    db.exec(`PRAGMA user_version=${PROOFREADING_QUERY_CACHE_SCHEMA_VERSION}`);
    db.prepare(
      "INSERT INTO cache_meta (schema_version, session_key, identity_json, active_generation, state) VALUES (?, ?, ?, NULL, ?)",
    ).run(
      PROOFREADING_QUERY_CACHE_SCHEMA_VERSION,
      identity.session_key,
      identity.identity_json,
      "empty",
    );
  }

  /** 只删除本类拥有的三个文件；目录中其他材料由调用方负责。 */
  private remove_owned_files(operation: string): void {
    try {
      for (const suffix of ["", ...WAL_SUFFIXES]) {
        const target = path.join(this.directory, `${CACHE_FILE_NAME}${suffix}`);
        if (this.native_fs.exists(target)) this.native_fs.unlink(target, { force: true });
      }
    } catch (cause) {
      throw new AppError("file.io_failed", {
        cause,
        diagnostic_context: { operation },
      });
    }
  }

  /** 当前缓存状态，供测试与后续 Q4 查询计划核对。 */
  public read_status(): ProofreadingQueryCacheStatus {
    this.assert_open();
    const meta = this.db
      .prepare(
        "SELECT schema_version, session_key, identity_json, active_generation, state FROM cache_meta",
      )
      .get();
    const active = read_string(meta?.active_generation, "");
    const generation =
      active === ""
        ? null
        : this.db
            .prepare("SELECT item_count, batch_count FROM generation WHERE generation_id = ?")
            .get(active);
    return {
      schema_version: read_number(meta?.schema_version, 0),
      session_key: read_string(meta?.session_key, ""),
      identity_json: read_string(meta?.identity_json, ""),
      state: read_string(meta?.state, "empty") as ProofreadingQueryCacheStatus["state"],
      active_generation: active === "" ? null : active,
      item_count:
        generation === null || generation === undefined ? 0 : read_number(generation.item_count, 0),
      batch_count:
        generation === null || generation === undefined
          ? 0
          : read_number(generation.batch_count, 0),
    };
  }

  /**
   * 开始一代未发布候选；已有 active 代保持可读。保留代（含 retired）计入两代预算，
   * 且同一时刻只允许一个候选（Q3 D6）。
   */
  public begin_generation(identity: ProofreadingQueryCacheIdentity): string {
    this.assert_open();
    this.assert_session(identity);
    const total = read_number(
      this.db.prepare("SELECT COUNT(*) AS count FROM generation").get()?.count,
      0,
    );
    if (total >= MAX_GENERATIONS) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_cache_generation_overflow" },
      });
    }
    const building = read_number(
      this.db.prepare("SELECT COUNT(*) AS count FROM generation WHERE state = 'building'").get()
        ?.count,
      0,
    );
    if (building >= 1) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_cache_candidate_exists" },
      });
    }
    const generation_id = random_id(12);
    this.run_transaction("begin_generation", () => {
      this.db
        .prepare(
          "INSERT INTO generation (generation_id, identity_json, state, item_count, batch_count) VALUES (?, ?, 'building', 0, 0)",
        )
        .run(generation_id, identity.identity_json);
      this.db.prepare("UPDATE cache_meta SET state = 'building'").run();
    });
    return generation_id;
  }

  /**
   * 追加一批评估事实。校验批序、单批预算与候选身份后，在一个短事务写入候选代；
   * 不攒完整 evaluations 数组（Q3 动作 3 背压）。`signal` 只在批次入口检查。
   */
  public write_batch(args: {
    generation_id: string;
    sequence: number;
    expected_total?: number;
    identity: ProofreadingQueryCacheIdentity;
    batch: ProofreadingQueryCacheBatch;
    signal?: AbortSignal;
  }): void {
    args.signal?.throwIfAborted();
    this.assert_open();
    this.assert_session(args.identity);
    if (!Number.isSafeInteger(args.sequence) || args.sequence < 0) {
      throw new AppError("request.validation_failed", {
        diagnostic_context: { reason: "proofreading_query_cache_invalid_sequence" },
      });
    }
    const generation = this.read_building_generation(args.generation_id, args.identity);
    if (generation.batch_count !== args.sequence) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "proofreading_query_cache_batch_sequence_mismatch",
          expected: generation.batch_count,
          received: args.sequence,
        },
      });
    }
    const items = args.batch.items;
    if (items.length > this.budget.max_items) {
      throw new AppError("request.validation_failed", {
        diagnostic_context: { reason: "proofreading_query_cache_batch_too_large" },
      });
    }
    const estimated_bytes = items.reduce(
      (sum, item) => sum + JSON.stringify(project_item(item)).length * 2,
      0,
    );
    if (estimated_bytes > this.budget.max_bytes) {
      throw new AppError("request.validation_failed", {
        diagnostic_context: { reason: "proofreading_query_cache_batch_bytes_exceeded" },
      });
    }

    this.run_transaction("write_batch", () => {
      this.write_batch_rows(args.generation_id, generation.item_count, items);
      this.db
        .prepare("UPDATE generation SET item_count = ?, batch_count = ? WHERE generation_id = ?")
        .run(generation.item_count + items.length, generation.batch_count + 1, args.generation_id);
      if (args.expected_total !== undefined) {
        const total = read_number(
          this.db
            .prepare("SELECT item_count FROM generation WHERE generation_id = ?")
            .get(args.generation_id)?.item_count,
          0,
        );
        if (total > args.expected_total) {
          throw new AppError("runtime.internal_invariant", {
            diagnostic_context: { reason: "proofreading_query_cache_total_exceeded" },
          });
        }
      }
    });
    this.maintain_wal("write_batch");
    this.enforce_disk_limit("write_batch");
  }

  private write_batch_rows(
    generation_id: string,
    base_ordinal: number,
    items: readonly ProofreadingEvaluatedRecord[],
  ): void {
    const projection = this.db.prepare(SQL.insert_item_projection);
    const evaluation = this.db.prepare(SQL.insert_evaluation);
    const warning = this.db.prepare(SQL.insert_warning_detail);
    const glossary = this.db.prepare(SQL.insert_glossary_application);
    items.forEach((item, index) => {
      const record = project_item(item);
      projection.run(
        generation_id,
        record.item_id,
        record.file_path,
        record.internal_file_path,
        record.row_number,
        record.status,
        record.file_type,
        record.source_blank,
        base_ordinal + index,
      );
      evaluation.run(
        generation_id,
        record.item_id,
        record.outcome_codes,
        record.warning_codes,
        record.has_glossary_miss,
      );
      record.warnings.forEach((detail, ordinal) => {
        warning.run(generation_id, record.item_id, ordinal, JSON.stringify(detail));
      });
      record.glossary_applications.forEach((application, ordinal) => {
        glossary.run(generation_id, record.item_id, ordinal, JSON.stringify(application));
      });
    });
  }

  /**
   * 校验总量后短事务切换活动代；旧代置 retired，不立即删除（使用者结算后回收，§4.3）。
   * `signal` 只在发布事务前检查，事务提交后不再回滚。
   */
  public publish(args: {
    generation_id: string;
    expected_total: number;
    identity: ProofreadingQueryCacheIdentity;
    signal?: AbortSignal;
  }): void {
    args.signal?.throwIfAborted();
    this.assert_open();
    this.assert_session(args.identity);
    const generation = this.read_building_generation(args.generation_id, args.identity);
    if (generation.item_count !== args.expected_total) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "proofreading_query_cache_item_count_mismatch",
          actual: generation.item_count,
          expected: args.expected_total,
        },
      });
    }
    const status = this.read_status();
    this.run_transaction("publish", () => {
      if (status.active_generation !== null) {
        this.db
          .prepare("UPDATE generation SET state = 'retired' WHERE generation_id = ?")
          .run(status.active_generation);
      }
      this.db
        .prepare("UPDATE generation SET state = 'active' WHERE generation_id = ?")
        .run(args.generation_id);
      this.db
        .prepare("UPDATE cache_meta SET active_generation = ?, identity_json = ?, state = 'active'")
        .run(args.generation_id, args.identity.identity_json);
    });
    this.maintain_wal("publish");
    this.enforce_disk_limit("publish");
  }

  /** 失败/取消/迟到/切工程只清候选代，active 代保持可读（发布协议第 6 条）。 */
  public discard_generation(generation_id: string): void {
    this.assert_open();
    const generation = this.read_generation(generation_id);
    if (generation === null || generation.state !== "building") {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_cache_generation_not_building" },
      });
    }
    this.run_transaction("discard_generation", () => {
      this.delete_generation_rows(generation_id);
      this.refresh_meta_state();
    });
    this.maintain_wal("discard_generation");
    this.enforce_disk_limit("discard_generation");
  }

  /**
   * 单条增量在 active 代内重写评估行 + 先删后插稀疏详情（Q3 增量协议）。
   * `expected_identity` 校验旧代身份，`identity` 是本次更新后的评估身份；
   * 两者在同一事务内完成数据与身份更新。
   */
  public apply_item_delta(args: {
    item: ProofreadingEvaluatedRecord;
    expected_identity: ProofreadingQueryCacheIdentity;
    identity: ProofreadingQueryCacheIdentity;
  }): void {
    this.assert_open();
    this.assert_session(args.expected_identity);
    this.assert_session(args.identity);
    const status = this.read_status();
    if (status.active_generation === null) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_cache_no_active_generation" },
      });
    }
    const active = status.active_generation;
    const generation = this.read_generation(active);
    if (generation === null || generation.state !== "active") {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_cache_no_active_generation" },
      });
    }
    if (generation.identity_json !== args.expected_identity.identity_json) {
      throw new AppError("request.validation_failed", {
        diagnostic_context: { reason: "stale_proofreading_query_cache" },
      });
    }
    const record = project_item(args.item);
    // natural_ordinal 沿用已有行，增量不改变自然顺序。
    const existing = this.db
      .prepare(
        "SELECT natural_ordinal FROM item_projection WHERE generation_id = ? AND item_id = ?",
      )
      .get(active, record.item_id);
    const natural_ordinal =
      existing === undefined ? status.item_count : read_number(existing.natural_ordinal, 0);
    this.run_transaction("apply_item_delta", () => {
      this.db
        .prepare("DELETE FROM item_projection WHERE generation_id = ? AND item_id = ?")
        .run(active, record.item_id);
      this.db
        .prepare("DELETE FROM evaluation WHERE generation_id = ? AND item_id = ?")
        .run(active, record.item_id);
      this.db
        .prepare("DELETE FROM warning_detail WHERE generation_id = ? AND item_id = ?")
        .run(active, record.item_id);
      this.db
        .prepare("DELETE FROM glossary_application WHERE generation_id = ? AND item_id = ?")
        .run(active, record.item_id);
      this.write_batch_rows(active, natural_ordinal, [args.item]);
      if (existing === undefined) {
        this.db
          .prepare("UPDATE generation SET item_count = item_count + 1 WHERE generation_id = ?")
          .run(active);
      }
      if (args.identity.identity_json !== args.expected_identity.identity_json) {
        this.db
          .prepare("UPDATE generation SET identity_json = ? WHERE generation_id = ?")
          .run(args.identity.identity_json, active);
        this.db
          .prepare("UPDATE cache_meta SET identity_json = ? WHERE active_generation = ?")
          .run(args.identity.identity_json, active);
      }
    });
    this.maintain_wal("apply_item_delta");
    this.enforce_disk_limit("apply_item_delta");
  }

  /** 旧代回收：调用方确认使用者结算后，才删除 retired 代的行（发布协议第 5 条）。 */
  public retire_generations(): number {
    this.assert_open();
    const retired = this.db
      .prepare("SELECT generation_id FROM generation WHERE state = 'retired'")
      .all() as { generation_id: string }[];
    if (retired.length === 0) return 0;
    this.run_transaction("retire_generations", () => {
      for (const { generation_id } of retired) {
        this.delete_generation_rows(generation_id);
      }
    });
    this.maintain_wal("retire_generations");
    this.enforce_disk_limit("retire_generations");
    return retired.length;
  }

  /** 删除单代及其附属行；调用方负责确认该代可删除。 */
  private delete_generation_rows(generation_id: string): void {
    for (const table of [
      "item_projection",
      "evaluation",
      "warning_detail",
      "glossary_application",
      "view_member",
    ]) {
      this.db.prepare(`DELETE FROM ${table} WHERE generation_id = ?`).run(generation_id);
    }
    this.db.prepare("DELETE FROM generation WHERE generation_id = ?").run(generation_id);
  }

  /** 候选结束后按活动指针与未完成候选恢复元数据状态。 */
  private refresh_meta_state(): void {
    const active = read_string(
      this.db.prepare("SELECT active_generation FROM cache_meta").get()?.active_generation,
      "",
    );
    const building = read_number(
      this.db.prepare("SELECT COUNT(*) AS count FROM generation WHERE state = 'building'").get()
        ?.count,
      0,
    );
    const state = active !== "" ? "active" : building > 0 ? "building" : "empty";
    this.db.prepare("UPDATE cache_meta SET state = ?").run(state);
  }

  /** 读取某代某条目的评估摘要与稀疏证据，供 Q3 验证无损还原；不读正文。 */
  public read_item(generation_id: string, item_id: number) {
    this.assert_open();
    const evaluation = this.db
      .prepare(
        "SELECT outcome_codes, warning_codes, has_glossary_miss FROM evaluation WHERE generation_id = ? AND item_id = ?",
      )
      .get(generation_id, item_id);
    if (evaluation === undefined) return null;
    const warnings = (
      this.db
        .prepare(
          "SELECT payload_json FROM warning_detail WHERE generation_id = ? AND item_id = ? ORDER BY ordinal",
        )
        .all(generation_id, item_id) as { payload_json: string }[]
    ).map((row) => JSON.parse(row.payload_json) as ProofreadingWarning);
    const glossary_applications = (
      this.db
        .prepare(
          "SELECT payload_json FROM glossary_application WHERE generation_id = ? AND item_id = ? ORDER BY ordinal",
        )
        .all(generation_id, item_id) as { payload_json: string }[]
    ).map((row) => JSON.parse(row.payload_json) as GlossaryApplication);
    return {
      outcome_codes: JSON.parse(read_string(evaluation.outcome_codes, "[]")) as string[],
      warning_codes: JSON.parse(read_string(evaluation.warning_codes, "[]")) as string[],
      has_glossary_miss: read_number(evaluation.has_glossary_miss, 0) === 1,
      warnings,
      glossary_applications,
    };
  }

  /**
   * 关闭：checkpoint(TRUNCATE) 后关闭连接。checkpoint 失败不阻止关闭；
   * 关闭失败时不标记完成，允许按连接实际状态重试。
   */
  public close(): void {
    const outcome = this.shutdown();
    const error = read_shutdown_error(outcome, this.file_path);
    if (error !== null) throw error;
  }

  /**
   * 会话结束：关闭后只删除本类拥有的文件和空目录；连接未确认关闭时不删文件。
   * 同目录内的调用方材料与相邻目录始终保留（§4.3、Q3 D1）。
   */
  public async close_and_remove(): Promise<void> {
    const outcome = this.shutdown();
    if (!outcome.closed) {
      throw (
        read_shutdown_error(outcome, this.file_path) ??
        new AppError("runtime.internal_invariant", {
          diagnostic_context: { reason: "proofreading_query_cache_close_failed" },
        })
      );
    }
    this.remove_owned_files("close_and_remove");
    try {
      this.native_fs.remove_empty_dir(this.directory);
    } catch (cause) {
      // 目录被调用方占用或已经不存在属于正常收尾；其他删除失败仍须上抛。
      const code =
        cause instanceof Error && "code" in cause && typeof cause.code === "string"
          ? cause.code
          : "";
      if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
        throw new AppError("file.io_failed", {
          cause,
          diagnostic_context: { operation: "close_and_remove_directory" },
        });
      }
    }
    const error = read_shutdown_error(outcome, this.file_path);
    if (error !== null) throw error;
  }

  private shutdown(): ShutdownOutcome {
    if (!this.db.isOpen) return { checkpoint_error: null, close_error: null, closed: true };
    let checkpoint_error: unknown | null = null;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (cause) {
      checkpoint_error = cause;
    }
    let close_error: unknown | null = null;
    try {
      this.db.close();
    } catch (cause) {
      close_error = cause;
    }
    return { checkpoint_error, close_error, closed: !this.db.isOpen };
  }

  /**
   * 在明确的批次/发布边界观察 WAL 文件大小；超过冻结上限时主动 checkpoint 并检查结果。
   * 调用点都在事务提交之后，失败时通过 `committed` 标记“数据已提交”。
   */
  private maintain_wal(operation: string): void {
    if (this.read_wal_size(`${operation}_wal_stat`) <= WAL_SIZE_LIMIT_BYTES) return;
    let busy = 0;
    try {
      const result = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
        | { busy?: unknown }
        | undefined;
      busy = read_number(result?.busy, 0);
    } catch (cause) {
      throw with_diagnostic(
        wrap_cache_error(cause, this.file_path, `${operation}_wal_checkpoint`),
        { committed: true },
      );
    }
    if (busy !== 0) {
      throw new AppError("database.busy", {
        diagnostic_context: { operation: `${operation}_wal_checkpoint`, committed: true },
      });
    }
    if (this.read_wal_size(`${operation}_wal_stat`) > WAL_SIZE_LIMIT_BYTES) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: {
          reason: "proofreading_query_cache_wal_over_limit",
          committed: true,
        },
      });
    }
  }

  private read_wal_size(operation: string): number {
    return this.read_file_size(`${this.file_path}-wal`, operation);
  }

  /** 读取本类拥有的单个文件；文件不存在按 0 计，读取失败按存储边界上抛。 */
  private read_file_size(target_path: string, operation: string): number {
    try {
      return this.native_fs.exists(target_path) ? this.native_fs.stat(target_path).size : 0;
    } catch (cause) {
      throw new AppError("file.io_failed", {
        cause,
        diagnostic_context: { operation, committed: true },
      });
    }
  }

  /** 主库、WAL 与 SHM 都属于本缓存文件的磁盘占用，上限按三者之和检查。 */
  private read_cache_disk_bytes(operation: string): number {
    return ["", ...WAL_SUFFIXES].reduce(
      (total, suffix) => total + this.read_file_size(`${this.file_path}${suffix}`, operation),
      0,
    );
  }

  /**
   * 绝对磁盘上限检查（Q3 D6）：超限时先 checkpoint 回收可写回的 WAL，
   * 复读仍超限则关闭连接、删除自有文件并抛 `file.io_failed`，由调用方重建。
   * 检查点位于每批/发布等已提交边界，失败诊断带 `committed: true`。
   */
  private enforce_disk_limit(operation: string): void {
    if (this.read_cache_disk_bytes(operation) <= PROOFREADING_QUERY_CACHE_DISK_LIMIT_BYTES) {
      return;
    }
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // 收尾 shutdown 会再次尝试 checkpoint；这里保留“已观测超限”的主因。
    }
    const rechecked = this.read_cache_disk_bytes(`${operation}_recheck`);
    if (rechecked <= PROOFREADING_QUERY_CACHE_DISK_LIMIT_BYTES) return;
    this.fail_disk_limit(operation, rechecked);
  }

  /** 超限后的有界收尾：连接关闭后才删文件，避免 Windows 文件锁留下半删状态。 */
  private fail_disk_limit(operation: string, observed_bytes: number): never {
    const outcome = this.shutdown();
    let cleanup_error: unknown | null = null;
    if (outcome.closed) {
      try {
        this.remove_owned_files("disk_limit");
      } catch (cause) {
        cleanup_error = cause;
      }
    }
    const causes: unknown[] = [];
    if (outcome.checkpoint_error !== null) causes.push(outcome.checkpoint_error);
    if (outcome.close_error !== null) causes.push(outcome.close_error);
    if (cleanup_error !== null) causes.push(cleanup_error);
    throw new AppError("file.io_failed", {
      ...(causes.length === 0
        ? {}
        : {
            cause:
              causes.length === 1
                ? causes[0]
                : new AggregateError(causes, "Cache disk limit cleanup failed."),
          }),
      diagnostic_context: {
        operation,
        reason: "proofreading_query_cache_disk_limit_exceeded",
        observed_bytes,
        limit_bytes: PROOFREADING_QUERY_CACHE_DISK_LIMIT_BYTES,
        committed: true,
        ...(outcome.closed ? {} : { close_failed: true }),
        ...(cleanup_error === null ? {} : { cleanup_failed: true }),
      },
    });
  }

  /**
   * 单一事务入口：BEGIN、执行与 COMMIT 都在错误边界内。SQLite 可能已自动回滚
   * （如 SQLITE_FULL），只在连接仍处于事务中时显式 ROLLBACK；回滚失败不覆盖主原因。
   */
  private run_transaction<T>(operation: string, action: () => T): T {
    this.assert_open();
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (cause) {
      throw wrap_cache_error(cause, this.file_path, operation);
    }
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (cause) {
      if (this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK");
        } catch (rollback_error) {
          throw append_cleanup_failure(cause, rollback_error, this.file_path, operation);
        }
      }
      throw wrap_cache_error(cause, this.file_path, operation);
    }
  }

  private read_generation(generation_id: string): ProofreadingQueryCacheGeneration | null {
    const row = this.db
      .prepare(
        "SELECT identity_json, state, item_count, batch_count FROM generation WHERE generation_id = ?",
      )
      .get(generation_id);
    return row === undefined
      ? null
      : {
          identity_json: read_string(row.identity_json, ""),
          state: read_string(row.state, "") as ProofreadingQueryCacheGenerationState,
          item_count: read_number(row.item_count, 0),
          batch_count: read_number(row.batch_count, 0),
        };
  }

  private read_building_generation(
    generation_id: string,
    identity: ProofreadingQueryCacheIdentity,
  ): ProofreadingQueryCacheGeneration {
    const generation = this.read_generation(generation_id);
    if (generation === null || generation.state !== "building") {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_cache_generation_not_building" },
      });
    }
    if (generation.identity_json !== identity.identity_json) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_cache_generation_identity_mismatch" },
      });
    }
    return generation;
  }

  private assert_session(identity: ProofreadingQueryCacheIdentity): void {
    if (identity.session_key !== this.session_key) {
      throw new AppError("request.validation_failed", {
        diagnostic_context: { reason: "stale_proofreading_query_cache" },
      });
    }
  }

  private assert_open(): void {
    if (!this.db.isOpen) {
      throw new AppError("runtime.internal_invariant", {
        diagnostic_context: { reason: "proofreading_query_cache_closed" },
      });
    }
  }
}

/** 收尾关闭不能覆盖主错误；连接仍打开时只尝试释放。 */
function close_preserving_cause(db: DatabaseSync | null): void {
  if (db === null || !db.isOpen) return;
  try {
    db.close();
  } catch {
    // 主错误已经确定；保留原始原因，避免关闭异常替换存储边界诊断。
  }
}

/** 读取 SQLite 扩展码的主码，用于把磁盘/损坏/锁错误映射到既有公开错误码。 */
function read_sqlite_primary_code(cause: unknown): number | null {
  if (cause instanceof Error && "errcode" in cause && typeof cause.errcode === "number") {
    return cause.errcode & SQLITE_PRIMARY_CODE_MASK;
  }
  return null;
}

/**
 * 存储边界统一包装（Q3 D5，不新增错误码）：
 * 磁盘满/IO/权限 → `file.io_failed`；损坏/非数据库 → `file.invalid_structure`；
 * 锁竞争 → `database.busy`；其余按 `database_error` 保留 `sqlite_code` 与原始 cause。
 */
function wrap_cache_error(cause: unknown, file_path: string, operation: string): AppError {
  if (is_app_error(cause)) return cause;
  const primary = read_sqlite_primary_code(cause);
  const io_codes = [SQLITE_IOERR, SQLITE_FULL, SQLITE_CANTOPEN, SQLITE_READONLY, SQLITE_PERM];
  const corruption_codes = [SQLITE_NOTADB, SQLITE_CORRUPT];
  const busy_codes = [SQLITE_BUSY, SQLITE_LOCKED];
  const code =
    primary !== null && io_codes.includes(primary)
      ? "file.io_failed"
      : primary !== null && corruption_codes.includes(primary)
        ? "file.invalid_structure"
        : primary !== null && busy_codes.includes(primary)
          ? "database.busy"
          : null;
  if (code === null) return database_error(cause, file_path, operation);
  return new AppError(code, {
    cause,
    diagnostic_context: {
      operation,
      project: file_path,
      ...(primary === null ? {} : { sqlite_code: primary }),
    },
  });
}

/** 复制错误并补充诊断字段，保留原始码、消息、公开详情与原因。 */
function with_diagnostic(error: AppError, context: Record<string, unknown>): AppError {
  return new AppError(error.code, {
    message: error.message,
    cause: error.cause,
    public_details: error.public_details,
    diagnostic_context: { ...error.diagnostic_context, ...context },
  });
}

/** 回滚失败时保留主错误与回滚原因，不把回滚异常当成业务主因。 */
function append_cleanup_failure(
  cause: unknown,
  cleanup: unknown,
  file_path: string,
  operation: string,
): AppError {
  const primary = wrap_cache_error(cause, file_path, operation);
  return new AppError(primary.code, {
    message: primary.message,
    cause: new AggregateError([cause, cleanup], "Cache operation and rollback failed."),
    public_details: primary.public_details,
    diagnostic_context: { ...primary.diagnostic_context, rollback_failed: true },
  });
}

/** 合并 checkpoint 与关闭失败；两者都有时保留主码并附带两个原因。 */
function read_shutdown_error(outcome: ShutdownOutcome, file_path: string): AppError | null {
  if (outcome.checkpoint_error === null && outcome.close_error === null) return null;
  if (outcome.close_error === null) {
    return with_diagnostic(
      wrap_cache_error(outcome.checkpoint_error, file_path, "close_checkpoint"),
      { committed: true },
    );
  }
  if (outcome.checkpoint_error === null) {
    return wrap_cache_error(outcome.close_error, file_path, "close");
  }
  const primary = wrap_cache_error(outcome.checkpoint_error, file_path, "close_checkpoint");
  return new AppError(primary.code, {
    message: primary.message,
    cause: new AggregateError(
      [outcome.checkpoint_error, outcome.close_error],
      "Cache checkpoint and close failed.",
    ),
    public_details: primary.public_details,
    diagnostic_context: { ...primary.diagnostic_context, close_failed: true, committed: true },
  });
}
