import { ref, onScopeDispose, getCurrentScope } from 'vue';
import { API } from '@/utils/constants';
import { useAuth } from '@/composables/useAuth';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { isAbortError } from '@/utils/app-error';
import { extractErrorMessage } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';

/** 通知项接口（与后端 D1 notifications 行契约及前端展示字段对齐） */
export interface NotificationItem {
  id: string;
  title?: string;
  content?: string;
  message?: string;
  link?: string | null;
  is_read: number;
  type?: string;
  created_at?: number | string;
  createdAt?: number | string;
  [key: string]: unknown;
}

/** 通知 API 响应接口 */
interface NotificationsApiResponse {
  success: boolean;
  data?: {
    list: NotificationItem[];
    unreadCount: number;
  };
  error?: string;
  [key: string]: unknown;
}

// Global state to share across components (e.g. Header and List)
const notifications = ref<NotificationItem[]>([]);
const unreadCount = ref<number>(0);
const loading = ref<boolean>(false);
// 最近一次拉取失败信息（非 403）：供视图渲染错误态 + 重试，
// 避免把故障静默呈现成"没有提醒"的空状态
const loadError = ref<string>('');
const initialized = ref<boolean>(false);
const permissionDenied = ref<boolean>(false);
const permissionDeniedReason = ref<string>('');
const lastNotificationTime = ref<number>(Date.now()); // SOTA: Signal for auto-refresh
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollingOwner: symbol | null = null;
let activePollInterval = 10000;
let consecutivePollFailures = 0;
let notificationRequestId = 0;
let activeFetchController: AbortController | null = null;
let visibilityResumeHandler: (() => void) | null = null;

/** 轮询失败退避封顶（5 分钟） */
const POLL_BACKOFF_MAX_MS = 5 * 60 * 1000;

// 模式配置（销售端已切换为无 URL Token 的有状态会话）
let currentMode: 'admin' | 'sales' = 'admin';
let salesScopeKey: string | null = null;

function abortActiveFetch(): void {
  if (activeFetchController) {
    activeFetchController.abort();
    activeFetchController = null;
  }
}

function detachVisibilityListener(): void {
  if (visibilityResumeHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', visibilityResumeHandler);
    visibilityResumeHandler = null;
  }
}

/**
 * 重置全局通知状态并停止轮询（供登出 / 401 会话清理调用）
 */
export function resetNotificationsState(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  detachVisibilityListener();
  abortActiveFetch();
  pollingOwner = null;
  consecutivePollFailures = 0;
  notificationRequestId += 1;
  notifications.value = [];
  unreadCount.value = 0;
  loading.value = false;
  loadError.value = '';
  initialized.value = false;
  permissionDenied.value = false;
  permissionDeniedReason.value = '';
}

registerSessionCleanup(resetNotificationsState);

/**
 * 通知中心 Composable
 * 支持管理端和销售端两种模式，具备单主轮询、前台恢复补拉、AbortController 取消与按 ID 精准回滚。
 */
