/**
 * SOTA 性能优化工具库
 * =================================
 * 包含节流 (Throttle) 和防抖 (Debounce) 等高频函数优化工具：
 * - throttle 尾部执行始终使用最新一次调用的参数与上下文（绝不回跳旧快照）；
 * - throttle 与 debounce 均暴露 `.cancel()` / `.flush()` 供生命周期卸载与状态收口清理。
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFunction = (...args: any[]) => any;

export interface CancelableFunction<T extends AnyFunction> {
  (...args: Parameters<T>): void;
  cancel: () => void;
  flush: () => void;
}

/**
 * 节流函数 (Throttle)
 * 确保函数在指定时间间隔内最多执行一次，并在尾部以最新参数补齐最终状态。
 */
export function throttle<T extends AnyFunction>(fn: T, wait: number): CancelableFunction<T> {
  let lastTime = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latestArgs: Parameters<T> | null = null;
  let latestThis: ThisParameterType<T> | undefined;

  const invokeLatest = (): void => {
    if (!latestArgs) return;
    const argsToRun = latestArgs;
    const ctxToRun = latestThis as ThisParameterType<T>;
    latestArgs = null;
    latestThis = undefined;
    lastTime = Date.now();
    fn.apply(ctxToRun, argsToRun);
  };

  const captureCall = (ctx: ThisParameterType<T>, args: Parameters<T>): void => {
    latestArgs = args;
    latestThis = ctx;
  };

  const throttled = function (this: ThisParameterType<T>, ...args: Parameters<T>): void {
    const now = Date.now();
    const remaining = wait - (now - lastTime);
    captureCall(this, args);

    if (remaining <= 0) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      invokeLatest();
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        invokeLatest();
      }, remaining);
    }
  } as CancelableFunction<T>;

  throttled.cancel = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    latestArgs = null;
    latestThis = undefined;
  };

  throttled.flush = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    invokeLatest();
  };

  return throttled;
}

/**
 * 防抖函数 (Debounce)
 * 只有在事件停止触发指定时间后才以最新参数执行函数，支持 `.cancel()` 与 `.flush()`。
 */
export function debounce<T extends AnyFunction>(fn: T, delay: number): CancelableFunction<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latestArgs: Parameters<T> | null = null;
  let latestThis: ThisParameterType<T> | undefined;

  const invokeLatest = (): void => {
    if (!latestArgs) return;
    const argsToRun = latestArgs;
    const ctxToRun = latestThis as ThisParameterType<T>;
    latestArgs = null;
    latestThis = undefined;
    fn.apply(ctxToRun, argsToRun);
  };

  const captureCall = (ctx: ThisParameterType<T>, args: Parameters<T>): void => {
    latestArgs = args;
    latestThis = ctx;
  };

  const debounced = function (this: ThisParameterType<T>, ...args: Parameters<T>): void {
    captureCall(this, args);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      invokeLatest();
    }, delay);
  } as CancelableFunction<T>;

  debounced.cancel = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    latestArgs = null;
    latestThis = undefined;
  };

  debounced.flush = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    invokeLatest();
  };

  return debounced;
}
