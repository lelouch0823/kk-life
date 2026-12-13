// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, vi } from 'vitest';
import { PurchaseOrderRepository } from '../PurchaseOrderRepository.js';

function createDb(changes = 1) {
  const run = vi.fn(async () => ({ meta: { changes } }));
  const bind = vi.fn(() => ({ run }));
  const prepare = vi.fn(() => ({ bind }));
  return { prepare, __bind: bind, __run: run };
}

function createBatchDb() {
  const run = vi.fn(async () => ({ meta: { changes: 1 } }));
  const prepare = vi.fn((sql) => ({
    sql,
    bind: (...params) => ({
      sql,
      params,
      run,
    }),
  }));
  const batch = vi.fn(async () => []);
  return { prepare, batch, __run: run };
}

function createFailingBatchDb({ failOnBatchCall = 2 } = {}) {
  const runStatements = [];
  const prepare = vi.fn((sql) => ({
    sql,
    bind: (...params) => ({
      sql,
      params,
      run: vi.fn(async () => {
        runStatements.push({ sql, params });
        return { meta: { changes: 1 } };
      }),
    }),
  }));
  let batchCall = 0;
  const batch = vi.fn(async (stmts) => {
    batchCall += 1;
    if (batchCall === failOnBatchCall) {
      throw new Error('batch failed');
    }
    return stmts.map(() => ({ meta: { changes: 1 } }));
  });
  return { prepare, batch, __runStatements: runStatements };
}

function createScopedMutationDb(batchChanges = [1, 1]) {
  const batchCalls = [];
  const prepare = vi.fn((sql) => ({
    sql,
    bind: (...params) => ({
      sql,
      params,
      run: vi.fn(async () => ({ meta: { changes: 1 } })),
    }),
  }));
  const batch = vi.fn(async (stmts) => {
    batchCalls.push(stmts);
    return batchChanges.map((changes) => ({ meta: { changes } }));
  });
  return { prepare, batch, __batchCalls: batchCalls };
}

