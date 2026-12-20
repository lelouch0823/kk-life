/**
 * HTTP 核心请求层
 *
 * 极简封装：仅处理 HTTP 层错误（非 2xx）、幂等键默认注入与可组合超时/取消信号，
 * 不解析成功响应的 JSON body。
 *
 * 关键架构契约：
 * - 优先使用标准 `AbortSignal.any(...)` 合成信号；响应头到达后仅取消超时计时器，
 *   绝不提前解绑调用方/登出 `AbortSignal`，保证 SSE 流式读取与大响应体下载期间取消信号始终有效。
 */

import { AppError, isAbortError } from './app-error';
import { injectIdempotencyKey } from './idempotency';

/** 统一语义化 HTTP 超时配置（供长耗时操作、流式响应与常规接口显式声明） */
export const HTTP_TIMEOUT = Object.freeze({
  DEFAULT: 30_000,
  LONG_OPERATION: 180_000,
  STREAM: 0,
} as const);

const DEFAULT_TIMEOUT = HTTP_TIMEOUT.DEFAULT;

// 翻译函数注入（避免 utils 层依赖 composable）
type TranslateFn = (key: string, fallback?: string) => string;
let _t: TranslateFn | null = null;

/** 注入翻译函数，应在应用初始化时调用 */
export function setHttpTranslator(t: TranslateFn): void {
  _t = t;
}

/** 获取当前已注入的翻译函数（供 utils 同层复用，消除 utils -> composables 反向依赖） */
export function getHttpTranslator(): TranslateFn | null {
  return _t;
}

export function abortControllerWithReason(controller: AbortController, reason?: unknown): void {
  if (controller.signal.aborted) return;
  try {
    controller.abort(reason);
  } catch {
    controller.abort();
  }
}

export interface ComposedAbortSignal {
  signal?: AbortSignal;
  /**
   * 仅释放为超时/失败请求分配的降级监听器。
   * 当使用原生 `AbortSignal.any` 时为空操作；成功返回流式响应时不得提前调用以免断链。
   */
  cleanup: () => void;
  /** 是否使用了原生 AbortSignal.any（零手动监听，天然无泄漏） */
  isNative: boolean;
}

/**
 * 组合多个 AbortSignal：
 * - 优先使用标准 `AbortSignal.any()`（零监听泄漏、响应头返回后不提前断链）；
 * - 降级环境使用中间 `AbortController` 桥接，并在所有源信号监听上使用 `{ once: true }`。
 */
export function composeAbortSignals(
  signals: Array<AbortSignal | null | undefined>
): ComposedAbortSignal {
  const activeSignals = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (activeSignals.length === 0) {
    return { cleanup: () => {}, isNative: true };
  }
  if (activeSignals.length === 1) {
    return { signal: activeSignals[0], cleanup: () => {}, isNative: true };
  }

  const abortSignalCtor = typeof AbortSignal !== 'undefined'
    ? (AbortSignal as typeof AbortSignal & { any?: (signals: AbortSignal[]) => AbortSignal })
    : undefined;

  if (abortSignalCtor && typeof abortSignalCtor.any === 'function') {
    return {
      signal: abortSignalCtor.any(activeSignals),
      cleanup: () => {},
      isNative: true,
    };
  }

  const controller = new AbortController();
  const cleanupCallbacks: Array<() => void> = [];

  for (const signal of activeSignals) {
    const abortFromSignal = (): void => {
      abortControllerWithReason(controller, signal.reason);
      for (const cb of cleanupCallbacks) cb();
      cleanupCallbacks.length = 0;
    };
    if (signal.aborted) {
      abortFromSignal();
      break;
    }
    signal.addEventListener('abort', abortFromSignal, { once: true });
    cleanupCallbacks.push(() => signal.removeEventListener('abort', abortFromSignal));
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const cb of cleanupCallbacks) cb();
      cleanupCallbacks.length = 0;
    },
    isNative: false,
  };
}

/**
 * 发送 HTTP 请求
 *
 * @param url - 请求 URL
 * @param options - fetch 选项（含可选 timeout）
 * @returns fetch 响应对象
 * @throws 非 2xx 响应时抛出带 status 和 data 属性的 AppError
 */
export async function request(
  url: string,
  options: RequestInit & { timeout?: number } = {}
): Promise<Response> {
  const { timeout = DEFAULT_TIMEOUT, ...fetchOptions } = options;

  // 变更请求默认注入幂等键（调用方显式提供的键优先）：
  // 传输层重放/上层重试时服务端可凭键去重或返回首次结果
  fetchOptions.headers = injectIdempotencyKey(fetchOptions.headers, fetchOptions.method);

  const shouldTimeout = timeout > 0;
  const callerSignal = fetchOptions.signal;

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timeoutController: AbortController | undefined;
  let composed: ComposedAbortSignal | undefined;
  let didTimeout = false;

  if (shouldTimeout) {
    timeoutController = new AbortController();
    composed = composeAbortSignals([callerSignal, timeoutController.signal]);
    fetchOptions.signal = composed.signal;
    timeoutId = setTimeout(() => {
      didTimeout = true;
      abortControllerWithReason(timeoutController as AbortController, 'TIMEOUT');
    }, timeout);
  }

  let succeeded = false;
  try {
    const res = await fetch(url, fetchOptions);

    if (!res.ok) {
      const parsed = await res.json().catch(() => null);
      const data: Record<string, unknown> =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      const message =
        (typeof data.error === 'string' && data.error) ||
        (typeof data.message === 'string' && data.message) ||
        res.statusText ||
        `HTTP ${res.status}`;
      throw new AppError(message, res.status, data);
    }

    succeeded = true;
    return res;
  } catch (error: unknown) {
    // 仅将超时触发的中止转为 TIMEOUT AppError；保留调用方/登出中止为 AbortError
    if (isAbortError(error) && didTimeout && !callerSignal?.aborted) {
      const err = new AppError(_t ? _t('common.error.requestTimeout', '请求超时') : '请求超时', 0);
      err.code = 'TIMEOUT';
      throw err;
    }
    throw error;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    // 仅在请求失败/未返回成功 Response 时清理降级桥接；
    // 成功返回 Response 时保留 callerSignal 连通，保证后续流/响应体读取期间依然可被中止。
    if (!succeeded) {
      composed?.cleanup();
    }
  }
}
