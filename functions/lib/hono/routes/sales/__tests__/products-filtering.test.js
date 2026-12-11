import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  productSearch: vi.fn(),
  productFindById: vi.fn(),
  variantFindByProductId: vi.fn(),
  dimensionListByProduct: vi.fn(),
  loadVariantReplenishmentMap: vi.fn(),
}));

vi.mock('../../../../../repositories/ProductRepository.js', () => ({
  ProductRepository: vi.fn(() => ({
    search: mocks.productSearch,
    findById: mocks.productFindById,
  })),
}));

vi.mock('../../../../../repositories/ProductVariantRepository.js', () => ({
  ProductVariantRepository: vi.fn(() => ({
    findByProductId: mocks.variantFindByProductId,
  })),
}));

vi.mock('../../../../../repositories/ProductDimensionRepository.js', () => ({
  ProductDimensionRepository: vi.fn(() => ({
    listByProduct: mocks.dimensionListByProduct,
  })),
}));

vi.mock('../../_shared/variant-replenishment.js', () => ({
  loadVariantReplenishmentMap: mocks.loadVariantReplenishmentMap,
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => next(),
}));

import productsApp from '../products.js';

function createProductsApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json({ success: false, error: err?.message || 'Error' }, Number(err?.statusCode || 500))
  );
  app.route('/api/sales/products', productsApp);
  return app;
}

function createMockDb({ variantSummaryRows = [], dimensionRows = [], variantImageRows = [] } = {}) {
  return {
    prepare: vi.fn((sql) => ({
      bind: vi.fn(() => ({
        all: vi.fn(async () => {
          if (sql.includes('FROM product_variants')) return { results: variantSummaryRows };
          if (sql.includes('FROM product_dimensions')) return { results: dimensionRows };
          if (sql.includes('FROM variant_images')) return { results: variantImageRows };
          return { results: [] };
        }),
      })),
    })),
  };
}

