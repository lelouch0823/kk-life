/**
 * 销售端个人订单脉冲概况（跨组件模块级单例 + 15s 短缓存 + single-flight 去重）
 *
 * Sales.vue 顶部待审核角标与 SalesOrderPulseCard 共用同一数据源与同一缓存实例：
 * 首页首屏 Sales.vue 预热 /api/sales/stats 后，小组件直接命中内存缓存，零新增网络请求。
 */
import { ref, type Ref } from 'vue';
import { useSalesOrderApi } from '@/composables/sales/useSalesOrderApi';

export interface SalesOrderStatusBreakdown {
  pending: number;
  inProgress: number;
  arrived: number;
  completed: number;
  rejected: number;
}

export interface SalesLatestActionableOrder {
  id: string;
  orderNo: string;
  status: string;
  summaryName: string;
  updatedAt: number | string | null;
}

export interface SalesOrderPulseData {
  totalOrders: number;
  monthOrders: number;
  completedOrders: number;
  pendingOrders: number;
  statusBreakdown: SalesOrderStatusBreakdown;
  latestActionableOrder: SalesLatestActionableOrder | null;
}

const DEFAULT_MAX_AGE_MS = 15_000;

const pulseData: Ref<SalesOrderPulseData | null> = ref(null);
const pulseLoading = ref(false);
const pulseError = ref('');
const pulseUpdatedAt = ref(0);
let inflightRefresh: Promise<unknown> | null = null;

function toNonNegativeInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

export function normalizeSalesOrderPulse(raw: unknown): SalesOrderPulseData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawBreakdown =
    obj.statusBreakdown && typeof obj.statusBreakdown === 'object'
      ? (obj.statusBreakdown as Record<string, unknown>)
      : {};

  const pendingOrders = toNonNegativeInt(obj.pendingOrders ?? obj.pending, 0);
  const completedOrders = toNonNegativeInt(obj.completedOrders, 0);
  const statusBreakdown: SalesOrderStatusBreakdown = {
    pending: toNonNegativeInt(rawBreakdown.pending, pendingOrders),
    inProgress: toNonNegativeInt(rawBreakdown.inProgress, 0),
    arrived: toNonNegativeInt(rawBreakdown.arrived, 0),
    completed: toNonNegativeInt(rawBreakdown.completed, completedOrders),
    rejected: toNonNegativeInt(rawBreakdown.rejected, 0),
  };

  const rawLatest =
    obj.latestActionableOrder && typeof obj.latestActionableOrder === 'object'
      ? (obj.latestActionableOrder as Record<string, unknown>)
      : null;
  const latestId = rawLatest ? String(rawLatest.id || '').trim() : '';
  const latestActionableOrder: SalesLatestActionableOrder | null = latestId
    ? {
        id: latestId,
        orderNo: String(rawLatest?.orderNo || ''),
        status: String(rawLatest?.status || ''),
        summaryName: String(rawLatest?.summaryName || ''),
        updatedAt: (rawLatest?.updatedAt as number | string | null) ?? null,
      }
    : null;

  return {
    totalOrders: toNonNegativeInt(obj.totalOrders, 0),
    monthOrders: toNonNegativeInt(obj.monthOrders, 0),
    completedOrders,
    pendingOrders: statusBreakdown.pending,
    statusBreakdown,
    latestActionableOrder,
  };
}

export function resetSalesOrderPulseState(): void {
  pulseData.value = null;
  pulseLoading.value = false;
  pulseError.value = '';
  pulseUpdatedAt.value = 0;
  inflightRefresh = null;
}

export function useSalesOrderPulse() {
  const salesApi = useSalesOrderApi();

  const refresh = async ({
    force = false,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
  }: { force?: boolean; maxAgeMs?: number } = {}) => {
    if (
      !force &&
      pulseData.value &&
      pulseUpdatedAt.value > 0 &&
      Date.now() - pulseUpdatedAt.value < maxAgeMs
    ) {
      return { ok: true, data: pulseData.value, cached: true };
    }
    if (inflightRefresh) {
      return inflightRefresh;
    }

    pulseLoading.value = true;
    inflightRefresh = (async () => {
      try {
        const res = await salesApi.stats();
        if (res?.ok && res.data && typeof res.data === 'object') {
          const normalized = normalizeSalesOrderPulse(res.data);
          if (normalized) {
            pulseData.value = normalized;
            pulseUpdatedAt.value = Date.now();
            pulseError.value = '';
            return { ok: true, data: normalized, cached: false };
          }
        }
        pulseError.value = res?.error || 'load_failed';
        return { ok: false, error: pulseError.value };
      } catch (err) {
        pulseError.value = (err as Error)?.message || 'network_error';
        return { ok: false, error: pulseError.value };
      } finally {
        pulseLoading.value = false;
        inflightRefresh = null;
      }
    })();

    return inflightRefresh;
  };

  const invalidate = () => {
    pulseUpdatedAt.value = 0;
  };

  return {
    pulseData,
    pulseLoading,
    pulseError,
    refresh,
    invalidate,
  };
}
