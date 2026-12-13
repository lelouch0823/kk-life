import { formatCurrencyCompact } from '@/utils/formatters';
import { getStatusTone } from '@/design-system/toneContract';

export type DashboardTrendRange = '7d' | '14d' | '30d';
export type DashboardLayoutMode = 'cold_start' | 'files_only' | 'store_scoped' | 'standard';

export interface DashboardPendingOrder {
  id: string;
  orderNo: string;
  name: string;
  summaryName: string;
  salespersonName: string;
  storeName: string;
  createdAt: number | string;
  status: string;
}

export interface DashboardShareItem {
  id: string;
  name: string;
  shareToken: string | null;
  shareUrl: string | null;
  expiresAt: number | string | null;
  hasPassword: boolean;
}

export interface DashboardFileItem {
  id?: string;
  name: string;
  size: number;
  type?: string;
  url?: string;
  timestamp?: number | string;
}

export interface DashboardTrendPoint {
  date: string;
  orderCount: number;
}

export interface DashboardStatusItem {
  status: string;
  count: number;
}

export interface DashboardInventorySummary {
  totalSkus: number;
  lowStockCount: number;
  zeroStockCount: number;
  totalInventoryValue: number | null;
}

export interface DashboardInventoryAlertItem {
  variantId: string;
  productId: string;
  productName: string;
  sku: string;
  variantLabel: string;
  available: number;
  onHand: number;
  reserved: number;
  alertThreshold: number;
  level: 'zero' | 'low';
}

export interface DashboardProcurementStats {
  total: number;
  draftCount: number;
  orderedCount: number;
  shippingCount: number;
  arrivedCount: number;
  completedCount: number;
  cancelledCount: number;
  outstandingQty: number;
}

export interface DashboardActivePurchaseOrder {
  id: string;
  poNo: string;
  status: string;
  remark: string;
  createdAt: number;
  updatedAt: number;
  itemCount: number;
  linkedOrderCount: number;
  orderedQty: number;
  receivedQty: number;
  outstandingQty: number;
}

export interface DashboardAgingBucket {
  label: string;
  orderCount: number;
  totalPaid: number;
  totalAmount: number;
  outstanding: number;
}

export interface DashboardDebtorItem {
  customerId: string;
  customerName: string;
  customerCompany: string;
  orderCount: number;
  totalAmount: number;
  totalPaid: number;
  outstanding: number;
}

export interface DashboardReceivablesData {
  orderCount: number;
  totalAmount: number;
  totalPaid: number;
  totalOutstanding: number;
  overpaidAmount: number;
  aging: DashboardAgingBucket[];
  topDebtors: DashboardDebtorItem[];
}

export interface DashboardStoreBreakdownItem {
  storeId: string;
  storeName: string;
  todayCount: number;
  weekCount: number;
  pendingCount: number;
  completedCount: number;
  activeCount: number;
  fulfillmentRate: number;
}

export interface DashboardOverviewModel {
  isStoreScoped: boolean;
  scopedStores: string[];
  storeBreakdown: DashboardStoreBreakdownItem[];
  todayCount: number;
  pendingCount: number;
  weekCount: number;
  lastWeekCount: number;
  activeSharesCount: number;
  profit: {
    totalRevenue: number;
    totalCost: number;
    totalProfit: number;
    margin: number;
  } | null;
  recentPendingOrders: DashboardPendingOrder[];
  recentFiles: DashboardFileItem[];
  recentShares: DashboardShareItem[];
  salesTrend: DashboardTrendPoint[];
  statusDistribution: DashboardStatusItem[];
  sparklines: {
    today: number[];
    pending: number[];
    week: number[];
    shares: number[];
  };
  inventory: {
    summary: DashboardInventorySummary;
    zeroStockItems: DashboardInventoryAlertItem[];
    lowStockItems: DashboardInventoryAlertItem[];
  } | null;
  procurement: {
    stats: DashboardProcurementStats;
    activeOrders: DashboardActivePurchaseOrder[];
  } | null;
  receivables: DashboardReceivablesData | null;
}

