import { request } from '@/utils/http-core';
import { injectIdempotencyKey } from '@/utils/idempotency';
import { isAbortError } from '@/utils/app-error';
import { useAuth } from '@/composables/useAuth';
import { API } from '@/utils/constants';

export interface RequestAdapterOptions extends Omit<RequestInit, 'headers'> {
  headers?: HeadersInit;
  timeout?: number;
  token?: string;
  skipRefresh?: boolean;
}

const AUTH_NO_REFRESH_PATHS = [
  API.LOGIN,
  API.AUTH_REFRESH,
  API.LOGOUT,
  API.SALES_LOGIN,
  API.SALES_REFRESH,
  API.SALES_LOGOUT,
  '/api/sales/login',
  '/api/sales/wechat-login',
];

const salesSessionExpiredListeners = new Set<() => void>();

export function onSalesSessionExpired(listener: () => void): () => void {
  salesSessionExpiredListeners.add(listener);
  return () => {
    salesSessionExpiredListeners.delete(listener);
  };
}

function notifySalesSessionExpired(): void {
  for (const listener of salesSessionExpiredListeners) {
    try {
      listener();
    } catch {
      /* 单个监听器异常不影响广播 */
    }
  }
}

function shouldSkipRefreshForUrl(url: string): boolean {
  return AUTH_NO_REFRESH_PATHS.some((path) => url.startsWith(path));
}

function getErrorStatus(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    return Number((error as { status?: unknown }).status) || 0;
  }
  return 0;
}

function getErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const rec = error as { code?: unknown; data?: { code?: unknown } };
    return String(rec.code || rec.data?.code || '');
  }
  return '';
}

function composeSalesSignal(
  callerSignal: AbortSignal | null | undefined,
  sessionSignal: AbortSignal | null | undefined
): AbortSignal | undefined {
  if (!callerSignal) return sessionSignal ?? undefined;
  if (!sessionSignal) return callerSignal;
  const ctor =
    typeof AbortSignal !== 'undefined'
      ? (AbortSignal as typeof AbortSignal & { any?: (signals: AbortSignal[]) => AbortSignal })
      : undefined;
  if (ctor && typeof ctor.any === 'function') {
    return ctor.any([callerSignal, sessionSignal]);
  }
  const controller = new AbortController();
  const forward = (src: AbortSignal): void => {
    if (!controller.signal.aborted) {
      try {
        controller.abort(src.reason);
      } catch {
        controller.abort();
      }
    }
  };
  if (callerSignal.aborted) {
    forward(callerSignal);
  } else if (sessionSignal.aborted) {
    forward(sessionSignal);
  } else {
    callerSignal.addEventListener('abort', () => forward(callerSignal), { once: true });
    sessionSignal.addEventListener('abort', () => forward(sessionSignal), { once: true });
  }
  return controller.signal;
}

export function useRequestAdapters() {
  const auth = useAuth();
  const { authFetch } = auth;

  const readAuthEpoch = () => (typeof auth.getAuthEpoch === 'function' ? auth.getAuthEpoch() : 0);
  const readSessionSignal = () =>
    typeof auth.getSessionAbortSignal === 'function' ? auth.getSessionAbortSignal() : undefined;

  const runUnifiedRefresh = async (): Promise<boolean> => {
    if (typeof auth.refreshSession === 'function') {
      return auth.refreshSession();
    }
    try {
      const response = await request(API.AUTH_REFRESH, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await response.json().catch(() => null);
      return Boolean(response?.ok && data?.success !== false);
    } catch {
      return false;
    }
  };

  /**
   * 受保护管理端请求适配器：统一收敛至 useAuth().authFetch，
   * 共享 401 单飞刷新、epoch 守卫、logout 联动中止与幂等键固化。
   */
  const requestAuth = (url: string, options: RequestAdapterOptions = {}) => {
    const { token: _unusedToken, skipRefresh, ...rest } = options;
    return authFetch(url, { ...rest, ...(skipRefresh !== undefined ? { skipRefresh } : {}) });
  };

  /**
   * 公开接口请求适配器：不注入认证凭据，享有 http-core 默认超时保护
   */
  const requestPublic = (url: string, options: RequestAdapterOptions = {}) => {
    const { token: _unusedToken, skipRefresh: _unusedSkip, ...rest } = options;
    return request(url, rest);
  };

  /**
   * 销售端有状态会话请求适配器：
   * - 彻底收敛至 useAuth 单一 Single-Flight refreshSession 与全局登出 AbortController，
   *   消除双轨 Refresh 锁并发冲突与重放熔断风险；
   * - 首试前固化 Idempotency-Key，401 刷新重试复用同键并校验 authEpoch；
   * - 403 PASSWORD_CHANGE_REQUIRED 直接置位 mustChangePassword；
   * - 5xx / 网络波动透传报错，绝不误踢登出。
   */
  const requestSales = async (url: string, options: RequestAdapterOptions = {}) => {
    const { token = '', headers: inputHeaders, skipRefresh = false, ...rest } = options;
    const startEpoch = readAuthEpoch();
    const signal = composeSalesSignal(rest.signal, readSessionSignal());

    // 首次发请求前固化变更命令的 Idempotency-Key，确保 401 刷新会话后重放时复用同一幂等键
    const baseHeaders = injectIdempotencyKey(inputHeaders, rest.method);

    const buildInit = () => {
      const headers = new Headers(baseHeaders);
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
      return {
        credentials: 'include' as RequestCredentials,
        ...rest,
        headers,
        ...(signal ? { signal } : {}),
      };
    };

    try {
      return await request(url, buildInit());
    } catch (error: unknown) {
      if (isAbortError(error)) {
        throw error;
      }

      const status = getErrorStatus(error);
      const code = getErrorCode(error);

      if (status === 403 && code === 'PASSWORD_CHANGE_REQUIRED') {
        auth.markMustChangePassword?.();
        throw error;
      }

      // 仅对明确 401 触发单飞刷新；5xx / 网络异常直接抛出，绝不误踢登出
      if (status === 401 && !skipRefresh && !shouldSkipRefreshForUrl(url)) {
        const refreshed = await runUnifiedRefresh();
        if (refreshed) {
          // 刷新已成功：若期间单个调用方取消了请求，直接抛出 AbortError，严禁跌落误踢全局会话登出
          if (rest.signal?.aborted) {
            const reason = rest.signal.reason;
            if (reason instanceof Error && isAbortError(reason)) {
              throw reason;
            }
            const abortErr = new Error(
              typeof reason === 'string' && reason ? reason : 'The operation was aborted.'
            );
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          if (startEpoch !== readAuthEpoch()) {
            throw error;
          }
          try {
            return await request(url, buildInit());
          } catch (retryError: unknown) {
            if (getErrorStatus(retryError) === 401 && startEpoch === readAuthEpoch()) {
              auth.clearSessionState?.({ reason: 'expired', notify: true });
              notifySalesSessionExpired();
            }
            throw retryError;
          }
        }
        if (startEpoch === readAuthEpoch()) {
          auth.clearSessionState?.({ reason: 'expired', notify: true });
          notifySalesSessionExpired();
        }
      }
      throw error;
    }
  };

  return {
    requestAuth,
    requestPublic,
    requestSales,
  };
}
