import { API_ENDPOINTS } from '../../config/api';
import { httpRequest, type RequestCancelController } from '../http/client';
import type { SalesAdvisorProfile, SalesStoreItem } from '../../stores/session';
import { formatDateTime } from '../../utils/editorial';
import { maskIpAddress } from '../../utils/privacy';

export interface SalesStatsData {
  totalOrders: number;
  completedOrders: number;
  monthOrders: number;
  pendingOrders?: number;
  completionRate: number;
  monthlyTrend: Array<{ date: string; shortDate: string; count: number }>;
}

export interface SalesSessionDevice {
  id: string;
  clientSurface: string;
  deviceLabel: string;
  ipAddress: string;
  ipAddressMasked: string;
  lastUsedAtText: string;
  createdAtText: string;
  isCurrent: boolean;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export async function fetchSalesProfile(): Promise<{
  ok: boolean;
  status: number;
  data: SalesAdvisorProfile | null;
  error: string | null;
}> {
  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.salesMe,
    method: 'GET',
  });

  if (!res.ok || !res.data) {
    return { ok: false, status: res.status, data: null, error: res.error || '获取销售资料失败' };
  }

  const d = res.data;
  const rawStores = Array.isArray(d.salesStores) ? d.salesStores : [];
  const salesStores: SalesStoreItem[] = rawStores
    .map((s) => {
      const sr = asRecord(s);
      const id = String(sr.id || '').trim();
      return id
        ? { id, name: String(sr.name || id), code: String(sr.code || '') }
        : null;
    })
    .filter((x): x is SalesStoreItem => Boolean(x));

  const salesStoreIds = Array.isArray(d.salesStoreIds)
    ? d.salesStoreIds.map((x) => String(x || '')).filter(Boolean)
    : salesStores.map((s) => s.id);

  return {
    ok: true,
    status: res.status,
    data: {
      id: String(d.id || ''),
      name: String(d.name || '销售顾问'),
      store: d.store ? String(d.store) : salesStores[0]?.name || null,
      storeId: d.storeId ? String(d.storeId) : salesStores[0]?.id || null,
      phone: d.phone ? String(d.phone) : null,
      sessionId: d.sessionId ? String(d.sessionId) : null,
      canAccessAdmin: Boolean(d.canAccessAdmin),
      salesStoreIds,
      salesStores,
    },
    error: null,
  };
}

export async function fetchSalesStats(
  cancelController?: RequestCancelController
): Promise<{
  ok: boolean;
  aborted?: boolean;
  data: SalesStatsData | null;
  error: string | null;
}> {
  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.salesStats,
    method: 'GET',
    cancelController,
  });

  if (!res.ok || !res.data) {
    return {
      ok: false,
      aborted: res.aborted,
      data: null,
      error: res.aborted ? null : res.error || '统计数据加载失败',
    };
  }

  const totalOrders = Number(res.data.totalOrders ?? 0) || 0;
  const completedOrders = Number(res.data.completedOrders ?? 0) || 0;
  const monthOrders = Number(res.data.monthOrders ?? 0) || 0;
  const pendingOrders =
    typeof res.data.pendingOrders === 'number' ? Math.max(0, Number(res.data.pendingOrders)) : undefined;
  const rawTrend = Array.isArray(res.data.monthlyTrend) ? res.data.monthlyTrend : [];

  const monthlyTrend = rawTrend.map((item) => {
    const r = asRecord(item);
    const date = String(r.date || '');
    const shortDate = date.length >= 10 ? date.slice(5) : date;
    return {
      date,
      shortDate,
      count: Number(r.count || 0) || 0,
    };
  });

  return {
    ok: true,
    data: {
      totalOrders,
      completedOrders,
      monthOrders,
      pendingOrders,
      completionRate: totalOrders > 0 ? Math.round((completedOrders / totalOrders) * 100) : 0,
      monthlyTrend,
    },
    error: null,
  };
}

export async function fetchSalesSessions(
  cancelController?: RequestCancelController
): Promise<{
  ok: boolean;
  aborted?: boolean;
  items: SalesSessionDevice[];
  error: string | null;
}> {
  const res = await httpRequest<unknown[]>({
    path: API_ENDPOINTS.salesSessions,
    method: 'GET',
    cancelController,
  });
  if (!res.ok) {
    return {
      ok: false,
      aborted: res.aborted,
      items: [],
      error: res.aborted ? null : res.error || '活跃设备加载失败',
    };
  }

  const rawList = Array.isArray(res.data) ? res.data : [];
  const items: SalesSessionDevice[] = rawList.map((item) => {
    const r = asRecord(item);
    const surface = String(r.clientSurface ?? r.client_surface ?? 'web');
    const surfaceName =
      surface === 'miniprogram' ? '微信小程序' : surface === 'wechat' ? '微信内打开' : 'Web 浏览器';
    const label = String(r.deviceLabel ?? r.device_label ?? '').trim() || surfaceName;
    const rawIp = String(r.ipAddress ?? r.ip_address ?? '未知 IP');
    return {
      id: String(r.id || ''),
      clientSurface: surface,
      deviceLabel: label,
      ipAddress: rawIp,
      ipAddressMasked: maskIpAddress(rawIp),
      lastUsedAtText: formatDateTime(Number(r.lastUsedAt ?? r.last_used_at ?? r.createdAt ?? r.created_at ?? 0)),
      createdAtText: formatDateTime(Number(r.createdAt ?? r.created_at ?? 0)),
      isCurrent: Boolean(r.isCurrent),
    };
  });

  return { ok: true, items, error: null };
}

export async function revokeSalesSession(sid: string): Promise<{
  ok: boolean;
  revokedSelf: boolean;
  error: string | null;
}> {
  const res = await httpRequest<{ revokedSelf?: boolean }>({
    path: API_ENDPOINTS.salesSessionById(sid),
    method: 'DELETE',
  });
  return {
    ok: res.ok,
    revokedSelf: Boolean(res.data?.revokedSelf),
    error: res.error,
  };
}
