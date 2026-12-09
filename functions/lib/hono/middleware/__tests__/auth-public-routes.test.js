import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  recordAuditEvent: vi.fn(async () => {}),
}));

vi.mock('../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../_shared/audit-helpers.js');
  return {
    ...actual,
    recordAuditEvent: mocks.recordAuditEvent,
  };
});

import { authMiddleware } from '../auth.js';
import { generateJWT, MSG } from '../../../../_shared/utils.js';

function createApp() {
  const app = new Hono();
  app.use('/api/v1/*', authMiddleware);
  app.use('/api/manage/*', authMiddleware);
  app.use('/api/sales/*', authMiddleware);

  app.get('/api/v1/auth/check', (c) => c.json({ success: true, route: 'check' }));
  app.get('/api/v1/auth/checkpoint', (c) => c.json({ success: true, route: 'checkpoint' }));
  app.get('/api/v1/health/info', (c) => c.json({ success: true, route: 'health-info' }));
  app.get('/api/v1/healthcheck', (c) => c.json({ success: true, route: 'healthcheck' }));
  app.get('/api/v1/audit-logs/export', (c) => c.json({ success: true, route: 'audit-export' }));
  app.get('/api/manage/oauth/userinfo', (c) => c.json({ success: true, route: 'oauth-userinfo' }));
  app.get('/api/sales/:token/orders', (c) =>
    c.json({ success: true, route: 'sales-orders', user: c.get('user') })
  );
  app.post('/api/manage/erp-sync/connections/:id/webhook', (c) =>
    c.json({ success: true, route: 'erp-webhook', id: c.req.param('id') })
  );
  app.post('/api/manage/erp-sync/connections/:id/webhook/extra', (c) =>
    c.json({ success: true, route: 'erp-webhook-extra' })
  );

  return app;
}

describe('authMiddleware public route boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows exact public auth check endpoint', async () => {
    const app = createApp();
    const res = await app.request('http://localhost/api/v1/auth/check');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expect.objectContaining({ success: true, route: 'check' }));
  });

  it('does not allow auth/check prefix collision endpoint', async () => {
    const app = createApp();
    const res = await app.request('http://localhost/api/v1/auth/checkpoint');

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(
      expect.objectContaining({ success: false, error: MSG.AUTH.REQUIRED })
    );
  });

  it('allows health sub-route by explicit boundary', async () => {
    const app = createApp();
    const res = await app.request('http://localhost/api/v1/health/info');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      expect.objectContaining({ success: true, route: 'health-info' })
    );
  });

  it('does not allow health prefix collision endpoint', async () => {
    const app = createApp();
    const res = await app.request('http://localhost/api/v1/healthcheck');

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(
      expect.objectContaining({ success: false, error: MSG.AUTH.REQUIRED })
    );
  });

  it('records unauthorized audit event for export GET without credentials', async () => {
    const app = createApp();
    const res = await app.request('http://localhost/api/v1/audit-logs/export', {}, { DB: {} });

    expect(res.status).toBe(401);
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        result: 'denied',
        action: 'audit-logs.get.unauthorized',
      })
    );
  });

  it('allows ERP webhook callback without admin credentials', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/erp-sync/connections/conn-1/webhook',
      { method: 'POST' }
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      expect.objectContaining({ success: true, route: 'erp-webhook', id: 'conn-1' })
    );
  });

  it('does not allow ERP webhook path prefix collisions', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/erp-sync/connections/conn-1/webhook/extra',
      { method: 'POST' }
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(
      expect.objectContaining({ success: false, error: MSG.AUTH.REQUIRED })
    );
  });

  it('bypasses JWT interception for /api/manage/oauth/userinfo so opaque OAuth tokens reach route handler', async () => {
    const app = createApp();
    const res = await app.request('http://localhost/api/manage/oauth/userinfo', {
      headers: { Authorization: 'Bearer oat_opaque_access_token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, route: 'oauth-userinfo' });
  });

  it('accepts sales_token HttpOnly cookie on /api/sales/* routes and rejects admin tokens there', async () => {
    const env = { JWT_SECRET: 'test-sales-cookie-secret' };
    const salesJwt = await generateJWT({ id: 'sp-1', name: 'Alice', type: 'salesperson' }, env, 300);
    const adminJwt = await generateJWT({ id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' }, env, 300);
    const app = createApp();

    const salesRes = await app.request(
      'http://localhost/api/sales/token-abc/orders',
      { headers: { Cookie: `sales_token=${salesJwt}` } },
      env
    );
    expect(salesRes.status).toBe(200);
    expect(await salesRes.json()).toEqual(
      expect.objectContaining({
        success: true,
        user: expect.objectContaining({ id: 'sp-1', type: 'salesperson' }),
      })
    );

    const adminOnSalesRes = await app.request(
      'http://localhost/api/sales/token-abc/orders',
      { headers: { Authorization: `Bearer ${adminJwt}` } },
      env
    );
    expect(adminOnSalesRes.status).toBe(403);
  });
});
