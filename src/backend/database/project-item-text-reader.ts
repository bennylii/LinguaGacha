import { DatabaseSync } from "node:sqlite";

import { normalize_item_name_field } from "../../domain/item";
import { read_json_record } from "../../domain/json";
import { JsonTool } from "../../shared/utils/json-tool";
import type { ProofreadingItemText } from "../../shared/proofreading/proofreading-types";
import { NativeFs, default_native_fs } from "../../native/native-fs";
import { database_error } from "./database-error";

const SQLITE_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_CHUNK_ROWS = 512; // 校对排序和搜索按窗口顺序访问条目，id 分块覆盖相邻行。
const DEFAULT_MAX_CHUNKS = 4; // 小窗口通常只访问相邻分块，保留最近四块即可覆盖一次页面查询。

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
      if (!db.isOpen) this.db = null;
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
      const rows = this.open().prepare(
        "SELECT id, data FROM items WHERE id BETWEEN ? AND ? ORDER BY id",
      );
      for (const row of rows.all(start, end)) {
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

  /** 首个正文读取才打开只读连接，空闲工程不额外持有文件句柄。 */
  private open(): DatabaseSync {
    if (this.db !== null && this.db.isOpen) return this.db;
    this.db = null;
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
