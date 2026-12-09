import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCronAuthorized: vi.fn(),
  demandRefreshByVariantIds: vi.fn(async () => []),
  snapshotRefreshByVariantIds: vi.fn(async () => []),
  productRefreshAll: vi.fn(async () => undefined),
  refreshManageStats: vi.fn(async () => undefined),
  refreshDashboardOverview: vi.fn(async () => undefined),
}));

vi.mock('../../utils/cron-auth.js', () => ({
  isCronAuthorized: (...args) => mocks.isCronAuthorized(...args),
}));

vi.mock('../../../services/VariantDemandProjectionRefreshService.js', () => ({
  VariantDemandProjectionRefreshService: vi.fn(() => ({
    refreshByVariantIds: mocks.demandRefreshByVariantIds,
  })),
}));

vi.mock('../../../services/VariantSnapshotProjectionRefreshService.js', () => ({
  VariantSnapshotProjectionRefreshService: vi.fn(() => ({
    refreshByVariantIds: mocks.snapshotRefreshByVariantIds,
  })),
}));

vi.mock('../../../services/ProductProjectionRefreshService.js', () => ({
  ProductProjectionRefreshService: vi.fn(() => ({
    refreshAll: mocks.productRefreshAll,
  })),
}));

vi.mock('../../../services/SystemStatsProjectionRefreshService.js', () => ({
  SystemStatsProjectionRefreshService: vi.fn(() => ({
    refreshManageStats: mocks.refreshManageStats,
    refreshDashboardOverview: mocks.refreshDashboardOverview,
  })),
}));

import { onRequest } from '../reconcile.js';

describe('cron reconcile D1 chunk safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isCronAuthorized.mockReturnValue(true);
  });

  it('chunks 190 active variants into <= 90 batches to stay below D1 100-param limit', async () => {
    const variantRows = Array.from({ length: 190 }, (_, index) => ({ id: `var-${index + 1}` }));
    const db = {
      prepare: vi.fn((sql) => {
        const statement = {
          bind: vi.fn(() => statement),
          all: vi.fn(async () => {
            if (sql.includes('FROM product_variants')) {
              return { results: variantRows };
            }
            return { results: [] };
          }),
        };
        return statement;
      }),
    };

    const response = await onRequest({
      env: { DB: db, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/reconcile', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.data.variants).toBe(190);
    expect(payload.data.chunkSize).toBeLessThanOrEqual(90);
    expect(payload.data.batches).toBe(3);

    expect(mocks.demandRefreshByVariantIds).toHaveBeenCalledTimes(3);
    expect(mocks.snapshotRefreshByVariantIds).toHaveBeenCalledTimes(3);
    expect(mocks.snapshotRefreshByVariantIds.mock.calls.map(([chunk]) => chunk.length)).toEqual([
      90, 90, 10,
    ]);
    expect(mocks.productRefreshAll).toHaveBeenCalledTimes(1);
    expect(mocks.refreshManageStats).toHaveBeenCalledTimes(1);
    expect(mocks.refreshDashboardOverview).toHaveBeenCalledTimes(1);
  });
});
