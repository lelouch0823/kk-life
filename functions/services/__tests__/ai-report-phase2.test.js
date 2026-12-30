/**
 * S1 §2.1 回归验证：
 * - resolveGlobalReportSubdomains 新增 4 个 global 子域开关严格受 OPA 权限 + global 作用域约束
 * - AIReportService 未授权子域绝不查库，授权时聚合进 <untrusted_metrics_json> 并渲染 3 个纯静态零脚本 HTML/SVG 版块
 */
import { describe, expect, it, vi } from 'vitest';
import { resolveGlobalReportSubdomains } from '../../lib/hono/_shared/stats-domain-projection.js';
import { AIReportService } from '../AIReportService.js';

function createTelemetryDbMock() {
  const makeStmt = () => {
    const stmt = {
      bind() {
        return stmt;
      },
      async run() {
        return { success: true };
      },
      async first() {
        return null;
      },
      async all() {
        return { results: [] };
      },
    };
    return stmt;
  };
  return {
    prepare: vi.fn(() => makeStmt()),
    batch: vi.fn(async () => []),
  };
}

function makeDeps() {
  return {
    orderStatsRepo: {
      getAdminStats: vi.fn(async () => ({ today: 2, week: 10, month: 30, pending: 4 })),
      getRecentPending: vi.fn(async () => []),
    },
    systemStatsRepo: {
      getCustomerStats: vi.fn(async () => ({ total: 50, newThisWeek: 3 })),
      getSpaceStats: vi.fn(async () => ({ total: 5, totalViews: 20, totalDownloads: 4 })),
      getSalespersonStats: vi.fn(async () => ({ total: 3, active: 2, topPerformers: [] })),
      getFileStats: vi.fn(async () => ({ total: 100, totalSizeBytes: 2048, byType: [] })),
    },
    inventoryDashboardRepo: {
      getSummary: vi.fn(async () => ({
        totalSkus: 88,
        lowStockCount: 6,
        zeroStockCount: 2,
        totalInventoryValue: 12345.5,
      })),
      getLowStockItems: vi.fn(async () => [
        {
          productName: '低库存外套<script>alert(1)</script>',
          sku: 'SKU-LOW-1',
          variantLabel: '黑 M',
          available: 2,
          alertThreshold: 10,
        },
      ]),
      getZeroStockItems: vi.fn(async () => [
        { productName: '零库存裙子', sku: 'SKU-ZERO-1', onHand: 0, variantLabel: '白 S' },
      ]),
    },
    goodsOverviewRepo: {
      getSummary: vi.fn(async () => ({
        totalProducts: 40,
        totalDemand: 600,
        shortageCount: 7,
        byStatus: { confirmed: { products: 5, count: 8, qty: 120 } },
      })),
    },
    purchaseOrderRepo: {
      getStats: vi.fn(async () => ({
        total: 42,
        draft_count: 3,
        ordered_count: 11,
        shipping_count: 9,
        arrived_count: 10,
        completed_count: 8,
        cancelled_count: 1,
        outstandingQty: 222,
      })),
    },
    paymentRepo: {
      getReceivablesSummary: vi.fn(async () => ({
        orderCount: 25,
        totalAmount: 50000,
        totalPaid: 32000,
        totalOutstanding: 18000,
        overpaidAmount: 100,
        aging: [
          { label: '0-30', orderCount: 12, outstanding: 8000 },
          { label: '31-60', orderCount: 7, outstanding: 5000 },
          { label: '61-90', orderCount: 4, outstanding: 3000 },
          { label: '90+', orderCount: 2, outstanding: 2000 },
        ],
      })),
      getTopDebtors: vi.fn(async () => [
        {
          customerName: '欠款大户',
          customerCompany: '某贸易公司',
          orderCount: 5,
          totalAmount: 12000,
          outstanding: 9000,
        },
      ]),
    },
  };
}

const GLOBAL_ADMIN = {
  id: 'u-admin-r',
  role: 'admin',
  assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
};

