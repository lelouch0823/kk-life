/**
 * tools/defect-triage/async-utils.mjs
 *
 * 统一的 AbortController + 超时 Promise 竞态工具，确保 timer 在 finally 中清理，
 * 即使下游实现忽略 AbortSignal 也能按预算准时超时返回。
 */

/**
 * 在超时预算内执行异步任务。
 * @param {(ctx: { signal: AbortSignal, timeoutMs: number }) => Promise<unknown>} executor
 * @param {number} timeoutMs 超时预算（毫秒，非正数回退 15000）
 * @param {string} label 超时错误标签（不得包含密钥）
 */
export async function withAbortTimeout(executor, timeoutMs, label = 'operation') {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15_000;
  const controller = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      try {
        controller.abort(err);
      } catch {
        controller.abort();
      }
      reject(err);
    }, ms);
  });

  try {
    return await Promise.race([
      Promise.resolve().then(() => executor({ signal: controller.signal, timeoutMs: ms })),
      timeoutPromise,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
