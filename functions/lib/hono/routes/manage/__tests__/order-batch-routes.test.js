import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  invalidateCache: vi.fn(async () => {}),
  getSalespersonAccessTokens: vi.fn(async () => []),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
}));

vi.mock('../../../middleware/cache.js', () => ({
  invalidateCache: mocks.invalidateCache,
}));

vi.mock('../../../_shared/route-helpers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getSalespersonAccessTokens: mocks.getSalespersonAccessTokens,
  };
});

vi.mock('../../_shared/cache-urls.js', () => ({
  getOrderAndSalespersonCacheUrls: vi.fn(() => ['http://localhost/api/manage/orders']),
  getOrderNotificationCacheUrls: vi.fn(() => ['http://localhost/api/manage/notifications']),
}));

vi.mock('../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import createAppRoutes from '../orders/create.js';

const createApp = (
  user = { id: 'u-1', name: 'Admin', type: 'admin', permissions: ['admin:full'] }
) => {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/orders/*', async (c, next) => {
    c.set('user', user);
    await next();
  });
  app.route('/api/manage/orders', createAppRoutes);
  return app;
};

function createBatchDb({ existingOrders = [], orderLines = [], onBatch = null } = {}) {
  const executedBatches = [];
  return {
    executedBatches,
    prepare: vi.fn((sql) => {
      const statement = {
        sql,
        params: [],
        bind: vi.fn((...params) => {
          statement.params = params;
          return statement;
        }),
        all: vi.fn(async () => {
          if (sql.includes('FROM order_lines')) {
            return { results: orderLines };
          }
          if (sql.includes('FROM orders')) {
            return { results: existingOrders };
          }
          return { results: [] };
        }),
        first: vi.fn(async () => null),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return statement;
    }),
    batch: vi.fn(async (statements = []) => {
      if (typeof onBatch === 'function') {
        const res = await onBatch(statements);
        if (res !== undefined) return res;
      }
      executedBatches.push(statements);
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    }),
  };
}

describe('manage order batch route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runOutboxPoller.mockResolvedValue({ claimed: 0, published: 0, failed: 0 });
  });

  it('maps frontend confirm action to status=confirmed and commits atomically', async () => {
    const db = createBatchDb({
      existingOrders: [
        { id: 'o-1', order_no: 'SO-1', salesperson_id: 'sp-1', status: 'pending', archived_at: null },
        { id: 'o-2', order_no: 'SO-2', salesperson_id: 'sp-2', status: 'pending', archived_at: null },
      ],
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-1', 'o-2'],
          action: 'confirm',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(1);
    const updateStmts = db.executedBatches[0].filter((s) =>
      String(s?.sql || '').includes('UPDATE orders')
    );
    expect(updateStmts).toHaveLength(2);
    expect(updateStmts[0].params[0]).toBe('confirmed');
  });

  it('returns 400 when batch transition is out-of-flow and no force flag is provided', async () => {
    const db = createBatchDb({
      existingOrders: [
        { id: 'o-1', order_no: 'SO-1', salesperson_id: 'sp-1', status: 'pending', archived_at: null },
      ],
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-1'],
          action: 'status',
          value: 'delivered',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('returns 400 when batch status update includes an archived order', async () => {
    const db = createBatchDb({
      existingOrders: [
        {
          id: 'o-archived',
          order_no: 'SO-ARCH',
          salesperson_id: 'sp-1',
          status: 'pending',
          archived_at: 1710000000000,
        },
      ],
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-archived'],
          action: 'status',
          value: 'confirmed',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('returns 400 when batch request has no valid ids', async () => {
    const db = createBatchDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [],
          action: 'status',
          value: 'confirmed',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('returns 400 when force batch transition has no reason', async () => {
    const db = createBatchDb({
      existingOrders: [
        { id: 'o-1', order_no: 'SO-1', salesperson_id: 'sp-1', status: 'pending', archived_at: null },
      ],
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-1'],
          action: 'status',
          value: 'delivered',
          force: true,
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('allows force batch transition with reason and maps legacy delivered to fulfilled', async () => {
    const db = createBatchDb({
      existingOrders: [
        { id: 'o-1', order_no: 'SO-1', salesperson_id: 'sp-1', status: 'pending', archived_at: null },
      ],
      orderLines: [
        { id: 'l-1', order_id: 'o-1', ordered_qty: 2, shipped_qty: 2, cancelled_qty: 0, line_count: 1 },
      ],
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-1'],
          action: 'status',
          value: 'delivered',
          force: true,
          reason: 'manual override for legacy sync',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(1);
    const updateStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('UPDATE orders')
    );
    expect(updateStmt.params[0]).toBe('fulfilled');
  });

  it('allows role=admin user to force batch transition through OPA decision', async () => {
    const db = createBatchDb({
      existingOrders: [
        { id: 'o-1', order_no: 'SO-1', salesperson_id: 'sp-1', status: 'pending', archived_at: null },
      ],
      orderLines: [
        { id: 'l-1', order_id: 'o-1', ordered_qty: 1, shipped_qty: 1, cancelled_qty: 0, line_count: 1 },
      ],
    });
    const app = createApp({
      id: 'u-opa',
      name: 'DB Admin',
      type: 'user',
      role: 'admin',
      permissions: [],
    });
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-1'],
          action: 'status',
          value: 'delivered',
          force: true,
          reason: 'opa allows admin role',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(1);
  });

  it('rejects unsupported batch action', async () => {
    const db = createBatchDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-1'],
          action: 'invalid-action',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('embeds batch status change outbox events and demand deltas in the same atomic batch', async () => {
    const db = createBatchDb({
      existingOrders: [
        { id: 'o-1', order_no: 'SO-1', salesperson_id: 'sp-1', status: 'pending', archived_at: null },
        { id: 'o-2', order_no: 'SO-2', salesperson_id: 'sp-2', status: 'pending', archived_at: null },
      ],
      orderLines: [
        { id: 'line-1', order_id: 'o-1', product_id: 'p-1', variant_id: 'v-1', ordered_qty: 1, shipped_qty: 0, cancelled_qty: 0, line_count: 2 },
        { id: 'line-2', order_id: 'o-1', product_id: 'p-2', variant_id: 'v-2', ordered_qty: 2, shipped_qty: 0, cancelled_qty: 0, line_count: 2 },
      ],
    });
    const app = createApp();
    const waitUntil = vi.fn();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-1', 'o-2'],
          action: 'status',
          value: 'confirmed',
        }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(db.executedBatches.length).toBeGreaterThanOrEqual(1);
    const batch = db.executedBatches[0];
    const outboxStmts = batch.filter((s) =>
      String(s?.sql || '').includes('INSERT INTO domain_outbox')
    );
    expect(outboxStmts).toHaveLength(2);
    const balanceStmts = batch.filter((s) =>
      String(s?.sql || '').includes('INSERT INTO inventory_balances')
    );
    expect(balanceStmts.some((s) => s.params.includes('v-1'))).toBe(true);
    expect(balanceStmts.some((s) => s.params.includes('v-2'))).toBe(true);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalled();
  });

  it('returns 409 when concurrent status change triggers changes()=1 assertion error in atomic batch', async () => {
    const db = createBatchDb({
      existingOrders: [
        { id: 'o-1', order_no: 'SO-1', salesperson_id: 'sp-1', status: 'pending', archived_at: null },
      ],
      onBatch: async () => {
        throw new Error('D1_ERROR: malformed JSON');
      },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: ['o-1'],
          action: 'status',
          value: 'confirmed',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(409);
  });
});
