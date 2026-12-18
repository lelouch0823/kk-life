import {
  fetchSalesNotifications,
  markSalesNotificationRead,
  type SalesNotificationItem,
} from '../services/sales/notifications';
import { fetchSalesOrders } from '../services/sales/orders';

export interface NotificationStoreState {
  scopeId: string | null;
  list: SalesNotificationItem[];
  unreadCount: number;
  pendingOrderCount: number;
  loading: boolean;
}

type NotifyListener = (state: NotificationStoreState) => void;

const listeners = new Set<NotifyListener>();

let scopeId: string | null = null;
let list: SalesNotificationItem[] = [];
let unreadCount = 0;
let pendingOrderCount = 0;
let loading = false;
let epoch = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let failureStreak = 0;

function emit(): void {
  const snapshot = getNotificationState();
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {
      // ignore
    }
  });
}

function stopPollTimer(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

export function getNotificationState(): NotificationStoreState {
  return {
    scopeId,
    list: [...list],
    unreadCount,
    pendingOrderCount,
    loading,
  };
}

export function subscribeNotifications(listener: NotifyListener): () => void {
  listeners.add(listener);
  listener(getNotificationState());
  return () => {
    listeners.delete(listener);
  };
}

export function setNotificationsScope(salespersonId: string | null | undefined): void {
  const clean = String(salespersonId || '').trim() || null;
  if (clean === scopeId) return;

  epoch += 1;
  stopPollTimer();
  failureStreak = 0;
  scopeId = clean;
  list = [];
  unreadCount = 0;
  pendingOrderCount = 0;
  loading = false;
  emit();

  if (clean) {
    void refreshNotificationsAndBadges();
  }
}

export function clearNotificationsState(): void {
  setNotificationsScope(null);
}

export function pauseNotificationPolling(): void {
  stopPollTimer();
}

export function resumeNotificationPolling(): void {
  if (!scopeId) return;
  stopPollTimer();
  const baseMs = 20000;
  const delayMs = Math.min(5 * 60 * 1000, baseMs * Math.pow(2, Math.min(failureStreak, 4)));
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!scopeId) return;
    void refreshNotificationsAndBadges().finally(() => {
      if (scopeId) resumeNotificationPolling();
    });
  }, delayMs);
}

export async function refreshNotifications(silent = true): Promise<boolean> {
  if (!scopeId) return false;
  const startEpoch = epoch;
  if (!silent) {
    loading = true;
    emit();
  }

  try {
    const res = await fetchSalesNotifications({ limit: 30 });
    if (startEpoch !== epoch) return false;
    if (res.ok) {
      list = res.list;
      unreadCount = res.unreadCount;
      failureStreak = 0;
      emit();
      return true;
    }
    failureStreak += 1;
    return false;
  } finally {
    if (startEpoch === epoch && loading) {
      loading = false;
      emit();
    }
  }
}

export async function refreshPendingOrderBadge(): Promise<void> {
  if (!scopeId) return;
  const startEpoch = epoch;
  const res = await fetchSalesOrders({ page: 1, limit: 1, status: 'pending' });
  if (startEpoch !== epoch || !res.ok) return;
  pendingOrderCount = res.pagination.total;
  emit();
}

export async function refreshNotificationsAndBadges(): Promise<void> {
  await Promise.all([refreshNotifications(true), refreshPendingOrderBadge()]);
}

export async function markNotificationAsRead(id: string): Promise<boolean> {
  if (!scopeId) return false;
  const res = await markSalesNotificationRead(id);
  if (!res.ok) return false;

  if (id === 'all') {
    list = list.map((item) => ({ ...item, isRead: true }));
    unreadCount = 0;
  } else {
    let decremented = false;
    list = list.map((item) => {
      if (item.id === id && !item.isRead) {
        decremented = true;
        return { ...item, isRead: true };
      }
      return item;
    });
    if (decremented) {
      unreadCount = Math.max(0, unreadCount - 1);
    }
  }
  emit();
  return true;
}
