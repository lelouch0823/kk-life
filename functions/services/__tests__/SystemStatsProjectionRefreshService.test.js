// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

import { SystemStatsProjectionRepository } from '../../repositories/SystemStatsProjectionRepository.js';
import {
  STATS_PROJECTION_SCOPES,
  SystemStatsProjectionRefreshService,
} from '../SystemStatsProjectionRefreshService.js';

describe('SystemStatsProjectionRefreshService', () => {
  it('materializes manage stats payload into the projection contract', async () => {
    const projectionRepo = {
      upsert: vi.fn(async (scope, payload, updatedAt) => ({ scope, payload, updatedAt })),
    };
    const statsRepo = {
      getGlobalStats: vi.fn(async () => ({
        files: {
          total: 10,
          totalSize: 1024,
          todayUploads: 2,
        },
        traffic: {
          monthTotal: 7,
          daily: {},
          topSpaces: [],
        },
        business: {
          totalOrders: 32,
          pendingOrders: 6,
          fulfilledOrders: 18,
          activeSalespersons: 4,
        },
        status: { normal: 9, blocked: 1 },
        fileTypes: [{ type: 'image/jpeg', count: 10 }],
      })),
    };
    const orderStatsRepo = {
      getSalesTrend: vi.fn(async () => []),
      getStatusDistribution: vi.fn(async () => []),
      getProfitSummary: vi.fn(async () => ({
        totalRevenue: 0,
        totalCost: 0,
        totalProfit: 0,
        margin: 0,
      })),
      getProfitTrend: vi.fn(async () => []),
      getProfitByProduct: vi.fn(async () => []),
      getTopProducts: vi.fn(async () => []),
      getSalespersonStats: vi.fn(async () => []),
    };
    const service = new SystemStatsProjectionRefreshService(
      {},
      {
        now: () => 1710000000000,
        statsRepo,
        orderStatsRepo,
        projectionRepo,
      }
    );

    const result = await service.refresh(STATS_PROJECTION_SCOPES.MANAGE_STATS);

    expect(projectionRepo.upsert).toHaveBeenCalledWith(
      STATS_PROJECTION_SCOPES.MANAGE_STATS,
      expect.objectContaining({
        data: expect.objectContaining({
          business: expect.objectContaining({
            totalOrders: 32,
            pendingOrders: 6,
            fulfilledOrders: 18,
            activeSalespersons: 4,
          }),
          storage: expect.objectContaining({
            totalFiles: 10,
            totalSize: 1024,
            todayUploads: 2,
          }),
          health: expect.objectContaining({
            status: { normal: 9, blocked: 1 },
          }),
        }),
      }),
      1710000000000
    );
    expect(result.scope).toBe(STATS_PROJECTION_SCOPES.MANAGE_STATS);
  });

  it('materializes dashboard overview payload into the projection contract', async () => {
    const projectionRepo = {
      upsert: vi.fn(async (scope, payload, updatedAt) => ({ scope, payload, updatedAt })),
    };
    const orderStatsRepo = {
      countCreatedAfter: vi.fn(async (timestamp) => (timestamp > 1 ? 3 : 9)),
      countByStatus: vi.fn(async () => 5),
      getRecentPending: vi.fn(async () => [{ id: 'o-1' }]),
      countCreatedBetween: vi.fn(async () => 4),
      getTodayHourlyTrend: vi.fn(async () => [{ hour: '09', count: 1 }]),
      getLast7DaysPendingTrend: vi.fn(async () => [{ date: '2026-04-10', count: 2 }]),
      getLast7DaysOrderTrend: vi.fn(async () => [{ date: '2026-04-10', count: 3 }]),
      getLast7DaysShareTrend: vi.fn(async () => [{ date: '2026-04-10', count: 1 }]),
      getSalesTrend: vi.fn(async () => []),
      getStatusDistribution: vi.fn(async () => []),
      getProfitSummary: vi.fn(async () => ({
        totalRevenue: 0,
        totalCost: 0,
        totalProfit: 0,
        margin: 0,
      })),
    };
    const statsRepo = {
      getRecentFiles: vi.fn(async () => [
        {
          id: 'file-1',
          storage_key: 'storage/file-1',
        },
      ]),
    };
    const folderRepo = {
      findShared: vi.fn(async () => ({
        items: [{ id: 'share-1', password: 'hashed-secret-value' }],
      })),
    };
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => ({ count: 6 })),
        })),
      })),
    };
    const service = new SystemStatsProjectionRefreshService(db, {
      now: () => 1710000000000,
      orderStatsRepo,
      statsRepo,
      folderRepo,
      projectionRepo,
    });

    const result = await service.refresh(STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW);

    expect(orderStatsRepo.countByStatus).toHaveBeenCalledWith('pending');
    expect(statsRepo.getRecentFiles).toHaveBeenCalledWith(5);
    expect(folderRepo.findShared).toHaveBeenCalledWith({ limit: 5 });
    expect(projectionRepo.upsert).toHaveBeenCalledWith(
      STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW,
      expect.objectContaining({
        data: expect.objectContaining({
          pendingCount: 5,
          activeSharesCount: 6,
          recentPendingOrders: [{ id: 'o-1' }],
          recentShares: [
            {
              id: 'share-1',
              has_password: 1,
              hasPassword: true,
            },
          ],
        }),
      }),
      1710000000000
    );
    expect(result.scope).toBe(STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW);
  });

  it('persists dirty flag when throttled and flushes dirty scope via flushIfDirty with monotonic timestamps', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE system_stats_projection (
        scope TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const db = {
      prepare(sql) {
        let bound = [];
        const stmt = {
          bind(...params) {
            bound = params;
            return stmt;
          },
          async run() {
            const info = sqlite.prepare(sql).run(...bound);
            return { success: true, meta: { changes: Number(info.changes || 0) } };
          },
          async first() {
            return sqlite.prepare(sql).get(...bound) || null;
          },
        };
        return stmt;
      },
    };

    const projectionRepo = new SystemStatsProjectionRepository(db);
    // 1. 验证单调更新守卫：旧快照时间戳不会覆盖新快照
    await projectionRepo.upsert(STATS_PROJECTION_SCOPES.MANAGE_STATS, { v: 'new' }, 2000);
    await projectionRepo.upsert(STATS_PROJECTION_SCOPES.MANAGE_STATS, { v: 'stale' }, 1500);
    const saved = await projectionRepo.get(STATS_PROJECTION_SCOPES.MANAGE_STATS);
    expect(saved.payload).toEqual({ v: 'new' });
    expect(saved.updatedAt).toBe(2000);

    // 2. 验证节流期间写入脏标记，后续 flushIfDirty 能补偿刷新并清除脏标记
    let nowMs = 10000;
    let totalOrders = 10;
    const statsRepo = {
      getGlobalStats: vi.fn(async () => ({
        files: { total: 1, totalSize: 100, todayUploads: 0 },
        traffic: { monthTotal: 0, daily: {}, topSpaces: [] },
        business: { totalOrders, pendingOrders: 1, fulfilledOrders: 2, activeSalespersons: 1 },
        status: { normal: 1, blocked: 0 },
        fileTypes: [],
      })),
    };
    const orderStatsRepo = {
      getSalesTrend: vi.fn(async () => []),
      getStatusDistribution: vi.fn(async () => []),
      getProfitSummary: vi.fn(async () => ({ totalRevenue: 0, totalCost: 0, totalProfit: 0, margin: 0 })),
      getProfitTrend: vi.fn(async () => []),
      getProfitByProduct: vi.fn(async () => []),
      getTopProducts: vi.fn(async () => []),
      getSalespersonStats: vi.fn(async () => []),
    };

    const service = new SystemStatsProjectionRefreshService(db, {
      now: () => nowMs,
      statsRepo,
      orderStatsRepo,
      projectionRepo,
    });

    await service.refresh(STATS_PROJECTION_SCOPES.MANAGE_STATS);
    expect(statsRepo.getGlobalStats).toHaveBeenCalledTimes(1);

    // 1 秒后再次刷新（节流窗口内）：应落库 dirty 标记而不是丢弃尾事件
    nowMs = 11000;
    totalOrders = 25;
    const throttled = await service.refresh(STATS_PROJECTION_SCOPES.MANAGE_STATS);
    expect(throttled).toMatchObject({ skipped: true, dirty: true });
    expect(await projectionRepo.getDirtyAt(STATS_PROJECTION_SCOPES.MANAGE_STATS)).toBe(11000);

    // 另一隔离实例（全新 service 实例）调用 flushIfDirty 仍能看到脏标记并完成补偿刷新
    nowMs = 12000;
    const otherIsolateService = new SystemStatsProjectionRefreshService(db, {
      now: () => nowMs,
      statsRepo,
      orderStatsRepo,
      projectionRepo,
    });
    const flushed = await otherIsolateService.flushIfDirty(STATS_PROJECTION_SCOPES.MANAGE_STATS);
    expect(flushed.scope).toBe(STATS_PROJECTION_SCOPES.MANAGE_STATS);
    expect(statsRepo.getGlobalStats).toHaveBeenCalledTimes(2);
    expect(await projectionRepo.getDirtyAt(STATS_PROJECTION_SCOPES.MANAGE_STATS)).toBeNull();
    const afterFlush = await projectionRepo.get(STATS_PROJECTION_SCOPES.MANAGE_STATS);
    expect(afterFlush.payload.data.business.totalOrders).toBe(25);
  });
});
