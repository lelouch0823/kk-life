import { ref, onScopeDispose, getCurrentScope } from 'vue';
import { API } from '@/utils/constants';
import { useAuth } from '@/composables/useAuth';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { extractErrorMessage } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';

/** 通知项接口 */
interface Notification {
  id: string;
  title?: string;
  message?: string;
  is_read: number;
  type?: string;
  createdAt?: string;
  [key: string]: unknown;
}

/** 通知 API 响应接口 */
interface NotificationsApiResponse {
  success: boolean;
  data?: {
    list: Notification[];
    unreadCount: number;
  };
  error?: string;
  [key: string]: unknown;
}

// Global state to share across components (e.g. Header and List)
const notifications = ref<Notification[]>([]);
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
let consecutivePollFailures = 0;
let notificationRequestId = 0;

/** 轮询失败退避封顶（5 分钟） */
const POLL_BACKOFF_MAX_MS = 5 * 60 * 1000;

// 模式配置（销售端已切换为无 URL Token 的有状态会话）
let currentMode: 'admin' | 'sales' = 'admin';
let salesScopeKey: string | null = null;

/**
 * 重置全局通知状态并停止轮询（供登出 / 401 会话清理调用）
 */
export function resetNotificationsState(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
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
 * 支持管理端和销售端两种模式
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
    notificationRequestId += 1;
    currentMode = 'sales';
    salesScopeKey = normalizedScope;
    // 重置状态
    notifications.value = [];
    unreadCount.value = 0;
    initialized.value = false;
    permissionDenied.value = false;
    permissionDeniedReason.value = '';
  };

  /**
   * 设置管理端模式
   */
  const setAdminMode = ({ preserveIfSameMode = false }: { preserveIfSameMode?: boolean } = {}): void => {
    const isAlreadyAdmin = currentMode === 'admin' && salesScopeKey === null;
    if (preserveIfSameMode && isAlreadyAdmin) {
      return;
    }
    if (!isAlreadyAdmin) {
      stopActivePolling();
    }
    notificationRequestId += 1;
    currentMode = 'admin';
    salesScopeKey = null;
    notifications.value = [];
    unreadCount.value = 0;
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
    const requestId = ++notificationRequestId;
    const mode = currentMode;
    loading.value = true;
    try {
      const res = await fetchByMode(getApiUrl());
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
    } catch (e: unknown) {
      if (requestId !== notificationRequestId) {
        return false;
      }
      if (typeof e === 'object' && e !== null && 'status' in e && Number((e as Record<string, unknown>).status) === 403) {
        permissionDenied.value = true;
        const errObj = e as Record<string, unknown>;
        permissionDeniedReason.value = (typeof errObj.data === 'object' && errObj.data !== null && 'error' in (errObj.data as Record<string, unknown>))
          ? String((errObj.data as Record<string, unknown>).error)
          : (errObj.message as string) || t('common.error.forbidden');
        stopActivePolling();
        return false;
      }
      console.error('Failed to fetch notifications', e);
      loadError.value = extractErrorMessage(e, t('common.text.load_failed'));
    } finally {
      if (requestId === notificationRequestId) {
        loading.value = false;
      }
    }
    return false;
  };

  /**
   * 标记通知为已读
   * @param id - 通知 ID
   */
  const markAsRead = async (id: string): Promise<void> => {
    // 乐观更新
    const item = notifications.value.find((n) => n.id === id);
    if (item && item.is_read === 0) {
      item.is_read = 1;
      unreadCount.value = Math.max(0, unreadCount.value - 1);

      try {
        await fetchByMode(getReadApiUrl(id), { method: 'POST' });
      } catch (e: unknown) {
        // 失败回滚乐观状态：否则 UI 显示已读而服务端仍是未读，用户会漏处理
        item.is_read = 0;
        unreadCount.value += 1;
        console.error('Failed to mark as read', e);
        addToast({
          message: extractErrorMessage(e, t('common.operationFailed')),
          type: 'error',
        });
      }
    }
  };

  /**
   * 标记所有通知为已读
   */
  const markAllAsRead = async (): Promise<void> => {
    // 乐观更新
    const previouslyUnread = notifications.value.filter((n) => n.is_read === 0);
    notifications.value.forEach((n) => (n.is_read = 1));
    unreadCount.value = 0;

    try {
      await fetchByMode(getReadApiUrl('all'), { method: 'POST' });
    } catch (e: unknown) {
      // 失败回滚乐观状态
      for (const item of previouslyUnread) {
        item.is_read = 0;
      }
      unreadCount.value = previouslyUnread.length;
      console.error('Failed to mark all as read', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
    }
  };

  /**
   * 按当前退避状态排定下一轮轮询
   * @param interval - 基础轮询间隔 (毫秒)
   * @param delay - 本次排定的延迟
   * @param owner - 启动本次轮询周期的所有者（防止过期周期重新排程）
   */
  const scheduleNextPoll = (interval: number, delay: number, owner: symbol): void => {
    if (pollingOwner !== owner) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runPollCycle(interval, owner);
    }, delay);
  };

  /**
   * 执行一轮轮询并根据结果决定下一轮间隔：
   * 成功复位为基础间隔；失败按 2^n 指数退避（封顶 POLL_BACKOFF_MAX_MS）；
   * 轮询期间被停止（403 停止语义 / stopPolling）则不再排程。
   * 首轮（isInitial）不做隐藏跳过，保证 startPolling 后立即发起首次请求
   */
  const runPollCycle = async (interval: number, owner: symbol, isInitial = false): Promise<void> => {
    if (!isInitial && document.hidden) {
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
   * 启动轮询更新通知
   * @param interval - 基础轮询间隔 (毫秒)
   */
  const startPolling = (interval: number = 10000): void => {
    if (pollingOwner) return;
    pollingOwner = ownerId;
    consecutivePollFailures = 0;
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
    lastNotificationTime, // Export signal
    fetchNotifications,
    markAsRead,
    markAllAsRead,
    startPolling,
    stopPolling,
    // 模式切换
    setSalesMode,
    setAdminMode,
  };
}
