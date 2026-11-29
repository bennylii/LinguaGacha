import { AppError } from "../../shared/error/app-error";

export function is_invalid_access_token(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.code === "remote.auth_rejected" &&
    error.public_details.status === 401 &&
    error.public_details.reason === "invalid_token"
  );
}

/**
 * 只有明确的无效令牌挑战才触发续期；续期成功才重试一次，并原样交付重试结果。
 * 续期未成功时仍抛出首次请求的错误。
 */
export async function call_with_credential_refresh<T>(
  refresh_credentials: ((origin: string) => Promise<boolean>) | null,
  origin: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!is_invalid_access_token(error)) throw error;
    if (refresh_credentials === null) throw error;
    const refreshed = await refresh_credentials(origin).catch(() => false);
    if (!refreshed) throw error;
    return await operation();
  }
}
