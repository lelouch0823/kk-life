/**
 * 全站统一身份与会话管理 Composable（SOTA v4.0）
 *
 * - 支持多角色作用域（assignments）、双门户能力（canAccessAdmin / canAccessSales）、门店归属与强制改密状态；
 * - 内置唯一 Single-Flight 并发 401 刷新锁与 Single-Flight checkAuth，严防并发刷新触发 Refresh Token 重放熔断；
 * - 信号组合优先采用标准 `AbortSignal.any()` 且响应头返回后绝不提前拆链，保障流式与大包体可随时中止；
 * - 首试前固化 `Idempotency-Key`、401 重试前校验 `authEpoch`、跨标签页 BroadcastChannel/storage 同步、
 *   以及 `onSessionInvalidated` 全局失活事件供路由层自动回流 `/login`。
 *
 * @module composables/useAuth
 */
import { computed, ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { request } from '@/utils/http-core';
import { injectIdempotencyKey } from '@/utils/idempotency';
import { isAbortError } from '@/utils/app-error';
import { registerSessionStore, runSessionCleanup } from '@/utils/session-cleanup';

const DRAFT_STORAGE_PREFIX = 'kk-draft:';
const RECENT_VIEWS_STORAGE_KEY = 'kk-recent-views';
const AI_CHAT_STORAGE_KEY = 'ai-chat-messages-v2';
const CROSS_TAB_CHANNEL_NAME = 'kk-session';
const CROSS_TAB_STORAGE_KEY = 'kk-session-sync-event';
const CONCURRENT_REFRESH_CODE = 'CONCURRENT_REFRESH';
const CONCURRENT_REFRESH_MIN_DELAY_MS = 150;
const CONCURRENT_REFRESH_MAX_DELAY_MS = 250;

// 统一在 SessionStorageRegistry 注册基础会话级持久化键，确保按两阶段（先停 timer/内存，再删存储）清理
registerSessionStore({
  storageKeys: [
    { prefix: DRAFT_STORAGE_PREFIX },
    RECENT_VIEWS_STORAGE_KEY,
    AI_CHAT_STORAGE_KEY,
  ],
});

export type SessionInvalidationReason =
  | 'expired'
  | 'logout'
  | 'cross-tab-logout'
  | 'cross-tab-switch';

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
  isOwner?: boolean;
  isGlobalAdmin: boolean;
  isGlobalManager: boolean;
  isBuyer?: boolean;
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
  isOwner?: boolean;
  capabilities?: UserCapabilities;
  managedStores?: StoreSummary[];
  salesStores?: StoreSummary[];
  defaultHome?: string;
  mustChangePassword?: boolean;
  sessionId?: string | null;
  type?: string | null;
  [key: string]: unknown;
}

export interface LogoutResult {
  ok: boolean;
  error?: unknown;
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

type CrossTabSessionEventType = 'logout' | 'user-switch' | 'session-refreshed';

interface CrossTabSessionMessage {
  type: CrossTabSessionEventType;
  sender: string;
  userId?: string | null;
  ts: number;
}

const NO_REFRESH_URLS = [
  API.LOGIN,
  API.AUTH_REFRESH,
  API.LOGOUT,
  API.AUTH_LOGOUT_ALL,
  '/api/v1/auth/token',
];

// 全局状态
const isAuthenticated: Ref<boolean> = ref(false);
const currentUser: Ref<UserInfo | null> = ref(null);
const isLoading: Ref<boolean> = ref(true);

// Single-Flight 并发锁：共享唯一 refresh 与 checkAuth Promise
let activeRefreshPromise: Promise<boolean> | null = null;
let activeCheckAuthPromise: Promise<boolean> | null = null;
let activeCheckAuthEpoch = -1;

// 会话代际号（Epoch）：每次登录水合/登出/清空会话单调递增，阻断过期 checkAuth/refresh 覆盖新会话或重放旧请求
let authEpoch = 0;

// 全局 AbortController，用于管理当前会话的所有认证请求
let abortController = new AbortController();

// 会话失效事件监听集合（供路由守卫与门户外壳自动回流 /login）
const sessionInvalidatedListeners = new Set<(reason: SessionInvalidationReason) => void>();

// 跨标签页同步身份与通道
const tabInstanceId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
let sessionChannel: BroadcastChannel | null = null;
let crossTabSyncInitialized = false;
// 等待跨标签会话刷新恢复的唤醒回调集合（409 CONCURRENT_REFRESH 期间可被胜出标签提前唤醒）
const sessionRefreshedWaiters = new Set<() => void>();

function abortControllerWithReason(controller: AbortController, reason?: unknown): void {
  if (controller.signal.aborted) return;
  try {
    controller.abort(reason);
  } catch {
    controller.abort();
  }
}

/**
 * 组合调用方 AbortSignal 与会话级 AbortSignal：
 * - 优先原生 `AbortSignal.any()`（零泄漏，响应头返回后仍保持连通，SSE/大包体可随时中止）；
 * - 降级环境使用桥接 AbortController，仅在失败/抛错退出时清理，成功返回 Response 不拆链。
 */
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

