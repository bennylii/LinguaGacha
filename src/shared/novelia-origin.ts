/** 远程请求、凭据存储和页面使用同一站点白名单。 */
export const NOVELIA_HOSTS: readonly string[] = [
  "n.novelia.cc",
  "books.fishhawk.top",
  "books1.fishhawk.top",
];

export type NoveliaCredentialClearScope =
  | { readonly scope: "origin"; readonly origin: string }
  | { readonly scope: "all"; readonly origin?: never };

/** 小说链接、桥接地址和凭据键共用同一规范化规则。 */
export function normalize_novel_origin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (!NOVELIA_HOSTS.includes(host)) return null;
  return `${url.protocol}//${host}${url.port === "" ? "" : `:${url.port}`}`;
}

/** 清除必须指定站点地址本身，不从作品链接或带查询参数的地址猜测。 */
export function normalize_novelia_clear_origin(raw: string): string | null {
  const value = raw.trim();
  if (!/^https?:\/\/[^\s/?#@\\]+\/?$/iu.test(value)) return null;
  return normalize_novel_origin(value);
}
