import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  listForAdmin: vi.fn(),
}));

vi.mock('../../../../../repositories/OrderRepository.js', () => ({
  OrderRepository: vi.fn(() => ({
    listForAdmin: mocks.listForAdmin,
  })),
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => await next(),
}));

import ordersRoutes from '../orders/index.js';

const createDb = () => ({
  prepare: vi.fn(() => ({
    all: vi.fn(async () => ({ results: [] })),
  })),
});

const createApp = (user) => {
  const app = new Hono();
  app.use('/api/manage/orders/*', async (c, next) => {
    c.set('user', user);
    await next();
  });
  app.route('/api/manage/orders', ordersRoutes);
  return app;
};

describe('manage order route authz gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listForAdmin.mockResolvedValue({
      items: [],
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 0,
    });
  });

  it('denies viewer and buyer without custom orders:read on GET /api/manage/orders', async () => {
    for (const user of [
      { id: 'u-viewer', type: 'user', role: 'viewer', permissions: [] },
      { id: 'u-buyer', type: 'user', role: 'buyer', permissions: [] },
    ]) {
      const app = createApp(user);
      const res = await app.request(
        'http://localhost/api/manage/orders',
        { method: 'GET' },
        { DB: createDb() },
        { waitUntil: vi.fn() }
      );
      expect(res.status).toBe(403);
    }
  });

  it('allows buyer+orders:read and viewer+orders:read on GET /api/manage/orders but blocks export and write', async () => {
    const viewerPlusApp = createApp({
      id: 'u-viewer-plus',
      type: 'user',
      role: 'viewer',
      permissions: ['orders:read'],
    });
    const buyerPlusApp = createApp({
      id: 'u-buyer-plus',
      type: 'user',
      role: 'buyer',
      permissions: ['orders:read'],
    });

    for (const app of [viewerPlusApp, buyerPlusApp]) {
      const listRes = await app.request(
        'http://localhost/api/manage/orders',
        { method: 'GET' },
        { DB: createDb() },
        { waitUntil: vi.fn() }
      );
      expect(listRes.status).toBe(200);

      const exportRes = await app.request(
        'http://localhost/api/manage/orders/export',
        { method: 'GET' },
        { DB: createDb() },
        { waitUntil: vi.fn() }
      );
      expect(exportRes.status).toBe(403);

      const writeRes = await app.request(
        'http://localhost/api/manage/orders',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        { DB: createDb() },
        { waitUntil: vi.fn() }
      );
      expect(writeRes.status).toBe(403);
    }
  });

  it('allows manager on GET /api/manage/orders', async () => {
    const app = createApp({ id: 'u-manager', type: 'user', role: 'manager', permissions: [] });

    const res = await app.request(
      'http://localhost/api/manage/orders',
      { method: 'GET' },
      { DB: createDb() },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
  });
});
