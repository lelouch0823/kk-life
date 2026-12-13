/**
 * Cron 鉴权辅助
 * 约定：Authorization: Bearer <CRON_SECRET>
 *
 * 安全护栏：
 * 1. 远端受保护环境（production / preview）强制通过 `isUnsafeSecret` fail-closed 拦截弱/默认 CRON_SECRET。
 * 2. 提供同步 `isCronAuthorized`（兼容存量直接调用）与异步定长摘要恒时比对 `isCronAuthorizedAsync`（消除长度侧信道）。
 */
import { timingSafeCompare, timingSafeEqual, sha256Hex } from './crypto.js';
import { isUnsafeSecret } from './secret-guard.js';

function resolveValidCronSecret(env = {}) {
  const secret = String(env?.CRON_SECRET || '').trim();
  if (!secret) return null;
  if (isUnsafeSecret(env, secret, { minLength: 24 })) {
    console.error(
      '[Security] CRON_SECRET is missing, default, or too weak for remote protected environment'
    );
    return null;
  }
  return secret;
}

/**
 * 同步校验 Cron Bearer 凭证（保持向后兼容）。
 * @param {Request} request
 * @param {Record<string, any>} [env={}]
 * @returns {boolean}
 */
export function isCronAuthorized(request, env = {}) {
  const secret = resolveValidCronSecret(env);
  if (!secret) return false;
  const authHeader = request?.headers?.get?.('Authorization');
  if (typeof authHeader !== 'string' || !authHeader) return false;

  const expected = `Bearer ${secret}`;
  // 即使长度不等也执行一次等长恒时运算，减弱分支时序差异
  if (authHeader.length !== expected.length) {
    timingSafeCompare(expected, expected);
    return false;
  }
  return timingSafeCompare(authHeader, expected);
}

/**
 * 异步定长 SHA-256 摘要恒时比对（彻底消除长度侧信道），供 `lib/cron/runner.js` 使用。
 * @param {Request} request
 * @param {Record<string, any>} [env={}]
 * @returns {Promise<boolean>}
 */
export async function isCronAuthorizedAsync(request, env = {}) {
  const secret = resolveValidCronSecret(env);
  if (!secret) return false;
  const authHeader = request?.headers?.get?.('Authorization');
  if (typeof authHeader !== 'string' || !authHeader) return false;

  const [providedDigest, expectedDigest] = await Promise.all([
    sha256Hex(`cron-auth:${authHeader}`),
    sha256Hex(`cron-auth:Bearer ${secret}`),
  ]);
  return timingSafeEqual(providedDigest, expectedDigest);
}
