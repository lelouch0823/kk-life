import { runOutboxPoller } from '../../../../api/cron/outbox.js';

/**
 * 调度 Outbox 异步处理（Hono 路由共享）
 * @param {import('hono').Context} c - Hono 上下文
 * @param {string} workerId - Worker 标识
 */
export function scheduleOutboxProcessing(c, workerId) {
  // waitUntil 的 promise 必须自带 catch：poller 失败时避免产生未处理拒绝，
  // 失败细节仅记录日志（响应已返回，不影响主流程）
  const pollPromise = runOutboxPoller({
    env: c.env,
    requestUrl: c.req.url,
    workerId,
  }).catch((err) => {
    console.error('[Outbox] Background poller failed:', err?.message || err);
  });
  try {
    c.executionCtx?.waitUntil?.(pollPromise);
  } catch {
    // 非 Workers 环境（如未挂载 ExecutionContext 的测试上下文）忽略 waitUntil 绑定异常
  }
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
