import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  requiredPermissions: [],
  projectionGet: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: (permission) => async (_c, next) => {
    mocks.requiredPermissions.push(permission);
    await next();
  },
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => {
    await next();
  },
}));

vi.mock('../../../../../repositories/SystemStatsProjectionRepository.js', () => ({
  SystemStatsProjectionRepository: vi.fn(() => ({
    get: mocks.projectionGet,
  })),
}));

vi.mock('../../../../../services/SystemStatsProjectionRefreshService.js', async () => {
  const actual = await vi.importActual(
    '../../../../../services/SystemStatsProjectionRefreshService.js'
  );
  return {
    ...actual,
    SystemStatsProjectionRefreshService: vi.fn(() => ({
      refresh: mocks.refresh,
    })),
  };
});

import dashboardApp from '../dashboard.js';
import { STATS_PROJECTION_SCOPES } from '../../../../../services/SystemStatsProjectionRefreshService.js';

function createApp(user = { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin' }, dataScope = null) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', user);
    if (dataScope) {
      c.set('dataScope', dataScope);
    }
    await next();
  });
  app.route('/api/manage/dashboard', dashboardApp);
  return app;
}

describe('manage dashboard routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requiredPermissions.length = 0;
  });

  it('returns cached dashboard projection without refreshing', async () => {
    mocks.projectionGet.mockResolvedValueOnce({
      payload: {
        data: {
          todayCount: 3,
          recentFiles: [{ id: 'file-1' }],
        },
      },
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/dashboard/overview',
      { method: 'GET' },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    expect(mocks.requiredPermissions).toContain('stats:read');
    expect(mocks.projectionGet).toHaveBeenCalledWith(STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({
      success: true,
      data: {
        todayCount: 3,
        recentFiles: [{ id: 'file-1' }],
      },
    });
  });

  it('strips unauthorized domain sections and cost fields for viewer role', async () => {
    mocks.projectionGet.mockResolvedValueOnce({
      payload: {
        data: {
          todayCount: 5,
          profit: { totalProfit: 9999, margin: 30 },
          inventory: {
            summary: { totalSkus: 20, lowStockCount: 2, zeroStockCount: 1, totalInventoryValue: 50000 },
            lowStockItems: [],
            zeroStockItems: [],
          },
          procurement: {
            stats: { draft_count: 1 },
            activeOrders: [{ id: 'po-1' }],
          },
          receivables: {
            totalOutstanding: 8000,
            topDebtors: [],
          },
          recentFiles: [{ id: 'f-1' }],
          recentShares: [{ id: 's-1' }],
          activeSharesCount: 1,
        },
      },
    });

    const viewerUser = {
      id: 'viewer-1',
      name: 'Viewer',
      role: 'viewer',
      type: 'admin',
      assignments: [{ role: 'viewer', scopeType: 'global', scopeId: null }],
    };
    const app = createApp(viewerUser, { mode: 'global', storeIds: null, canViewCost: false });
    const res = await app.request(
      'http://localhost/api/manage/dashboard/overview',
      { method: 'GET' },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.todayCount).toBe(5);
    expect(body.data.profit).toBeUndefined();
    expect(body.data.inventory).toBeUndefined();
    expect(body.data.procurement).toBeUndefined();
    expect(body.data.receivables).toBeUndefined();
  });

  it('strips cost fields while keeping non-cost inventory summary when canViewCost is false for products manager', async () => {
    mocks.projectionGet.mockResolvedValueOnce({
      payload: {
        data: {
          todayCount: 4,
          profit: { totalProfit: 5000, margin: 22 },
          inventory: {
            summary: { totalSkus: 12, lowStockCount: 1, zeroStockCount: 0, totalInventoryValue: 88000 },
            lowStockItems: [],
            zeroStockItems: [],
          },
          procurement: {
            stats: { draft_count: 1 },
            activeOrders: [],
          },
          receivables: {
            totalOutstanding: 3200,
            topDebtors: [],
          },
        },
      },
    });

    const app = createApp(
      { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin' },
      { mode: 'global', storeIds: null, canViewCost: false }
    );
    const res = await app.request(
      'http://localhost/api/manage/dashboard/overview',
      { method: 'GET' },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.profit).toBeUndefined();
    expect(body.data.inventory.summary.totalSkus).toBe(12);
    expect(body.data.inventory.summary.totalInventoryValue).toBeUndefined();
    expect(body.data.procurement).toBeDefined();
    expect(body.data.receivables.totalOutstanding).toBe(3200);
  });

  it('prunes global receivables for composite buyer(global)+store_manager(storeA) with direct stats:read', async () => {
    mocks.projectionGet.mockResolvedValueOnce({
      payload: {
        data: {
          todayCount: 6,
          inventory: { summary: { totalSkus: 10, totalInventoryValue: 10000 } },
          procurement: { stats: { draft_count: 2 }, activeOrders: [] },
          receivables: { totalOutstanding: 9999, topDebtors: [] },
          recentFiles: [{ id: 'f-1' }],
        },
      },
    });

    const compositeUser = {
      id: 'buyer-sm-dash',
      name: 'BuyerSM',
      role: 'buyer',
      type: 'user',
      assignments: [
        { role: 'buyer', scope_type: 'global', scope_id: '*' },
        { role: 'store_manager', scope_type: 'store', scope_id: 'store-A' },
      ],
      permissions: ['stats:read'],
    };
    const app = createApp(compositeUser, { mode: 'global', storeIds: null, canViewCost: true });
    const res = await app.request(
      'http://localhost/api/manage/dashboard/overview',
      { method: 'GET' },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.inventory).toBeDefined();
    expect(body.data.procurement).toBeDefined();
    expect(body.data.recentFiles).toEqual([{ id: 'f-1' }]);
    // orders:manage 仅绑定在 store-A，严禁向全局仪表盘泄露全网应收账款
    expect(body.data.receivables).toBeUndefined();
  });
});