export interface DashboardPermissionFlags {
  canManageOrders: boolean;
  canManageProducts: boolean;
  canManageSpaces: boolean;
  canReadFiles: boolean;
}

export interface DashboardKpiCard {
  key: string;
  label: string;
  value: string | number;
  icon: string;
  tone: string;
  footer: string;
  badgeText: string;
  badgeTone: string;
  sparkValues: number[];
  clickable: boolean;
  routeTo?: string | { name: string; query?: Record<string, string> };
  action?: 'open-shares';
}

type TranslateFn = (key: string, fallback?: string, params?: Record<string, unknown>) => string;

function toNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizePendingOrder(raw: Record<string, unknown>): DashboardPendingOrder {
  const name = String(raw.name || raw.summaryName || raw.productName || '').trim();
  const summaryName = String(raw.summaryName || raw.name || raw.productName || '').trim();
  return {
    id: String(raw.id || ''),
    orderNo: String(raw.orderNo || raw.order_no || ''),
    name,
    summaryName,
    salespersonName: String(raw.salespersonName || raw.salesperson_name || ''),
    storeName: String(raw.storeName || raw.store_name_snapshot || raw.store_name || ''),
    createdAt: (raw.createdAt ?? raw.created_at ?? '') as number | string,
    status: String(raw.status || 'pending'),
  };
}

function normalizeShareItem(raw: Record<string, unknown>): DashboardShareItem {
  const shareToken = (raw.shareToken ?? raw.share_token ?? null) as string | null;
  const shareUrl =
    (raw.shareUrl as string | null) ?? (shareToken ? `/gallery/${shareToken}` : null);
  return {
    id: String(raw.id || ''),
    name: String(raw.name || ''),
    shareToken,
    shareUrl,
    expiresAt: (raw.expiresAt ?? raw.share_expires_at ?? null) as number | string | null,
    hasPassword: Boolean(raw.hasPassword ?? raw.has_password),
  };
}

function normalizeInventory(raw: unknown): DashboardOverviewModel['inventory'] {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const sum = (obj.summary && typeof obj.summary === 'object' ? obj.summary : {}) as Record<
    string,
    unknown
  >;
  const mapAlert = (
    item: Record<string, unknown>,
    level: 'zero' | 'low'
  ): DashboardInventoryAlertItem => ({
    variantId: String(item.variantId || item.variant_id || ''),
    productId: String(item.productId || item.product_id || ''),
    productName: String(item.productName || item.product_name || ''),
    sku: String(item.sku || ''),
    variantLabel: String(item.variantLabel || item.variant_label || ''),
    available: level === 'zero' ? 0 : toNum(item.available),
    onHand: toNum(item.onHand ?? item.on_hand),
    reserved: toNum(item.reserved),
    alertThreshold: toNum(item.alertThreshold ?? item.alert_threshold, 10),
    level,
  });

  const zeroList = Array.isArray(obj.zeroStockItems)
    ? obj.zeroStockItems.map((it) => mapAlert(it as Record<string, unknown>, 'zero'))
    : [];
  const lowList = Array.isArray(obj.lowStockItems)
    ? obj.lowStockItems.map((it) => mapAlert(it as Record<string, unknown>, 'low'))
    : [];

  return {
    summary: {
      totalSkus: toNum(sum.totalSkus),
      lowStockCount: toNum(sum.lowStockCount),
      zeroStockCount: toNum(sum.zeroStockCount),
      totalInventoryValue:
        sum.totalInventoryValue != null && Number.isFinite(Number(sum.totalInventoryValue))
          ? Number(sum.totalInventoryValue)
          : null,
    },
    zeroStockItems: zeroList,
    lowStockItems: lowList,
  };
}