describe('S1 /report 多域权限投影与静态 HTML 报告', () => {
  it('resolveGlobalReportSubdomains 仅对同时具备 OPA 权限与 global 作用域的子域放行', () => {
    const storeScope = { mode: 'stores', storeIds: ['s-1'] };
    const globalScope = { mode: 'global', storeIds: [] };
    const storeScopedAccess = {
      canReadStats: true,
      canViewCost: true,
      canReadOrders: true,
      canManageOrders: true,
      canManageProducts: true,
      scopes: {
        stats: globalScope,
        ordersManage: storeScope,
        productsManage: storeScope,
      },
    };
    const projected = resolveGlobalReportSubdomains(storeScopedAccess);
    expect(projected.includeInventoryStats).toBe(false);
    expect(projected.includeGoodsOverview).toBe(false);
    expect(projected.includePurchaseStats).toBe(false);
    expect(projected.includeReceivablesStats).toBe(false);

    const globalAccess = {
      ...storeScopedAccess,
      scopes: {
        ...storeScopedAccess.scopes,
        ordersManage: globalScope,
        productsManage: globalScope,
      },
    };
    const fullProjected = resolveGlobalReportSubdomains(globalAccess);
    expect(fullProjected).toMatchObject({
      includeInventoryStats: true,
      includeGoodsOverview: true,
      includePurchaseStats: true,
      includeReceivablesStats: true,
    });

    // 仅有 OPA 权限布尔值但缺 global scope 同样拒绝
    const noScopeAccess = {
      canManageProducts: true,
      canManageOrders: true,
      scopes: {},
    };
    const noScopeProj = resolveGlobalReportSubdomains(noScopeAccess);
    expect(noScopeProj.includeInventoryStats).toBe(false);
    expect(noScopeProj.includeReceivablesStats).toBe(false);
  });

  it('全局 admin 报告聚合 4 个新子域并输出零脚本 KPI、SVG 水平条与欠款客户表', async () => {
    const deps = makeDeps();
    let capturedUserMsg = '';
    const callAIAuto = vi.fn(async ({ messages }) => {
      capturedUserMsg = messages[1]?.content || '';
      return {
        model: 'gpt-4o',
        content: JSON.stringify({
          summary: '库存与回款整体可控',
          highlights: ['到货节奏平稳'],
          risks: ['部分 SKU 零库存'],
          recommendations: ['优先跟进在途采购'],
        }),
      };
    });
    const service = new AIReportService(createTelemetryDbMock(), { ...deps, callAIAuto });

    const html = await service.generateReport(
      { AI_API_URL: 'https://api.example.com/v1', AI_API_KEY: 'sk-1', AI_MODELS: 'gpt-4o' },
      { user: GLOBAL_ADMIN }
    );

    expect(deps.inventoryDashboardRepo.getSummary).toHaveBeenCalledTimes(1);
    expect(deps.inventoryDashboardRepo.getLowStockItems).toHaveBeenCalledWith(5);
    expect(deps.inventoryDashboardRepo.getZeroStockItems).toHaveBeenCalledWith(5);
    expect(deps.goodsOverviewRepo.getSummary).toHaveBeenCalledTimes(1);
    expect(deps.purchaseOrderRepo.getStats).toHaveBeenCalledTimes(1);
    expect(deps.paymentRepo.getReceivablesSummary).toHaveBeenCalledWith({});
    expect(deps.paymentRepo.getTopDebtors).toHaveBeenCalledWith(5, {});

    // 静态 prompt 含跨域协同指令
    expect(callAIAuto.mock.calls[0][0].messages[0].content).toContain(
      '缺货风险 × 采购在途 × 资金回款'
    );
    // 指标进入 <untrusted_metrics_json>
    expect(capturedUserMsg).toContain('<untrusted_metrics_json>');
    expect(capturedUserMsg).toContain('inventorySummary');
    expect(capturedUserMsg).toContain('purchaseStats');
    expect(capturedUserMsg).toContain('receivablesStats');

    // HTML 三大新板块与表格/SVG 渲染
    expect(html).toContain('库存与缺货看板');
    expect(html).toContain('SKU-LOW-1');
    expect(html).toContain('SKU-ZERO-1');
    expect(html).toContain('采购执行进度');
    expect(html).toContain('应收账款与账龄概览');
    expect(html).toContain('Top 5 欠款客户');
    expect(html).toContain('欠款大户');
    expect(html).toContain('90+');
    expect(html).toContain('<svg');
    // 严格零脚本与 XSS 转义
    expect(html.toLowerCase()).not.toContain('<script');
    expect(html).not.toContain('onerror=');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('部分权限账号不查未授权子域，HTML 与模型输入均不含对应敏感指标', async () => {
    const deps = makeDeps();
    let capturedUserMsg = '';
    const callAIAuto = vi.fn(async ({ messages }) => {
      capturedUserMsg = messages[1]?.content || '';
      return { model: 'gpt-4o', content: '{"summary":"ok"}' };
    });
    // 仅授予 stats:read + orders:read，不授予 products:manage / orders:manage
    const evaluatePermission = vi.fn(async ({ permission }) =>
      ['stats:read', 'orders:read'].includes(permission)
    );
    const service = new AIReportService(createTelemetryDbMock(), {
      ...deps,
      evaluatePermission,
      callAIAuto,
    });

    // manager(global) 具备 stats:read global 与 canViewCost，但本用例 OPA 模拟未授予 products:manage / orders:manage
    const html = await service.generateReport(
      { AI_API_URL: 'https://api.example.com/v1', AI_API_KEY: 'sk-1', AI_MODELS: 'gpt-4o' },
      {
        user: {
          id: 'u-stats-only',
          role: 'manager',
          assignments: [{ role: 'manager', scope_type: 'global', scope_id: '*' }],
        },
      }
    );

    expect(deps.inventoryDashboardRepo.getSummary).not.toHaveBeenCalled();
    expect(deps.goodsOverviewRepo.getSummary).not.toHaveBeenCalled();
    expect(deps.purchaseOrderRepo.getStats).not.toHaveBeenCalled();
    expect(deps.paymentRepo.getReceivablesSummary).not.toHaveBeenCalled();
    expect(deps.paymentRepo.getTopDebtors).not.toHaveBeenCalled();

    expect(html).not.toContain('库存与缺货看板');
    expect(html).not.toContain('采购执行进度');
    expect(html).not.toContain('应收账款与账龄概览');
    expect(capturedUserMsg).not.toContain('inventorySummary');
    expect(capturedUserMsg).not.toContain('receivablesStats');
  });
});
