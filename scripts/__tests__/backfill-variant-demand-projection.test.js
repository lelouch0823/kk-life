import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../test/helpers/real-sqlite-d1.js';

const SCRIPT_PATH = path.resolve(
  process.cwd(),
  'scripts/migrations/backfill-variant-demand-projection.mjs'
);

describe('backfill-variant-demand-projection', () => {
  it('exists and exports projection backfill helpers', async () => {
    const exists = fs.existsSync(SCRIPT_PATH);

    expect(exists).toBe(true);
    if (!exists) return;

    const mod = await import(pathToFileURL(SCRIPT_PATH).href);

    expect(typeof mod.buildSelectVariantDemandProjectionSql).toBe('function');
    expect(typeof mod.mapVariantDemandProjectionRow).toBe('function');
    expect(typeof mod.buildUpsertVariantDemandProjectionSql).toBe('function');
  });

  it('selects demand aggregates from order_lines + orders for projection backfill', async () => {
    if (!fs.existsSync(SCRIPT_PATH)) {
      expect(fs.existsSync(SCRIPT_PATH)).toBe(true);
      return;
    }

    const { buildSelectVariantDemandProjectionSql } = await import(pathToFileURL(SCRIPT_PATH).href);
    const sql = buildSelectVariantDemandProjectionSql({ limit: 30 });

    expect(sql).toContain('FROM order_lines ol');
    expect(sql).toContain('JOIN orders o ON o.id = ol.order_id');
    expect(sql).toContain("o.status IN ('confirmed', 'production', 'shipping', 'arrived')");
    expect(sql).toContain('o.archived_at IS NULL');
    expect(sql).toContain('GROUP BY ol.variant_id');
    expect(sql).toContain(
      "GROUP_CONCAT(DISTINCT CASE WHEN o.status = 'confirmed' THEN o.id END) AS order_ids"
    );
    expect(sql).toContain('LIMIT 30');
  });

  it('maps aggregate rows to projection payload shape', async () => {
    if (!fs.existsSync(SCRIPT_PATH)) {
      expect(fs.existsSync(SCRIPT_PATH)).toBe(true);
      return;
    }

    const { mapVariantDemandProjectionRow } = await import(pathToFileURL(SCRIPT_PATH).href);
    const row = mapVariantDemandProjectionRow({
      variant_id: 'variant-1',
      confirmed_qty: 5,
      production_qty: 3,
      shipping_qty: 1,
      arrived_qty: 0,
      total_demand: 9,
      order_count: 2,
      order_ids: 'o-1,o-2',
      projection_updated_at: 1700000000000,
    });

    expect(row).toEqual({
      variant_id: 'variant-1',
      confirmed_qty: 5,
      production_qty: 3,
      shipping_qty: 1,
      arrived_qty: 0,
      total_demand: 9,
      order_count: 2,
      order_ids: 'o-1,o-2',
      updated_at: 1700000000000,
    });
  });

  it('builds upsert SQL for variant_demand_projection', async () => {
    if (!fs.existsSync(SCRIPT_PATH)) {
      expect(fs.existsSync(SCRIPT_PATH)).toBe(true);
      return;
    }

    const { buildUpsertVariantDemandProjectionSql } = await import(pathToFileURL(SCRIPT_PATH).href);
    const sql = buildUpsertVariantDemandProjectionSql({
      variant_id: 'variant-1',
      confirmed_qty: 5,
      production_qty: 3,
      shipping_qty: 1,
      arrived_qty: 0,
      total_demand: 9,
      order_count: 2,
      order_ids: 'o-1,o-2',
      updated_at: 1700000000000,
    });

    expect(sql).toContain('INSERT INTO variant_demand_projection');
    expect(sql).toContain("'variant-1'");
    expect(sql).toContain("'o-1,o-2'");
    expect(sql).toContain('ON CONFLICT(variant_id) DO UPDATE');
  });

  it('real node:sqlite: excludes archived orders and removes stale zero-demand rows in full mode (preserving in --limit mode)', async () => {
    const {
      buildDeleteStaleVariantDemandProjectionSql,
      buildSelectVariantDemandProjectionSql,
      buildUpsertVariantDemandProjectionBatchSql,
      main,
      mapVariantDemandProjectionRow,
      parseArgs,
    } = await import(pathToFileURL(SCRIPT_PATH).href);

    expect(parseArgs(['--env', 'production', '--remote'])).toEqual({
      database: 'DB',
      env: 'production',
      remote: true,
      dryRun: false,
      limit: null,
    });

    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowMs = 1740000000000;
      await db.batch([
        db
          .prepare(`INSERT INTO products (id, name, created_at, updated_at) VALUES ('p1', 'Prod', ?, ?)`)
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO product_variants (id, product_id, sku, status, created_at, updated_at)
             VALUES ('v-active', 'p1', 'SKU-A', 'active', ?, ?),
                    ('v-archived-only', 'p1', 'SKU-B', 'active', ?, ?),
                    ('v-stale', 'p1', 'SKU-C', 'active', ?, ?)`
          )
          .bind(nowMs, nowMs, nowMs, nowMs, nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO salespersons (id, name, store, access_token, password_hash, created_at, updated_at)
             VALUES ('sp-1', 'Sales', 'Store', 'tok-sp-1', 'hash-placeholder', ?, ?)`
          )
          .bind(nowMs, nowMs),
        // 活跃订单 + 已归档订单
        db
          .prepare(
            `INSERT INTO orders (id, order_no, salesperson_id, status, original_data, current_data, archived_at, created_at, updated_at)
             VALUES ('ord-active', 'SO-1', 'sp-1', 'confirmed', '{}', '{}', NULL, ?, ?),
                    ('ord-archived', 'SO-2', 'sp-1', 'confirmed', '{}', '{}', ?, ?, ?)`
          )
          .bind(nowMs, nowMs, nowMs, nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO order_lines (id, order_id, product_id, variant_id, snapshot_name, ordered_qty, created_at, updated_at)
             VALUES ('ol-1', 'ord-active', 'p1', 'v-active', 'Prod', 4, ?, ?),
                    ('ol-2', 'ord-archived', 'p1', 'v-archived-only', 'Prod', 9, ?, ?)`
          )
          .bind(nowMs, nowMs, nowMs, nowMs),
        // 预先植入 2 条旧投影行（v-archived-only 与 v-stale）
        db
          .prepare(
            `INSERT INTO variant_demand_projection (variant_id, confirmed_qty, total_demand, order_count, updated_at)
             VALUES ('v-archived-only', 9, 9, 1, ?),
                    ('v-stale', 3, 3, 1, ?)`
          )
          .bind(nowMs, nowMs),
      ]);

      // 验证查询 SQL 过滤已归档订单，仅返回 v-active
      const selected = db.sqlite.prepare(buildSelectVariantDemandProjectionSql()).all();
      expect(selected.map((r) => r.variant_id)).toEqual(['v-active']);
      expect(selected[0].total_demand).toBe(4);

      // 执行全量回填 + 清理旧行
      const mapped = selected.map(mapVariantDemandProjectionRow);
      db.sqlite.exec(buildUpsertVariantDemandProjectionBatchSql(mapped));
      db.sqlite.exec(buildDeleteStaleVariantDemandProjectionSql());

      const finalRows = db.sqlite
        .prepare('SELECT variant_id, total_demand FROM variant_demand_projection ORDER BY variant_id')
        .all();
      expect(finalRows).toEqual([{ variant_id: 'v-active', total_demand: 4 }]);
    } finally {
      db.close();
    }

    // 验证 main()：全量模式执行 pnpm wrangler --env --file 写入 + 清理旧行；--limit 模式跳过清理旧行
    const writtenSqls = [];
    const execFull = vi
      .fn()
      .mockReturnValueOnce(JSON.stringify([{ results: [] }]))
      .mockReturnValueOnce('ok');

    const fullResult = main({
      argv: ['--env', 'production'],
      execFileSyncImpl: execFull,
      pnpmBin: 'pnpm',
      mkdtempSyncImpl: vi.fn(() => '/tmp/backfill-demand-full'),
      writeFileSyncImpl: vi.fn((_p, sql) => writtenSqls.push(sql)),
      rmSyncImpl: vi.fn(),
    });

    expect(fullResult).toEqual({ upserted: 0, cleanedStale: true });
    expect(execFull).toHaveBeenCalledTimes(2);
    expect(execFull).toHaveBeenNthCalledWith(
      2,
      'pnpm',
      ['wrangler', 'd1', 'execute', 'DB', '--env', 'production', '--local', '--file', '/tmp/backfill-demand-full/batch.sql'],
      expect.objectContaining({ encoding: 'utf8' })
    );
    expect(writtenSqls[0]).toContain('DELETE FROM variant_demand_projection');

    const execLimited = vi.fn().mockReturnValueOnce(JSON.stringify([{ results: [] }]));
    const limitedResult = main({
      argv: ['--limit', '10'],
      execFileSyncImpl: execLimited,
      pnpmBin: 'pnpm',
      mkdtempSyncImpl: vi.fn(() => '/tmp/backfill-demand-limit'),
      writeFileSyncImpl: vi.fn(),
      rmSyncImpl: vi.fn(),
    });
    expect(limitedResult).toEqual({ upserted: 0, cleanedStale: false });
    expect(execLimited).toHaveBeenCalledTimes(1);
  });
});
