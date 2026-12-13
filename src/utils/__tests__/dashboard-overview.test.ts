import { describe, expect, it } from 'vitest';
import {
  buildDashboardKpiCards,
  buildInventoryAlertList,
  buildStatusDistributionSegments,
  computeReceivablesHighlights,
  normalizeDashboardPayload,
  resolveDashboardLayoutMode,
  sliceSalesTrendByRange,
  summarizeSalesTrend,
} from '../dashboard-overview';

const t = (_key: string, fallback?: string) => fallback || _key;

describe('dashboard-overview helpers', () => {
  it('normalizes global payload including supply chain, receivables and camelCase share fallback', () => {
    const model = normalizeDashboardPayload({
      todayCount: 6,
      pendingCount: 2,
      weekCount: 30,
      lastWeekCount: 20,
      activeSharesCount: 1,
      profit: { totalRevenue: 50000, totalCost: 30000, totalProfit: 20000, margin: 40 },
      recentPendingOrders: [
        { id: 'o-1', orderNo: 'ORD-1', summaryName: 'Lamp A', salespersonName: 'Alice', createdAt: 100 },
      ],
      recentShares: [
        { id: 's-1', name: 'Winter', share_token: 'tok-1', share_expires_at: null, has_password: 1 },
      ],
      recentFiles: [{ id: 'f-1', name: 'a.webp', size: 1200 }],
      inventory: {
        summary: { totalSkus: 100, lowStockCount: 3, zeroStockCount: 2, totalInventoryValue: 90000 },
        zeroStockItems: [{ variantId: 'v-0', productName: 'P0', sku: 'S0', available: 0, alertThreshold: 5 }],
        lowStockItems: [
          { variantId: 'v-0', productName: 'P0', sku: 'S0', available: 0, alertThreshold: 5 },
          { variantId: 'v-1', productName: 'P1', sku: 'S1', available: 2, alertThreshold: 8 },
        ],
      },
      procurement: {
        stats: { draft_count: 1, ordered_count: 2, shipping_count: 1, arrived_count: 0 },
        activeOrders: [{ id: 'po-1', poNo: 'PO-1', status: 'draft', orderedQty: 10 }],
      },
      receivables: {
        orderCount: 5,
        totalAmount: 100000,
        totalPaid: 70000,
        totalOutstanding: 30000,
        overpaidAmount: 0,
        aging: [
          { label: '0-30', orderCount: 3, totalPaid: 50000, totalAmount: 65000, outstanding: 15000 },
          { label: '61-90', orderCount: 1, totalPaid: 10000, totalAmount: 20000, outstanding: 10000 },
          { label: '90+', orderCount: 1, totalPaid: 10000, totalAmount: 15000, outstanding: 5000 },
        ],
        topDebtors: [{ customerId: 'c-1', customerName: 'Bob', outstanding: 15000, orderCount: 2 }],
      },
      charts: {
        salesTrend: [
          { date: '2026-12-10', orderCount: 4 },
          { date: '2026-12-11', orderCount: 8 },
        ],
        statusDistribution: [
          { status: 'delivered', count: 18 },
          { status: 'pending', count: 2 },
        ],
        pending: [{ date: '2026-12-10', count: 1 }, { date: '2026-12-11', count: 2 }],
      },
    });

    expect(model.isStoreScoped).toBe(false);
    expect(model.recentShares[0]).toMatchObject({
      shareToken: 'tok-1',
      shareUrl: '/gallery/tok-1',
      hasPassword: true,
    });
    expect(buildInventoryAlertList(model.inventory)).toHaveLength(2);
    expect(computeReceivablesHighlights(model.receivables)).toMatchObject({
      hasDebt: true,
      paidRate: 70,
      overdue60Plus: 15000,
    });
    expect(buildStatusDistributionSegments(model.statusDistribution).total).toBe(20);
    expect(resolveDashboardLayoutMode(model)).toBe('standard');
  });

  it('resolves cold_start, files_only, and store_scoped layout modes cleanly', () => {
    const cold = normalizeDashboardPayload({
      todayCount: 0,
      pendingCount: 0,
      weekCount: 0,
      recentPendingOrders: [],
      recentFiles: [],
      recentShares: [],
    });
    expect(resolveDashboardLayoutMode(cold)).toBe('cold_start');

    const filesOnly = normalizeDashboardPayload({
      todayCount: 0,
      pendingCount: 0,
      weekCount: 0,
      recentFiles: [{ id: 'f-1', name: 'x.png', size: 100 }],
      recentShares: [],
    });
    expect(resolveDashboardLayoutMode(filesOnly)).toBe('files_only');

    const scoped = normalizeDashboardPayload({
      scopedStores: ['store-a'],
      stats: { today: 2, week: 10, statusDistribution: { pending: 1 }, recentTrend: [] },
      storeBreakdown: [{ storeId: 'store-a', storeName: 'Flagship', todayCount: 2, weekCount: 10, pendingCount: 1 }],
      receivables: { orderCount: 1, totalOutstanding: 500, totalPaid: 1000, aging: [], topDebtors: [] },
    });
    expect(resolveDashboardLayoutMode(scoped)).toBe('store_scoped');
    expect(scoped.storeBreakdown[0].storeName).toBe('Flagship');
    expect(scoped.receivables?.totalOutstanding).toBe(500);
  });

  it('always builds 4 balanced KPI cards across admin, non-cost, and store_scoped roles', () => {
    const fullModel = normalizeDashboardPayload({
      todayCount: 5,
      pendingCount: 0,
      weekCount: 20,
      lastWeekCount: 10,
      profit: { totalProfit: 12000, margin: 25 },
      inventory: { summary: { totalSkus: 30, zeroStockCount: 1, lowStockCount: 2, totalInventoryValue: 40000 } },
      procurement: { stats: { draft_count: 1 } },
      receivables: { orderCount: 2, totalOutstanding: 4500, totalPaid: 9000, aging: [], topDebtors: [] },
    });

    const adminCards = buildDashboardKpiCards(
      fullModel,
      { canManageOrders: true, canManageProducts: true, canManageSpaces: true, canReadFiles: true },
      t
    );
    expect(adminCards).toHaveLength(4);
    expect(adminCards.map((c) => c.key)).toEqual(['pending', 'supplyChain', 'receivables', 'profit']);
    expect(adminCards[0].tone).toBe('success');

    const scopedModel = normalizeDashboardPayload({
      scopedStores: ['store-1'],
      stats: { today: 3, week: 15, statusDistribution: { pending: 2 }, recentTrend: [] },
      receivables: { orderCount: 2, totalOutstanding: 1200, totalPaid: 3000, aging: [], topDebtors: [] },
    });
    const storeCards = buildDashboardKpiCards(
      scopedModel,
      { canManageOrders: true, canManageProducts: false, canManageSpaces: false, canReadFiles: false },
      t
    );
    expect(storeCards).toHaveLength(4);
    expect(storeCards.map((c) => c.key)).toEqual(['pending', 'week', 'receivables', 'today']);
  });

  it('slices sales trend by range and summarizes totals accurately', () => {
    const series = Array.from({ length: 20 }, (_, i) => ({
      date: `2026-12-${String(i + 1).padStart(2, '0')}`,
      orderCount: i + 1,
    }));
    const last7 = sliceSalesTrendByRange(series, '7d');
    expect(last7).toHaveLength(7);
    expect(summarizeSalesTrend(last7)).toEqual({ total: 119, avg: '17.0', peak: 20 });
  });
});
