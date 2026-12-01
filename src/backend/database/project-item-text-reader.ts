import { DatabaseSync, type StatementSync } from "node:sqlite";

import { normalize_item_name_field } from "../../domain/item";
import { read_json_record } from "../../domain/json";
import { is_nfkc_safe_text } from "../../shared/text/literal-matcher";
import { JsonTool } from "../../shared/utils/json-tool";
import type {
  ProofreadingItemText,
  ProofreadingItemTextLiteralPrefilter,
  ProofreadingPrefilteredItemTexts,
} from "../../shared/proofreading/proofreading-types";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import { database_error } from "./database-error";

const SQLITE_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_CHUNK_ROWS = 512; // 校对排序和搜索按窗口顺序访问条目，id 分块覆盖相邻行。
const DEFAULT_MAX_CHUNKS = 4; // 小窗口通常只访问相邻分块，保留最近四块即可覆盖一次页面查询。
// 单次 IN 绑定上限控制在 900 以内，兼顾兼容旧版 SQLite 参数上限并减少 1,024 扫描批的 SQL 往返次数。
const BATCH_READ_CHUNK_ROWS = 900;
const MAX_CACHED_IN_STATEMENTS = 32;

export type ProjectItemTextReaderOptions = {
  nativeFs?: NativeFs;
  chunkRows?: number;
  maxChunks?: number;
};

type ProjectItemTextRow = {
  item_id: number;
  text: ProofreadingItemText;
};

/**
 * 校对正文读取器持有当前工程的惰性只读连接，并按 id 区间缓存窄记录。
 *
 * 调用方在同步查询回调内逐条读取正文，因此这里不能使用异步数据库队列。
 * 分块缓存把一次排序或搜索的 SQL 查询限制在少数区间内，条目提交后由
 * `CacheManager` 调用 `invalidate()` 丢弃旧正文。
 */
export class ProjectItemTextReader {
  private readonly project_path: string;
  private readonly native_fs: NativeFs;
  private readonly chunk_rows: number;
  private readonly max_chunks: number;
  private db: DatabaseSync | null = null;
  private stmt_range: StatementSync | null = null;
  private readonly stmt_in_by_size = new Map<number, StatementSync>();
  private readonly chunks = new Map<number, ReadonlyMap<number, ProofreadingItemText>>(); // 插入顺序即 LRU 顺序。

  public constructor(project_path: string, options: ProjectItemTextReaderOptions = {}) {
    this.project_path = project_path;
    this.native_fs = options.nativeFs ?? default_native_fs;
    this.chunk_rows = options.chunkRows ?? DEFAULT_CHUNK_ROWS;
    this.max_chunks = options.maxChunks ?? DEFAULT_MAX_CHUNKS;
  }

  /** 读取正文窄记录；条目不存在或 id 非法时返回 null。 */
  public readItemText(item_id: number): ProofreadingItemText | null {
    if (!Number.isSafeInteger(item_id) || item_id < 1) return null;
    const chunk_index = Math.floor((item_id - 1) / this.chunk_rows);
    return this.read_chunk(chunk_index).get(item_id) ?? null;
  }

  /** 已提交条目变化后丢弃全部正文分块，下一次读取回到数据库。 */
  public invalidate(): void {
    this.chunks.clear();
  }

  /**
   * 稀疏 id（warning 页命中行横跨整个工程）按 IN 批量读取。
   * 分块路径按连续区间整段解析，这里只解码实际请求的行，不填充分块缓存。
   */
  public readItemTexts(item_ids: readonly number[]): ReadonlyMap<number, ProofreadingItemText> {
    const unique_ids = [...new Set(item_ids)].filter(
      (item_id) => Number.isSafeInteger(item_id) && item_id >= 1,
    );
    const records = new Map<number, ProofreadingItemText>();
    if (unique_ids.length === 0) return records;
    try {
      const db = this.open();
      for (let start = 0; start < unique_ids.length; start += BATCH_READ_CHUNK_ROWS) {
        const chunk = unique_ids.slice(start, start + BATCH_READ_CHUNK_ROWS);
        const rows = this.prepare_in_statement(db, chunk.length).all(...chunk);
        for (const row of rows) {
          const record = read_project_item_text_row(row);
          if (record !== null) records.set(record.item_id, record.text);
        }
      }
    } catch (error) {
      throw database_error(error, this.project_path, "read_item_texts");
    }
    return records;
  }

