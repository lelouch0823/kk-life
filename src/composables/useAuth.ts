/**
 * 全站统一身份与会话管理 Composable（SOTA v3.0）
 *
 * - 支持多角色作用域（assignments）、双门户能力（canAccessAdmin / canAccessSales）、门店归属与强制改密状态；
 * - 内置 Single-Flight 并发 401 刷新锁：多路并发 401 共享唯一一次 POST /api/v1/auth/refresh，
 *   严防并发刷新触发 Refresh Token 重放熔断。
 *
 * @module composables/useAuth
 */
import { computed, ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { request } from '@/utils/http-core';
import { removeItem, storageRemove } from '@/utils/storage';
import { runSessionCleanup } from '@/utils/session-cleanup';

const DRAFT_STORAGE_PREFIX = 'kk-draft:';
const RECENT_VIEWS_STORAGE_KEY = 'kk-recent-views';
const AI_CHAT_STORAGE_KEY = 'ai-chat-messages-v2';

function clearPersistentSessionData(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      const draftKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith(DRAFT_STORAGE_PREFIX)) {
          draftKeys.push(key);
        }
      }
      for (const key of draftKeys) {
        removeItem(key);
      }
    }
  } catch {
    // 隐私模式或存储不可用时静默忽略
  }
  storageRemove(RECENT_VIEWS_STORAGE_KEY);
  storageRemove(AI_CHAT_STORAGE_KEY);
}

export interface RoleAssignment {
  role: string;
  scope_type: 'global' | 'store';
  scope_id: string;
  storeName?: string | null;
  storeCode?: string | null;
}

export interface StoreSummary {
  id: string;
  name: string;
  code?: string | null;
}

export interface UserCapabilities {
  canAccessAdmin: boolean;
  canAccessSales: boolean;
  hasSalesRole: boolean;
  isGlobalAdmin: boolean;
  isGlobalManager: boolean;
  isStoreManager: boolean;
  canViewCost: boolean;
}

export interface UserSessionItem {
  id: string;
  clientSurface?: string;
  deviceLabel?: string | null;
  ipAddress?: string | null;
  lastUsedAt?: number | null;
  createdAt?: number | null;
  expiresAt?: number | null;
  isCurrent?: boolean;
}

/** 用户信息接口 */
export interface UserInfo {
  id?: string | number;
  username?: string | null;
  name?: string;
  email?: string | null;
  phone?: string | null;
  primaryStoreId?: string | null;
  store?: string | null;
  role?: string | null;
  roles?: string[];
  assignments?: RoleAssignment[];
  permissions?: string[];
  capabilities?: UserCapabilities;
  managedStores?: StoreSummary[];
  salesStores?: StoreSummary[];
  defaultHome?: string;
  mustChangePassword?: boolean;
  sessionId?: string | null;
  type?: string | null;
  [key: string]: unknown;
}

/** API 通用响应结构 */
interface AuthApiResponse {
  success: boolean;
  data?: UserInfo & {
    user?: UserInfo;
    capabilities?: UserCapabilities;
    assignments?: RoleAssignment[];
    managedStores?: StoreSummary[];
    salesStores?: StoreSummary[];
    defaultHome?: string;
    mustChangePassword?: boolean;
    sessionId?: string | null;
  };
  error?: string;
  message?: string;
  [key: string]: unknown;
}

const NO_REFRESH_URLS = [API.LOGIN, API.AUTH_REFRESH, API.LOGOUT, '/api/v1/auth/token'];

// 全局状态
const isAuthenticated: Ref<boolean> = ref(false);
const currentUser: Ref<UserInfo | null> = ref(null);
const isLoading: Ref<boolean> = ref(true);

// Single-Flight 刷新锁：并发 401 共享同一个 refresh Promise
let activeRefreshPromise: Promise<boolean> | null = null;
// 会话代际号（Epoch）：每次登录水合/登出/清空会话单调递增，阻断过期 checkAuth/refresh 覆盖新会话或复活已登出态
let authEpoch = 0;

// 全局 AbortController，用于管理所有认证相关的请求
let abortController = new AbortController();

function abortControllerWithReason(controller: AbortController, reason?: unknown): void {
  if (controller.signal.aborted) return;
  try {
    controller.abort(reason);
  } catch {
    controller.abort();
  }
}

