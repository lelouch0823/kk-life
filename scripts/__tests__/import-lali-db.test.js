import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  buildImportStatements,
  escapeSql,
  mapProduct,
  mapVariant,
  parseArgs,
  runImportCli,
} from '../import-lali-db.mjs';
import { createRealSqliteD1 } from '../../test/helpers/real-sqlite-d1.js';

describe('import-lali-db hardening', () => {
  it('parses cli flags including --env and --source', () => {
    const parsed = parseArgs([
      '--database',
      'kk-life-db',
      '--env',
      'preview',
      '--dry-run',
      '--source',
      '/tmp/custom-lali.db',
    ]);
    expect(parsed).toMatchObject({
      database: 'kk-life-db',
      env: 'preview',
      remote: false,
      dryRun: true,
      source: '/tmp/custom-lali.db',
    });
  });

  it('filters NaN/Infinity in escapeSql and maps safe statuses and zero initial stock', () => {
    expect(escapeSql(Number.NaN)).toBe('NULL');
    expect(escapeSql(Number.POSITIVE_INFINITY)).toBe('NULL');
    expect(escapeSql("O'Reilly")).toBe("'O''Reilly'");

    const prod = mapProduct(
      {
        product_id: 'p1',
        title: 'Lamp',
        scraped_at: 'not-a-valid-date',
        published_at: 'still-invalid',
      },
      1740000000000
    );
    expect(prod.created_at).toBe(1740000000000);
    expect(prod.updated_at).toBe(1740000000000);

    const archivedVariant = mapVariant(
      {
        variant_id: 'v-off',
        product_id: 'p1',
        sku: 'SKU-OFF',
        price: Number.NaN,
        available: 0,
      },
      1740000000000
    );
    expect(archivedVariant.status).toBe('archived');
    expect(archivedVariant.stock_quantity).toBe(0);
    expect(archivedVariant.price).toBe(0);
    expect(archivedVariant.suggested_purchase_price).toBe(0);
  });

  it('real node:sqlite: uses ON CONFLICT DO UPDATE without cascading deletes, preserves existing stock, satisfies FK & CHECK constraints', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowMs = 1740000000000;
      // 预先存在商品、变体（已有库存 42）及关联订单，若使用 INSERT OR REPLACE 将级联删子表或覆盖库存
      await db.batch([
        db
          .prepare(
            `INSERT INTO products (id, name, spu, created_at, updated_at)
             VALUES ('p1', 'Old Name', 'SPU-1', ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
             VALUES ('v1', 'p1', 'SKU-1', 100, 42, 'active', ?, ?)`
          )
          .bind(nowMs, nowMs),
        db
          .prepare(
            `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
             VALUES ('v1', 42, 0, 42, ?)`
          )
          .bind(nowMs),
      ]);

      const { statements, stats } = buildImportStatements({
        now: nowMs + 1000,
        products: [
          {
            product_id: 'p1',
            title: 'Updated Name',
            sku: 'SPU-1',
            scraped_at: 'invalid-date',
          },
        ],
        variants: [
          {
            variant_id: 'v1',
            product_id: 'p1',
            sku: 'SKU-1',
            price: 150,
            available: 1,
          },
          {
            variant_id: 'v2',
            product_id: 'p1',
            sku: 'SKU-2',
            price: 80,
            available: 0, // 应映射为 'archived'
          },
        ],
        images: [
          {
            image_id: 'img-1',
            variant_id: 'v1',
            url: 'https://cdn.example.com/1.webp',
            position: 0,
          },
          {
            // 缺少 variant_id 的孤儿图片必须跳过，避免违反 NOT NULL / FK
            image_id: 'img-orphan',
            variant_id: null,
            url: 'https://cdn.example.com/orphan.webp',
            position: 1,
          },
        ],
      });

      expect(statements.every((sql) => !/INSERT\s+OR\s+REPLACE/i.test(sql))).toBe(true);
      expect(stats).toEqual({
        products: 1,
        variants: 2,
        files: 1,
        variantImages: 1,
        skippedVariants: 0,
        skippedImages: 1,
      });

      // 在开启 foreign_keys=ON 的真实 SQLite 完整 Schema 上执行全部导入语句
      db.sqlite.exec(statements.join('\n'));

      expect(db.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      // 已有变体 v1 的 stock_quantity (42) 与 inventory_balances (42) 严禁被覆写
      const v1 = db.sqlite
        .prepare('SELECT price, stock_quantity, status FROM product_variants WHERE id = ?')
        .get('v1');
      expect(v1).toEqual({ price: 150, stock_quantity: 42, status: 'active' });

      const bal1 = db.sqlite
        .prepare('SELECT on_hand FROM inventory_balances WHERE variant_id = ?')
        .get('v1');
      expect(bal1).toEqual({ on_hand: 42 });

      // 新变体 v2 状态为合法 'archived'、库存默认 0
      const v2 = db.sqlite
        .prepare('SELECT stock_quantity, status FROM product_variants WHERE id = ?')
        .get('v2');
      expect(v2).toEqual({ stock_quantity: 0, status: 'archived' });

      // files 与 variant_images 均合法落库
      const fileRow = db.sqlite.prepare('SELECT id, folder_id FROM files WHERE id = ?').get('img-1');
      expect(fileRow).toEqual({ id: 'img-1', folder_id: 'sys_products' });
      const viRow = db.sqlite
        .prepare('SELECT variant_id, image_id, is_primary FROM variant_images WHERE image_id = ?')
        .get('img-1');
      expect(viRow).toEqual({ variant_id: 'v1', image_id: 'img-1', is_primary: 1 });
    } finally {
      db.close();
    }
  });

  it('writes temp files only in os.tmpdir(), uses pnpm wrangler, and aborts non-zero on batch failure', () => {
    const writtenPaths = [];
    const execFileSyncImpl = vi
      .fn()
      .mockReturnValueOnce('ok')
      .mockImplementationOnce(() => {
        throw new Error('D1 batch error');
      });

    const exitCode = runImportCli({
      argv: ['--database', 'kk-life-db', '--env', 'preview'],
      sourceData: {
        products: [
          { product_id: 'p1', title: 'P1' },
          { product_id: 'p2', title: 'P2' },
        ],
        variants: [],
        images: [],
      },
      batchSize: 1,
      execFileSyncImpl,
      pnpmBin: 'pnpm',
      writeFileSyncImpl: vi.fn((filePath) => writtenPaths.push(filePath)),
      rmSyncImpl: vi.fn(),
    });

    expect(exitCode).toBe(1);
    expect(writtenPaths.length).toBe(2);
    for (const p of writtenPaths) {
      expect(p.startsWith(os.tmpdir())).toBe(true);
    }
    expect(execFileSyncImpl).toHaveBeenNthCalledWith(
      1,
      'pnpm',
      expect.arrayContaining(['wrangler', 'd1', 'execute', 'kk-life-db', '--env', 'preview', '--local', '--file']),
      expect.objectContaining({ encoding: 'utf8' })
    );
  });
});
