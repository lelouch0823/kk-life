/**
 * 认证相关 Composable
 * @module composables/useAuth
 */
import { ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { request } from '@/utils/http-core';
import { removeItem, storageRemove } from '@/utils/storage';
import { runSessionCleanup } from '@/utils/session-cleanup';

const DRAFT_STORAGE_PREFIX = 'kk-draft:';
const RECENT_VIEWS_STORAGE_KEY = 'kk-recent-views';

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
}

/** 用户信息接口 */
interface UserInfo {
  id?: string;
  username?: string;
  role?: string;
  [key: string]: unknown;
}

/** API 通用响应结构 */
interface AuthApiResponse {
  success: boolean;
  data?: UserInfo;
  [key: string]: unknown;
}

// 全局状态
const isAuthenticated: Ref<boolean> = ref(false);
const currentUser: Ref<UserInfo | null> = ref(null);
const isLoading: Ref<boolean> = ref(true);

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

/**
 * 获取认证相关功能
 * @returns 认证相关的状态和方法
 */
export function useAuth() {
  const clearSessionState = (): void => {
    isAuthenticated.value = false;
    currentUser.value = null;
    clearPersistentSessionData();
    runSessionCleanup();
  };

  /**
   * 检查登录状态
   * @returns 是否已登录
   */
  const checkAuth = async (): Promise<boolean> => {
    const wasAuthenticated = isAuthenticated.value;
    try {
      isLoading.value = true;
      // 走 http-core 的 request() 以获得 30s 默认超时，
      // 避免路由守卫被一个永久挂起的请求阻塞
      const response = await request(API.USER, {
        method: 'GET',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        signal: abortController.signal,
      });

      const result: AuthApiResponse = await response.json();
      if (result.success) {
        isAuthenticated.value = true;
        currentUser.value = result.data ?? null;
        return true;
      }

      // 认证失败
      if (wasAuthenticated) {
        clearSessionState();
      } else {
        isAuthenticated.value = false;
        currentUser.value = null;
      }
      return false;
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'AbortError') {
        // 请求被中止（例如退出登录），忽略错误
        console.debug('Auth check aborted');
        return false;
      }
      const status =
        typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as Record<string, unknown>).status)
          : NaN;
      // 401 属于未登录的常规路径，不作为异常告警
      if (status !== 401) {
        console.error('Auth check failed:', error);
      }
      if (wasAuthenticated || status === 401) {
        clearSessionState();
      } else {
        isAuthenticated.value = false;
        currentUser.value = null;
      }
      return false;
    } finally {
      isLoading.value = false;
    }
  };

  /**
   * 带认证的 fetch 封装
   * @param url - 请求 URL
   * @param options - fetch 选项
   * @returns fetch 响应
   */
  const authFetch = async (url: string, options: RequestInit & { timeout?: number } = {}): Promise<Response> => {
    const { signal, cleanup } = mergeAbortSignals([options.signal, abortController.signal]);
    // 统一用 Headers 合并请求头，避免 `{ ...options.headers }` 静默丢失 Headers 实例 / 元组数组
    const headers = new Headers(options.headers);
    // 确保携带凭证 (Cookie) 并绑定 signal
    const opts: RequestInit & { timeout?: number } = {
      ...options,
      credentials: 'include' as const,
      headers,
      signal,
    };

    try {
      return await request(url, opts);
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'status' in error && (error as Record<string, unknown>).status === 401) {
        clearSessionState();
      }
      if (error instanceof Error && error.name === 'AbortError') {
        console.debug(`Request to ${url} aborted`);
        // 抛出或返回特定的中止对象，视具体需求而定
        // 这里重新抛出以便调用者（如果需要）也能感知
        throw error;
      }
      throw error;
    } finally {
      cleanup();
    }
  };

  /**
   * 带认证的 JSON fetch 封装
   * @param url - 请求 URL
   * @param options - fetch 选项
   * @returns 解析后的 JSON 数据
   */
  const authFetchJson = async <T = unknown>(url: string, options: RequestInit & { timeout?: number } = {}): Promise<T> => {
    const response = await authFetch(url, options);
    return response.json() as Promise<T>;
  };

  /**
   * 退出登录
   */
  const logout = async (): Promise<void> => {
    try {
      // 1. 中止所有正在进行的请求（防止 401 报错）
      abortController.abort();

      // 2. 重新初始化 controller 以便后续请求（如下次登录）可用
      abortController = new AbortController();

      // 3. 发送退出请求（走 http-core request 获得超时保护）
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
    checkAuth,
    authFetch,
    authFetchJson,
    logout,
  };
}
