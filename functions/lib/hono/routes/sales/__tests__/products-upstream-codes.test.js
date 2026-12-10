import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => next(),
}));

import { ProductCatalogService } from '../../../../../services/ProductCatalogService.js';
import { clearFtsCache } from '../../../../../api/utils/fts.js';
import salesProductsApp from '../products.js';
import manageProductIdApp from '../../manage/products/[id]/index.js';

function createMigratedSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }

  function buildPrepared(sql, boundArgs = []) {
    return {
      sql,
      bind(...args) {
        return buildPrepared(sql, args);
      },
      async first() {
        const row = sqlite.prepare(sql).get(...boundArgs);
        return row ?? null;
      },
      async all() {
        const results = sqlite.prepare(sql).all(...boundArgs);
        return { results };
      },
      async run() {
        const res = sqlite.prepare(sql).run(...boundArgs);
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

function createSalesTestApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json({ success: false, error: err?.message || 'Error' }, Number(err?.statusCode || 500))
  );
  app.use('/api/manage/*', async (c, next) => {
    c.set('user', { id: 'admin-1', role: 'admin', permissions: ['*'] });
    await next();
  });
  app.route('/api/sales/products', salesProductsApp);
  app.route('/api/manage/products', manageProductIdApp);
  return app;
}

describe('manage catalog & sales products upstream codes contract', () => {
  beforeEach(() => {
    clearFtsCache();
  });

  it('supports create, batchImport, 409 conflict guard, folded search match, and strict sales redaction', async () => {
    const db = createMigratedSqliteD1();
    const service = new ProductCatalogService(db);
    const mockCtx = { env: { DB: db }, executionCtx: null };

    // 1. 创建含 3 组上游款号的归一化商品
    const created = await service.createProduct(
      mockCtx,
      {
        name: '亚历山大手握杯',
        spu: 'TSCALX2',
        brand: 'ASTIER DE VILLATTE',
        category: '生活方式',
        series: 'Alexandre',
        variants: [
          {
            sku: 'TSCALX2',
            price: 700,
            cost_price: 341.42,
            stock_quantity: 0,
            alert_threshold: 5,
            status: 'active',
            upstream_codes: [
              {
                system_code: 'AST20000031',
                supplier_code: 'TSCALX2！22',
                supplier_name: 'ASTIER DE VILLATTE',
                year: '2022',
                currency: 'EUR',
                purchase_price: 293,
                standard_price: 680,
                remark: '内部底价敏感备注',
              },
              {
                system_code: 'OQ6NU2620',
                supplier_code: 'TSCALX2-DL',
                supplier_name: '北京本源栋梁服装有限公司',
                year: '2026',
                currency: 'CNY',
                purchase_price: 341.42,
                standard_price: 700,
                remark: '栋梁渠道进价绝密',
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
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );

    expect(created.id).toBeTruthy();

    // 2. 跨商品绑定同一活跃 system_code 必须抛 409 ConflictError
    await expect(
      service.createProduct(
        mockCtx,
        {
          name: '冲突测试商品',
          spu: 'OTHER01',
          variants: [
            {
              sku: 'OTHER01',
              price: 500,
              cost_price: 200,
              stock_quantity: 1,
              alert_threshold: 5,
              status: 'active',
              upstream_codes: [{ system_code: 'OQ6NU2620', supplier_code: 'OTHER-DL' }],
            },
          ],
        },
        { skipCacheInvalidation: true }
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // 3. 批量导入金缮独立款（支持 batchImport 幂等同步 upstream_codes）
    const batchRes = await service.batchImport(
      mockCtx,
      {
        import_mode: 'safe_merge',
        items: [
          {
            name: '金缮作品-查理布朗玻璃烛盖',
            spu: 'CVRSNPY2-JS1',
            brand: 'ASTIER DE VILLATTE',
            category: '生活方式',
            variants: [
              {
                sku: 'CVRSNPY2-JS1',
                price: 2146,
                cost_price: 646,
                stock_quantity: 0,
                upstream_codes: [
                  {
                    system_code: 'BQ0ADVM005U',
                    supplier_code: 'CVRSNPY2-JS1',
                    supplier_name: '杭州半未文化创意有限公司',
                    year: '2026',
                    currency: 'CNY',
                    purchase_price: 646,
                    standard_price: 2146,
                  },
                ],
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(batchRes.success).toBe(true);
    expect(batchRes.summary.createdProducts).toBe(1);

    // 4. 销售端搜索折叠区旧款号（容错小写 + 半角 !22 匹配全角 ！22）
    const app = createSalesTestApp();
    const listResp = await app.request(
      'http://localhost/api/sales/products?stockState=all&search=tscalx2!22',
      {},
      { DB: db }
    );
    expect(listResp.status).toBe(200);
    const listBody = await listResp.json();
    expect(listBody.success).toBe(true);
    expect(listBody.data).toHaveLength(1);
    expect(listBody.data[0].id).toBe(created.id);
    expect(listBody.data[0].upstreamCodeCount).toBe(3);
    expect(listBody.data[0].primaryUpstreamCode).toMatchObject({
      system_code: 'OQ6NU2620',
      supplier_code: 'TSCALX2-DL',
    });
    expect(listBody.data[0].matchedUpstreamCode).toMatchObject({
      code: 'TSCALX2！22',
      field: 'supplier_code',
      index: 2,
      isFolded: true,
    });

    // 5. 销售端详情接口脱敏校验：绝不泄露供应商名称、采购价、币种、备注
    const detailResp = await app.request(
      `http://localhost/api/sales/products/${created.id}?includeOutOfStock=1`,
      {},
      { DB: db }
    );
    expect(detailResp.status).toBe(200);
    const rawDetailText = await detailResp.text();
    expect(rawDetailText).not.toContain('北京本源栋梁');
    expect(rawDetailText).not.toContain('341.42');
    expect(rawDetailText).not.toContain('purchase_price');
    expect(rawDetailText).not.toContain('supplier_name');
    expect(rawDetailText).not.toContain('栋梁渠道进价绝密');
    expect(rawDetailText).not.toContain('内部底价敏感备注');

    const detailBody = JSON.parse(rawDetailText);
    expect(detailBody.data.upstream_codes).toHaveLength(3);
    expect(detailBody.data.variants[0].upstream_codes.map((c) => c.system_code)).toEqual([
      'OQ6NU2620',
      '0P5MU2040',
      'AST20000031',
    ]);

    // 6. 管理端详情接口返回完整 upstream_codes（含内部供应商名称与采购价）
    const manageDetailResp = await app.request(
      `http://localhost/api/manage/products/${created.id}`,
      {},
      { DB: db }
    );
    expect(manageDetailResp.status).toBe(200);
    const manageBody = await manageDetailResp.json();
    expect(manageBody.data.variants[0].upstream_codes).toHaveLength(3);
    expect(manageBody.data.variants[0].upstream_codes[0]).toMatchObject({
      system_code: 'OQ6NU2620',
      supplier_code: 'TSCALX2-DL',
      supplier_name: '北京本源栋梁服装有限公司',
      purchase_price: 341.42,
    });

    db.sqlite.close();
  });
});
