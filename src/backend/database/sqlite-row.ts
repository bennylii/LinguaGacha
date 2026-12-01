/** SQLite 行字段在数据库边界统一收窄，业务查询不依赖驱动返回类型。 */
export type DatabaseRow = Record<string, unknown>;

/**
 * 将 SQLite 行字段收窄为稳定文本。
 */
export function row_text(row: DatabaseRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : String(value ?? "");
}

/**
 * 将 SQLite number、bigint 或文本数字统一为 JavaScript number。
 */
export function row_number(row: DatabaseRow, key: string): number {
  const value = row[key];
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return Number(value ?? 0);
}
