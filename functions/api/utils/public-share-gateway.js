/**
 * 公开分享端点安全边界网关（CAT-08 单一真源）
 * ================================================
 *
 * 统一服务 `functions/api/space/[token].js` 与 `functions/api/gallery/[token].js`（位于 Hono 链之外的保留 Pages 路由）：
 * 1. 缓存策略：严禁将内嵌短寿命签名 JWT 的响应长缓存 15min，4xx（含 401）一律 `private, no-store, max-age=0`；
 * 2. 强密钥 fail-closed：生产/预览环境缺失 `JWT_SECRET` 直接抛错阻断，绝不静默降级无签名 URL；
 * 3. `pwdEpoch` 绑定：所有公开文件签名令牌携带口令指纹，密码修改后旧 JWT 立即自然失效；
 * 4. 严格 POST 载荷解析：拦截 JSON `null`/数组/非字符串 `password`，彻底消除 `body.password` 500 TypeError；
 * 5. `recordSpaceAccess` 10 分钟 IP 去重采样 + `safeWaitUntil` 异步写入，根治匿名 GET D1 写放大。
 */

import { generateScopedAccessToken } from './auth.js';
import { assertProductionSecret, isRemoteProtectedEnv } from './secret-guard.js';
import { sha256Hex } from './crypto.js';
import { getFileUrl } from './url.js';
import { error } from './response.js';
import { MSG } from './messages.js';
import { safeWaitUntil } from '../../lib/async/wait-until.js';
import { deriveSharePasswordEpoch } from '../../services/SpaceAccessPolicy.js';
import { getPublicClientIp } from './share-guard.js';

export const PUBLIC_SHARE_FILE_TTL_SECONDS = 15 * 60;
export const PUBLIC_SHARE_NO_STORE_HEADERS = Object.freeze({
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Frame-Options': 'DENY',
});
const SPACE_ACCESS_SAMPLE_WINDOW_MS = 10 * 60 * 1000;

/**
 * 严格解析公开分享密码提交体：要求为普通 JSON 对象且 `password` 为非空字符串。
 * @param {Request} request
 * @returns {Promise<{ password?: string, errorResponse?: Response }>}
 */
export async function parsePublicSharePasswordBody(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return { errorResponse: error(MSG.COMMON.INVALID_PARAMS, 400) };
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { errorResponse: error(MSG.COMMON.INVALID_PARAMS, 400) };
  }

  if (typeof body.password !== 'string' || body.password.length === 0) {
    return { errorResponse: error(MSG.USER.PASSWORD_REQUIRED, 400) };
  }

  return { password: body.password };
}

/**
 * 构建带 `pwdEpoch` 口令指纹的公开分享文件签名 URL 构造器。
 * 远端受保护环境（production/preview）缺密钥直接 fail-closed 抛错，禁止降级无签名 URL。
 *
 * @param {Object} env
 * @param {{ shareType: 'space'|'gallery', shareToken: string, storedPassword?: string|null, ttlSeconds?: number, bindPerFile?: boolean }} options
 * @returns {Promise<(fileRef: string) => Promise<string>>}
 */
export async function createPublicShareUrlSigner(
  env,
  {
    shareType,
    shareToken,
    storedPassword = null,
    ttlSeconds = PUBLIC_SHARE_FILE_TTL_SECONDS,
    bindPerFile = false,
  }
) {
  assertProductionSecret(env, 'JWT_SECRET', env?.JWT_SECRET);

  if (!env?.JWT_SECRET) {
    if (isRemoteProtectedEnv(env)) {
      throw new Error('[Security] JWT_SECRET is required for public share URL signing');
    }
    return async (fileRef) => getFileUrl(fileRef);
  }

  const pwdEpoch = await deriveSharePasswordEpoch(storedPassword);

  if (!bindPerFile) {
    const access = await generateScopedAccessToken(
      {
        sub: `${shareType}:${shareToken}`,
        type: 'public_file_access',
        shareType,
        shareToken,
        pwdEpoch,
      },
      env,
      ttlSeconds
    );
    return async (fileRef) => {
      const baseUrl = getFileUrl(fileRef);
      const separator = baseUrl.includes('?') ? '&' : '?';
      return `${baseUrl}${separator}access=${encodeURIComponent(access)}`;
    };
  }

  return async (fileRef) => {
    const access = await generateScopedAccessToken(
      {
        sub: fileRef,
        type: 'public_file_access',
        fileRef,
        shareType,
        shareToken,
        pwdEpoch,
      },
      env,
      ttlSeconds
    );
    const baseUrl = getFileUrl(fileRef);
    const separator = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${separator}access=${encodeURIComponent(access)}`;
  };
}

/**
 * 记录空间访问日志并推进 `view_count`：
 * - 当存在 KV 时按 `(spaceId, ipHash, 10min 桶)` 去重采样，消除匿名刷新 D1 写放大；
 * - 当存在 `context.waitUntil`（真实 Cloudflare Pages 运行态）时通过 `safeWaitUntil` 异步落库；
 * - 无 `waitUntil`（如直接调用的同步单测）时仍经 `safeWaitUntil` 兜底并等待完成，保证零未捕获异常。
 */
export async function recordSampledSpaceAccess(
  context,
  { spaceId, request, env, dedupe = true }
) {
  const kv = env?.RATE_LIMIT_KV || env?.KV || null;
  const ip = getPublicClientIp(request);

  const task = async () => {
    if (dedupe && kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
      try {
        const ipHash = (await sha256Hex(ip)).slice(0, 16);
        const bucket = Math.floor(Date.now() / SPACE_ACCESS_SAMPLE_WINDOW_MS);
        const dedupeKey = `space_visit:${spaceId}:${ipHash}:${bucket}`;
        const seen = await kv.get(dedupeKey);
        if (seen) return;
        await kv.put(dedupeKey, '1', { expirationTtl: 660 });
      } catch {
        // KV 采样失败时降级直接记账，不影响主业务
      }
    }

    const accessId = Date.now().toString(36) + Math.random().toString(36).substring(2, 9);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO space_access_logs (id, space_id, ip_address, user_agent, referrer, accessed_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(
        accessId,
        spaceId,
        request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || '',
        request.headers.get('User-Agent') || '',
        request.headers.get('Referer') || '',
        Date.now()
      ),
      env.DB.prepare('UPDATE spaces SET view_count = view_count + 1 WHERE id = ?').bind(spaceId),
    ]);
  };

  const promise = safeWaitUntil(context, task, 'space-access-log');
  if (typeof context?.waitUntil !== 'function') {
    await promise;
  }
}
