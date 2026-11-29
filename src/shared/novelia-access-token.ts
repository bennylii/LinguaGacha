export const MAX_NOVELIA_TOKEN_LENGTH = 8192;

export interface NoveliaTokenPayload {
  sub: string;
  iat: number; // 签发时间（秒），续期冷却的判定依据
  exp: number; // 过期时间（秒）
}

/** 只解码用于调度的声明，不验证签名或账号状态。 */
export function decode_novelia_token_payload(token: string): NoveliaTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const base64 = parts[1]!.replace(/-/gu, "+").replace(/_/gu, "/");
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof parsed !== "object" || parsed === null) return null;
    const { sub, iat, exp } = parsed as Record<string, unknown>;
    if (
      typeof sub !== "string" ||
      sub.trim() === "" ||
      !is_positive_seconds(iat) ||
      !is_positive_seconds(exp)
    ) {
      return null;
    }
    return { sub, iat, exp };
  } catch {
    return null;
  }
}

/** auth HTTP 回包只接受仍有效的紧凑 JWT；手动导入支持的其它格式不属于此协议。 */
export function is_novelia_refresh_token(token: string): boolean {
  if (
    token.length > MAX_NOVELIA_TOKEN_LENGTH ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)
  ) {
    return false;
  }
  const payload = decode_novelia_token_payload(token);
  return payload !== null && payload.exp > payload.iat && payload.exp > Date.now() / 1000;
}

function is_positive_seconds(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
