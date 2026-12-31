import { describe, expect, it, vi } from 'vitest';
import { StocktakeRepository } from '../StocktakeRepository.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../lib/hono/errors.js';

/**
 * 盘点调整重基线 + 并发守卫（审查发现 1 / 4 / 17）
 *
 * R1：过账差额以"过账时点的当前 on_hand"重基线，而非创建时快照——
 *     快照到实盘之间的销售/入库会让旧差额双算。每项语句组带基线 CAS
 *     守卫 + changes 断言，基线漂移整块回滚并提示重试。
 * R4：调整认领活跃期间 cancel/updateItems 被拒绝；已调整项拒绝修改。
 * R15.3：盘点单创建语句数超 D1 batch 上限时直接拒绝（避免跨块非原子）。
 */

function buildDb({
  pendingItems = [],
  baselines = {},
  variantOnlyBaselines = {},
  status = 'counting',
  adjustingAt = null,
  guardHits = 1,
  failOnBatch = null,
  itemAdjustedIds = [],
} = {}) {
  const calls = { batches: [], runs: [] };
  const db = {
    prepare: vi.fn((sql) => {
      const statement = {
        sql,
        params: [],
        bind: vi.fn(function bindStatement(...params) {
          statement.params = params;
          return statement;
        }),
        async run() {
          calls.runs.push({ sql, params: statement.params });
          if (sql.includes('SET adjusting_at = ?')) {
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET status = 'adjusted'")) {
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET status = 'cancelled'")) {
            return {
              meta: { changes: sql.includes('adjusting_at IS NULL') && adjustingAt ? 0 : 1 },
            };
          }
          return { meta: { changes: 1 } };
        },
        async all() {
          if (sql.includes('FROM stocktake_items si')) {
            return { results: pendingItems };
          }
          if (sql.includes('FROM inventory_balances') || sql.includes('LEFT JOIN inventory_balances')) {
            const ids = statement.params || [];
            return {
              results: ids
                .map((itemId) => {
                  const variantId = pendingItems.find((item) => item.item_id === itemId)?.variant_id;
                  if (baselines[variantId] !== undefined) {
                    return {
                      item_id: itemId,
                      has_balance_row: 1,
                      on_hand: baselines[variantId],
                    };
                  }
                  if (variantOnlyBaselines[variantId] !== undefined) {
                    return {
                      item_id: itemId,
                      has_balance_row: 0,
                      on_hand: variantOnlyBaselines[variantId],
                    };
                  }
                  return null;
                })
                .filter(Boolean),
            };
          }
          if (sql.includes('adjusted_at IS NOT NULL')) {
            const ids = (statement.params || []).slice(0, -1);
            return { results: ids.filter((id) => itemAdjustedIds.includes(id)).map((id) => ({ id })) };
          }
          return { results: [] };
        },
        async first() {
          if (sql.includes('SELECT status FROM stocktakes')) {
            return { status };
          }
          if (sql.includes('SELECT status, adjusting_at FROM stocktakes')) {
            return { status, adjusting_at: adjustingAt };
          }
          return null;
        },
      };
      return statement;
    }),
    batch: vi.fn(async (statements) => {
      if (failOnBatch && calls.batches.length === failOnBatch.index) {
        calls.batches.push(statements.map((s) => ({ sql: s.sql, params: s.params })));
        throw new Error(failOnBatch.error);
      }
      calls.batches.push(statements.map((s) => ({ sql: s.sql, params: s.params })));
      // 模拟 changes() 断言：SQL 中带 guard_ok 的断言语句按 guardHits 决定
      // 前一条是否命中（0 → 断言抛 malformed JSON，batch 回滚）
      return statements.map((s) => {
        if (s.sql.includes('guard_ok')) {
          if (guardHits === 0) {
            throw new Error('D1_ERROR: malformed json');
          }
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 1 } };
      });
    }),
  };
  return { db, calls };
}

function buildInventoryServiceStub() {
  return {
    buildMutationStatements: vi.fn(async (mutation) => ({
      statements: [
        {
          sql: 'UPDATE product_variants SET stock_quantity = stock_quantity + ? WHERE id = ?',
          params: [mutation.quantityDelta, mutation.variantId],
        },
        {
          sql: 'INSERT INTO inventory_ledger ...',
          params: [mutation.type, mutation.quantityDelta],
        },
      ],
    })),
    refreshProjections: vi.fn(async () => []),
  };
}

