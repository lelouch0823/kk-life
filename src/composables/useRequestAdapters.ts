import { request } from '@/utils/http-core';
import { injectIdempotencyKey } from '@/utils/idempotency';
import { useAuth } from '@/composables/useAuth';
import { API } from '@/utils/constants';

export interface RequestAdapterOptions extends Omit<RequestInit, 'headers'> {
  headers?: HeadersInit;
  timeout?: number;
  token?: string;
  skipRefresh?: boolean;
}

const AUTH_NO_REFRESH_PATHS = [
  API.SALES_LOGIN,
  API.SALES_REFRESH,
  API.SALES_LOGOUT,
  '/api/sales/login',
  '/api/sales/wechat-login',
];

let inflightSalesRefresh: Promise<boolean> | null = null;
const salesSessionExpiredListeners = new Set<() => void>();

export function onSalesSessionExpired(listener: () => void): () => void {
  salesSessionExpiredListeners.add(listener);
  return () => {
    salesSessionExpiredListeners.delete(listener);
  };
}

function notifySalesSessionExpired() {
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

async function runSingleFlightSalesRefresh(): Promise<boolean> {
  if (inflightSalesRefresh) {
    return inflightSalesRefresh;
  }

  inflightSalesRefresh = (async () => {
    try {
      try {
        const response = await request(API.SALES_REFRESH, {
          method: 'POST',
          credentials: 'include',
          headers: new Headers({ 'X-Requested-With': 'XMLHttpRequest' }),
        });
        const payload = await response.json().catch(() => null);
        if (response.ok && payload?.success) {
          return true;
        }
      } catch {
        // 历史 sales_refresh 不可用时回退至全站统一 Refresh 通道
      }

      try {
        const { refreshSession } = useAuth();
        return await refreshSession();
      } catch {
        return false;
      }
    } finally {
      inflightSalesRefresh = null;
    }
  })();

  return inflightSalesRefresh;
}

export function useRequestAdapters() {
  const { authFetch } = useAuth();

  /**
   * 受保护管理端请求适配器：统一收敛至 useAuth().authFetch，
   * 共享 401 状态清空、全局会话清理、logout 联动中止与 Headers 实例安全合并。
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
   * - 默认携带 HttpOnly Cookie（credentials: 'include'），不耦合管理员 401 清理；
   * - 遇到 401 时触发单飞透明 Refresh Token 轮换并无感重试一次；
   * - 刷新失败时广播会话失效事件，引导前端回退登录页。
   */
  const requestSales = async (url: string, options: RequestAdapterOptions = {}) => {
    const { token = '', headers: inputHeaders, skipRefresh = false, ...rest } = options;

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
      };
    };

    try {
      return await request(url, buildInit());
    } catch (error: unknown) {
      const status =
        typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as { status?: unknown }).status) || 0
          : 0;
      const code =
        typeof error === 'object' && error !== null
          ? String(
              (error as { code?: unknown; data?: { code?: unknown } }).code ||
                (error as { data?: { code?: unknown } }).data?.code ||
                ''
            )
          : '';

      if (status === 403 && code === 'PASSWORD_CHANGE_REQUIRED') {
        await useAuth()
          .checkAuth()
          .catch(() => {});
        throw error;
      }

      if (status === 401 && !skipRefresh && !shouldSkipRefreshForUrl(url)) {
        const refreshed = await runSingleFlightSalesRefresh();
        if (refreshed) {
          try {
            return await request(url, buildInit());
          } catch (retryError: unknown) {
            const retryStatus =
              typeof retryError === 'object' && retryError !== null && 'status' in retryError
                ? Number((retryError as { status?: unknown }).status) || 0
                : 0;
            if (retryStatus === 401) {
              notifySalesSessionExpired();
            }
            throw retryError;
          }
        }
        notifySalesSessionExpired();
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