function normalizeProcurement(raw: unknown): DashboardOverviewModel['procurement'] {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const stats = (obj.stats && typeof obj.stats === 'object' ? obj.stats : {}) as Record<
    string,
    unknown
  >;
  const activeOrders = Array.isArray(obj.activeOrders)
    ? obj.activeOrders.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          id: String(r.id || ''),
          poNo: String(r.poNo || r.po_no || ''),
          status: String(r.status || 'draft'),
          remark: String(r.remark || ''),
          createdAt: toNum(r.createdAt ?? r.created_at),
          updatedAt: toNum(r.updatedAt ?? r.updated_at),
          itemCount: toNum(r.itemCount ?? r.item_count),
          linkedOrderCount: toNum(r.linkedOrderCount ?? r.linked_order_count),
          orderedQty: toNum(r.orderedQty ?? r.ordered_qty),
          receivedQty: toNum(r.receivedQty ?? r.received_qty),
          outstandingQty: toNum(r.outstandingQty ?? r.outstanding_qty),
        };
      })
    : [];

  return {
    stats: {
      total: toNum(stats.total),
      draftCount: toNum(stats.draft_count ?? stats.draftCount),
      orderedCount: toNum(stats.ordered_count ?? stats.orderedCount),
      shippingCount: toNum(stats.shipping_count ?? stats.shippingCount),
      arrivedCount: toNum(stats.arrived_count ?? stats.arrivedCount),
      completedCount: toNum(stats.completed_count ?? stats.completedCount),
      cancelledCount: toNum(stats.cancelled_count ?? stats.cancelledCount),
      outstandingQty: toNum(stats.outstanding_qty ?? stats.outstandingQty),
    },
    activeOrders,
  };
}

function normalizeReceivables(raw: unknown): DashboardReceivablesData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const aging = Array.isArray(obj.aging)
    ? obj.aging.map((bucket) => {
        const b = bucket as Record<string, unknown>;
        return {
          label: String(b.label || ''),
          orderCount: toNum(b.orderCount),
          totalPaid: toNum(b.totalPaid),
          totalAmount: toNum(b.totalAmount),
          outstanding: toNum(b.outstanding),
        };
      })
    : [];
  const topDebtors = Array.isArray(obj.topDebtors)
    ? obj.topDebtors.map((d) => {
        const item = d as Record<string, unknown>;
        return {
          customerId: String(item.customerId || ''),
          customerName: String(item.customerName || ''),
          customerCompany: String(item.customerCompany || ''),
          orderCount: toNum(item.orderCount),
          totalAmount: toNum(item.totalAmount),
          totalPaid: toNum(item.totalPaid),
          outstanding: toNum(item.outstanding),
        };
      })
    : [];

  return {
    orderCount: toNum(obj.orderCount),
    totalAmount: toNum(obj.totalAmount),
    totalPaid: toNum(obj.totalPaid),
    totalOutstanding: toNum(obj.totalOutstanding),
    overpaidAmount: toNum(obj.overpaidAmount),
    aging,
    topDebtors,
  };
}

function extractCounts(series: unknown): number[] {
  if (!Array.isArray(series)) return [];
  return series.map((item) => {
    if (typeof item === 'number') return toNum(item);
    const rec = (item || {}) as Record<string, unknown>;
    return toNum(rec.count ?? rec.orderCount);
  });
}

export function createEmptyDashboardModel(): DashboardOverviewModel {
  return {
    isStoreScoped: false,
    scopedStores: [],
    storeBreakdown: [],
    todayCount: 0,
    pendingCount: 0,
    weekCount: 0,
    lastWeekCount: 0,
    activeSharesCount: 0,
    profit: null,
    recentPendingOrders: [],
    recentFiles: [],
    recentShares: [],
    salesTrend: [],
    statusDistribution: [],
    sparklines: {
      today: [],
      pending: [],
      week: [],
      shares: [],
    },
    inventory: null,
    procurement: null,
    receivables: null,
  };
}