describe('StocktakeRepository.adjustInventory rebaselining (R1)', () => {
  it('computes delta from current on_hand, not the creation snapshot', async () => {
    // 快照 10、实盘 8：若销售使当前 on_hand=8，重基线差额 0 → 不再过账
    const pendingItems = [
      { item_id: 'si-1', variant_id: 'var-1', system_qty: 10, actual_qty: 8, difference: -2 },
    ];
    const { db, calls } = buildDb({ pendingItems, baselines: { 'var-1': 8 } });
    const inventoryService = buildInventoryServiceStub();
    const repo = new StocktakeRepository(db, { InventoryServiceFactory: () => inventoryService });

    const result = await repo.adjustInventory('st-1');

    expect(result).toMatchObject({ adjustedCount: 1, totalDelta: 0 });
    expect(inventoryService.buildMutationStatements).not.toHaveBeenCalled();
    // 常规小规模盘点（总语句 <= 100）：项级标记 + 终态推进 + Outbox 同批原子提交，且无库存写入
    expect(calls.batches).toHaveLength(1);
    expect(calls.batches[0][0].sql).toContain('UPDATE stocktake_items SET adjusted_at');
    expect(calls.batches[0][1].sql).toContain('guard_ok');
    expect(calls.batches[0].some((s) => s.sql.includes("SET status = 'adjusted'"))).toBe(true);
    expect(calls.batches[0].some((s) => s.sql.includes('INSERT INTO domain_outbox'))).toBe(true);
    expect(calls.batches[0].some((s) => s.sql.includes('UPDATE product_variants'))).toBe(false);
  });

  it('posts rebased delta and records baseline in ledger metadata', async () => {
    // 快照 10、实盘 12、当前 on_hand=11 → 过账 +1（旧口径会过 +2）
    const pendingItems = [
      { item_id: 'si-1', variant_id: 'var-1', system_qty: 10, actual_qty: 12, difference: 2 },
    ];
    const { db } = buildDb({ pendingItems, baselines: { 'var-1': 11 } });
    const inventoryService = buildInventoryServiceStub();
    const repo = new StocktakeRepository(db, { InventoryServiceFactory: () => inventoryService });

    const result = await repo.adjustInventory('st-1');

    expect(result).toMatchObject({ adjustedCount: 1, totalDelta: 1 });
    const mutation = inventoryService.buildMutationStatements.mock.calls[0][0];
    expect(mutation.quantityDelta).toBe(1);
    expect(mutation.metadata).toEqual({
      source: 'stocktake',
      stocktakeId: 'st-1',
      baseline_on_hand: 11,
      snapshot_system_qty: 10,
    });
  });

  it('guards each item with a baseline CAS + changes assertion in the same batch', async () => {
    const pendingItems = [
      { item_id: 'si-1', variant_id: 'var-1', system_qty: 5, actual_qty: 3, difference: -2 },
    ];
    const { db, calls } = buildDb({ pendingItems, baselines: { 'var-1': 5 } });
    const inventoryService = buildInventoryServiceStub();
    const repo = new StocktakeRepository(db, { InventoryServiceFactory: () => inventoryService });

    await repo.adjustInventory('st-1');

    const group = calls.batches[0];
    // 语句组顺序：adjusted_at 项级认领守卫 → 断言 → 基线 CAS 守卫 → 断言 → 库存写入
    expect(group[0].sql).toContain('UPDATE stocktake_items SET adjusted_at');
    expect(group[0].sql).toContain('WHERE id = ? AND adjusted_at IS NULL');
    expect(group[0].sql).toContain('system_qty = ?');
    expect(group[0].params[1]).toBe(5);
    expect(group[0].params[2]).toBe(-2);
    expect(group[1].sql).toContain('guard_ok');
    expect(group[2].sql).toContain(
      'UPDATE inventory_balances SET updated_at = updated_at WHERE variant_id = ? AND on_hand = ?'
    );
    expect(group[2].params).toEqual(['var-1', 5]);
    expect(group[3].sql).toContain('guard_ok');
    expect(group[4].sql).toContain('UPDATE product_variants');
  });

  it('guards product_variants.stock_quantity when no inventory_balances row exists (INV-06)', async () => {
    const pendingItems = [
      { item_id: 'si-1', variant_id: 'var-1', system_qty: 0, actual_qty: 4, difference: 4 },
    ];
    const { db, calls } = buildDb({ pendingItems, variantOnlyBaselines: { 'var-1': 0 } });
    const inventoryService = buildInventoryServiceStub();
    const repo = new StocktakeRepository(db, { InventoryServiceFactory: () => inventoryService });

    const result = await repo.adjustInventory('st-1');

    expect(result).toMatchObject({ adjustedCount: 1, totalDelta: 4 });
    const group = calls.batches[0];
    expect(group[0].sql).toContain('UPDATE stocktake_items SET adjusted_at');
    expect(group[1].sql).toContain('guard_ok');
    expect(group.some((s) => s.sql.includes('UPDATE inventory_balances'))).toBe(false);
    expect(group[2].sql).toContain('NOT EXISTS (SELECT 1 FROM inventory_balances');
    // 无余额行时也必须守卫 product_variants.stock_quantity 基线，杜绝无守卫并发穿透
    expect(group[2].sql).toContain(
      'UPDATE product_variants SET updated_at = updated_at WHERE id = ? AND COALESCE(stock_quantity, 0) = ?'
    );
    expect(group[2].params).toEqual(['var-1', 0]);
    expect(group[3].sql).toContain('guard_ok');
    expect(group[4].sql).toContain('UPDATE product_variants');
  });

  it('marks hard-deleted missing variant as skipped_missing_variant without mutating inventory (P2-1)', async () => {
    const pendingItems = [
      { item_id: 'si-gone', variant_id: 'var-deleted', system_qty: 5, actual_qty: 4, difference: -1 },
    ];
    const { db, calls } = buildDb({ pendingItems, baselines: {} });
    const inventoryService = buildInventoryServiceStub();
    const repo = new StocktakeRepository(db, { InventoryServiceFactory: () => inventoryService });

    const result = await repo.adjustInventory('st-1');

    expect(result).toMatchObject({ adjustedCount: 1, skippedMissingCount: 1, totalDelta: 0 });
    expect(inventoryService.buildMutationStatements).not.toHaveBeenCalled();
    const group = calls.batches[0];
    expect(group[0].sql).toContain("resolution_status = 'skipped_missing_variant'");
  });

  it('rolls back the chunk and asks for retry when the baseline drifted mid-adjust', async () => {
    const pendingItems = [
      { item_id: 'si-1', variant_id: 'var-1', system_qty: 5, actual_qty: 3, difference: -2 },
    ];
    const { db } = buildDb({
      pendingItems,
      baselines: { 'var-1': 5 },
      guardHits: 0,
    });
    const inventoryService = buildInventoryServiceStub();
    const repo = new StocktakeRepository(db, { InventoryServiceFactory: () => inventoryService });

    let caught = null;
    try {
      await repo.adjustInventory('st-1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConflictError);
    expect(caught.message).toMatch(/库存已变动，请重试/);
    // 释放认领，允许重试重基线
  });
});

describe('StocktakeRepository concurrency guards (R4)', () => {
  it('updateItems rejects while an adjust claim is active', async () => {
    const { db } = buildDb({
      status: 'counting',
      adjustingAt: Date.now() - 1000, // 活跃认领
    });
    const repo = new StocktakeRepository(db);

    await expect(
      repo.updateItems('st-1', [{ itemId: 'si-1', actualQty: 5 }])
    ).rejects.toThrow('盘点调整正在执行中，无法修改明细');
  });

  it('updateItems allows editing when the adjust claim is stale (crashed holder)', async () => {
    const { db } = buildDb({
      status: 'counting',
      adjustingAt: Date.now() - 11 * 60 * 1000, // 超时认领
      pendingItems: [],
    });
    const repo = new StocktakeRepository(db);

    await expect(
      repo.updateItems('st-1', [{ itemId: 'si-1', actualQty: 5 }])
    ).resolves.toBe(0);
  });

  it('updateItems rejects items already marked adjusted and lists them', async () => {
    const { db } = buildDb({
      status: 'counting',
      adjustingAt: null,
      itemAdjustedIds: ['si-2'],
    });
    const repo = new StocktakeRepository(db);

    await expect(
      repo.updateItems('st-1', [
        { itemId: 'si-1', actualQty: 5 },
        { itemId: 'si-2', actualQty: 6 },
      ])
    ).rejects.toThrow(/以下盘点明细已完成库存调整[\s\S]*si-2/);
  });

  it('cancel rejects while an adjust claim is active', async () => {
    const { db } = buildDb({
      status: 'counting',
      adjustingAt: Date.now() - 1000,
    });
    const repo = new StocktakeRepository(db);

    await expect(repo.cancel('st-1')).rejects.toThrow('盘点调整正在执行中，无法取消');
  });

  it('cancel CAS update skips active claims via the adjusting_at predicate', async () => {
    const { db, calls } = buildDb({ status: 'counting', adjustingAt: null });
    const repo = new StocktakeRepository(db);

    await repo.cancel('st-1');

    const cancelRun = calls.runs.find((s) => s.sql.includes("SET status = 'cancelled'"));
    expect(cancelRun).toBeTruthy();
    expect(cancelRun.sql).toContain("status NOT IN ('adjusted', 'cancelled')");
    expect(cancelRun.sql).toContain('adjusting_at IS NULL OR adjusting_at < ?');
  });
});

describe('StocktakeRepository.create chunked snapshot & scope filtering (H-11)', () => {
  it('safely chunks snapshot creation when active variants >= 100 and cleans up header on mid-way failure', async () => {
    const variants = Array.from({ length: 240 }, (_, index) => ({
      variant_id: `var-${index}`,
      system_qty: 5,
    }));
    const runCalls = [];
    const batchCalls = [];
    const db = {
      prepare: vi.fn((sql) => {
        const statement = {
          sql,
          params: [],
          bind: vi.fn(function bindStatement(...params) {
            statement.params = params;
            return statement;
          }),
          async all() {
            if (sql.includes('FROM product_variants pv')) {
              return { results: variants };
            }
            return { results: [] };
          },
          async run() {
            runCalls.push({ sql, params: statement.params });
            return { meta: { changes: 1 } };
          },
          async first() {
            return null;
          },
        };
        return statement;
      }),
      batch: vi.fn(async (statements) => {
        batchCalls.push(statements.map((s) => ({ sql: s.sql, params: s.params })));
        return statements.map(() => ({ meta: { changes: 1 } }));
      }),
    };
    const repo = new StocktakeRepository(db);

    const created = await repo.create({ notes: '全量盘点' });
    expect(created.itemCount).toBe(240);
    expect(runCalls.some((r) => r.sql.includes('INSERT INTO stocktakes'))).toBe(true);
    // 240 条明细拆分为 100 + 100 + 40 共 3 块
    expect(batchCalls).toHaveLength(3);
    expect(batchCalls.every((chunk) => chunk.length <= 100)).toBe(true);

    // 模拟第 2 块失败时自动清理残缺主表与明细
    let callIdx = 0;
    const cleanupBatches = [];
    db.batch = vi.fn(async (statements) => {
      callIdx += 1;
      if (callIdx === 2) {
        throw new Error('D1 transient write error');
      }
      if (statements.some((s) => s.sql.includes('DELETE FROM stocktakes'))) {
        cleanupBatches.push(statements.map((s) => s.sql));
      }
      return statements.map(() => ({ meta: { changes: 1 } }));
    });

    await expect(repo.create({ notes: '失败回滚' })).rejects.toThrow('D1 transient write error');
    expect(cleanupBatches).toHaveLength(1);
    expect(cleanupBatches[0][0]).toContain('DELETE FROM stocktake_items');
    expect(cleanupBatches[0][1]).toContain('DELETE FROM stocktakes');
  });

  it('supports scope filtering by category, productIds, and variantIds and maps domain errors to AppError subclasses', async () => {
    const queriedSql = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...p) => {
            stmt.params = p;
            queriedSql.push({ sql, params: p });
            return stmt;
          }),
          async all() {
            if (sql.includes('FROM categories')) {
              return {
                results: [
                  { id: 'cat_fragrance', name: '空间香氛' },
                  { id: 'cat_frag_candle', name: '香氛蜡烛' },
                ],
              };
            }
            if (sql.includes('SELECT id FROM products WHERE category IN')) {
              return { results: [{ id: 'p-1' }, { id: 'p-2' }] };
            }
            if (sql.includes('FROM product_variants pv') && sql.includes('pv.product_id IN')) {
              return {
                results: [
                  { variant_id: 'v-1', product_id: 'p-1', created_at: 1, system_qty: 3 },
                ],
              };
            }
            return { results: [] };
          },
          async run() {
            return { meta: { changes: 0 } };
          },
          async first() {
            return null;
          },
        };
        return stmt;
      }),
      batch: vi.fn(async (s) => s.map(() => ({ meta: { changes: 1 } }))),
    };
    const repo = new StocktakeRepository(db);
    const scoped = await repo.create({ category: '空间香氛', productIds: ['p-1'] });
    expect(scoped.itemCount).toBe(1);
    expect(queriedSql.some((q) => q.sql.includes('pv.product_id IN'))).toBe(true);

    // 验证不存在时抛 NotFoundError (404)，缺参数抛 BadRequestError (400)
    await expect(repo.adjustInventory('')).rejects.toBeInstanceOf(BadRequestError);
    await expect(repo.adjustInventory('missing')).rejects.toBeInstanceOf(NotFoundError);
    await expect(repo.cancel('missing')).rejects.toBeInstanceOf(NotFoundError);
    await expect(repo.updateItems('missing', [{ itemId: 'i1', actualQty: 1 }])).rejects.toBeInstanceOf(
      NotFoundError
    );
  });

  it('acquires adjusting_at lock before querying pendingItems and chunks >100 updateItems IN queries', async () => {
    const orderLog = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...p) => {
            stmt.params = p;
            return stmt;
          }),
          async run() {
            if (sql.includes('SET adjusting_at = ?')) orderLog.push('claim_lock');
            return { meta: { changes: 1 } };
          },
          async all() {
            if (sql.includes('FROM stocktake_items si')) orderLog.push('query_pending');
            return { results: [] };
          },
          async first() {
            if (sql.includes('SELECT status, adjusting_at FROM stocktakes')) {
              return { status: 'counting', adjusting_at: null };
            }
            return null;
          },
        };
        return stmt;
      }),
      batch: vi.fn(async (s) => s.map(() => ({ meta: { changes: 1 } }))),
    };
    const repo = new StocktakeRepository(db, {
      InventoryServiceFactory: () => buildInventoryServiceStub(),
    });
    await repo.adjustInventory('st-order');
    expect(orderLog.indexOf('claim_lock')).toBe(0);
    expect(orderLog.indexOf('query_pending')).toBe(1);

    // updateItems > 100 items must chunk IN queries to <= 91 params (90 ids + 1 stocktakeId)
    const manyUpdates = Array.from({ length: 120 }, (_, i) => ({
      itemId: `si-${i + 1}`,
      actualQty: 1,
    }));
    const bindLengths = [];
    db.prepare = vi.fn((sql) => {
      const stmt = {
        bind: vi.fn((...p) => {
          if (sql.includes('WHERE id IN')) bindLengths.push(p.length);
          return stmt;
        }),
        all: vi.fn(async () => ({ results: [] })),
        first: vi.fn(async () => ({ status: 'counting', adjusting_at: null })),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return stmt;
    });
    await repo.updateItems('st-many', manyUpdates);
    expect(bindLengths.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...bindLengths)).toBeLessThanOrEqual(91);
  });

  it('releases adjusting_at claim when buildMutationStatements throws before batch execution', async () => {
    const pendingItems = [
      { item_id: 'si-1', variant_id: 'var-1', system_qty: 5, actual_qty: 3, difference: -2 },
    ];
    const { db, calls } = buildDb({ pendingItems, baselines: { 'var-1': 5 } });
    const failingInventoryService = {
      buildMutationStatements: vi.fn(async () => {
        throw new Error('mutation builder exploded');
      }),
      refreshProjections: vi.fn(async () => []),
    };
    const repo = new StocktakeRepository(db, {
      InventoryServiceFactory: () => failingInventoryService,
    });

    await expect(repo.adjustInventory('st-1')).rejects.toThrow('mutation builder exploded');

    expect(db.batch).not.toHaveBeenCalled();
    expect(calls.runs.some((r) => r.sql.includes('SET adjusting_at = NULL'))).toBe(true);
  });
});
