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
});
