/**
 * 统一禁止缓存中间件（敏感导出 / 短效票据签发 / 凭据端点）
 *
 * 为响应强制附加 `Cache-Control: private, no-store, max-age=0`、`Pragma: no-cache` 与
 * `Vary: Authorization, Cookie`；同时兼容 `c.json()` 与直接返回 `new Response(...)` 的流/文件下载处理器。
 *
 * @module lib/hono/middleware/no-store
 */

export const NO_STORE_CACHE_CONTROL = 'private, no-store, max-age=0';

export function applyNoStoreHeaders(headers) {
  headers.set('Cache-Control', NO_STORE_CACHE_CONTROL);
  headers.set('Pragma', 'no-cache');

  const existingVary = headers.get('Vary') || '';
  const varyParts = existingVary
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const varyLower = new Set(varyParts.map((part) => part.toLowerCase()));
  for (const required of ['Authorization', 'Cookie']) {
    if (!varyLower.has(required.toLowerCase())) {
      varyParts.push(required);
      varyLower.add(required.toLowerCase());
    }
  }
  headers.set('Vary', varyParts.join(', '));
}

export async function noStore(c, next) {
  await next();
  if (!c.res) return;
  try {
    applyNoStoreHeaders(c.res.headers);
  } catch {
    const clonedHeaders = new Headers(c.res.headers);
    applyNoStoreHeaders(clonedHeaders);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers: clonedHeaders,
    });
  }
}

export function noStoreMiddleware() {
  return noStore;
}
