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

import { onRequest, reconcileInventoryBalances } from '../reconcile.js';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';

describe('cron reconcile D1 chunk safety & pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isCronAuthorized.mockReturnValue(true);
  });

  it('paginates 190 active variants with explicit LIMIT <= 90 and COALESCE(status, \'\') != archived', async () => {
    const variantRows = Array.from({ length: 190 }, (_, index) => ({
      id: `var-${String(index + 1).padStart(4, '0')}`,
    }));
    const variantQueries = [];

    const db = {
      prepare: vi.fn((sql) => ({
        all: vi.fn(async () => ({ results: [] })),
        bind: vi.fn((...params) => ({
          all: vi.fn(async () => {
            if (sql.includes('FROM product_variants')) {
              variantQueries.push({ sql, params });
              if (sql.includes('AND id > ?')) {
                const cursor = params[1];
                const limit = params[2];
                return {
                  results: variantRows.filter((row) => row.id > cursor).slice(0, limit),
                };
              }
              const limit = params[1];
              return { results: variantRows.slice(0, limit) };
            }
            return { results: [] };
          }),
        })),
      })),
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
    expect(payload.data.hasMore).toBe(false);
    expect(payload.data.nextCursor).toBeNull();

    expect(variantQueries).toHaveLength(3);
    for (const q of variantQueries) {
      expect(q.sql).toContain("COALESCE(status, '') != ?");
      expect(q.sql).toContain('LIMIT ?');
    }

    expect(mocks.demandRefreshByVariantIds).toHaveBeenCalledTimes(3);
    expect(mocks.snapshotRefreshByVariantIds).toHaveBeenCalledTimes(3);
    expect(mocks.snapshotRefreshByVariantIds.mock.calls.map(([chunk]) => chunk.length)).toEqual([
      90, 90, 10,
    ]);
    expect(mocks.productRefreshAll).toHaveBeenCalledTimes(1);
    expect(mocks.refreshManageStats).toHaveBeenCalledTimes(1);
    expect(mocks.refreshDashboardOverview).toHaveBeenCalledTimes(1);
  });

  it('real node:sqlite: includes status IS NULL variants, supports cursor/limit pagination, and excludes inventory_reserved/inventory_released from on_hand drift', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowMs = 1740000000000;
      await db.batch([
        db
          .prepare(
            `INSERT INTO products (id, name, created_at, updated_at) VALUES ('p1', 'Prod 1', ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO product_variants (id, product_id, sku, status, created_at, updated_at)
             VALUES ('v-1', 'p1', 'SKU-1', 'active', ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO product_variants (id, product_id, sku, status, created_at, updated_at)
             VALUES ('v-2', 'p1', 'SKU-2', NULL, ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO product_variants (id, product_id, sku, status, created_at, updated_at)
             VALUES ('v-3', 'p1', 'SKU-3', 'archived', ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO product_variants (id, product_id, sku, status, created_at, updated_at)
             VALUES ('v-4', 'p1', 'SKU-4', 'active', ?, ?)`
          )
          .bind(nowMs, nowMs),
        // v-1: on_hand=10，台账含 purchase_received(+10) + inventory_reserved(+4) + inventory_released(-2) => 不应误报漂移
        db
          .prepare(
            `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
             VALUES ('v-1', 10, 2, 8, ?)`
          )
          .bind(nowMs),
        db
          .prepare(
            `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, occurred_at, created_at)
             VALUES ('l-1', 'v-1', 'purchase_received', 10, ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, occurred_at, created_at)
             VALUES ('l-2', 'v-1', 'inventory_reserved', 4, ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, occurred_at, created_at)
             VALUES ('l-3', 'v-1', 'inventory_released', -2, ?, ?)`
          )
          .bind(nowMs, nowMs),
        // v-2: 仅有台账(+7)而缺失余额行 => 应报出 drift = -7
        db
          .prepare(
            `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, occurred_at, created_at)
             VALUES ('l-4', 'v-2', 'purchase_received', 7, ?, ?)`
          )
          .bind(nowMs, nowMs),
      ]);

      // 第 1 页 limit=2：应包含 v-1 与 v-2（status IS NULL），跳过 archived 的 v-3，并标记 hasMore=true
      const page1Res = await onRequest({
        env: { DB: db, CRON_SECRET: 'secret' },
        request: new Request('https://kk.example.com/api/cron/reconcile?limit=2', {
          method: 'POST',
          headers: { Authorization: 'Bearer secret' },
        }),
      });
      expect(page1Res.status).toBe(200);
      const page1 = await page1Res.json();
      expect(page1.data.variants).toBe(2);
      expect(page1.data.hasMore).toBe(true);
      expect(page1.data.nextCursor).toBe('v-2');
      expect(mocks.demandRefreshByVariantIds).toHaveBeenCalledWith(['v-1', 'v-2']);

      // 对账仅检出 v-2 缺失余额行，v-1 的 inventory_reserved/inventory_released 未误报漂移
      const drift = await reconcileInventoryBalances(db);
      expect(drift.driftedCount).toBe(1);
      expect(drift.sample[0]).toEqual(
        expect.objectContaining({
          variant_id: 'v-2',
          balance_on_hand: 0,
          ledger_sum: 7,
          drift: -7,
        })
      );
    } finally {
      db.close();
    }
  });
});
