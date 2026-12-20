import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import searchApp from '../search.js';

function createSearchDbStub() {
  const executedSql = [];
  const db = {
    prepare(sql) {
      executedSql.push(sql);
      const stmt = {
        bind() {
          return stmt;
        },
        async first() {
          // 跳过 FTS 虚表探测，走确定性 LIKE 查询路径便于校验表访问与门店过滤
          return null;
        },
        async all() {
          if (sql.includes('FROM files')) {
            return { results: [{ id: 'f-1', name: '报价单.pdf', result_type: 'file' }] };
          }
          if (sql.includes('FROM products')) {
            return { results: [{ id: 'p-1', name: '迷宫汤盘', spu: 'ADV-01', result_type: 'product' }] };
          }
          if (sql.includes('FROM orders')) {
            return { results: [{ id: 'o-1', order_no: 'SO-2026-001', result_type: 'order' }] };
          }
          if (sql.includes('FROM customers')) {
            return { results: [{ id: 'c-1', name: '王女士', phone: '13800001111', result_type: 'customer' }] };
          }
          return { results: [] };
        },
      };
      return stmt;
    },
  };
  return { db, executedSql };
}

function mountSearchWithUser(user) {
  const app = new Hono();
  if (user) {
    app.use('/api/manage/*', async (c, next) => {
      c.set('user', user);
      await next();
    });
  }
  app.route('/api/manage/search', searchApp);
  return app;
}

describe('GET /api/manage/search permission alignment (products:read / orders:read / orders:manage)', () => {
  it('allows viewer (products:read) to search scope=products and prunes orders/customers on scope=all', async () => {
    const { db, executedSql } = createSearchDbStub();
    const app = mountSearchWithUser({ id: 'u-viewer', type: 'user', role: 'viewer', permissions: [] });

    const prodRes = await app.request(
      'http://localhost/api/manage/search?q=盘&scope=products',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(prodRes.status).toBe(200);
    const prodBody = await prodRes.json();
    expect(prodBody.data.map((row) => row.result_type)).toEqual(['product']);

    // viewer 无 orders:read / orders:manage
    const ordRes = await app.request(
      'http://localhost/api/manage/search?q=SO&scope=orders',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(ordRes.status).toBe(403);

    executedSql.length = 0;
    const allRes = await app.request(
      'http://localhost/api/manage/search?q=盘&scope=all',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(allRes.status).toBe(200);
    const allBody = await allRes.json();
    expect(allBody.data.map((row) => row.result_type).sort()).toEqual(['file', 'product']);
    expect(executedSql.some((s) => s.includes('FROM orders'))).toBe(false);
    expect(executedSql.some((s) => s.includes('FROM customers'))).toBe(false);
  });

  it('allows orders:read-only user on scope=orders without exposing customer PII (requires orders:manage)', async () => {
    const { db, executedSql } = createSearchDbStub();
    const app = mountSearchWithUser({
      id: 'u-buyer-read',
      type: 'user',
      role: 'buyer',
      permissions: ['orders:read'],
    });

    const ordRes = await app.request(
      'http://localhost/api/manage/search?q=SO&scope=orders',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(ordRes.status).toBe(200);
    const ordBody = await ordRes.json();
    expect(ordBody.data.map((row) => row.result_type)).toEqual(['order']);

    const custRes = await app.request(
      'http://localhost/api/manage/search?q=王&scope=customers',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(custRes.status).toBe(403);

    executedSql.length = 0;
    const allRes = await app.request(
      'http://localhost/api/manage/search?q=SO&scope=all',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(allRes.status).toBe(200);
    const allBody = await allRes.json();
    expect(allBody.data.map((row) => row.result_type)).toContain('order');
    expect(allBody.data.map((row) => row.result_type)).not.toContain('customer');
    expect(executedSql.some((s) => s.includes('FROM customers'))).toBe(false);
  });

  it('enforces store scoping for store_manager on scope=orders and denies auditor on scope=all', async () => {
    const { db, executedSql } = createSearchDbStub();
    const smApp = mountSearchWithUser({
      id: 'u-sm',
      type: 'user',
      role: 'store_manager',
      assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store-hz' }],
      permissions: [],
    });

    const smOrdersRes = await smApp.request(
      'http://localhost/api/manage/search?q=SO&scope=orders',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(smOrdersRes.status).toBe(200);
    expect(executedSql.some((s) => s.includes('o.store_id IN'))).toBe(true);

    const auditorApp = mountSearchWithUser({
      id: 'u-auditor',
      type: 'user',
      role: 'auditor',
      permissions: [],
    });
    const auditorRes = await auditorApp.request(
      'http://localhost/api/manage/search?q=SO&scope=all',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(auditorRes.status).toBe(403);
  });
});