export function normalizeDashboardPayload(raw: unknown): DashboardOverviewModel {
  if (!raw || typeof raw !== 'object') {
    return createEmptyDashboardModel();
  }
  const data = raw as Record<string, unknown>;

  if (Array.isArray(data.scopedStores)) {
    const scopedStats = (data.stats && typeof data.stats === 'object' ? data.stats : {}) as Record<
      string,
      unknown
    >;
    const distMap = (
      scopedStats.statusDistribution && typeof scopedStats.statusDistribution === 'object'
        ? scopedStats.statusDistribution
        : {}
    ) as Record<string, unknown>;
    const salesTrend = Array.isArray(scopedStats.recentTrend)
      ? scopedStats.recentTrend.map((row) => {
          const r = row as Record<string, unknown>;
          return {
            date: String(r.date || ''),
            orderCount: toNum(r.count ?? r.orderCount),
          };
        })
      : [];
    const statusDistribution = Object.entries(distMap)
      .map(([status, count]) => ({ status, count: toNum(count) }))
      .filter((item) => item.count > 0);
    const storeBreakdown = Array.isArray(data.storeBreakdown)
      ? data.storeBreakdown.map((item) => {
          const s = item as Record<string, unknown>;
          return {
            storeId: String(s.storeId || s.store_id || ''),
            storeName: String(s.storeName || s.store_name || s.storeId || ''),
            todayCount: toNum(s.todayCount),
            weekCount: toNum(s.weekCount),
            pendingCount: toNum(s.pendingCount),
            completedCount: toNum(s.completedCount),
            activeCount: toNum(s.activeCount),
            fulfillmentRate: toNum(s.fulfillmentRate),
          };
        })
      : [];

    return {
      isStoreScoped: true,
      scopedStores: data.scopedStores.map((id) => String(id)),
      storeBreakdown,
      todayCount: toNum(scopedStats.today),
      pendingCount: toNum(distMap.pending),
      weekCount: toNum(scopedStats.week),
      lastWeekCount: 0,
      activeSharesCount: 0,
      profit: null,
      recentPendingOrders: Array.isArray(data.recentPendingOrders)
        ? data.recentPendingOrders.map((o) => normalizePendingOrder(o as Record<string, unknown>))
        : [],
      recentFiles: [],
      recentShares: [],
      salesTrend,
      statusDistribution,
      sparklines: {
        today: [],
        pending: [],
        week: salesTrend.slice(-7).map((p) => p.orderCount),
        shares: [],
      },
      inventory: null,
      procurement: null,
      receivables: normalizeReceivables(data.receivables),
    };
  }

  const charts = (data.charts && typeof data.charts === 'object' ? data.charts : {}) as Record<
    string,
    unknown
  >;
  const profitRaw =
    data.profit && typeof data.profit === 'object'
      ? (data.profit as Record<string, unknown>)
      : null;

  return {
    isStoreScoped: false,
    scopedStores: [],
    storeBreakdown: [],
    todayCount: toNum(data.todayCount),
    pendingCount: toNum(data.pendingCount),
    weekCount: toNum(data.weekCount),
    lastWeekCount: toNum(data.lastWeekCount),
    activeSharesCount: toNum(data.activeSharesCount),
    profit:
      profitRaw && profitRaw.totalProfit != null
        ? {
            totalRevenue: toNum(profitRaw.totalRevenue),
            totalCost: toNum(profitRaw.totalCost),
            totalProfit: toNum(profitRaw.totalProfit),
            margin: toNum(profitRaw.margin),
          }
        : null,
    recentPendingOrders: Array.isArray(data.recentPendingOrders)
      ? data.recentPendingOrders.map((o) => normalizePendingOrder(o as Record<string, unknown>))
      : [],
    recentFiles: Array.isArray(data.recentFiles)
      ? (data.recentFiles as DashboardFileItem[])
      : [],
    recentShares: Array.isArray(data.recentShares)
      ? data.recentShares.map((s) => normalizeShareItem(s as Record<string, unknown>))
      : [],
    salesTrend: Array.isArray(charts.salesTrend)
      ? charts.salesTrend.map((row) => {
          const r = row as Record<string, unknown>;
          return {
            date: String(r.date || ''),
            orderCount: toNum(r.orderCount ?? r.count),
          };
        })
      : [],
    statusDistribution: Array.isArray(charts.statusDistribution)
      ? charts.statusDistribution
          .map((row) => {
            const r = row as Record<string, unknown>;
            return {
              status: String(r.status || ''),
              count: toNum(r.count),
            };
          })
          .filter((item) => item.count > 0)
      : [],
    sparklines: {
      today: extractCounts(charts.today),
      pending: extractCounts(charts.pending),
      week: extractCounts(charts.week),
      shares: extractCounts(charts.shares),
    },
    inventory: normalizeInventory(data.inventory),
    procurement: normalizeProcurement(data.procurement),
    receivables: normalizeReceivables(data.receivables),
  };
}