  const abortSignalCtor =
    typeof AbortSignal !== 'undefined'
      ? (AbortSignal as typeof AbortSignal & { any?: (list: AbortSignal[]) => AbortSignal })
      : undefined;

  if (abortSignalCtor && typeof abortSignalCtor.any === 'function') {
    return {
      signal: abortSignalCtor.any(activeSignals),
      cleanup: () => {},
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
  };
}

function normalizeHydratedUser(
  raw: AuthApiResponse['data'] | UserInfo | null | undefined
): UserInfo | null {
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
  const isOwner = Boolean(
    ('isOwner' in raw ? raw.isOwner : undefined) ?? base.isOwner ?? capabilities?.isOwner
  );

  return {
    ...base,
    isOwner,
    assignments,
    ...(capabilities ? { capabilities: { ...capabilities, isOwner } } : {}),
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

function isConcurrentRefreshConflict(status: number, code: string, payload?: unknown): boolean {
  if (status !== 409) return false;
  if (code === CONCURRENT_REFRESH_CODE) return true;
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (record.code === CONCURRENT_REFRESH_CODE || record.retryable === true) {
      return true;
    }
  }
  return false;
}

function waitForConcurrentRefreshRecovery(
  signal: AbortSignal
): Promise<{ aborted: boolean; recoveredByPeer: boolean }> {
  if (signal.aborted) {
    return Promise.resolve({ aborted: true, recoveredByPeer: false });
  }
  const span = CONCURRENT_REFRESH_MAX_DELAY_MS - CONCURRENT_REFRESH_MIN_DELAY_MS + 1;
  const delayMs = CONCURRENT_REFRESH_MIN_DELAY_MS + Math.floor(Math.random() * span);

  return new Promise((resolve) => {
    let settled = false;
    const timerId = setTimeout(() => {
      finish({ aborted: false, recoveredByPeer: false });
    }, delayMs);

    function onPeerRefreshed(): void {
      finish({ aborted: false, recoveredByPeer: true });
    }

    function onAbort(): void {
      finish({ aborted: true, recoveredByPeer: false });
    }

    function finish(result: { aborted: boolean; recoveredByPeer: boolean }): void {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      sessionRefreshedWaiters.delete(onPeerRefreshed);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    }

    sessionRefreshedWaiters.add(onPeerRefreshed);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function notifySessionInvalidated(reason: SessionInvalidationReason): void {
  for (const listener of sessionInvalidatedListeners) {
    try {
      listener(reason);
    } catch (err) {
      console.warn('[useAuth] session invalidated listener failed:', err);
    }
  }
}

function broadcastCrossTabSession(type: CrossTabSessionEventType, userId?: string | null): void {
  const payload: CrossTabSessionMessage = {
    type,
    sender: tabInstanceId,
    userId: userId ?? null,
    ts: Date.now(),
  };

  try {
    if (sessionChannel) {
      sessionChannel.postMessage(payload);
    }
  } catch {
    // 忽略 BroadcastChannel 不可用或已关闭
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CROSS_TAB_STORAGE_KEY, JSON.stringify(payload));
      localStorage.removeItem(CROSS_TAB_STORAGE_KEY);
    }
  } catch {
    // 隐私模式或存储受限时忽略
  }
}

function clearSessionStateInternal(options: {
  reason?: SessionInvalidationReason;
  broadcast?: boolean;
  notify?: boolean;
} = {}): void {
  const { reason = 'expired', broadcast = false, notify = false } = options;
  const wasAuthenticated = isAuthenticated.value;

  authEpoch += 1;
  activeRefreshPromise = null;
  activeCheckAuthPromise = null;
  activeCheckAuthEpoch = -1;
  abortControllerWithReason(abortController, reason);
  abortController = new AbortController();
  isAuthenticated.value = false;
  currentUser.value = null;

  // 严格两阶段会话清理（先取消活跃防抖定时器与内存状态，再清空存储键）
  runSessionCleanup();

  if (broadcast) {
    broadcastCrossTabSession('logout');
  }

  if (notify && (wasAuthenticated || reason === 'cross-tab-logout' || reason === 'cross-tab-switch')) {
    notifySessionInvalidated(reason);
  }
}

function handleCrossTabMessage(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as Partial<CrossTabSessionMessage>;
  if (!msg.type || msg.sender === tabInstanceId) return;

  if (msg.type === 'logout') {
    if (isAuthenticated.value || currentUser.value) {
      clearSessionStateInternal({
        reason: 'cross-tab-logout',
        broadcast: false,
        notify: true,
      });
    }
    return;
  }

  if (msg.type === 'session-refreshed') {
    const activeUserId = currentUser.value?.id != null ? String(currentUser.value.id) : null;
    const nextUserId = msg.userId != null ? String(msg.userId) : null;
    if (!activeUserId || !nextUserId || activeUserId === nextUserId) {
      for (const wake of Array.from(sessionRefreshedWaiters)) {
        wake();
      }
    }
    return;
  }

  if (msg.type === 'user-switch') {
    const activeUserId = currentUser.value?.id != null ? String(currentUser.value.id) : null;
    const nextUserId = msg.userId != null ? String(msg.userId) : null;
    if (isAuthenticated.value && activeUserId && nextUserId && activeUserId !== nextUserId) {
      clearSessionStateInternal({
        reason: 'cross-tab-switch',
        broadcast: false,
        notify: true,
      });
    }
  }
}

function ensureCrossTabSync(): void {
  if (crossTabSyncInitialized || typeof window === 'undefined') return;
  crossTabSyncInitialized = true;

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      sessionChannel = new BroadcastChannel(CROSS_TAB_CHANNEL_NAME);
      sessionChannel.addEventListener('message', (event: MessageEvent) => {
        handleCrossTabMessage(event.data);
      });
    }
  } catch {
    sessionChannel = null;
  }

  try {
    window.addEventListener('storage', (event: StorageEvent) => {
      if (event.key !== CROSS_TAB_STORAGE_KEY || !event.newValue) return;
      try {
        handleCrossTabMessage(JSON.parse(event.newValue));
      } catch {
        // 忽略损坏的跨标签同步事件
      }
    });
  } catch {
    // 忽略非标准全局环境
  }
}

/**
 * 订阅全局会话失效事件（401 刷新失败、跨标签登出/切号）
 */
export function onSessionInvalidated(
  listener: (reason: SessionInvalidationReason) => void
): () => void {
  sessionInvalidatedListeners.add(listener);
  return () => {
    sessionInvalidatedListeners.delete(listener);
  };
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

const isOwner = computed<boolean>(() =>
  Boolean(currentUser.value?.isOwner || currentUser.value?.capabilities?.isOwner)
);

const mustChangePassword = computed<boolean>(() => Boolean(currentUser.value?.mustChangePassword));

const defaultHome = computed<string>(() => {
  const user = currentUser.value;
  if (!user) return '/login';
  if (user.mustChangePassword) return '/change-password';
  if (user.defaultHome) return user.defaultHome;
  return canAccessAdmin.value
    ? '/admin/dashboard'
    : canAccessSales.value
      ? '/sales'
      : '/admin/forbidden';
});

const managedStores = computed<StoreSummary[]>(() => currentUser.value?.managedStores || []);
const salesStores = computed<StoreSummary[]>(() => currentUser.value?.salesStores || []);

/**
 * 获取认证相关功能
 * @returns 认证相关的状态和方法
 */
export function useAuth() {
  ensureCrossTabSync();

  const getAuthEpoch = (): number => authEpoch;
  const getSessionAbortSignal = (): AbortSignal => abortController.signal;

  const markMustChangePassword = (): void => {
    if (currentUser.value) {
      currentUser.value = { ...currentUser.value, mustChangePassword: true };
    }
  };

  const clearSessionState = (options?: {
    reason?: SessionInvalidationReason;
    broadcast?: boolean;
    notify?: boolean;
  }): void => {
    clearSessionStateInternal(options);
  };

  const hydrateAuthFromLogin = (
    payload: AuthApiResponse['data'] | UserInfo | null | undefined
  ): UserInfo | null => {
    const normalized = normalizeHydratedUser(payload);
    if (!normalized) return null;

    const previousUserId = currentUser.value?.id;
    const nextUserId = normalized.id != null ? String(normalized.id) : null;
    const isDifferentUser =
      previousUserId !== undefined &&
      previousUserId !== null &&
      String(previousUserId) !== String(normalized.id ?? '');

    // 无论同账号重登还是切换账号，先中止旧会话在途请求并递增 epoch，防止旧请求在新身份下重放
    abortControllerWithReason(abortController, 'session-rehydrated');
    abortController = new AbortController();
    authEpoch += 1;
    activeRefreshPromise = null;
    activeCheckAuthPromise = null;
    activeCheckAuthEpoch = -1;

    runSessionCleanup();

    isAuthenticated.value = true;
    currentUser.value = normalized;
    isLoading.value = false;

    if (isDifferentUser || nextUserId) {
      broadcastCrossTabSession('user-switch', nextUserId);
    }

    return normalized;
  };

  const recoverFromConcurrentRefresh = async (
    startEpoch: number,
    sessionSignal: AbortSignal
  ): Promise<boolean> => {
    const { aborted, recoveredByPeer } = await waitForConcurrentRefreshRecovery(sessionSignal);
    if (aborted || startEpoch !== authEpoch || sessionSignal.aborted) {
      return false;
    }
    isAuthenticated.value = true;
    if (!recoveredByPeer) {
      const activeUserId = currentUser.value?.id != null ? String(currentUser.value.id) : null;
      broadcastCrossTabSession('session-refreshed', activeUserId);
    }
    return true;
  };

  /**
   * Single-Flight 并发刷新锁：全站（管理端 + 销售端）共享唯一一次 POST /api/v1/auth/refresh，
   * 杜绝并发 401 撞击服务端触发 Refresh Token 重放熔断；
   * 跨标签并发命中服务端 409 CONCURRENT_REFRESH（retryable: true）时绝不清空会话或踢登出，
   * 短暂抖动等待（或收到胜出标签广播立即唤醒）后复用最新 Cookie 恢复重试。
   */
  const refreshSession = async (): Promise<boolean> => {
    if (activeRefreshPromise) {
      return activeRefreshPromise;
    }

    const startEpoch = authEpoch;
    const sessionSignal = abortController.signal;
    const promise = (async () => {
      try {
        const response = await request(API.AUTH_REFRESH, {
          method: 'POST',
          credentials: 'include',
          headers: new Headers({ 'Content-Type': 'application/json' }),
          signal: sessionSignal,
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
          const activeUserId = currentUser.value?.id != null ? String(currentUser.value.id) : null;
          broadcastCrossTabSession('session-refreshed', activeUserId);
          return true;
        }
        if (
          isConcurrentRefreshConflict(
            response.status,
            typeof payload?.code === 'string' ? payload.code : '',
            payload
          )
        ) {
          return await recoverFromConcurrentRefresh(startEpoch, sessionSignal);
        }
        return false;
      } catch (error: unknown) {
        if (startEpoch !== authEpoch || isAbortError(error)) {
          return false;
        }
        const status = getErrorStatus(error);
        const code = getErrorCode(error);
        const errorData =
          typeof error === 'object' && error !== null && 'data' in error
            ? (error as { data?: unknown }).data
            : undefined;
        if (isConcurrentRefreshConflict(status, code, errorData)) {
          return await recoverFromConcurrentRefresh(startEpoch, sessionSignal);
        }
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
   * 检查登录状态（Single-Flight 合并并发 /me；Access 过期时自动单飞刷新一次；带 Epoch 守卫防覆写）
   * @returns 是否已登录
   */
  const checkAuth = async (): Promise<boolean> => {
    if (activeCheckAuthPromise && activeCheckAuthEpoch === authEpoch) {
      return activeCheckAuthPromise;
    }

    const startEpoch = authEpoch;
    const wasAuthenticated = isAuthenticated.value;
    const sessionSignal = abortController.signal;

    const promise = (async (): Promise<boolean> => {
      try {
        isLoading.value = true;
        const response = await request(API.USER, {
          method: 'GET',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
          },
          signal: sessionSignal,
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
          clearSessionStateInternal({ reason: 'expired', notify: true });
        } else {
          isAuthenticated.value = false;
          currentUser.value = null;
        }
        return false;
      } catch (error: unknown) {
        if (startEpoch !== authEpoch) {
          return isAuthenticated.value;
        }
        if (isAbortError(error)) {
          return false;
        }
        const status = getErrorStatus(error);
        if (status === 401) {
          const refreshed = await refreshSession();
          if (startEpoch !== authEpoch) {
            return isAuthenticated.value;
          }
          if (refreshed) {
            // 若刷新接口仅签发 Cookie 未返回用户 DTO，补拉一次 /me 确保 currentUser 完整水合
            if (!currentUser.value) {
              try {
                const meRes = await request(API.USER, {
                  method: 'GET',
                  credentials: 'include',
                  headers: { 'Content-Type': 'application/json' },
                  signal: sessionSignal,
                });
                const meJson: AuthApiResponse = await meRes.json().catch(() => ({ success: false }));
                if (startEpoch === authEpoch && meJson.success) {
                  currentUser.value = normalizeHydratedUser(meJson.data) ?? currentUser.value;
                }
              } catch (meError: unknown) {
                if (getErrorStatus(meError) === 401 && startEpoch === authEpoch) {
                  clearSessionStateInternal({ reason: 'expired', notify: wasAuthenticated });
                  return false;
                }
                // 静默降级：保留刷新成功的认证态
              }
            }
            return true;
          }
        } else {
          console.error('Auth check failed:', error);
        }

        if (startEpoch !== authEpoch) {
          return isAuthenticated.value;
        }
        if (wasAuthenticated || status === 401) {
          clearSessionStateInternal({ reason: 'expired', notify: wasAuthenticated });
        } else {
          isAuthenticated.value = false;
          currentUser.value = null;
        }
        return false;
      } finally {
        if (startEpoch === authEpoch) {
          isLoading.value = false;
        }
        if (activeCheckAuthPromise === promise) {
          activeCheckAuthPromise = null;
          activeCheckAuthEpoch = -1;
        }
      }
    })();

    activeCheckAuthPromise = promise;
    activeCheckAuthEpoch = startEpoch;
    return promise;
  };

  /**
   * 带认证的 fetch 封装：
   * - 首试前固化 Idempotency-Key，保证 401 透明刷新重试复用同一幂等键；
   * - 使用不断链的信号组合，响应头到达后仍可被调用方或登出中止；
   * - 401 刷新成功后严格校验 authEpoch，杜绝切账号重放旧写请求。
   */
  const authFetch = async (
    url: string,
    options: RequestInit & { timeout?: number; skipRefresh?: boolean } = {}
  ): Promise<Response> => {
    const startEpoch = authEpoch;
    const { skipRefresh = false, ...rawOptions } = options;
    const { signal, cleanup } = mergeAbortSignals([rawOptions.signal, abortController.signal]);

    // 首试前固化变更方法的 Idempotency-Key，确保 401 刷新重试与首试完全同键
    const baseHeaders = new Headers(injectIdempotencyKey(rawOptions.headers, rawOptions.method));
    const buildOpts = (): RequestInit & { timeout?: number } => ({
      ...rawOptions,
      credentials: 'include' as const,
      headers: new Headers(baseHeaders),
      signal,
    });

    let succeeded = false;
    try {
      const response = await request(url, buildOpts());
      succeeded = true;
      return response;
    } catch (error: unknown) {
      if (isAbortError(error)) {
        throw error;
      }

      const status = getErrorStatus(error);
      if (status === 403 && getErrorCode(error) === 'PASSWORD_CHANGE_REQUIRED') {
        markMustChangePassword();
        throw error;
      }

      if (status === 401) {
        if (!skipRefresh && !shouldSkipRefresh(url)) {
          const refreshed = await refreshSession();
          if (refreshed) {
            // 刷新已成功：若期间调用方自行取消该请求，抛出 AbortError，严禁跌落清空刚续期成功的全局会话
            if (rawOptions.signal?.aborted) {
              const reason = rawOptions.signal.reason;
              if (reason instanceof Error && isAbortError(reason)) {
                throw reason;
              }
              const abortErr = new Error(
                typeof reason === 'string' && reason ? reason : 'The operation was aborted.'
              );
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            // 严格校验 epoch，严禁在已登出或切换账号后用新身份重放旧请求，亦不破坏新会话
            if (startEpoch !== authEpoch) {
              throw error;
            }
            try {
              const retryResponse = await request(url, buildOpts());
              succeeded = true;
              return retryResponse;
            } catch (retryError: unknown) {
              if (getErrorStatus(retryError) === 401 && startEpoch === authEpoch) {
                clearSessionStateInternal({ reason: 'expired', notify: true });
              }
              throw retryError;
            }
          }
        }
        if (startEpoch === authEpoch) {
          clearSessionStateInternal({ reason: 'expired', notify: true });
        }
      }
      throw error;
    } finally {
      // 成功返回 Response 时绝不拆链，保证 SSE 流与响应体消费期间 caller/logout abort 依然生效
      if (!succeeded) {
        cleanup();
      }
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
      clearSessionStateInternal({ reason: 'logout', broadcast: true, notify: true });
    }
  };

  /**
   * 全设备退出登录（本地状态必清理，返回 { ok, error } 供调用方区分远端是否成功吊销）
   */
  const logoutAll = async (): Promise<LogoutResult> => {
    const logoutSignal = new AbortController().signal;
    abortControllerWithReason(abortController, 'logout-all');
    abortController = new AbortController();
    let ok = true;
    let error: unknown;
    try {
      await request(API.AUTH_LOGOUT_ALL, {
        method: 'POST',
        credentials: 'include',
        signal: logoutSignal,
      });
    } catch (e) {
      ok = false;
      error = e;
      console.error('Logout all failed:', e);
    } finally {
      clearSessionStateInternal({ reason: 'logout', broadcast: true, notify: false });
    }
    return { ok, ...(error !== undefined ? { error } : {}) };
  };

  /**
   * 退出当前设备登录（本地状态必清理，返回 { ok, error } 供调用方准确反馈网络异常）
   */
  const logout = async (): Promise<LogoutResult> => {
    const logoutController = new AbortController();
    abortControllerWithReason(abortController, 'logout');
    abortController = new AbortController();
    let ok = true;
    let error: unknown;
    try {
      await request(API.LOGOUT, {
        method: 'POST',
        credentials: 'include',
        signal: logoutController.signal,
      });
    } catch (e) {
      ok = false;
      error = e;
      console.error('Logout failed:', e);
    } finally {
      clearSessionStateInternal({ reason: 'logout', broadcast: true, notify: false });
    }
    return { ok, ...(error !== undefined ? { error } : {}) };
  };

  return {
    isAuthenticated,
    currentUser,
    isLoading,
    canAccessAdmin,
    canAccessSales,
    isOwner,
    mustChangePassword,
    defaultHome,
    managedStores,
    salesStores,
    getAuthEpoch,
    getSessionAbortSignal,
    markMustChangePassword,
    onSessionInvalidated,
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