  /**
   * 字面量搜索预过滤读取：当原始 JSON 不含 `\u` 转义且全字符 NFKC 安全时，
   * 先对原始文本做一次零解析子串排查；只有潜在命中或无法预过滤的行才做 `JSON.parse`。
   */
  public readItemTextsForLiteralSearch(
    item_ids: readonly number[],
    prefilter: ProofreadingItemTextLiteralPrefilter,
  ): ProofreadingPrefilteredItemTexts {
    const candidates = new Map<number, ProofreadingItemText>();
    if (item_ids.length === 0) return { candidates, missing_item_id: null };

    let has_invalid_id = false;
    const unique_ids: number[] = [];
    const seen = new Set<number>();
    for (let index = 0; index < item_ids.length; index += 1) {
      const item_id = item_ids[index]!;
      if (!Number.isSafeInteger(item_id) || item_id < 1) {
        has_invalid_id = true;
        continue;
      }
      if (!seen.has(item_id)) {
        seen.add(item_id);
        unique_ids.push(item_id);
      }
    }

    const keywords = prefilter.keywords;
    const case_sensitive = prefilter.case_sensitive;
    let found_count = 0;
    try {
      const db = this.open();
      for (let start = 0; start < unique_ids.length; start += BATCH_READ_CHUNK_ROWS) {
        const chunk = unique_ids.slice(start, start + BATCH_READ_CHUNK_ROWS);
        const rows = this.prepare_in_statement(db, chunk.length).all(...chunk);
        found_count += rows.length;
        for (let row_index = 0; row_index < rows.length; row_index += 1) {
          const row = rows[row_index]!;
          const raw_value = row["data"];
          const raw_data = typeof raw_value === "string" ? raw_value : String(raw_value ?? "");
          if (
            keywords.length > 0 &&
            !raw_data.includes("\\u") &&
            is_nfkc_safe_text(raw_data) &&
            !raw_json_may_match_keywords(raw_data, keywords, case_sensitive)
          ) {
            continue;
          }
          const record = read_project_item_text_row(row);
          if (record !== null) candidates.set(record.item_id, record.text);
        }
      }
      if (!has_invalid_id && found_count === unique_ids.length) {
        return { candidates, missing_item_id: null };
      }
      // 罕见缺失路径回查实际存在的 id，按调用方输入顺序精准上报首个缺失条目。
      const existing_ids = new Set<number>();
      for (let start = 0; start < unique_ids.length; start += BATCH_READ_CHUNK_ROWS) {
        const chunk = unique_ids.slice(start, start + BATCH_READ_CHUNK_ROWS);
        const rows = db
          .prepare(`SELECT id FROM items WHERE id IN (${placeholders(chunk.length)})`)
          .all(...chunk);
        for (const row of rows) existing_ids.add(Number(row["id"]));
      }
      for (const item_id of item_ids) {
        if (!existing_ids.has(item_id)) {
          return { candidates, missing_item_id: item_id };
        }
      }
      return { candidates, missing_item_id: null };
    } catch (error) {
      throw database_error(error, this.project_path, "read_item_texts");
    }
  }

  /** 释放只读连接；仍打开的句柄保留给下一次收尾重试。 */
  public close(): void {
    this.invalidate();
    const db = this.db;
    if (db === null || !db.isOpen) return;
    try {
      db.close();
    } catch (error) {
      throw database_error(error, this.project_path, "close_item_text_reader");
    } finally {
      if (!db.isOpen) {
        this.db = null;
        this.stmt_range = null;
        this.stmt_in_by_size.clear();
      }
    }
  }

  /** 读取一个 id 区间并写入 LRU 头；区间内缺失 id 由空集表示。 */
  private read_chunk(chunk_index: number): ReadonlyMap<number, ProofreadingItemText> {
    const cached = this.chunks.get(chunk_index);
    if (cached !== undefined) {
      this.chunks.delete(chunk_index);
      this.chunks.set(chunk_index, cached);
      return cached;
    }
    const start = chunk_index * this.chunk_rows + 1;
    const end = start + this.chunk_rows - 1;
    const records = new Map<number, ProofreadingItemText>();
    try {
      const db = this.open();
      this.stmt_range ??= db.prepare(
        "SELECT id, data FROM items WHERE id BETWEEN ? AND ? ORDER BY id",
      );
      for (const row of this.stmt_range.all(start, end)) {
        const record = read_project_item_text_row(row);
        if (record !== null) records.set(record.item_id, record.text);
      }
    } catch (error) {
      throw database_error(error, this.project_path, "read_item_text");
    }
    this.chunks.set(chunk_index, records);
    if (this.chunks.size > this.max_chunks) {
      const oldest = this.chunks.keys().next().value;
      if (oldest !== undefined) this.chunks.delete(oldest);
    }
    return records;
  }

  /** 按批量长度缓存 IN 查询语句，避免分批扫描重复编译 SQL。 */
  private prepare_in_statement(db: DatabaseSync, count: number): StatementSync {
    const cached = this.stmt_in_by_size.get(count);
    if (cached !== undefined) return cached;
    const statement = db.prepare(
      `SELECT id, data FROM items WHERE id IN (${placeholders(count)}) ORDER BY id`,
    );
    if (this.stmt_in_by_size.size < MAX_CACHED_IN_STATEMENTS) {
      this.stmt_in_by_size.set(count, statement);
    }
    return statement;
  }

  /** 首个正文读取才打开只读连接，空闲工程不额外持有文件句柄。 */
  private open(): DatabaseSync {
    if (this.db !== null && this.db.isOpen) return this.db;
    this.db = null;
    this.stmt_range = null;
    this.stmt_in_by_size.clear();
    try {
      this.db = new DatabaseSync(this.native_fs.to_native_path(this.project_path), {
        timeout: SQLITE_BUSY_TIMEOUT_MS,
        readOnly: true,
      });
      return this.db;
    } catch (error) {
      throw database_error(error, this.project_path, "open_item_text_reader");
    }
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** 仅用于无 `\u` 且 NFKC 安全的原始 JSON 行；假阳性由上层字段匹配排除，假阴性不可能发生。 */
function raw_json_may_match_keywords(
  raw_data: string,
  keywords: readonly string[],
  case_sensitive: boolean,
): boolean {
  const haystack = case_sensitive ? raw_data : raw_data.toLowerCase();
  for (let index = 0; index < keywords.length; index += 1) {
    if (haystack.includes(keywords[index]!)) return true;
  }
  return false;
}

/** 持久行只解析一次，未知字段按公开条目边界归一。 */
function read_project_item_text_row(row: Record<string, unknown>): ProjectItemTextRow | null {
  const item_id = Number(row["id"]);
  if (!Number.isSafeInteger(item_id) || item_id < 1) return null;
  const data = read_json_record(JsonTool.parseStrict(String(row["data"] ?? "")));
  return {
    item_id,
    text: {
      src: String(data["src"] ?? ""),
      dst: String(data["dst"] ?? ""),
      name_src: normalize_item_name_field(data["name_src"]),
      name_dst: normalize_item_name_field(data["name_dst"]),
    },
  };
}