export function sliceSalesTrendByRange(
  series: DashboardTrendPoint[],
  range: DashboardTrendRange
): DashboardTrendPoint[] {
  if (!Array.isArray(series) || series.length === 0) return [];
  if (range === '7d') return series.slice(-7);
  if (range === '14d') return series.slice(-14);
  return series;
}

export function summarizeSalesTrend(series: DashboardTrendPoint[]): {
  total: number;
  avg: string;
  peak: number;
} {
  if (!Array.isArray(series) || series.length === 0) {
    return { total: 0, avg: '0', peak: 0 };
  }
  const total = series.reduce((sum, item) => sum + toNum(item.orderCount), 0);
  const peak = series.reduce((max, item) => Math.max(max, toNum(item.orderCount)), 0);
  const avg = (total / series.length).toFixed(1);
  return { total, avg, peak };
}

export function buildInventoryAlertList(
  inventory: DashboardOverviewModel['inventory'],
  limit = 6
): DashboardInventoryAlertItem[] {
  if (!inventory) return [];
  const merged = [...inventory.zeroStockItems, ...inventory.lowStockItems];
  const seen = new Set<string>();
  const unique: DashboardInventoryAlertItem[] = [];
  for (const item of merged) {
    const key = item.variantId || `${item.productId}:${item.sku}`;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
    if (unique.length >= limit) break;
  }
  return unique;
}

export function computeReceivablesHighlights(receivables: DashboardReceivablesData | null): {
  hasDebt: boolean;
  paidRate: number;
  overdue60Plus: number;
  buckets: Array<DashboardAgingBucket & { percent: number; tone: string }>;
} {
  if (!receivables) {
    return { hasDebt: false, paidRate: 100, overdue60Plus: 0, buckets: [] };
  }
  const hasDebt = receivables.totalOutstanding > 0;
  const totalVolume = receivables.totalOutstanding + receivables.totalPaid;
  const paidRate = totalVolume > 0 ? Math.round((receivables.totalPaid / totalVolume) * 100) : 100;
  const overdue60Plus = receivables.aging
    .filter((b) => b.label === '61-90' || b.label === '90+')
    .reduce((sum, b) => sum + toNum(b.outstanding), 0);

  const toneByLabel: Record<string, string> = {
    '0-30': 'info',
    '31-60': 'primary',
    '61-90': 'warning',
    '90+': 'danger',
  };

  const buckets = receivables.aging.map((bucket) => ({
    ...bucket,
    percent:
      receivables.totalOutstanding > 0
        ? Math.round((bucket.outstanding / receivables.totalOutstanding) * 100)
        : 0,
    tone: toneByLabel[bucket.label] || 'neutral',
  }));

  return { hasDebt, paidRate, overdue60Plus, buckets };
}

export function buildStatusDistributionSegments(items: DashboardStatusItem[]): {
  total: number;
  segments: Array<{
    status: string;
    count: number;
    percent: number;
    tone: string;
    barClass: string;
  }>;
} {
  const valid = (Array.isArray(items) ? items : []).filter((i) => toNum(i.count) > 0);
  const total = valid.reduce((sum, i) => sum + toNum(i.count), 0);
  if (total === 0) return { total: 0, segments: [] };

  const statusBarColor: Record<string, string> = {
    pending: 'bg-warning',
    confirmed: 'bg-info',
    production: 'bg-(--color-chart-production)',
    shipping: 'bg-(--color-chart-shipping)',
    arrived: 'bg-success',
    fulfilled: 'bg-success',
    delivered: 'bg-(--color-chart-delivered)',
    rejected: 'bg-danger',
    void: 'bg-(--text-muted)',
  };

  return {
    total,
    segments: valid.map((item) => ({
      status: item.status,
      count: toNum(item.count),
      percent: Math.round((toNum(item.count) / total) * 100),
      tone: getStatusTone(item.status),
      barClass: statusBarColor[item.status] || 'bg-(--text-muted)',
    })),
  };
}

