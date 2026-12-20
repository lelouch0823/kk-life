import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  findAllForSalesperson: vi.fn(),
  findByIdForSalesperson: vi.fn(),
  findSubspacesForSalesperson: vi.fn(),
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => await next(),
}));

vi.mock('../../../../../repositories/SpaceRepository.js', () => ({
  SpaceRepository: vi.fn(() => ({
    findAllForSalesperson: mocks.findAllForSalesperson,
    findByIdForSalesperson: mocks.findByIdForSalesperson,
    findSubspacesForSalesperson: mocks.findSubspacesForSalesperson,
  })),
}));

import spacesApp from '../spaces.js';

const createApp = () => {
  const app = new Hono();
  app.use('/api/sales/:token/spaces/*', async (c, next) => {
    c.set('salesperson', { id: 'sp-1', name: 'Alice' });
    await next();
  });
  app.route('/api/sales/:token/spaces', spacesApp);
  return app;
};

describe('sales spaces routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findAllForSalesperson.mockResolvedValue([]);
    mocks.findSubspacesForSalesperson.mockResolvedValue([]);
  });

  it('returns visible subspaces for collection space detail', async () => {
    mocks.findByIdForSalesperson.mockResolvedValue({
      id: 'space-parent-1',
      name: '合集空间',
      template: 'collection',
      template_data: '{}',
      files: [],
    });
    mocks.findSubspacesForSalesperson.mockResolvedValue([
      {
        id: 'sub-1',
        name: '子空间 1',
        template: 'gallery',
        share_token: 'sub-share-1',
        file_count: 3,
        cover_storage_key: 'covers/sub-1.jpg',
      },
    ]);

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/token-1/spaces/space-parent-1',
      {},
      {
        DB: {},
      }
    );

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          id: 'space-parent-1',
          subspaces: [
            expect.objectContaining({
              id: 'sub-1',
              name: '子空间 1',
            }),
          ],
        }),
      })
    );
  });

  it('excludes child spaces from the sales spaces top-level list', async () => {
    mocks.findAllForSalesperson.mockResolvedValue([
      {
        id: 'space-parent-1',
        name: '顶级空间',
        parent_id: null,
        template: 'gallery',
        template_data: '{}',
      },
      {
        id: 'space-child-1',
        name: '子空间',
        parent_id: 'space-parent-1',
        template: 'gallery',
        template_data: '{}',
      },
    ]);

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/token-1/spaces',
      {},
      {
        DB: {},
      }
    );

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload).toEqual(
      expect.objectContaining({
        success: true,
        data: [
          expect.objectContaining({
            id: 'space-parent-1',
            name: '顶级空间',
          }),
        ],
      })
    );
  });

  it('excludes expired spaces from the sales spaces top-level list', async () => {
    mocks.findAllForSalesperson.mockResolvedValue([
      {
        id: 'space-active-1',
        name: '有效空间',
        parent_id: null,
        template: 'gallery',
        template_data: '{}',
        expires_at: null,
      },
      {
        id: 'space-expired-1',
        name: '过期空间',
        parent_id: null,
        template: 'gallery',
        template_data: '{}',
        expires_at: Date.now() - 1000,
      },
    ]);

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/token-1/spaces',
      {},
      {
        DB: {},
      }
    );

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.data).toEqual([
      expect.objectContaining({
        id: 'space-active-1',
        name: '有效空间',
      }),
    ]);
  });

  it('returns 404 when salesperson requests an expired space detail', async () => {
    mocks.findByIdForSalesperson.mockResolvedValue({
      id: 'space-expired-1',
      name: '过期空间',
      template: 'collection',
      template_data: '{}',
      files: [],
      expires_at: Date.now() - 1000,
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/token-1/spaces/space-expired-1',
      {},
      {
        DB: {},
      }
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(
      expect.objectContaining({
        success: false,
      })
    );
  });

  it('excludes expired subspaces from sales collection detail', async () => {
    mocks.findByIdForSalesperson.mockResolvedValue({
      id: 'space-parent-1',
      name: '合集空间',
      template: 'collection',
      template_data: '{}',
      files: [],
      expires_at: null,
    });
    mocks.findSubspacesForSalesperson.mockResolvedValue([
      {
        id: 'sub-active-1',
        name: '有效子空间',
        template: 'gallery',
        share_token: 'sub-share-1',
        file_count: 3,
        cover_storage_key: 'covers/sub-1.jpg',
        expires_at: null,
      },
      {
        id: 'sub-expired-1',
        name: '过期子空间',
        template: 'gallery',
        share_token: 'sub-share-expired',
        file_count: 1,
        cover_storage_key: 'covers/sub-expired.jpg',
        expires_at: Date.now() - 1000,
      },
    ]);

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/token-1/spaces/space-parent-1',
      {},
      {
        DB: {},
      }
    );

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.data.subspaces).toEqual([
      expect.objectContaining({
        id: 'sub-active-1',
        name: '有效子空间',
      }),
    ]);
  });

  it('never leaks space password hashes in sales list, detail, or subspaces responses', async () => {
    mocks.findAllForSalesperson.mockResolvedValue([
      {
        id: 'space-secret-1',
        name: '加密空间',
        parent_id: null,
        password: 'pbkdf2$sha256$100000$salt$hash',
        template: 'gallery',
        template_data: '{}',
      },
    ]);
    mocks.findByIdForSalesperson.mockResolvedValue({
      id: 'space-secret-1',
      name: '加密空间',
      password: 'pbkdf2$sha256$100000$salt$hash',
      template: 'collection',
      template_data: '{}',
      files: [],
    });
    mocks.findSubspacesForSalesperson.mockResolvedValue([
      {
        id: 'sub-secret-1',
        name: '加密子空间',
        password: 'pbkdf2$sha256$100000$salt$hash',
        template: 'gallery',
        template_data: '{}',
      },
    ]);

    const app = createApp();
    const listRes = await app.request('http://localhost/api/sales/token-1/spaces', {}, { DB: {} });
    const listBody = await listRes.json();
    expect(listBody.data[0]).not.toHaveProperty('password');
    expect(listBody.data[0].hasPassword).toBe(true);

    const detailRes = await app.request(
      'http://localhost/api/sales/token-1/spaces/space-secret-1',
      {},
      { DB: {} }
    );
    const detailBody = await detailRes.json();
    expect(detailBody.data).not.toHaveProperty('password');
    expect(detailBody.data.hasPassword).toBe(true);
    expect(detailBody.data.subspaces[0]).not.toHaveProperty('password');
    expect(detailBody.data.subspaces[0].hasPassword).toBe(true);
  });

  it('masks archived variant/product prices and strips internal cost/supplier keys from template_data', async () => {
    mocks.findByIdForSalesperson.mockResolvedValue({
      id: 'space-archived-pv',
      name: '归档规格空间',
      template: 'product',
      product_id: 'prod-1',
      variant_id: 'var-archived',
      p_bound_id: 'prod-1',
      p_status: 'active',
      p_price: 1200,
      pv_bound_id: 'var-archived',
      pv_status: 'archived',
      pv_price: 299, // 已归档规格清仓底价严禁暴露
      template_data: JSON.stringify({
        brand: 'Astier',
        cost_price: 180,
        purchasePrice: 175,
        supplier_name: '机密供应商',
        secret: 'internal-secret',
      }),
      files: [],
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/token-1/spaces/space-archived-pv',
      {},
      { DB: {} }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.p_price).toBe(1200);
    expect(body.data.pv_price).toBeNull();
    const tpl = JSON.parse(body.data.template_data);
    expect(tpl.brand).toBe('Astier');
    expect(tpl).not.toHaveProperty('cost_price');
    expect(tpl).not.toHaveProperty('purchasePrice');
    expect(tpl).not.toHaveProperty('supplier_name');
    expect(tpl).not.toHaveProperty('secret');
  });
});
