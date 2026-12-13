/**
 * 统一后台异步任务调度（双层兜底）
 *
 * 工程红线：
 * 1. 任何 Cloudflare Workers waitUntil 必须双层兜底：
 *    - 读取 executionCtx（Hono Context 在无 ExecutionContext 时访问 c.executionCtx 会抛错）
 *      及调用 executionCtx.waitUntil(...) 均包裹在 try/catch 中；
 *    - 传入的异步 Promise 自身必须绑定 .catch()，杜绝 UnhandledRejection。
 * 2. 兼容 Hono Context (`c`)、Cloudflare Pages Function `context`、原始 `ExecutionContext` 或 null。
 *
 * @module lib/async/wait-until
 */

/**
 * 从 Hono Context / Pages Function Context / ExecutionContext 安全提取 executionCtx。
 * @param {any} ctxOrC
 * @returns {{ waitUntil?: Function } | null}
 */
function resolveExecutionContext(ctxOrC) {
  if (!ctxOrC || typeof ctxOrC !== 'object') {
    return null;
  }

  if (typeof ctxOrC.waitUntil === 'function') {
    return ctxOrC;
  }

  try {
    const executionCtx = ctxOrC.executionCtx;
    if (executionCtx && typeof executionCtx.waitUntil === 'function') {
      return executionCtx;
    }
  } catch {
    // Hono 在无 ExecutionContext（如单测或 Node 适配）时访问 c.executionCtx 会抛出异常
  }

  return null;
}

/**
 * 以双层兜底方式注册后台任务。
 *
 * @param {any} ctxOrC - Hono Context / Pages context / ExecutionContext / null
 * @param {Promise<any> | (() => Promise<any>)} promiseOrFn - 后台 Promise 或工厂函数
 * @param {string} [label='background'] - 诊断日志标签
 * @returns {Promise<void>} 已附加 .catch() 兜底的 Promise（方便测试显式 await，生产调用可忽略）
 */
export function safeWaitUntil(ctxOrC, promiseOrFn, label = 'background') {
  const guarded = Promise.resolve()
    .then(() => (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn))
    .then(() => undefined)
    .catch((err) => {
      console.warn(`[waitUntil:${label}] background task failed:`, err?.message || err);
    });

  const executionCtx = resolveExecutionContext(ctxOrC);
  if (executionCtx) {
    try {
      executionCtx.waitUntil(guarded);
    } catch (err) {
      console.warn(`[waitUntil:${label}] executionCtx.waitUntil threw:`, err?.message || err);
    }
  }

  return guarded;
}