export function getActivePurchaseOrderCount(
  procurement: DashboardOverviewModel['procurement']
): number {
  if (!procurement) return 0;
  const s = procurement.stats;
  return s.draftCount + s.orderedCount + s.shippingCount + s.arrivedCount;
}

export function computeWeekTrendPercent(weekCount: number, lastWeekCount: number): number {
  if (lastWeekCount <= 0) return weekCount > 0 ? 100 : 0;
  return Math.round(((weekCount - lastWeekCount) / lastWeekCount) * 100);
}

export function resolveDashboardLayoutMode(model: DashboardOverviewModel): DashboardLayoutMode {
  if (model.isStoreScoped) {
    return 'store_scoped';
  }
  const hasOrders =
    model.todayCount > 0 ||
    model.pendingCount > 0 ||
    model.weekCount > 0 ||
    model.salesTrend.length > 0 ||
    model.statusDistribution.length > 0 ||
    model.recentPendingOrders.length > 0;
  const hasSupplyChain =
    (model.inventory
      ? model.inventory.summary.zeroStockCount + model.inventory.summary.lowStockCount > 0
      : false) || getActivePurchaseOrderCount(model.procurement) > 0;
  const hasReceivables = (model.receivables?.totalOutstanding || 0) > 0;
  const hasBiz = hasOrders || hasSupplyChain || hasReceivables;
  const hasAssets = model.recentFiles.length > 0 || model.recentShares.length > 0;

  if (!hasBiz && !hasAssets) return 'cold_start';
  if (!hasBiz && hasAssets) return 'files_only';
  return 'standard';
}