export function useNotifications() {
  const { authFetch } = useAuth();
  const { requestSales } = useRequestAdapters();
  const { publishRefresh } = useAppRefreshBus();
  const { t } = useI18n();
  const { addToast } = useToast();
  const ownerId = Symbol('notifications-poll-owner');

  const stopActivePolling = (): void => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    detachVisibilityListener();
    pollingOwner = null;
    consecutivePollFailures = 0;
  };

  /**
   * 设置销售端模式
   * @param scopeKey - 可选会话/销售员标识，用于在切换账号时重置通知状态
   */
  const setSalesMode = (scopeKey: string = 'sales-session'): void => {
    const normalizedScope = String(scopeKey || 'sales-session');
    if (currentMode !== 'sales' || salesScopeKey !== normalizedScope) {
      stopActivePolling();
    }
    abortActiveFetch();
    notificationRequestId += 1;
    currentMode = 'sales';
    salesScopeKey = normalizedScope;
    // 重置状态
    notifications.value = [];
    unreadCount.value = 0;
    loadError.value = '';
    initialized.value = false;
    permissionDenied.value = false;
    permissionDeniedReason.value = '';
  };

  /**
   * 设置管理端模式
   */
  const setAdminMode = ({
    preserveIfSameMode = false,
  }: { preserveIfSameMode?: boolean } = {}): void => {
    const isAlreadyAdmin = currentMode === 'admin' && salesScopeKey === null;
    if (preserveIfSameMode && isAlreadyAdmin) {
      return;
    }
    if (!isAlreadyAdmin) {
      stopActivePolling();
    }
    abortActiveFetch();
    notificationRequestId += 1;
    currentMode = 'admin';
    salesScopeKey = null;
    notifications.value = [];
    unreadCount.value = 0;
    loadError.value = '';
    initialized.value = false;
    permissionDenied.value = false;
    permissionDeniedReason.value = '';
  };

  /**
   * 获取当前模式的 API 端点
   */
  const getApiUrl = (): string => {
    if (currentMode === 'sales') {
      return API.SALES_NOTIFICATIONS;
    }
    return API.NOTIFICATIONS;
  };

  /**
   * 获取已读 API 端点
   */
  const getReadApiUrl = (id: string): string => {
    if (currentMode === 'sales') {
      return API.SALES_NOTIFICATIONS_READ(id);
    }
    return API.NOTIFICATIONS_READ(id);
  };

  const fetchByMode = (url: string, options: RequestInit = {}) => {
    if (currentMode === 'sales') {
      return requestSales(url, options);
    }
    return authFetch(url, options);
  };

  const fetchNotifications = async (): Promise<boolean> => {
    abortActiveFetch();
    const requestId = ++notificationRequestId;
    const mode = currentMode;
    const controller = new AbortController();
    activeFetchController = controller;
    loading.value = true;
    try {
      const res = await fetchByMode(getApiUrl(), { signal: controller.signal });
      const result: NotificationsApiResponse = await res.json();
      if (requestId !== notificationRequestId) {
        return false;
      }
      if (result.success && result.data) {
        permissionDenied.value = false;
        permissionDeniedReason.value = '';
        loadError.value = '';
        const newUnreadCount = result.data.unreadCount;

        // SOTA: 如果未读数量增加，说明有新消息，触发刷新信号
        if (newUnreadCount > unreadCount.value) {
          lastNotificationTime.value = Date.now();
          publishRefresh({
            module: mode === 'sales' ? 'salesOrders' : 'orders',
            reason: 'notification',
          });
        }

        notifications.value = result.data.list;
        unreadCount.value = newUnreadCount;
        initialized.value = true;
        return true;
      }
      loadError.value =
        (typeof result?.error === 'string' && result.error) || t('common.text.load_failed');
    } catch (e: unknown) {
      if (requestId !== notificationRequestId || isAbortError(e)) {
        return false;
      }
      if (
        typeof e === 'object' &&
        e !== null &&
        'status' in e &&
        Number((e as Record<string, unknown>).status) === 403
      ) {
        permissionDenied.value = true;
        const errObj = e as Record<string, unknown>;
        permissionDeniedReason.value =
          typeof errObj.data === 'object' &&
          errObj.data !== null &&
          'error' in (errObj.data as Record<string, unknown>)
            ? String((errObj.data as Record<string, unknown>).error)
            : (errObj.message as string) || t('common.error.forbidden');
        stopActivePolling();
        return false;
      }
      console.error('Failed to fetch notifications', e);
      loadError.value = extractErrorMessage(e, t('common.text.load_failed'));
    } finally {
      if (activeFetchController === controller) {
        activeFetchController = null;
      }
      if (requestId === notificationRequestId) {
        loading.value = false;
      }
    }
    return false;
  };

  /**
   * 标记单条通知为已读（按 ID 在当前列表中精准回滚，即使期间轮询替换数组也不丢失）
   */
  const markAsRead = async (id: string): Promise<void> => {
    const item = notifications.value.find((n) => n.id === id);
    if (!item || item.is_read !== 0) return;

    item.is_read = 1;
    unreadCount.value = Math.max(0, unreadCount.value - 1);

    try {
      await fetchByMode(getReadApiUrl(id), { method: 'POST' });
    } catch (e: unknown) {
      const currentTarget = notifications.value.find((n) => n.id === id);
      if (currentTarget && currentTarget.is_read !== 0) {
        currentTarget.is_read = 0;
      }
      unreadCount.value += 1;
      console.error('Failed to mark as read', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
    }
  };

  /**
   * 标记所有通知为已读（失败按原 unreadCount 与 ID 集合精准回滚，解决跨页未读计数失真与数组替换竞态）
   */
  const markAllAsRead = async (): Promise<void> => {
    const previousUnreadCount = unreadCount.value;
    const previouslyUnreadIds = new Set(
      notifications.value.filter((n) => n.is_read === 0).map((n) => n.id)
    );
    notifications.value.forEach((n) => (n.is_read = 1));
    unreadCount.value = 0;

    try {
      await fetchByMode(getReadApiUrl('all'), { method: 'POST' });
    } catch (e: unknown) {
      for (const item of notifications.value) {
        if (previouslyUnreadIds.has(item.id)) {
          item.is_read = 0;
        }
      }
      unreadCount.value = Math.max(previousUnreadCount, previouslyUnreadIds.size);
      console.error('Failed to mark all as read', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
    }
  };

  /**
   * 按当前退避状态排定下一轮轮询
   */
  const scheduleNextPoll = (interval: number, delay: number, owner: symbol): void => {
    if (pollingOwner !== owner) return;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runPollCycle(interval, owner);
    }, delay);
  };

  /**
   * 执行一轮轮询并根据结果决定下一轮间隔
   */
  const runPollCycle = async (
    interval: number,
    owner: symbol,
    isInitial = false
  ): Promise<void> => {
    if (!isInitial && typeof document !== 'undefined' && document.hidden) {
      // 页面隐藏时跳过本轮，保持基础节奏
      scheduleNextPoll(interval, interval, owner);
      return;
    }
    const ok = await fetchNotifications();
    if (pollingOwner !== owner) return;
    if (ok) {
      consecutivePollFailures = 0;
      scheduleNextPoll(interval, interval, owner);
    } else {
      consecutivePollFailures += 1;
      const delay = Math.min(interval * 2 ** consecutivePollFailures, POLL_BACKOFF_MAX_MS);
      scheduleNextPoll(interval, delay, owner);
    }
  };

  /**
   * 启动轮询更新通知（含标签页切回前台自动补拉）
   */
  const startPolling = (interval: number = 10000): void => {
    if (pollingOwner) return;
    pollingOwner = ownerId;
    activePollInterval = interval;
    consecutivePollFailures = 0;

    detachVisibilityListener();
    if (typeof document !== 'undefined') {
      visibilityResumeHandler = () => {
        if (!document.hidden && pollingOwner === ownerId && !permissionDenied.value) {
          if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = null;
          }
          void runPollCycle(activePollInterval, ownerId, true);
        }
      };
      document.addEventListener('visibilitychange', visibilityResumeHandler);
    }

    void runPollCycle(interval, ownerId, true);
  };

  /**
   * 停止轮询
   */
  const stopPolling = (): void => {
    if (pollingOwner !== ownerId) return;
    stopActivePolling();
  };

  // 组件卸载时自动停止轮询
  if (getCurrentScope()) {
    onScopeDispose(() => {
      stopPolling();
    });
  }

  return {
    notifications,
    unreadCount,
    loading,
    loadError,
    initialized,
    permissionDenied,
    permissionDeniedReason,
    lastNotificationTime,
    fetchNotifications,
    markAsRead,
    markAllAsRead,
    startPolling,
    stopPolling,
    setSalesMode,
    setAdminMode,
  };
}
