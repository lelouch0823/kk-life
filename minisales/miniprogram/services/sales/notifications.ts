import { API_ENDPOINTS } from '../../config/api';
import { httpRequest } from '../http/client';
import { formatRelativeTime } from '../../utils/editorial';

export interface SalesNotificationItem {
  id: string;
  type: string;
  title: string;
  content: string;
  link: string;
  orderId: string | null;
  isRead: boolean;
  createdAt: number;
  timeText: string;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function extractOrderId(r: Record<string, unknown>): string | null {
  if (r.orderId || r.order_id) return String(r.orderId || r.order_id);
  const link = String(r.link || '');
  const m = /\/orders?\/([^/?#]+)/.exec(link);
  return m ? m[1] : null;
}

export function normalizeNotification(raw: unknown): SalesNotificationItem {
  const r = asRecord(raw);
  const createdAt = Number(r.created_at || r.createdAt || 0) || 0;
  return {
    id: String(r.id || ''),
    type: String(r.type || 'order'),
    title: String(r.title || '订单通知'),
    content: String(r.content || ''),
    link: String(r.link || ''),
    orderId: extractOrderId(r),
    isRead: Boolean(r.is_read ?? r.isRead),
    createdAt,
    timeText: formatRelativeTime(createdAt),
  };
}

export async function fetchSalesNotifications(options: {
  limit?: number;
  unreadOnly?: boolean;
} = {}): Promise<{
  ok: boolean;
  list: SalesNotificationItem[];
  unreadCount: number;
  error: string | null;
}> {
  const res = await httpRequest<{ list?: unknown[]; unreadCount?: number }>({
    path: API_ENDPOINTS.salesNotifications,
    method: 'GET',
    query: {
      limit: options.limit ?? 30,
      unread_only: options.unreadOnly ? 'true' : undefined,
    },
  });

  if (!res.ok || !res.data) {
    return { ok: false, list: [], unreadCount: 0, error: res.error || '通知加载失败' };
  }

  const rawList = Array.isArray(res.data.list) ? res.data.list : [];
  return {
    ok: true,
    list: rawList.map(normalizeNotification),
    unreadCount: Number(res.data.unreadCount || 0),
    error: null,
  };
}

export async function markSalesNotificationRead(
  id: string
): Promise<{ ok: boolean; error: string | null }> {
  const res = await httpRequest({
    path: API_ENDPOINTS.salesNotificationRead(id),
    method: 'POST',
  });
  return { ok: res.ok, error: res.error };
}