function mergeAbortSignals(signals: Array<AbortSignal | null | undefined>): {
  signal?: AbortSignal;
  cleanup: () => void;
} {
  const activeSignals = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (activeSignals.length === 0) {
    return { cleanup: () => {} };
  }
  if (activeSignals.length === 1) {
    return { signal: activeSignals[0], cleanup: () => {} };
  }

  const controller = new AbortController();
  const cleanupCallbacks: Array<() => void> = [];

  activeSignals.forEach((signal) => {
    const abortFromSignal = (): void => abortControllerWithReason(controller, signal.reason);
    if (signal.aborted) {
      abortFromSignal();
      return;
    }
    signal.addEventListener('abort', abortFromSignal, { once: true });
    cleanupCallbacks.push(() => signal.removeEventListener('abort', abortFromSignal));
  });

  return {
    signal: controller.signal,
    cleanup: () => cleanupCallbacks.forEach((cleanup) => cleanup()),
  };
}

function normalizeHydratedUser(raw: AuthApiResponse['data'] | UserInfo | null | undefined): UserInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const nestedUser =
    'user' in raw && raw.user && typeof raw.user === 'object' ? (raw.user as UserInfo) : null;
  const base: UserInfo = nestedUser ? { ...nestedUser } : { ...(raw as UserInfo) };

  const capabilities =
    ('capabilities' in raw && raw.capabilities) || base.capabilities || undefined;
  const assignments =
    ('assignments' in raw && Array.isArray(raw.assignments) ? raw.assignments : null) ||
    base.assignments ||
    [];
  const managedStores =
    ('managedStores' in raw && Array.isArray(raw.managedStores) ? raw.managedStores : null) ||
    base.managedStores ||
    [];
  const salesStores =
    ('salesStores' in raw && Array.isArray(raw.salesStores) ? raw.salesStores : null) ||
    base.salesStores ||
    [];
  const defaultHome =
    ('defaultHome' in raw && typeof raw.defaultHome === 'string' && raw.defaultHome) ||
    base.defaultHome ||
    (capabilities?.canAccessAdmin === false && capabilities?.canAccessSales
      ? '/sales'
      : '/admin/dashboard');
  const mustChangePassword = Boolean(
    ('mustChangePassword' in raw ? raw.mustChangePassword : undefined) ?? base.mustChangePassword
  );
  const sessionId =
    ('sessionId' in raw && typeof raw.sessionId === 'string' ? raw.sessionId : null) ||
    base.sessionId ||
    null;

  return {
    ...base,
    assignments,
    ...(capabilities ? { capabilities } : {}),
    managedStores,
    salesStores,
    defaultHome,
    mustChangePassword,
    sessionId,
  };
}

function shouldSkipRefresh(url: string): boolean {
  return NO_REFRESH_URLS.some((prefix) => url.startsWith(prefix));
}

function getErrorStatus(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    return Number((error as Record<string, unknown>).status) || 0;
  }
  return 0;
}

function getErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    if (typeof record.code === 'string') return record.code;
    if (record.data && typeof record.data === 'object') {
      const dataCode = (record.data as Record<string, unknown>).code;
      if (typeof dataCode === 'string') return dataCode;
    }
  }
  return '';
}

const canAccessAdmin = computed<boolean>(() => {
  const user = currentUser.value;
  if (!user) return false;
  if (user.capabilities) return Boolean(user.capabilities.canAccessAdmin);
  return user.role !== 'sales';
});

const canAccessSales = computed<boolean>(() => {
  const user = currentUser.value;
  if (!user) return false;
  if (user.capabilities) return Boolean(user.capabilities.canAccessSales);
  return user.role === 'sales' || user.role === 'admin';
});

const mustChangePassword = computed<boolean>(() => Boolean(currentUser.value?.mustChangePassword));

const defaultHome = computed<string>(() => {
  const user = currentUser.value;
  if (!user) return '/login';
  if (user.mustChangePassword) return '/change-password';
  if (user.defaultHome) return user.defaultHome;
  return canAccessAdmin.value ? '/admin/dashboard' : canAccessSales.value ? '/sales' : '/admin/forbidden';
});

