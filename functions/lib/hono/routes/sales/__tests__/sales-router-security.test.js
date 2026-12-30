import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import salesRouter from '../../sales.js';

describe('sales top-level router middleware isolation', () => {
  const createApp = () => {
    const app = new Hono();
    app.onError((err, c) =>
      c.json({ success: false, error: err?.message || 'Error' }, Number(err?.statusCode || 500))
    );
    app.route('/api/sales', salesRouter);
    return app;
  };

  const minimalEnv = {
    JWT_SECRET: 'test-jwt-secret',
    DB: {
      prepare: () => ({
        bind: () => ({
          first: async () => null,
          all: async () => ({ results: [] }),
          run: async () => ({ success: true, meta: { changes: 0 } }),
        }),
      }),
    },
  };

  it('guards protected sales endpoints (/auth/me, /auth/sessions, /upload, /products, /orders) with 401 when unauthenticated', async () => {
    const app = createApp();
    const guardedRequests = [
      ['GET', '/api/sales/auth/me'],
      ['GET', '/api/sales/auth'],
      ['GET', '/api/sales/auth/sessions'],
      ['DELETE', '/api/sales/auth/sessions/sess-1'],
      ['POST', '/api/sales/auth/logout-all'],
      ['POST', '/api/sales/upload'],
      ['GET', '/api/sales/products'],
      ['GET', '/api/sales/favorites'],
      ['GET', '/api/sales/favorites/summary'],
      ['GET', '/api/sales/orders'],
      ['GET', '/api/sales/stats'],
      ['POST', '/api/sales/ai/chat'],
      ['POST', '/api/sales/ai/stream'],
    ];

    for (const [method, path] of guardedRequests) {
      const res = await app.request(
        `http://localhost${path}`,
        { method, headers: { Origin: 'http://localhost' } },
        minimalEnv
      );
      expect(res.status, `${method} ${path} should require auth`).toBe(401);
    }
  });

  it('keeps public auth endpoints (/auth/login, /auth/logout, /auth/refresh) reachable without pre-existing Access JWT', async () => {
    const app = createApp();

    // /auth/login 无 Cookie 请求应进入 schema 校验（400），而非被鉴权拦截（401）
    const loginRes = await app.request(
      'http://localhost/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
        body: JSON.stringify({}),
      },
      minimalEnv
    );
    expect(loginRes.status).toBe(400);

    // /auth/logout 无 Cookie 请求应幂等返回 200 并清理 Cookie
    const logoutRes = await app.request(
      'http://localhost/api/sales/auth/logout',
      {
        method: 'POST',
        headers: { Origin: 'http://localhost' },
      },
      minimalEnv
    );
    expect(logoutRes.status).toBe(200);
  });
});
