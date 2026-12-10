import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { ProductRepository } from '../ProductRepository.js';
import { ProductVariantRepository } from '../ProductVariantRepository.js';
import { ProductProjectionRepository } from '../ProductProjectionRepository.js';
import {
  VariantUpstreamCodeRepository,
  toSalesUpstreamCodeDto,
} from '../VariantUpstreamCodeRepository.js';
import { clearFtsCache } from '../../api/utils/fts.js';

function createSqliteD1Adapter() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  for (const file of migrationFiles) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
  }

  function buildPrepared(sql, boundArgs = []) {
    return {
      sql,
      bind(...args) {
        return buildPrepared(sql, args);
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundArgs);
        return row ?? null;
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...boundArgs);
        return { results };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const res = stmt.run(...boundArgs);
        return { success: true, meta: { changes: Number(res.changes || 0) } };
      },
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return buildPrepared(sql);
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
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
}

describe('VariantUpstreamCodeRepository & ProductRepository bidirectional lookup', () => {
  beforeEach(() => {
    clearFtsCache();
  });

  it('stores multi-group upstream codes, syncs primary supplier_sku, and finds unique product by any code even with FTS5 active', async () => {
    const db = createSqliteD1Adapter();
    const productRepo = new ProductRepository(db);
    const variantRepo = new ProductVariantRepository(db);
    const projectionRepo = new ProductProjectionRepository(db);
    const upstreamRepo = new VariantUpstreamCodeRepository(db);

    const product = await productRepo.create({
      name: '亚历山大手握杯',
      spu: 'TSCALX2',
      brand: 'ASTIER DE VILLATTE',
      category: '生活方式',
      series: 'Alexandre',
    });
    const [variant] = await variantRepo.createBatch(product.id, [
      { sku: 'TSCALX2', price: 700, cost_price: 341.42, stock_quantity: 0 },
    ]);
    await projectionRepo.refreshByProductId(product.id);
    db.sqlite.exec("INSERT INTO products_fts(products_fts) VALUES('rebuild');");

    await upstreamRepo.replaceForVariant(product.id, variant.id, [
      {
        system_code: 'AST20000031',
        supplier_code: 'TSCALX2！22',
        supplier_name: 'ASTIER DE VILLATTE',
        year: '2022',
        currency: 'EUR',
        purchase_price: 293,
        standard_price: 680,
      },
      {
        system_code: 'OQ6NU2620',
        supplier_code: 'TSCALX2-DL',
        supplier_name: '北京本源栋梁服装有限公司',
        year: '2026',
        currency: 'CNY',
        purchase_price: 341.42,
        standard_price: 700,
      },
      {
        system_code: '0P5MU2040',
        supplier_code: 'TSCALX2',
        supplier_name: 'ASTIER DE VILLATTE',
        year: '2025',
        currency: 'EUR',
        purchase_price: 31,
        standard_price: 700,
      },
    ]);

    const byVariant = await upstreamRepo.listByVariantIds([variant.id]);
    const rows = byVariant.get(variant.id) || [];
    expect(rows).toHaveLength(3);
    // 2026 年份自动置顶并成为唯一 is_primary = 1
    expect(rows[0].system_code).toBe('OQ6NU2620');
    expect(rows[0].is_primary).toBe(1);
    expect(rows[1].system_code).toBe('0P5MU2040');
    expect(rows[2].system_code).toBe('AST20000031');

    // 验证主推 supplier_code 自动回写至 product_variants.supplier_sku
    const updatedVariant = await variantRepo.findById(variant.id);
    expect(updatedVariant.supplier_sku).toBe('TSCALX2-DL');

    // 销售端 DTO 硬脱敏断言：绝不暴露 supplier_name、purchase_price、currency、remark
    const salesDto = toSalesUpstreamCodeDto(rows[0]);
    expect(salesDto).toEqual({
      id: rows[0].id,
      system_code: 'OQ6NU2620',
      supplier_code: 'TSCALX2-DL',
      year: '2026',
      standard_price: 700,
      is_primary: true,
    });
    expect(salesDto).not.toHaveProperty('supplier_name');
    expect(salesDto).not.toHaveProperty('purchase_price');
    expect(salesDto).not.toHaveProperty('currency');
    expect(salesDto).not.toHaveProperty('remark');

    // 即使启用了 products_fts，使用任一新旧系统款号或带全角符号供应商款号均可精准搜到唯一商品
    for (const queryTerm of ['亚历山大', 'TSCALX2', 'OQ6NU2620', '0P5MU2040', 'AST20000031', 'TSCALX2-DL', 'tscalx2!22']) {
      const found = await productRepo.search({ search: queryTerm, status: 'active' }, { includeFilters: false });
      expect(found.total, `Failed searching "${queryTerm}"`).toBe(1);
      expect(found.items[0].id).toBe(product.id);
    }

    // 冲突检测：另一个商品若试图占用 OQ6NU2620 应被识别出冲突
    const conflicts = await upstreamRepo.findConflictingSystemCodes(['OQ6NU2620'], {
      excludeProductId: 'other-product-id',
    });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].product_id).toBe(product.id);

    const selfCheck = await upstreamRepo.findConflictingSystemCodes(['OQ6NU2620'], {
      excludeProductId: product.id,
    });
    expect(selfCheck).toHaveLength(0);

    db.sqlite.close();
  });
});