describe('sales products multi-dimension filtering & strict sales whitelist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadVariantReplenishmentMap.mockResolvedValue(
      new Map([['v-1', { replenishment_quantity: 12, replenishment_po_count: 1 }]])
    );
  });

  it('forwards multi-value brand/category/series, low_stock, sort and includeFilters while stripping internal costs', async () => {
    mocks.productSearch.mockResolvedValueOnce({
      items: [
        {
          id: 'p-1',
          name: 'Atelier Cashmere Coat',
          brand: 'Loro',
          series: 'AW26',
          category: 'Outerwear',
          spu: 'SPU-100',
          images: JSON.stringify(['img-1']),
          cost_price: 999,
          suggested_purchase_price: 888,
          alert_threshold: 5,
          supplier_sku: 'SUP-SECRET',
        },
      ],
      total: 1,
      page: 1,
      limit: 12,
      filters: {
        brands: ['Loro', 'Celine'],
        categories: ['Outerwear', 'Knitwear'],
        series: ['AW26'],
      },
    });

    const db = createMockDb({
      variantSummaryRows: [
        {
          id: 'v-1',
          product_id: 'p-1',
          sku: 'SKU-COAT-IVORY',
          options_values: JSON.stringify({ 'dim-color': '象牙白' }),
          available_quantity: 4,
        },
      ],
      dimensionRows: [{ id: 'dim-color', product_id: 'p-1', name: '颜色' }],
    });

    const app = createProductsApp();
    const res = await app.request(
      'http://localhost/api/sales/products?brand=Loro,Celine&category=Outerwear&series=AW26&stockState=low_stock&sortBy=stock&sortOrder=asc&includeFilters=1',
      {},
      { DB: db }
    );

    expect(res.status).toBe(200);
    expect(mocks.productSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'active',
        hasStock: 'low_stock',
        brands: ['Loro', 'Celine'],
        category: 'Outerwear',
        series: 'AW26',
        sortBy: 'stock',
        sortOrder: 'asc',
      }),
      { includeFilters: true }
    );

    const body = await res.json();
    expect(body.filters).toEqual({
      brands: ['Loro', 'Celine'],
      categories: ['Outerwear', 'Knitwear'],
      series: ['AW26'],
    });
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual(
      expect.objectContaining({
        id: 'p-1',
        sku: 'SKU-COAT-IVORY',
        availableQuantity: 4,
        replenishmentQuantity: 12,
        colorSwatches: ['象牙白'],
      })
    );
    expect(body.data[0].cost_price).toBeUndefined();
    expect(body.data[0].suggested_purchase_price).toBeUndefined();
    expect(body.data[0].alert_threshold).toBeUndefined();
    expect(body.data[0].supplier_sku).toBeUndefined();
  });

  it('supports includeOutOfStock=1 on product detail while excluding archived variants and cost fields', async () => {
    mocks.productFindById.mockResolvedValue({
      id: 'p-1',
      name: 'Silk Trench',
      brand: 'Loro',
      status: 'active',
      cost_price: 500,
      supplier_sku: 'SUP-1',
    });
    mocks.variantFindByProductId.mockResolvedValue([
      { id: 'v-1', product_id: 'p-1', sku: 'SKU-1', status: 'active', stock_quantity: 5, cost_price: 400 },
      { id: 'v-2', product_id: 'p-1', sku: 'SKU-2', status: 'active', stock_quantity: 0, cost_price: 400 },
      { id: 'v-3', product_id: 'p-1', sku: 'SKU-3', status: 'archived', stock_quantity: 10 },
    ]);
    mocks.dimensionListByProduct.mockResolvedValue([]);

    const db = createMockDb({ variantImageRows: [] });
    const app = createProductsApp();

    const defaultRes = await app.request('http://localhost/api/sales/products/p-1', {}, { DB: db });
    const defaultBody = await defaultRes.json();
    expect(defaultBody.data.variants.map((v) => v.id)).toEqual(['v-1']);
    expect(defaultBody.data.cost_price).toBeUndefined();
    expect(defaultBody.data.variants[0].cost_price).toBeUndefined();

    const fullRes = await app.request(
      'http://localhost/api/sales/products/p-1?includeOutOfStock=1',
      {},
      { DB: db }
    );
    const fullBody = await fullRes.json();
    expect(fullBody.data.variants.map((v) => ({ id: v.id, in_stock: v.in_stock }))).toEqual([
      { id: 'v-1', in_stock: true },
      { id: 'v-2', in_stock: false },
    ]);
  });

  it('supports stockState=all (omits hasStock) and stockState=out_of_stock with fallback SKU & singleVariant metadata', async () => {
    mocks.productSearch.mockResolvedValueOnce({
      items: [
        {
          id: 'p-oos',
          name: 'Obsidian Overcoat',
          brand: 'The Row',
          series: 'AW26',
          category: 'Outerwear',
          spu: 'SPU-OOS',
          images: JSON.stringify(['img-oos']),
        },
      ],
      total: 1,
      page: 1,
      limit: 12,
    });

    const db = createMockDb({
      variantSummaryRows: [
        {
          id: 'v-oos-1',
          product_id: 'p-oos',
          sku: 'SKU-OOS-L',
          options_values: JSON.stringify({ 'dim-color': '曜石黑', 'dim-size': 'L' }),
          available_quantity: 0,
        },
      ],
      dimensionRows: [{ id: 'dim-color', product_id: 'p-oos', name: '颜色' }],
    });

    const app = createProductsApp();
    const resAll = await app.request(
      'http://localhost/api/sales/products?stockState=all',
      {},
      { DB: db }
    );
    expect(resAll.status).toBe(200);
    expect(mocks.productSearch).toHaveBeenCalledWith(
      expect.not.objectContaining({ hasStock: expect.anything() }),
      { includeFilters: false }
    );
    const bodyAll = await resAll.json();
    expect(bodyAll.data[0]).toEqual(
      expect.objectContaining({
        id: 'p-oos',
        sku: 'SKU-OOS-L',
        availableQuantity: 0,
        variantCount: 1,
        inStockVariantCount: 0,
        singleVariant: expect.objectContaining({
          id: 'v-oos-1',
          sku: 'SKU-OOS-L',
          availableQuantity: 0,
        }),
      })
    );

    mocks.productSearch.mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 12 });
    const resOos = await app.request(
      'http://localhost/api/sales/products?stockState=out_of_stock',
      {},
      { DB: db }
    );
    expect(resOos.status).toBe(200);
    expect(mocks.productSearch).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'active', hasStock: 'out_of_stock' }),
      { includeFilters: false }
    );
  });

  it('excludes boutique VM non-sellable categories from sales filters/detail and emits hierarchical categoryGroups', async () => {
    mocks.productSearch.mockResolvedValueOnce({
      items: [],
      total: 2,
      page: 1,
      limit: 12,
      filters: {
        brands: ['ASTIER DE VILLATTE'],
        categories: ['平盘与甜品盘', '香氛蜡烛与补充装', '香水与香氛试用装', '本地开发演示商品'],
        series: ['Adélaïde'],
      },
    });

    const db = createMockDb();
    const app = createProductsApp();
    const res = await app.request(
      'http://localhost/api/sales/products?includeFilters=1',
      {},
      { DB: db }
    );
    expect(res.status).toBe(200);
    expect(mocks.productSearch).toHaveBeenCalledWith(
      expect.objectContaining({ excludeBoutiqueVm: true }),
      { includeFilters: true }
    );

    const body = await res.json();
    expect(body.filters.categories).toEqual(['平盘与甜品盘', '香氛蜡烛与补充装']);
    expect(body.filters.categoryGroups).toEqual([
      {
        id: 'cat_tableware',
        name: '餐瓷与餐桌器皿',
        sortOrder: 10,
        children: [{ id: 'cat_tw_flat_plates', name: '平盘与甜品盘', sortOrder: 110 }],
      },
      {
        id: 'cat_fragrance',
        name: '家居香氛与香器',
        sortOrder: 30,
        children: [{ id: 'cat_fr_candles', name: '香氛蜡烛与补充装', sortOrder: 310 }],
      },
    ]);

    // 专柜试用装详情页必须在销售端返回 404，严防猜 ID 下单非卖品
    mocks.productFindById.mockResolvedValueOnce({
      id: 'p-tester',
      name: '【试用装】雅致之水',
      category: '香水与香氛试用装',
      status: 'active',
    });
    const detailRes = await app.request('http://localhost/api/sales/products/p-tester', {}, { DB: db });
    expect(detailRes.status).toBe(404);
  });

  it('aggregates categoryGroups counts via SQL UNION + GROUP BY COUNT(DISTINCT product_id) without pulling raw rows (#42)', async () => {
    const { ProductRepository: RealProductRepository } = await vi.importActual(
      '../../../../../repositories/ProductRepository.js'
    );
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_id TEXT,
        sort_order INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        spu TEXT,
        product_code TEXT,
        slug TEXT,
        category TEXT,
        brand TEXT,
        series TEXT,
        description TEXT,
        images TEXT DEFAULT '[]',
        specifications TEXT DEFAULT '{}',
        options TEXT DEFAULT '[]',
        currency TEXT DEFAULT 'CNY',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE product_projection (
        product_id TEXT PRIMARY KEY,
        min_price REAL DEFAULT 0,
        min_cost_price REAL DEFAULT 0,
        total_stock INTEGER DEFAULT 0,
        total_available INTEGER DEFAULT 1,
        min_alert_threshold INTEGER DEFAULT 10,
        active_variant_count INTEGER DEFAULT 1
      );
      CREATE TABLE product_categories (
        product_id TEXT NOT NULL,
        category_id TEXT NOT NULL,
        PRIMARY KEY (product_id, category_id)
      );
      INSERT INTO categories VALUES ('cat_tableware', '餐瓷与餐桌器皿', NULL, 10, 1);
      INSERT INTO categories VALUES ('cat_tw_flat_plates', '平盘与甜品盘', 'cat_tableware', 110, 1);
      INSERT INTO categories VALUES ('cat_tw_platters', '托盘与大号服务盘', 'cat_tableware', 130, 1);
      INSERT INTO categories VALUES ('cat_homedecor', '花器与家居陈设', NULL, 20, 1);
      INSERT INTO categories VALUES ('cat_hd_kintsugi', '金缮艺术孤品', 'cat_homedecor', 250, 1);

      INSERT INTO products (id, name, category, created_at, updated_at) VALUES ('p1', '盘1', '平盘与甜品盘', 1, 1);
      INSERT INTO products (id, name, category, created_at, updated_at) VALUES ('p2', '金缮盘', '金缮艺术孤品', 1, 1);
      INSERT INTO product_projection (product_id, active_variant_count, total_available) VALUES ('p1', 1, 2), ('p2', 1, 1);
      -- p1 同时挂两个餐瓷子类（验证同大类去重 count=2 而非 3）；p2 主挂金缮，双挂平盘
      INSERT INTO product_categories VALUES ('p1', 'cat_tw_flat_plates'), ('p1', 'cat_tw_platters');
      INSERT INTO product_categories VALUES ('p2', 'cat_hd_kintsugi'), ('p2', 'cat_tw_flat_plates');
    `);

    const executedSqls = [];
    const realDb = {
      prepare(sql) {
        executedSqls.push(sql);
        const stmt = {
          params: [],
          bind(...params) {
            stmt.params = params;
            return stmt;
          },
          async all() {
            return { results: sqlite.prepare(sql).all(...stmt.params) };
          },
          async first() {
            return sqlite.prepare(sql).get(...stmt.params) || null;
          },
        };
        return stmt;
      },
    };

    const realRepo = new RealProductRepository(realDb);
    const { ProductRepository: MockedRepo } = await import('../../../../../repositories/ProductRepository.js');
    MockedRepo.mockImplementationOnce(() => realRepo);

    const app = createProductsApp();
    const res = await app.request(
      'http://localhost/api/sales/products?includeFilters=1',
      {},
      { DB: realDb }
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(executedSqls.some((s) => s.includes('COUNT(DISTINCT product_id)'))).toBe(true);
    expect(executedSqls.some((s) => s.includes('LIMIT 5000'))).toBe(false);
    expect(body.filters.categoryGroups).toEqual([
      {
        id: 'cat_tableware',
        name: '餐瓷与餐桌器皿',
        sortOrder: 10,
        count: 2,
        children: [
          { id: 'cat_tw_flat_plates', name: '平盘与甜品盘', sortOrder: 110, count: 2 },
          { id: 'cat_tw_platters', name: '托盘与大号服务盘', sortOrder: 130, count: 1 },
        ],
      },
      {
        id: 'cat_homedecor',
        name: '花器与家居陈设',
        sortOrder: 20,
        count: 1,
        children: [{ id: 'cat_hd_kintsugi', name: '金缮艺术孤品', sortOrder: 250, count: 1 }],
      },
    ]);
    sqlite.close();
  });

  it('supports facetsOnly=1 lightweight live preview without loading variant summaries and matches category keywords', async () => {
    const { matchSellableCategoryNamesByKeyword } = await import(
      '../../../../../../shared/utils/category-taxonomy.js'
    );
    expect(matchSellableCategoryNamesByKeyword('餐瓷')).toContain('深盘与汤盘');
    expect(matchSellableCategoryNamesByKeyword('汤盘')).toEqual(['深盘与汤盘']);
    expect(matchSellableCategoryNamesByKeyword('盘')).toEqual([]);

    mocks.productSearch.mockResolvedValueOnce({
      items: [{ id: 'p-ignored', name: 'Ignored' }],
      total: 18,
      page: 1,
      limit: 1,
      filters: {
        brands: ['ASTIER DE VILLATTE'],
        categories: ['深盘与汤盘'],
        series: ['JOHN DERIAN'],
      },
    });

    const db = createMockDb();
    const app = createProductsApp();
    const res = await app.request(
      'http://localhost/api/sales/products?facetsOnly=1&category=%E6%B7%B1%E7%9B%98%E4%B8%8E%E6%B1%A4%E7%9B%98&stockState=in_stock',
      {},
      { DB: db }
    );

    expect(res.status).toBe(200);
    expect(mocks.productSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 1,
        limit: 1,
        category: '深盘与汤盘',
        hasStock: 'in_stock',
      }),
      { includeFilters: true, skipItems: true }
    );
    const body = await res.json();
    expect(body.data).toEqual([]);
    expect(body.pagination.total).toBe(18);
    expect(body.filters.brands).toEqual(['ASTIER DE VILLATTE']);
    expect(body.filters.categoryGroups).toEqual([
      expect.objectContaining({
        id: 'cat_tableware',
        name: '餐瓷与餐桌器皿',
      }),
    ]);
  });
});