const managedStores = computed<StoreSummary[]>(() => currentUser.value?.managedStores || []);
const salesStores = computed<StoreSummary[]>(() => currentUser.value?.salesStores || []);

/**
 * 获取认证相关功能
 * @returns 认证相关的状态和方法
 */
export function useAuth() {
  const clearSessionState = (): void => {
    authEpoch += 1;
    activeRefreshPromise = null;
    abortControllerWithReason(abortController);
    abortController = new AbortController();
    isAuthenticated.value = false;
    currentUser.value = null;
    clearPersistentSessionData();
    runSessionCleanup();
  };

  const hydrateAuthFromLogin = (payload: AuthApiResponse['data'] | UserInfo | null | undefined): UserInfo | null => {
    const normalized = normalizeHydratedUser(payload);
    if (!normalized) return null;
    const previousUserId = currentUser.value?.id;
    const isDifferentUser =
      previousUserId !== undefined &&
      previousUserId !== null &&
      String(previousUserId) !== String(normalized.id ?? '');
    authEpoch += 1;
    activeRefreshPromise = null;
    if (isDifferentUser) {
      clearPersistentSessionData();
    }
    runSessionCleanup();
    isAuthenticated.value = true;
    currentUser.value = normalized;
    isLoading.value = false;
    return normalized;
  };

  /**
   * Single-Flight 并发刷新锁：多路并发 401 共享同一刷新请求，杜绝 Refresh Token 重放熔断
   */
  const refreshSession = async (): Promise<boolean> => {
    if (activeRefreshPromise) {
      return activeRefreshPromise;
    }

    const startEpoch = authEpoch;
    const promise = (async () => {
      try {
        const response = await request(API.AUTH_REFRESH, {
          method: 'POST',
          credentials: 'include',
          headers: new Headers({ 'Content-Type': 'application/json' }),
          signal: abortController.signal,
        });
        const payload: AuthApiResponse = await response.json().catch(() => ({ success: false }));
        if (startEpoch !== authEpoch) {
          return false;
        }
        if (response.ok && payload?.success) {
          const normalized = normalizeHydratedUser(payload.data);
          if (normalized) {
            currentUser.value = normalized;
          }
          isAuthenticated.value = true;
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        if (activeRefreshPromise === promise) {
          activeRefreshPromise = null;
        }
      }
    })();

    activeRefreshPromise = promise;
    return promise;
  };

  /**
   * 检查登录状态（Access 过期时自动走 Single-Flight 刷新一次；带 Epoch 守卫防登录/登出并发覆写）
   * @returns 是否已登录
   */
  const checkAuth = async (): Promise<boolean> => {
    const startEpoch = authEpoch;
    const wasAuthenticated = isAuthenticated.value;
    try {
      isLoading.value = true;
      const response = await request(API.USER, {
        method: 'GET',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        signal: abortController.signal,
      });

      const result: AuthApiResponse = await response.json();
      if (startEpoch !== authEpoch) {
        return isAuthenticated.value;
      }
      if (result.success) {
        isAuthenticated.value = true;
        currentUser.value = normalizeHydratedUser(result.data) ?? null;
        return true;
      }

      if (wasAuthenticated) {
        clearSessionState();
      } else {
        isAuthenticated.value = false;
        currentUser.value = null;
      }
      return false;
    } catch (error: unknown) {
      if (startEpoch !== authEpoch) {
        return isAuthenticated.value;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        return false;
      }
      const status = getErrorStatus(error);
      if (status === 401) {
        const refreshed = await refreshSession();
        if (startEpoch !== authEpoch) {
          return isAuthenticated.value;
        }
        if (refreshed) {
          return true;
        }
      } else {
        console.error('Auth check failed:', error);
      }

      if (startEpoch !== authEpoch) {
        return isAuthenticated.value;
      }
      if (wasAuthenticated || status === 401) {
        clearSessionState();
      } else {
        isAuthenticated.value = false;
        currentUser.value = null;
      }
      return false;
    } finally {
      if (startEpoch === authEpoch) {
        isLoading.value = false;
      }
    }
  };

  /**
   * 带认证的 fetch 封装（401 自动触发 Single-Flight 刷新并透明重试一次）
   */
  const authFetch = async (
    url: string,
    options: RequestInit & { timeout?: number; skipRefresh?: boolean } = {}
  ): Promise<Response> => {
    const startEpoch = authEpoch;
    const { skipRefresh = false, ...rawOptions } = options;
    const { signal, cleanup } = mergeAbortSignals([rawOptions.signal, abortController.signal]);
    const headers = new Headers(rawOptions.headers);
    const buildOpts = (): RequestInit & { timeout?: number } => ({
      ...rawOptions,
      credentials: 'include' as const,
      headers: new Headers(headers),
      signal,
    });

    try {
      return await request(url, buildOpts());
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }

      const status = getErrorStatus(error);
      if (status === 403 && getErrorCode(error) === 'PASSWORD_CHANGE_REQUIRED') {
        if (currentUser.value) {
          currentUser.value = { ...currentUser.value, mustChangePassword: true };
        }
        throw error;
      }

      if (status === 401) {
        if (!skipRefresh && !shouldSkipRefresh(url)) {
          const refreshed = await refreshSession();
          if (refreshed) {
            try {
              return await request(url, buildOpts());
            } catch (retryError: unknown) {
              if (getErrorStatus(retryError) === 401 && startEpoch === authEpoch) {
                clearSessionState();
              }
              throw retryError;
            }
          }
        }
        if (startEpoch === authEpoch) {
          clearSessionState();
        }
      }
      throw error;
    } finally {
      cleanup();
    }
  };

  /**
   * 带认证的 JSON fetch 封装
   */
  const authFetchJson = async <T = unknown>(
    url: string,
    options: RequestInit & { timeout?: number; skipRefresh?: boolean } = {}
  ): Promise<T> => {
    const response = await authFetch(url, options);
    return response.json() as Promise<T>;
  };

  /**
   * 自助修改密码（保留当前设备会话，自动吊销其他设备并清除 mustChangePassword）
   */
  const changePassword = async (currentPassword: string, newPassword: string): Promise<void> => {
    await authFetchJson(API.AUTH_CHANGE_PASSWORD, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    if (currentUser.value) {
      currentUser.value = { ...currentUser.value, mustChangePassword: false };
    }
  };

  /**
   * 获取本人活跃设备列表
   */
  const listOwnSessions = async (): Promise<UserSessionItem[]> => {
    const res = await authFetchJson<{ success: boolean; data?: UserSessionItem[] }>(
      API.AUTH_SESSIONS
    );
    return Array.isArray(res?.data) ? res.data : [];
  };

  /**
   * 踢下线本人指定设备
   */
  const revokeOwnSession = async (sessionId: string): Promise<void> => {
    await authFetchJson(API.AUTH_SESSION_REVOKE(sessionId), {
      method: 'DELETE',
    });
    if (currentUser.value?.sessionId && currentUser.value.sessionId === sessionId) {
      clearSessionState();
    }
  };

  /**
   * 全设备退出登录
   */
  const logoutAll = async (): Promise<void> => {
    try {
      abortController.abort();
      abortController = new AbortController();
      await request(API.AUTH_LOGOUT_ALL, {
        method: 'POST',
        credentials: 'include',
        signal: abortController.signal,
      });
    } catch (e) {
      console.error('Logout all failed:', e);
    } finally {
      clearSessionState();
    }
  };

  /**
   * 退出当前设备登录
   */
  const logout = async (): Promise<void> => {
    try {
      abortController.abort();
      abortController = new AbortController();

      await request(API.LOGOUT, {
        method: 'POST',
        credentials: 'include',
        signal: abortController.signal,
      });
    } catch (e) {
      console.error('Logout failed:', e);
    } finally {
      clearSessionState();
    }
  };

  return {
    isAuthenticated,
    currentUser,
    isLoading,
    canAccessAdmin,
    canAccessSales,
    mustChangePassword,
    defaultHome,
    managedStores,
    salesStores,
    checkAuth,
    refreshSession,
    hydrateAuthFromLogin,
    clearSessionState,
    authFetch,
    authFetchJson,
    changePassword,
    listOwnSessions,
    revokeOwnSession,
    logout,
    logoutAll,
  };
}
