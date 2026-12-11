import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  authenticateSalesperson: vi.fn(),
}));

vi.mock('../../../../api/utils/salesperson-auth.js', () => ({
  authenticateSalesperson: mocks.authenticateSalesperson,
}));

import { salesAuthMiddleware, salesOriginGuardMiddleware } from '../sales-auth.js';
import { MSG } from '../../../../_shared/utils.js';

const createApp = () => {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, scope: 'downstream', error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/sales/*', salesOriginGuardMiddleware, salesAuthMiddleware);
  app.get('/api/sales/ping', (c) => {
    const salesperson = c.get('salesperson');
    return c.json({
      success: true,
      salespersonId: salesperson?.id || null,
      sessionId: salesperson?.sessionId || null,
    });
  });
  app.post('/api/sales/mutate', (c) => {
    const salesperson = c.get('salesperson');
    return c.json({ success: true, salespersonId: salesperson?.id || null });
  });
  app.get('/api/sales/crash', () => {
    throw new Error('downstream boom');
  });
  return app;
};

describe('salesAuthMiddleware & salesOriginGuardMiddleware', () => {
  let errorSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.authenticateSalesperson.mockResolvedValue({
      id: 'sp-1',
      name: 'Alice',
      sessionId: 'sess-1',
      is_active: 1,
    });
  });

  afterEach(() => {
    errorSpy?.mockRestore();
  });

  it('accepts valid cookie JWT on tokenless sales routes', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {
        headers: { Cookie: 'sales_token=jwt-cookie' },
      },
      { DB: { prepare: vi.fn() } }
    );

    expect(res.status).toBe(200);
    expect(mocks.authenticateSalesperson).toHaveBeenCalledWith(
      expect.any(Request),
      expect.any(Object)
    );
    expect(await res.json()).toEqual(
      expect.objectContaining({ success: true, salespersonId: 'sp-1', sessionId: 'sess-1' })
    );
  });

  it('accepts valid bearer JWT on tokenless sales routes', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {
        headers: { Authorization: 'Bearer jwt-bearer' },
      },
      { DB: { prepare: vi.fn() } }
    );

    expect(res.status).toBe(200);
    expect(mocks.authenticateSalesperson).toHaveBeenCalledWith(
      expect.any(Request),
      expect.any(Object)
    );
  });

  it('rejects disabled salesperson with 403', async () => {
    mocks.authenticateSalesperson.mockRejectedValue(new Error(MSG.SALESPERSON.DISABLED));

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {},
      { DB: { prepare: vi.fn() } }
    );
    const payload = await res.json();

    expect(res.status).toBe(403);
    expect(payload).toEqual(
      expect.objectContaining({ success: false, error: MSG.SALESPERSON.DISABLED })
    );
  });

  it('rejects missing salesperson account with 401', async () => {
    mocks.authenticateSalesperson.mockRejectedValue(new Error(MSG.SALESPERSON.NOT_FOUND));

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {},
      { DB: { prepare: vi.fn() } }
    );
    const payload = await res.json();

    expect(res.status).toBe(401);
    expect(payload).toEqual(
      expect.objectContaining({ success: false, error: MSG.SALESPERSON.NOT_FOUND })
    );
  });

  it('blocks cross-site cookie mutations via salesOriginGuardMiddleware', async () => {
    const app = createApp();
    const crossSiteRes = await app.request(
      'http://localhost/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://evil.example',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(crossSiteRes.status).toBe(403);

    const foreignOriginRes = await app.request(
      'http://localhost/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'https://evil.example',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(foreignOriginRes.status).toBe(403);

    const sameOriginRes = await app.request(
      'http://localhost/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://localhost',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(sameOriginRes.status).toBe(200);

    // 本地 Vite dev proxy（localhost:3000 -> 127.0.0.1:8080）非生产回环配对放行
    const localProxyRes = await app.request(
      'http://127.0.0.1:8080/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://localhost:3000',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(localProxyRes.status).toBe(200);

    // 显式 development 环境下，局域网设备经 Vite 代理（192.168.x.x:3000 -> 127.0.0.1:8080）放行
    const lanDevProxyRes = await app.request(
      'http://127.0.0.1:8080/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://192.168.50.201:3000',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() }, ENVIRONMENT: 'development' }
    );
    expect(lanDevProxyRes.status).toBe(200);

    // 非 development 环境（含 preview / 未设置 / production）下局域网异源一律 403
    const previewLanRes = await app.request(
      'http://127.0.0.1:8080/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://192.168.50.201:3000',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() }, ENVIRONMENT: 'preview' }
    );
    expect(previewLanRes.status).toBe(403);

    // development 环境下外部非局域网域名依然 403
    const devExternalOriginRes = await app.request(
      'http://127.0.0.1:8080/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'https://evil.example',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() }, ENVIRONMENT: 'development' }
    );
    expect(devExternalOriginRes.status).toBe(403);

    // 生产环境下即便是回环 origin 访问不同域名/或生产标志开启也一律拦截
    const prodCrossRes = await app.request(
      'https://app.kk-life.example/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://localhost:3000',
        },
      },
      { DB: { prepare: vi.fn() }, ENVIRONMENT: 'production' }
    );
    expect(prodCrossRes.status).toBe(403);
  });

  it('does not swallow downstream route errors after auth passes', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/crash',
      {},
      { DB: { prepare: vi.fn() } }
    );
    const payload = await res.json();

    expect(res.status).toBe(500);
    expect(payload).toEqual(
      expect.objectContaining({
        success: false,
        scope: 'downstream',
        error: 'downstream boom',
      })
    );
  });

  it('returns generic 500 for unexpected auth errors without leaking internals', async () => {
    mocks.authenticateSalesperson.mockRejectedValue(
      new Error('DB_CONN_TIMEOUT: secret-internal-detail')
    );

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {},
      { DB: { prepare: vi.fn() } }
    );
    const payload = await res.json();

    expect(res.status).toBe(500);
    expect(payload).toEqual(
      expect.objectContaining({ success: false, error: MSG.COMMON.OP_FAILED })
    );
    expect(payload.error).not.toContain('secret-internal-detail');
  });
});