export function buildDashboardKpiCards(
  model: DashboardOverviewModel,
  permissions: DashboardPermissionFlags,
  t: TranslateFn
): DashboardKpiCard[] {
  const weekTrend = computeWeekTrendPercent(model.weekCount, model.lastWeekCount);
  const hasOrderActivity =
    model.todayCount > 0 ||
    model.pendingCount > 0 ||
    model.weekCount > 0 ||
    model.salesTrend.length > 0 ||
    model.statusDistribution.length > 0;

  const cards: DashboardKpiCard[] = [];

  // 支柱 1：待审预订单
  cards.push({
    key: 'pending',
    label: model.isStoreScoped
      ? t('dashboard.storePendingPreOrders', '本店待审预订单')
      : t('dashboard.pendingPreOrders', '待审预订单'),
    value: model.pendingCount,
    icon: model.pendingCount > 0 ? 'exclamation-circle' : 'check-circle',
    tone: model.pendingCount > 0 ? 'danger' : hasOrderActivity ? 'success' : 'neutral',
    footer: hasOrderActivity
      ? `${t('dashboard.todayShort', '今日')} ${model.todayCount} · ${t('dashboard.weekShort', '本周')} ${model.weekCount}`
      : t('dashboard.awaitingFirstOrder', '等待首笔预定'),
    badgeText:
      model.pendingCount > 0
        ? t('dashboard.actionNeeded', '需要处理')
        : hasOrderActivity
          ? t('dashboard.allCleared', '已清零')
          : t('dashboard.noBacklog', '暂无待办'),
    badgeTone: model.pendingCount > 0 ? 'danger' : hasOrderActivity ? 'success' : 'neutral',
    sparkValues: hasOrderActivity ? model.sparklines.pending : [],
    clickable: permissions.canManageOrders,
    routeTo: permissions.canManageOrders ? { name: 'Orders', query: { status: 'pending' } } : undefined,
  });

  // 支柱 2：供应链（库存预警 / 采购在途）或店长/无供应链权限回退为本周预订单
  const showSupplyChainKpi =
    !model.isStoreScoped &&
    permissions.canManageProducts &&
    (model.inventory !== null || model.procurement !== null);

  if (showSupplyChainKpi) {
    const zeroCount = model.inventory?.summary.zeroStockCount || 0;
    const lowCount = model.inventory?.summary.lowStockCount || 0;
    const alertTotal = zeroCount + lowCount;
    const activePoCount = getActivePurchaseOrderCount(model.procurement);
    const totalSkus = model.inventory?.summary.totalSkus || 0;

    cards.push({
      key: 'supplyChain',
      label: t('dashboard.supplyChainKpi', '库存预警 / 采购'),
      value:
        alertTotal > 0
          ? `${alertTotal} SKU`
          : activePoCount > 0
            ? `${activePoCount}`
            : '0',
      icon: alertTotal > 0 ? 'exclamation-triangle' : 'archive-box',
      tone:
        zeroCount > 0
          ? 'danger'
          : alertTotal > 0
            ? 'warning'
            : totalSkus > 0
              ? 'success'
              : 'neutral',
      footer:
        alertTotal > 0
          ? `${zeroCount} ${t('dashboard.zeroStockShort', '缺货')} · ${lowCount} ${t('dashboard.lowStockShort', '低库存')}`
          : activePoCount > 0
            ? `${activePoCount} ${t('dashboard.activePoShort', '笔采购进行中')}`
            : t('dashboard.inventoryHealthy', '库存水位健康'),
      badgeText:
        activePoCount > 0
          ? `${activePoCount} ${t('dashboard.poInProgressBadge', '采购中')}`
          : alertTotal > 0
            ? t('dashboard.restockNeeded', '需补货')
            : t('dashboard.statusHealthy', '健康'),
      badgeTone: activePoCount > 0 ? 'info' : alertTotal > 0 ? 'warning' : 'success',
      sparkValues: [],
      clickable: true,
      routeTo: alertTotal > 0 ? '/admin/inventory-dashboard' : '/admin/purchase-orders',
    });
  } else {
    cards.push({
      key: 'week',
      label: model.isStoreScoped
        ? t('dashboard.storeWeekPreOrders', '本店本周预订单')
        : t('dashboard.weekOrders', '本周订单'),
      value: model.weekCount,
      icon: 'chart-bar',
      tone: model.weekCount > 0 ? 'success' : 'neutral',
      footer: model.isStoreScoped
        ? t('dashboard.liveStatus', '实时监测')
        : t('dashboard.vsLastPeriod', '较上期'),
      badgeText:
        model.isStoreScoped || model.weekCount === 0
          ? t('dashboard.trendSame', '持平')
          : `${weekTrend >= 0 ? '↑' : '↓'} ${Math.abs(weekTrend)}%`,
      badgeTone:
        model.isStoreScoped || model.weekCount === 0
          ? 'neutral'
          : weekTrend >= 0
            ? 'success'
            : 'danger',
      sparkValues: hasOrderActivity ? model.sparklines.week : [],
      clickable: permissions.canManageOrders,
      routeTo: permissions.canManageOrders ? { name: 'Orders' } : undefined,
    });
  }

  // 支柱 3：应收待回款（若无应收权限或无应收对象，则回退为今日预订单）
  if (permissions.canManageOrders && model.receivables !== null) {
    const rec = computeReceivablesHighlights(model.receivables);
    cards.push({
      key: 'receivables',
      label: model.isStoreScoped
        ? t('dashboard.storeReceivablesKpi', '本店应收待回款')
        : t('dashboard.receivablesKpi', '应收待回款'),
      value: formatCurrencyCompact(model.receivables.totalOutstanding),
      icon: 'currency-dollar',
      tone:
        rec.overdue60Plus > 0
          ? 'danger'
          : rec.hasDebt
            ? 'warning'
            : model.receivables.totalPaid > 0
              ? 'success'
              : 'neutral',
      footer:
        model.receivables.orderCount > 0
          ? `${model.receivables.orderCount} ${t('dashboard.unpaidOrdersShort', '笔未结清')}`
          : t('dashboard.noOutstandingBills', '暂无欠款账单'),
      badgeText:
        rec.overdue60Plus > 0
          ? `60d+ ${formatCurrencyCompact(rec.overdue60Plus)}`
          : rec.hasDebt
            ? `${rec.paidRate}%`
            : t('dashboard.settledBadge', '已结清'),
      badgeTone: rec.overdue60Plus > 0 ? 'danger' : rec.hasDebt ? 'info' : 'success',
      sparkValues: [],
      clickable: true,
      routeTo: '/admin/receivables',
    });
  } else {
    cards.push({
      key: 'today',
      label: model.isStoreScoped
        ? t('dashboard.storeTodayPreOrders', '本店今日预订单')
        : t('dashboard.todayOrders', '今日订单'),
      value: model.todayCount,
      icon: 'clock',
      tone: model.todayCount > 0 ? 'info' : 'neutral',
      footer: t('dashboard.liveStatus', '实时监测'),
      badgeText: model.todayCount > 0 ? t('dashboard.activeBadge', '活跃') : t('dashboard.idleBadge', '待开单'),
      badgeTone: model.todayCount > 0 ? 'info' : 'neutral',
      sparkValues: hasOrderActivity ? model.sparklines.today : [],
      clickable: permissions.canManageOrders,
      routeTo: permissions.canManageOrders ? { name: 'Orders' } : undefined,
    });
  }

  // 支柱 4：累计总利润（仅 canViewCost） / 店长显示本店今日预订单 / 全局无成本权限显示活跃分享
  if (!model.isStoreScoped && model.profit) {
    cards.push({
      key: 'profit',
      label: t('dashboard.totalProfit', '总利润'),
      value: formatCurrencyCompact(model.profit.totalProfit),
      icon: 'banknotes',
      tone: model.profit.totalProfit > 0 ? 'primary' : model.profit.totalProfit < 0 ? 'danger' : 'neutral',
      footer: t('dashboard.profitMargin', '利润率'),
      badgeText: `${model.profit.margin}%`,
      badgeTone: model.profit.margin > 0 ? 'success' : model.profit.margin < 0 ? 'danger' : 'neutral',
      sparkValues: [],
      clickable: true,
      routeTo: '/admin/stats',
    });
  } else if (model.isStoreScoped) {
    cards.push({
      key: 'today',
      label: t('dashboard.storeTodayPreOrders', '本店今日预订单'),
      value: model.todayCount,
      icon: 'clock',
      tone: model.todayCount > 0 ? 'info' : 'neutral',
      footer: t('dashboard.liveStatus', '实时监测'),
      badgeText: model.todayCount > 0 ? t('dashboard.activeBadge', '活跃') : t('dashboard.idleBadge', '待开单'),
      badgeTone: model.todayCount > 0 ? 'info' : 'neutral',
      sparkValues: hasOrderActivity ? model.sparklines.today : [],
      clickable: permissions.canManageOrders,
      routeTo: permissions.canManageOrders ? { name: 'Orders' } : undefined,
    });
  } else {
    cards.push({
      key: 'shares',
      label: t('dashboard.activeShares', '活跃分享'),
      value: model.activeSharesCount,
      icon: 'share',
      tone: model.activeSharesCount > 0 ? 'primary' : 'neutral',
      footer: t('dashboard.acrossProjects', '跨所有项目'),
      badgeText:
        model.activeSharesCount > 0
          ? t('dashboard.activeBadge', '活跃')
          : t('dashboard.inactiveBadge', '未开启'),
      badgeTone: model.activeSharesCount > 0 ? 'primary' : 'neutral',
      sparkValues: model.sparklines.shares,
      clickable: permissions.canManageSpaces,
      action: permissions.canManageSpaces ? 'open-shares' : undefined,
    });
  }

  return cards;
}
