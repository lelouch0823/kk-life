import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  productSearch: vi.fn(),
  productFindById: vi.fn(),
  productUpdateStatus: vi.fn(),
  variantFindByProductId: vi.fn(),
  dimensionListByProduct: vi.fn(),
  dimensionGetMap: vi.fn(),
  priceRuleFindByProductId: vi.fn(),
  refreshProductProjection: vi.fn(async () => undefined),
  publishProductCacheEvent: vi.fn(async () => undefined),
  scheduleAuditEvent: vi.fn(),
}));

vi.mock('../../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => next(),
}));

vi.mock('../../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../../../../../repositories/ProductRepository.js', () => ({
  ProductRepository: vi.fn(() => ({
    search: mocks.productSearch,
    findById: mocks.productFindById,
    updateStatus: mocks.productUpdateStatus,
  })),
}));

vi.mock('../../../../../../repositories/ProductVariantRepository.js', () => ({
  ProductVariantRepository: vi.fn(() => ({
    findByProductId: mocks.variantFindByProductId,
  })),
}));

vi.mock('../../../../../../repositories/ProductDimensionRepository.js', () => ({
  ProductDimensionRepository: vi.fn(() => ({
    listByProduct: mocks.dimensionListByProduct,
    getDimensionMap: mocks.dimensionGetMap,
  })),
}));

vi.mock('../../../../../../repositories/PriceRuleRepository.js', () => ({
  PriceRuleRepository: vi.fn(() => ({
    findByProductId: mocks.priceRuleFindByProductId,
  })),
}));

vi.mock('../../../../../../services/ProductProjectionRefreshService.js', () => ({
  ProductProjectionRefreshService: vi.fn(() => ({
    refreshByProductId: mocks.refreshProductProjection,
  })),
}));

vi.mock('../idempotency-helpers.js', async () => {
  const actual = await vi.importActual('../idempotency-helpers.js');
  return {
    ...actual,
    publishProductCacheEvent: mocks.publishProductCacheEvent,
  };
});

vi.mock('../../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

import productsIndexApp from '../index.js';
import productDetailApp from '../[id]/index.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/products/*', async (c, next) => {
    c.set('user', { id: 'admin-1', role: 'admin' });
    await next();
  });
  app.route('/api/manage/products', productsIndexApp);
  app.route('/api/manage/products', productDetailApp);
  return app;
}

describe('manage products list includeFilters & detail N+1 elimination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.productSearch.mockResolvedValue({
      items: [{ id: 'p-1', name: 'Tee', images: ['img-1'] }],
      total: 1,
      page: 1,
      limit: 20,
      filters: { brands: [], categories: [] },
    });
    mocks.productFindById.mockResolvedValue({
      id: 'p-1',
      name: 'Tee',
      status: 'active',
    });
    mocks.productUpdateStatus.mockResolvedValue({ success: true, changes: 1 });
    mocks.dimensionListByProduct.mockResolvedValue([]);
    mocks.dimensionGetMap.mockResolvedValue({});
    mocks.priceRuleFindByProductId.mockResolvedValue(new Map());
  });

  it('passes includeFilters as the second options argument to ProductRepository.search', async () => {
    const app = createApp();

    const resFalse = await app.request(
      'http://localhost/api/manage/products?includeFilters=false&brand=ACME&page=2&limit=10',
      { method: 'GET' },
      { DB: {} }
    );
    expect(resFalse.status).toBe(200);
    expect(mocks.productSearch).toHaveBeenNthCalledWith(
      1,
      expect.not.objectContaining({ includeFilters: expect.anything() }),
      { includeFilters: false }
    );

    const resDefault = await app.request(
      'http://localhost/api/manage/products',
      { method: 'GET' },
      { DB: {} }
    );
    expect(resDefault.status).toBe(200);
    expect(mocks.productSearch).toHaveBeenNthCalledWith(
      2,
      expect.not.objectContaining({ includeFilters: expect.anything() }),
      { includeFilters: true }
    );
  });

  it('batch-prefetches variant_images with <= 90 chunking instead of N+1 queries on GET /:id', async () => {
    const variants = Array.from({ length: 95 }, (_, index) => ({
      id: `var-${index + 1}`,
      product_id: 'p-1',
      sku: `SKU-${index + 1}`,
      image_id: null,
    }));
    mocks.variantFindByProductId.mockResolvedValue(variants);

    const variantImageBindLengths = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            if (sql.includes('FROM variant_images')) {
              variantImageBindLengths.push(params.length);
            }
            return stmt;
          }),
          all: vi.fn(async () => {
            if (sql.includes('FROM variant_images')) {
              return {
                results: stmt.params.includes('var-1')
                  ? [
                      {
                        id: 'vi-1',
                        variant_id: 'var-1',
                        image_id: 'img-primary-1',
                        is_primary: 1,
                        sort_order: 0,
                      },
                    ]
                  : stmt.params.includes('var-95')
                    ? [
                        {
                          id: 'vi-95',
                          variant_id: 'var-95',
                          image_id: 'img-95',
                          is_primary: 0,
                          sort_order: 0,
                        },
                      ]
                    : [],
              };
            }
            return { results: [] };
          }),
        };
        return stmt;
      }),
    };

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/products/p-1',
      { method: 'GET' },
      { DB: db }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.variants).toHaveLength(95);
    expect(body.data.variants[0].primaryImage).toBe('img-primary-1');
    expect(body.data.variants[0].images).toHaveLength(1);
    expect(body.data.variants[94].primaryImage).toBe('img-95');
    // 95 个变体仅需 2 次分块查询 (90 + 5)，消除 95 次 N+1 查询
    expect(variantImageBindLengths).toEqual([90, 5]);
  });

  it('handles PATCH /:id/status cleanly even when executionCtx is absent', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/products/p-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'archived' }),
      },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    expect(mocks.refreshProductProjection).toHaveBeenCalledWith('p-1', null, { strict: true });
  });
});
