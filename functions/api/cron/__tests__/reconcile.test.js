import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCronAuthorized: vi.fn(),
  isCronAuthorizedAsync: vi.fn(),
  demandRefreshByVariantIds: vi.fn(async () => []),
  snapshotRefreshByVariantIds: vi.fn(async () => []),
  productRefreshAll: vi.fn(async () => undefined),
  refreshManageStats: vi.fn(async () => undefined),
  refreshDashboardOverview: vi.fn(async () => undefined),
}));

vi.mock('../../utils/cron-auth.js', () => ({
  isCronAuthorized: (...args) => mocks.isCronAuthorized(...args),
  isCronAuthorizedAsync: (...args) => mocks.isCronAuthorizedAsync(...args),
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

import {
  cleanupExpiredSecurityState,
  onRequest,
  reconcileInventoryBalances,
} from '../reconcile.js';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';

describe('cron reconcile D1 chunk safety, pagination & guardCronRoute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isCronAuthorized.mockReturnValue(true);
    mocks.isCronAuthorizedAsync.mockResolvedValue(true);
  });

  it('paginates 190 active variants with explicit LIMIT <= 90 and runs global refresh on final page', async () => {
    const variantRows = Array.from({ length: 190 }, (_, index) => ({
      id: `var-${String(index + 1).padStart(4, '0')}`,
    }));
    const variantQueries = [];

    const db = {
      prepare: vi.fn((sql) => ({
        all: vi.fn(async () => ({ results: [] })),
        bind: vi.fn((...params) => ({
          run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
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
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('X-Trace-Id')).toBeTruthy();

    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.data.variants).toBe(190);
    expect(payload.data.chunkSize).toBeLessThanOrEqual(90);
    expect(payload.data.batches).toBe(3);
    expect(payload.data.hasMore).toBe(false);
    expect(payload.data.nextCursor).toBeNull();
    expect(payload.data.globalRefreshed).toBe(true);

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

  it('skips global projection refresh when hasMore=true and cleans expired login_lockouts / ai_rate_limit_buckets on final page (OUT-09/OUT-12)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowMs = Date.now();
      const expiredMs = nowMs - 60_000;
      const futureMs = nowMs + 600_000;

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
        db
          .prepare(
            `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, occurred_at, created_at)
             VALUES ('l-4', 'v-2', 'purchase_received', 7, ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO login_lockouts (lock_key, attempts, window_expires_at, locked_until, updated_at)
             VALUES ('expired-lock', 5, ?, ?, ?)`
          )
          .bind(expiredMs, expiredMs, expiredMs),
        db
          .prepare(
            `INSERT INTO login_lockouts (lock_key, attempts, window_expires_at, locked_until, updated_at)
             VALUES ('active-lock', 5, ?, ?, ?)`
          )
          .bind(futureMs, futureMs, nowMs),
        db
          .prepare(
            `INSERT INTO ai_rate_limit_buckets (identity, bucket_type, bucket_key, used, expires_at, updated_at)
             VALUES ('u1', 'rpm', '2026-01-01T00:00', 3, ?, ?)`
          )
          .bind(expiredMs, expiredMs),
        db
          .prepare(
            `INSERT INTO ai_rate_limit_buckets (identity, bucket_type, bucket_key, used, expires_at, updated_at)
             VALUES ('u2', 'rpm', '2026-01-01T00:01', 1, ?, ?)`
          )
          .bind(futureMs, nowMs),
      ]);

      // 第 1 页 limit=2：hasMore=true，禁止触发 productProjection.refreshAll()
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
      expect(page1.data.globalRefreshed).toBe(false);
      expect(mocks.demandRefreshByVariantIds).toHaveBeenCalledWith(['v-1', 'v-2']);
      expect(mocks.productRefreshAll).not.toHaveBeenCalled();

      // 第 2 页（尾页）：hasMore=false，触发全局投影与过期安全状态清理
      const page2Res = await onRequest({
        env: { DB: db, CRON_SECRET: 'secret' },
        request: new Request('https://kk.example.com/api/cron/reconcile?cursor=v-2&limit=2', {
          method: 'POST',
          headers: { Authorization: 'Bearer secret' },
        }),
      });
      expect(page2Res.status).toBe(200);
      const page2 = await page2Res.json();
      expect(page2.data.hasMore).toBe(false);
      expect(page2.data.globalRefreshed).toBe(true);
      expect(mocks.productRefreshAll).toHaveBeenCalledTimes(1);
      expect(page2.data.securityCleanup).toEqual({
        loginLockoutsDeleted: 1,
        aiRateLimitBucketsDeleted: 1,
      });

      const remainingLockouts = await db.prepare('SELECT lock_key FROM login_lockouts').all();
      expect(remainingLockouts.results).toEqual([{ lock_key: 'active-lock' }]);
      const remainingBuckets = await db.prepare('SELECT identity FROM ai_rate_limit_buckets').all();
      expect(remainingBuckets.results).toEqual([{ identity: 'u2' }]);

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

      // 二次清理应返回 0
      const secondCleanup = await cleanupExpiredSecurityState(db, nowMs);
      expect(secondCleanup).toEqual({ loginLockoutsDeleted: 0, aiRateLimitBucketsDeleted: 0 });
    } finally {
      db.close();
    }
  });

  it('rejects disallowed HTTP methods with 405 and sanitizes 500 errors via guardCronRoute', async () => {
    const res405 = await onRequest({
      env: { DB: {}, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/reconcile', { method: 'DELETE' }),
    });
    expect(res405.status).toBe(405);
    expect(res405.headers.get('Allow')).toContain('POST');

    mocks.demandRefreshByVariantIds.mockRejectedValueOnce(new Error('D1 secret_key=leak123'));
    const db = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn(() => ({
          run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
          all: vi.fn(async () =>
            sql.includes('FROM product_variants') ? { results: [{ id: 'v-1' }] } : { results: [] }
          ),
        })),
      })),
    };
    const res500 = await onRequest({
      env: { DB: db, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/reconcile', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
    });
    expect(res500.status).toBe(500);
    const body = await res500.json();
    expect(body.error).toBe('Internal Server Error');
    expect(JSON.stringify(body)).not.toContain('leak123');
  });
});
