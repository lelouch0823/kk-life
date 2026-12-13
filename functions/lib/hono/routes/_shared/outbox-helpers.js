import { runOutboxPoller } from '../../../../api/cron/outbox.js';
import { safeWaitUntil } from '../../../async/wait-until.js';
import { INTERNAL_CACHE_ORIGIN } from '../../../../services/consumers/_shared.js';

/**
 * 调度 Outbox 异步处理（Hono 路由共享，统一使用 safeWaitUntil 双层兜底）
 * @param {import('hono').Context} c - Hono 上下文
 * @param {string} workerId - Worker 标签前缀（底层 runOutboxPoller 会自动附加唯一 UUID 围栏）
 */
export function scheduleOutboxProcessing(c, workerId = 'outbox-route') {
  const safeRequestUrl = c?.req?.url || INTERNAL_CACHE_ORIGIN;
  return safeWaitUntil(
    c,
    () =>
      runOutboxPoller({
        env: c.env,
        requestUrl: safeRequestUrl,
        workerId,
        mode: 'request',
      }),
    `outbox-route:${workerId}`
  );
}

/**
 * 获取幂等键（Hono 路由共享）
 * 优先使用请求头 Idempotency-Key，否则自动生成 UUID
 * @param {import('hono').Context} c - Hono 上下文
 * @returns {string}
 */
export function getIdempotencyKey(c) {
  const requestKey = String(c.req.header('Idempotency-Key') || '').trim();
  return requestKey || crypto.randomUUID();
}
