import { hash } from "node:crypto";

const FINGERPRINT_RADIX = 36;
const FINGERPRINT_LENGTH = 4;
const FINGERPRINT_MODULUS = FINGERPRINT_RADIX ** FINGERPRINT_LENGTH; // 36^4 = 1_679_616

/** 为工作区对象生成短冲突令牌，调用方负责事实投影与稳定序列化。 */
export function agent_workspace_fingerprint(content: string): string {
  const digest = hash("sha256", content, "buffer");
  // 等价于 256 位大整数模 36^4 的低 4 位 Base36 编码；全过程保持 31 位小整数运算，避免 BigInt 与 hex 分配。
  let remainder = 0;
  for (let index = 0; index < digest.length; index += 1) {
    remainder = (remainder * 256 + digest[index]!) % FINGERPRINT_MODULUS;
  }
  return remainder.toString(FINGERPRINT_RADIX).padStart(FINGERPRINT_LENGTH, "0");
}
