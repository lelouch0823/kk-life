/**
 * `/file/*` 轻量边缘限流中间件（Workers-safe，无跨请求 Promise）
 * ==============================================================
 *
 * `/file/[id]` 属于保留的 Pages 文件式路由，位于 Hono `rateLimitMiddleware` 之外。
 * 本中间件为其补齐轻量级 IP 滑动窗口边缘限流（总流量 + 401 探测双桶）：
 * 1. 模块级仅保存纯数值字段与时间戳，严格有界（MAX_ENTRIES = 5000），严禁存放跨请求 Promise；
 * 2. 合法商品画廊并发加载放行上限 300 req / min / IP，连续 401 探测收紧至 60 req / min / IP；
 * 3. KV 跨 isolate 同步经短时数值租约与双层兜底 `safeWaitUntil` 异步落盘，KV 抖动绝不阻断分发。
 */

import { isRemoteProtectedEnv } from '../api/utils/secret-guard.js';
import { safeWaitUntil } from '../lib/async/wait-until.js';

const FILE_RATE_WINDOW_MS = 60_000;
const FILE_MAX_REQUESTS_PER_WINDOW = 300;
const FILE_MAX_UNAUTH_PER_WINDOW = 60;
const FILE_MAX_MEMORY_ENTRIES = 5000;
const FILE_KV_SYNC_INTERVAL_MS = 10_000;
const FILE_KV_READ_LEASE_MS = 2_000;
const MIN_KV_TTL_SECONDS = 60;

/** @type {Map<string, { count: number, unauthCount: number, windowEndAt: number, lastSync: number, lastReadSync: number, readLeaseUntil: number }>} */
const fileRateCounters = new Map();

function isLoopbackHostname(hostname = '') {
  const normalized = String(hostname || '')
    .trim()
    .toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function resolveClientIp(request) {
  const forwardedIp = request?.headers?.get?.('X-Forwarded-For') || '';
  const cfIp = request?.headers?.get?.('CF-Connecting-IP') || '';
  try {
    const url = new URL(request?.url || '');
    if (isLoopbackHostname(url.hostname) && forwardedIp) {
      return forwardedIp.split(',')[0].trim();
    }
  } catch {
    // fall through
  }
  return cfIp || forwardedIp.split(',')[0].trim() || 'unknown';
}

function shouldBypassFileRateLimit(request, env) {
  const bypass = request?.headers?.get?.('X-Test-Bypass-RateLimit');
  if (String(bypass || '').trim() !== '1') return false;
  if (isRemoteProtectedEnv(env)) return false;
  try {
    const url = new URL(request.url);
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

function cleanupExpiredFileCounters(now = Date.now()) {
  for (const [key, entry] of fileRateCounters) {
    if (!entry || now >= entry.windowEndAt) {
      fileRateCounters.delete(key);
    }
  }
}

function buildRateLimitResponse(retryAfter) {
  return new Response('Too Many Requests', {
    status: 429,
    headers: {
      'Retry-After': String(retryAfter),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, no-store, max-age=0',
    },
  });
}

async function mergeKvCounterWithLease(kv, key, entry, now) {
  if (now < entry.readLeaseUntil) return;
  entry.readLeaseUntil = now + FILE_KV_READ_LEASE_MS;
  try {
    const raw = await kv.get(key);
    if (raw) {
      const [totalStr, unauthStr] = String(raw).split(':');
      const kvTotal = Number.parseInt(totalStr || '0', 10);
      const kvUnauth = Number.parseInt(unauthStr || '0', 10);
      if (Number.isFinite(kvTotal) && kvTotal > entry.count) {
        entry.count = kvTotal;
      }
      if (Number.isFinite(kvUnauth) && kvUnauth > entry.unauthCount) {
        entry.unauthCount = kvUnauth;
      }
    }
    entry.lastReadSync = Date.now();
  } catch {
    // KV 瞬态抖动降级至本地内存计数，绝不导致 500
  } finally {
    entry.readLeaseUntil = 0;
  }
}

/** 测试隔离：清空 `/file/*` 内存限流计数 */
export function resetFileRateLimitState() {
  fileRateCounters.clear();
}

export async function fileRateLimitMiddleware(context, options = {}) {
  const { request, env, next } = context;
  if (shouldBypassFileRateLimit(request, env)) {
    return next();
  }

  const windowMs = options.windowMs || FILE_RATE_WINDOW_MS;
  const maxRequests = options.maxRequests || FILE_MAX_REQUESTS_PER_WINDOW;
  const maxUnauth = options.maxUnauth || FILE_MAX_UNAUTH_PER_WINDOW;
  const kv = env?.RATE_LIMIT_KV || env?.KV || null;
  const ip = resolveClientIp(request);
  const now = Date.now();
  const windowKey = Math.floor(now / windowMs);
  const windowEndAt = (windowKey + 1) * windowMs;
  const key = `file-rl:${ip}:${windowKey}`;
  const kvTtlSeconds = Math.max(MIN_KV_TTL_SECONDS, Math.ceil(windowMs / 1000) * 2);

  let entry = fileRateCounters.get(key);
  if (entry && now >= entry.windowEndAt) {
    fileRateCounters.delete(key);
    entry = null;
  }

  if (!entry) {
    if (fileRateCounters.size >= FILE_MAX_MEMORY_ENTRIES) {
      cleanupExpiredFileCounters(now);
      if (fileRateCounters.size >= FILE_MAX_MEMORY_ENTRIES) {
        const oldestKey = fileRateCounters.keys().next().value;
        if (oldestKey !== undefined) fileRateCounters.delete(oldestKey);
      }
    }
    entry = {
      count: 0,
      unauthCount: 0,
      windowEndAt,
      lastSync: 0,
      lastReadSync: 0,
      readLeaseUntil: 0,
    };
    fileRateCounters.set(key, entry);
  }

  if (fileRateCounters.size > 1000) {
    cleanupExpiredFileCounters(now);
  }

  if (kv && (entry.lastReadSync === 0 || now - entry.lastReadSync > FILE_KV_SYNC_INTERVAL_MS)) {
    await mergeKvCounterWithLease(kv, key, entry, now);
  }

  if (entry.count >= maxRequests || entry.unauthCount >= maxUnauth) {
    const retryAfter = Math.max(1, Math.ceil((windowEndAt - now) / 1000));
    return buildRateLimitResponse(retryAfter);
  }

  entry.count += 1;

  const response = await next();
  if (response?.status === 401) {
    entry.unauthCount += 1;
  }

  if (kv && now - entry.lastSync > FILE_KV_SYNC_INTERVAL_MS) {
    entry.lastSync = now;
    const payload = `${entry.count}:${entry.unauthCount}`;
    safeWaitUntil(
      context,
      () => kv.put(key, payload, { expirationTtl: kvTtlSeconds }),
      'file-rate-limit-kv-sync'
    );
  }

  return response;
}

export const onRequest = [fileRateLimitMiddleware];
