// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

import { VariantSnapshotProjectionRefreshService } from '../VariantSnapshotProjectionRefreshService.js';

/**
 * 构建可执行语句：bind(...) 返回带 run/all 的语句对象，
 * batch 收集语句供断言（模拟 D1 batch 原子执行一组语句）
 */
function createStatement(sql, { runSpy, allSpy } = {}) {
  const statement = {
    sql,
    params: [],
    bind: vi.fn((...params) => {
      statement.params = params;
      return statement;
    }),
    run: runSpy || vi.fn(async () => ({ success: true })),
    all: allSpy || vi.fn(async () => ({ results: [] })),
  };
  return statement;
}

function createBatchDb() {
  const db = {
    prepare: vi.fn((sql) => createStatement(sql)),
    batch: vi.fn(async (statements = []) => statements.map(() => ({ meta: { changes: 1 } })),
    ),
  };
  return db;
}

describe('VariantSnapshotProjectionRefreshService', () => {
  it('rebuilds the projection with delete and insert in one atomic batch', async () => {
    const db = createBatchDb();
    const service = new VariantSnapshotProjectionRefreshService(db, {
      now: () => 1710000001234,
    });

    await service.refreshAll();

    // DELETE 与 INSERT 必须在同一 batch 内：分开执行会让并发读者看到空投影
    expect(db.batch).toHaveBeenCalledTimes(1);
    const statements = db.batch.mock.calls[0][0];
    expect(statements).toHaveLength(2);
    expect(statements[0].sql).toContain('DELETE FROM variant_snapshot_projection');
    expect(statements[1].sql).toContain('INSERT INTO variant_snapshot_projection');
    expect(statements[1].params).toEqual([1710000001234]);
  });

  it('refreshes only the targeted variant ids when asked for precise refresh', async () => {
    const db = createBatchDb();
    const service = new VariantSnapshotProjectionRefreshService(db, {
      now: () => 1710000001234,
    });

    await service.refreshByVariantIds(['var-1', 'var-2', 'var-1']);

    expect(db.batch).toHaveBeenCalledTimes(1);
    const statements = db.batch.mock.calls[0][0];
    expect(statements).toHaveLength(2);
    expect(statements[0].sql).toContain('DELETE FROM variant_snapshot_projection');
    expect(statements[0].params).toEqual(['var-1', 'var-2']);
    expect(statements[1].sql).toContain('ol.variant_id IN (?,?)');
    expect(statements[1].params).toEqual([1710000001234, 'var-1', 'var-2']);
  });

  it('derives affected variants from order_lines before running a targeted refresh', async () => {
    const orderVariantAll = vi.fn(async () => ({
      results: [{ variant_id: 'var-1' }, { variant_id: 'var-2' }],
    }));
    const db = createBatchDb();
    db.prepare.mockImplementation((sql) => {
      const statement = createStatement(sql);
      if (sql.includes('SELECT DISTINCT variant_id')) {
        statement.all = orderVariantAll;
      }
      return statement;
    });
    const service = new VariantSnapshotProjectionRefreshService(db, {
      now: () => 1710000001234,
    });

    await service.refreshByOrderId('order-1');

    expect(db.prepare.mock.calls[0][0]).toContain('SELECT DISTINCT variant_id');
    expect(orderVariantAll).toHaveBeenCalledTimes(1);
    expect(db.batch).toHaveBeenCalledTimes(1);
    const statements = db.batch.mock.calls[0][0];
    expect(statements).toHaveLength(2);
    expect(statements[0].sql).toContain('DELETE FROM variant_snapshot_projection');
    expect(statements[0].params).toEqual(['var-1', 'var-2']);
    expect(statements[1].sql).toContain('INSERT INTO variant_snapshot_projection');
  });

  it('chunks 185 variant ids into <= 90 batches so INSERT binds never exceed D1 100-param limit', async () => {
    const db = createBatchDb();
    const service = new VariantSnapshotProjectionRefreshService(db, {
      now: () => 1710000001234,
    });
    const variantIds = Array.from({ length: 185 }, (_, index) => `var-${index + 1}`);

    const result = await service.refreshByVariantIds(variantIds);

    expect(result).toHaveLength(185);
    expect(db.batch).toHaveBeenCalledTimes(3);

    const chunkLengths = db.batch.mock.calls.map(([statements]) => {
      expect(statements).toHaveLength(2);
      // DELETE 与 INSERT 每条语句总绑定参数必须 <= 100（INSERT 含 1 个 timestamp + <= 90 个 variantId）
      expect(statements[0].params.length).toBeLessThanOrEqual(90);
      expect(statements[1].params.length).toBeLessThanOrEqual(91);
      expect(statements[1].params[0]).toBe(1710000001234);
      return statements[0].params.length;
    });
    expect(chunkLengths).toEqual([90, 90, 5]);
  });

  it('prioritizes active unarchived non-void/rejected orders over newer archived or void orders in real SQLite', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        archived_at INTEGER,
        current_data TEXT,
        original_data TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE order_lines (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        variant_id TEXT NOT NULL,
        product_id TEXT,
        snapshot_name TEXT,
        snapshot_sku TEXT,
        snapshot_specs TEXT,
        snapshot_image TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE variant_snapshot_projection (
        variant_id TEXT PRIMARY KEY,
        product_id TEXT,
        snapshot_name TEXT,
        snapshot_sku TEXT,
        snapshot_brand TEXT,
        snapshot_category TEXT,
        current_brand TEXT,
        original_brand TEXT,
        current_category TEXT,
        original_category TEXT,
        snapshot_specs TEXT,
        snapshot_image TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
    sqlite.exec(`
      INSERT INTO orders (id, status, archived_at, current_data, original_data, created_at) VALUES
        ('ord-active', 'confirmed', NULL, '{"brand":"BrandActive"}', '{}', 1000),
        ('ord-archived', 'confirmed', 2000, '{"brand":"BrandArchived"}', '{}', 3000),
        ('ord-void', 'void', NULL, '{"brand":"BrandVoid"}', '{}', 4000),
        ('ord-only-archived', 'rejected', 5000, '{"brand":"BrandFallback"}', '{}', 5000);
      INSERT INTO order_lines (id, order_id, variant_id, product_id, snapshot_name, snapshot_sku, snapshot_specs, snapshot_image, created_at) VALUES
        ('line-active', 'ord-active', 'var-1', 'p-1', 'Active Name', 'SKU-ACTIVE', '{"brand":"BrandActive"}', NULL, 1000),
        ('line-archived', 'ord-archived', 'var-1', 'p-1', 'Archived Name', 'SKU-ARCHIVED', '{"brand":"BrandArchived"}', NULL, 3000),
        ('line-void', 'ord-void', 'var-1', 'p-1', 'Void Name', 'SKU-VOID', '{"brand":"BrandVoid"}', NULL, 4000),
        ('line-fallback', 'ord-only-archived', 'var-2', 'p-2', 'Fallback Name', 'SKU-FALLBACK', '{"brand":"BrandFallback"}', NULL, 5000);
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

    const service = new VariantSnapshotProjectionRefreshService(db, {
      now: () => 9999,
    });
    await service.refreshAll();

    const rows = sqlite
      .prepare('SELECT variant_id, snapshot_name, snapshot_sku, current_brand FROM variant_snapshot_projection ORDER BY variant_id')
      .all();
    expect(rows).toEqual([
      {
        variant_id: 'var-1',
        snapshot_name: 'Active Name',
        snapshot_sku: 'SKU-ACTIVE',
        current_brand: 'BrandActive',
      },
      {
        variant_id: 'var-2',
        snapshot_name: 'Fallback Name',
        snapshot_sku: 'SKU-FALLBACK',
        current_brand: 'BrandFallback',
      },
    ]);
  });
});