describe('PurchaseOrderRepository safety guards', () => {
  it('generatePoNo increments from the highest daily suffix instead of row count', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-03-30T04:00:00.000Z'));

      const first = vi.fn(async () => ({ po_no: 'PO-20260330-009' }));
      const db = {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({ first })),
        })),
      };
      const repo = new PurchaseOrderRepository(db);

      await expect(repo.generatePoNo()).resolves.toBe('PO-20260330-010');
    } finally {
      vi.useRealTimers();
    }
  });

  it('generatePoNo orders daily suffixes numerically after 999', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-03-30T04:00:00.000Z'));

      const first = vi.fn(async () => ({ po_no: 'PO-20260330-1000' }));
      let capturedSql = '';
      const db = {
        prepare: vi.fn((sql) => {
          capturedSql = sql;
          return {
            bind: vi.fn(() => ({ first })),
          };
        }),
      };
      const repo = new PurchaseOrderRepository(db);

      await expect(repo.generatePoNo()).resolves.toBe('PO-20260330-1001');
      expect(capturedSql).toContain('CAST');
      expect(capturedSql).toContain('SUBSTR');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries purchase-order number allocation when a concurrent insert wins the same po_no', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-03-30T04:00:00.000Z'));

      const first = vi
        .fn()
        .mockResolvedValueOnce({ po_no: 'PO-20260330-001' })
        .mockResolvedValueOnce({ po_no: 'PO-20260330-002' });
      const run = vi
        .fn()
        .mockRejectedValueOnce(
          new Error('D1_ERROR: UNIQUE constraint failed: purchase_orders.po_no: SQLITE_CONSTRAINT')
        )
        .mockResolvedValueOnce({ meta: { changes: 1 } });
      const insertParams = [];
      const db = {
        prepare: vi.fn((sql) => {
          if (sql.includes('SELECT po_no')) {
            return {
              bind: vi.fn(() => ({ first })),
            };
          }

          if (sql.includes('INSERT INTO purchase_orders')) {
            return {
              bind: vi.fn((...params) => {
                insertParams.push(params);
                return { run };
              }),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        }),
      };
      const repo = new PurchaseOrderRepository(db);

      const created = await repo.create({ remark: 'concurrency retry' });

      expect(insertParams).toHaveLength(2);
      expect(insertParams[0][1]).toBe('PO-20260330-002');
      expect(insertParams[1][1]).toBe('PO-20260330-003');
      expect(created.po_no).toBe('PO-20260330-003');
    } finally {
      vi.useRealTimers();
    }
  });

  it('updateStatusIfCurrent only updates when current status matches', async () => {
    const dbFail = createDb(0);
    const repoFail = new PurchaseOrderRepository(dbFail);
    const okFail = await repoFail.updateStatusIfCurrent('po-1', 'draft', 'ordered');
    expect(okFail).toBe(false);

    const sql = dbFail.prepare.mock.calls[0][0];
    expect(sql).toContain('WHERE id = ? AND status = ?');

    const dbPass = createDb(1);
    const repoPass = new PurchaseOrderRepository(dbPass);
    const okPass = await repoPass.updateStatusIfCurrent('po-1', 'draft', 'ordered');
    expect(okPass).toBe(true);
  });

  it('updateStatusIfCurrent clears completed_at when rolling back from completed', async () => {
    const db = createDb(1);
    const repo = new PurchaseOrderRepository(db);

    const ok = await repo.updateStatusIfCurrent('po-1', 'completed', 'arrived');

    expect(ok).toBe(true);
    const sql = db.prepare.mock.calls[0][0];
    expect(sql).toContain('completed_at = NULL');
  });

  it('removeItem must be scoped by po_id', async () => {
    const db = createScopedMutationDb();
    const repo = new PurchaseOrderRepository(db);

    await repo.removeItem('po-1', 'item-1');

    expect(db.__batchCalls[0][0].sql).toContain('WHERE id = ? AND po_id = ?');
    expect(db.__batchCalls[0][1].sql).toContain(
      'UPDATE purchase_orders SET updated_at = ? WHERE id = ?'
    );
  });

  it('updateItem must be scoped by po_id', async () => {
    const db = createScopedMutationDb();
    const repo = new PurchaseOrderRepository(db);

    await repo.updateItem('po-1', 'item-1', { quantity: 2 });

    expect(db.__batchCalls[0][0].sql).toContain('WHERE id = ? AND po_id = ?');
    expect(db.__batchCalls[0][1].sql).toContain(
      'UPDATE purchase_orders SET updated_at = ? WHERE id = ?'
    );
  });

  it('addItems batches large inserts into D1-safe atomic chunks with header touch and assertion', async () => {
    const db = createBatchDb();
    const repo = new PurchaseOrderRepository(db);
    const items = Array.from({ length: 105 }, (_, index) => ({
      product_id: `prod-${index + 1}`,
      variant_id: `var-${index + 1}`,
      quantity: 1,
      unit_cost: 10,
      snapshot_name: `Snapshot ${index + 1}`,
      snapshot_sku: `SNAP-${index + 1}`,
      snapshot_specs: JSON.stringify({
        brand: 'Snapshot Brand',
        size: 'L',
        color: 'Black',
        material: 'Canvas',
      }),
      snapshot_image: `snapshot-image-${index + 1}`,
    }));

    await repo.addItems('po-1', items);

    expect(db.batch).toHaveBeenCalledTimes(2);
    // 每批 98 INSERT + 1 UPDATE purchase_orders + 1 原子断言 = 100；余下 7 INSERT + 2 = 9
    expect(db.batch.mock.calls[0][0]).toHaveLength(100);
    expect(db.batch.mock.calls[1][0]).toHaveLength(9);
  });

  it('addItems cleans up earlier chunks with draft guard when a later batch chunk fails', async () => {
    const db = createFailingBatchDb();
    const repo = new PurchaseOrderRepository(db);
    const items = Array.from({ length: 105 }, (_, index) => ({
      product_id: `prod-${index + 1}`,
      variant_id: `var-${index + 1}`,
      quantity: 1,
      unit_cost: 10,
      snapshot_name: `Snapshot ${index + 1}`,
      snapshot_sku: `SNAP-${index + 1}`,
      snapshot_specs: JSON.stringify({
        brand: 'Snapshot Brand',
        size: 'L',
        color: 'Black',
        material: 'Canvas',
      }),
      snapshot_image: `snapshot-image-${index + 1}`,
    }));

    await expect(repo.addItems('po-1', items)).rejects.toThrow('batch failed');

    expect(db.batch).toHaveBeenCalledTimes(2);
    const cleanupStmt = db.__runStatements.find((statement) =>
      statement.sql.includes('DELETE FROM purchase_order_items')
    );
    expect(cleanupStmt).toBeDefined();
    expect(cleanupStmt.sql).toContain("po.status = 'draft'");
  });

  it('addItems packs <=98 items + header touch + assertion in ONE atomic batch with zero catch DELETE', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE purchase_orders (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE purchase_order_items (
        id TEXT PRIMARY KEY,
        po_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        variant_id TEXT NOT NULL,
        pre_order_id TEXT,
        order_line_id TEXT,
        quantity INTEGER NOT NULL,
        unit_cost REAL NOT NULL DEFAULT 0,
        received_qty INTEGER NOT NULL DEFAULT 0,
        cancelled_qty INTEGER NOT NULL DEFAULT 0,
        snapshot_name TEXT,
        snapshot_sku TEXT,
        snapshot_specs TEXT,
        snapshot_image TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO purchase_orders (id, status, updated_at) VALUES
        ('po-draft', 'draft', 1000),
        ('po-ordered', 'ordered', 1000);
      INSERT INTO purchase_order_items (
        id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, unit_cost, created_at
      ) VALUES ('existing-1', 'po-ordered', 'prod-1', 'var-1', 'ord-1', 'line-1', 2, 10, 1000);
    `);
    const runSql = (sql, params) => {
      const stmt = sqlite.prepare(sql);
      if (sql.trim().toUpperCase().startsWith('SELECT')) {
        return { success: true, results: stmt.all(...params) };
      }
      const info = stmt.run(...params);
      return { success: true, meta: { changes: Number(info.changes || 0) } };
    };
    const db = {
      prepare(sql) {
        let bound = [];
        const stmt = {
          bind(...params) {
            bound = params;
            return stmt;
          },
          run: async () => runSql(sql, bound),
          first: async () => sqlite.prepare(sql).get(...bound) || null,
          all: async () => runSql(sql, bound),
        };
        return stmt;
      },
      async batch(statements) {
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          const out = [];
          for (const stmt of statements) {
            out.push(await stmt.run());
          }
          sqlite.exec('COMMIT');
          return out;
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
      },
    };

    const repo = new PurchaseOrderRepository(db);
    // 第 1 条无冲突、第 2 条与 po-ordered 已绑定的 (ord-1, line-1) 冲突 -> 整批原子回滚，0 条落库
    await expect(
      repo.addItems('po-draft', [
        {
          product_id: 'prod-2',
          variant_id: 'var-2',
          quantity: 1,
          unit_cost: 10,
          snapshot_name: 'S2',
          snapshot_sku: 'SKU2',
          snapshot_specs: '{}',
          snapshot_image: 'img',
        },
        {
          product_id: 'prod-1',
          variant_id: 'var-1',
          pre_order_id: 'ord-1',
          order_line_id: 'line-1',
          quantity: 2,
          unit_cost: 10,
          snapshot_name: 'S1',
          snapshot_sku: 'SKU1',
          snapshot_specs: '{}',
          snapshot_image: 'img',
        },
      ])
    ).rejects.toMatchObject({ statusCode: 409 });

    const countInDraft = sqlite
      .prepare('SELECT COUNT(*) AS cnt FROM purchase_order_items WHERE po_id = ?')
      .get('po-draft').cnt;
    expect(countInDraft).toBe(0);

    // 非草稿 PO 添加明细 -> 400 拒绝且 0 写入
    await expect(
      repo.addItems('po-ordered', [
        {
          product_id: 'prod-2',
          variant_id: 'var-2',
          quantity: 1,
          unit_cost: 10,
          snapshot_name: 'S2',
          snapshot_sku: 'SKU2',
          snapshot_specs: '{}',
          snapshot_image: 'img',
        },
      ])
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('addItems snapshots live product fields for manual procurement lines when snapshot fields are missing', async () => {
    const batch = vi.fn(async (stmts) => stmts.map(() => ({ meta: { changes: 1 } })));
    const prepare = vi.fn((sql) => {
      if (sql.includes('FROM product_variants v')) {
        const statement = {
          bind: vi.fn(() => statement),
          all: vi.fn(async () => ({
            results: [
              {
                product_id: 'prod-1',
                variant_id: 'var-1',
                product_name: 'Snapshot Product',
                product_brand: 'Snapshot Brand',
                product_series: 'Series A',
                product_images: '["snapshot-image"]',
                product_specifications: '{}',
                variant_sku: 'SNAP-001',
                variant_options: '{"颜色":"Black","材质":"Canvas","尺码":"L"}',
                variant_image_id: 'variant-image',
              },
            ],
          })),
        };
        return statement;
      }
      if (sql.includes('FROM order_lines')) {
        const statement = {
          bind: vi.fn(() => statement),
          all: vi.fn(async () => ({ results: [] })),
        };
        return statement;
      }
      if (sql.includes('FROM product_dimensions')) {
        const statement = {
          bind: vi.fn(() => statement),
          all: vi.fn(async () => ({
            results: [
              { id: 'dim-color', name: '颜色', product_id: 'prod-1' },
              { id: 'dim-material', name: '材质', product_id: 'prod-1' },
              { id: 'dim-size', name: '尺码', product_id: 'prod-1' },
            ],
          })),
        };
        return statement;
      }
      const statement = {
        sql,
        bind: vi.fn((...params) => ({
          sql,
          params,
          run: vi.fn(async () => ({ meta: { changes: 1 } })),
        })),
      };
      return statement;
    });
    const repo = new PurchaseOrderRepository({ prepare, batch });

    await repo.addItems('po-1', [
      {
        product_id: 'prod-1',
        variant_id: 'var-1',
        pre_order_id: null,
        quantity: 2,
        unit_cost: 15,
      },
    ]);

    const insertStmt = batch.mock.calls[0][0][0];
    expect(insertStmt.sql).toContain('snapshot_name');
    expect(insertStmt.sql).toContain('snapshot_specs');
    expect(insertStmt.params).toEqual(
      expect.arrayContaining([
        'Snapshot Product',
        'SNAP-001',
        JSON.stringify({
          brand: 'Snapshot Brand',
          size: 'L',
          color: 'Black',
          material: 'Canvas',
          series: 'Series A',
        }),
        'variant-image',
      ])
    );
  });

  it('addItems persists order_line_id when procurement items are bound to a specific order line', async () => {
    const db = createBatchDb();
    const repo = new PurchaseOrderRepository(db);

    await repo.addItems('po-1', [
      {
        product_id: 'prod-1',
        variant_id: 'var-1',
        pre_order_id: 'o-1',
        order_line_id: 'line-1',
        quantity: 2,
        unit_cost: 10,
        snapshot_name: 'Snapshot Product',
        snapshot_sku: 'SNAP-001',
        snapshot_specs: JSON.stringify({ brand: 'Snapshot Brand' }),
        snapshot_image: 'snapshot-image',
      },
    ]);

    const insertStmt = db.batch.mock.calls[0][0][0];
    expect(insertStmt.sql).toContain('order_line_id');
    expect(insertStmt.params).toContain('line-1');
  });

  it('updateItem batches the line mutation and header timestamp refresh together when scoped by po_id', async () => {
    const db = createScopedMutationDb();
    const repo = new PurchaseOrderRepository(db);

    await repo.updateItem('po-1', 'item-1', { quantity: 2 });

    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(db.__batchCalls[0]).toHaveLength(2);
    expect(db.__batchCalls[0][0].sql).toContain('UPDATE purchase_order_items SET quantity = ?');
    expect(db.__batchCalls[0][1].sql).toContain(
      'UPDATE purchase_orders SET updated_at = ? WHERE id = ?'
    );
  });

  it('removeItem batches the line deletion and header timestamp refresh together when scoped by po_id', async () => {
    const db = createScopedMutationDb();
    const repo = new PurchaseOrderRepository(db);

    await repo.removeItem('po-1', 'item-1');

    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(db.__batchCalls[0]).toHaveLength(2);
    // R9：草稿守卫并入 DELETE 谓词
    expect(db.__batchCalls[0][0].sql).toContain(
      "AND EXISTS (SELECT 1 FROM purchase_orders po WHERE po.id = ? AND po.status = 'draft')"
    );
    expect(db.__batchCalls[0][1].sql).toContain(
      'UPDATE purchase_orders SET updated_at = ? WHERE id = ?'
    );
  });

  it('findActiveBindingsByPreOrderIds returns non-cancelled purchase-order bindings', async () => {
    const all = vi.fn(async () => ({
      results: [
        {
          pre_order_id: 'o-1',
          po_id: 'po-1',
          po_no: 'PO-001',
          po_status: 'draft',
        },
      ],
    }));
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({ all })),
      })),
    };
    const repo = new PurchaseOrderRepository(db);

    const bindings = await repo.findActiveBindingsByPreOrderIds(['o-1', 'o-2']);

    expect(bindings).toEqual([
      expect.objectContaining({
        pre_order_id: 'o-1',
        po_id: 'po-1',
        po_status: 'draft',
      }),
    ]);
    expect(db.prepare.mock.calls[0][0]).toContain("po.status != 'cancelled'");
  });

  it('deleteIfEmptyDraft only removes empty draft purchase orders', async () => {
    const db = createDb(1);
    const repo = new PurchaseOrderRepository(db);

    const removed = await repo.deleteIfEmptyDraft('po-1');

    expect(removed).toBe(true);
    const sql = db.prepare.mock.calls[0][0];
    expect(sql).toContain("status = 'draft'");
    expect(sql).toContain('NOT EXISTS');
    expect(sql).toContain('FROM purchase_order_items');
  });
});
