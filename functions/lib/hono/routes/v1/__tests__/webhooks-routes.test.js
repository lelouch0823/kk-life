import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../../test/helpers/real-sqlite-d1.js';

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

/**
 * v1 webhooks 路由现在是 manage/webhooks 的薄代理。
 * 这些测试验证 re-export 正确工作且 GET /api/v1/webhooks/logs 不被 /:id 遮蔽（OUT-01）。
 */
describe('v1 webhooks routes (thin re-export & /logs reachability)', () => {
  it('v1/webhooks re-exports from manage/webhooks', async () => {
    const v1Module = await import('../webhooks.js');
    const manageModule = await import('../../manage/webhooks.js');

    expect(v1Module.default).toBe(manageModule.default);
    expect(v1Module.auditRouteDeclarations).toBe(manageModule.auditRouteDeclarations);
  });

  it('serves GET /api/v1/webhooks/logs with HTTP 200 on real SQLite (not shadowed by /:id)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const v1Module = await import('../webhooks.js');
      const app = new Hono();
      app.route('/api/v1/webhooks', v1Module.default);

      const res = await app.request(
        'http://localhost/api/v1/webhooks/logs?limit=10',
        { method: 'GET' },
        { DB: db },
        { waitUntil: vi.fn() }
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json).toEqual(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            items: [],
            total: 0,
            limit: 10,
            offset: 0,
          }),
        })
      );
    } finally {
      db.close();
    }
  });
});
