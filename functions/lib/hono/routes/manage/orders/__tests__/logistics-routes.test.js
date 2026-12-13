import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  orderFindById: vi.fn(),
  orderFindActiveById: vi.fn(),
  timelineCreateStmt: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  updateRun: vi.fn(async () => ({ meta: { changes: 1 } })),
}));

vi.mock('../../../../../../repositories/OrderRepository.js', () => ({
  OrderRepository: vi.fn(() => ({
    findById: mocks.orderFindById,
    findActiveById: mocks.orderFindActiveById,
    timelineRepo: {
      createInsertStatement: mocks.timelineCreateStmt,
    },
  })),
}));

vi.mock('../../../../../../services/LogisticsService.js', () => ({
  LogisticsService: vi.fn(() => ({
    queryTracking: vi.fn(async () => []),
    getSupportedCarriers: vi.fn(() => ['express']),
  })),
}));

vi.mock('../../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

import logisticsApp from '../detail/logistics.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/orders/*', async (c, next) => {
    c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin' });
    await next();
  });
  app.route('/api/manage/orders', logisticsApp);
  return app;
}

function createDb({ firstResult = null } = {}) {
  const batchCalls = [];
  return {
    batchCalls,
    prepare: vi.fn((sql) => ({
      sql,
      bind: vi.fn((...params) => ({
        sql,
        params,
        run: mocks.updateRun,
        first: vi.fn(async () => firstResult),
      })),
    })),
    batch: vi.fn(async (statements) => {
      batchCalls.push(statements);
      const firstResultObj = await mocks.updateRun();
      if (Number(firstResultObj?.meta?.changes || 0) !== 1) {
        throw new Error('malformed json');
      }
      return [firstResultObj, { results: [{ ok: 1 }] }, { meta: { changes: 1 } }];
    }),
  };
}

describe('manage order logistics route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.orderFindById.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      currentData: { trackingNo: 'OLD-1', carrier: 'sf' },
      trackingNo: '',
      carrier: '',
      updatedAt: 1710000000000,
    });
    mocks.orderFindActiveById.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      currentData: { trackingNo: 'OLD-1', carrier: 'sf' },
      updatedAt: 1710000000000,
    });
    mocks.timelineCreateStmt.mockImplementation((orderId, entry) => ({
      sql: 'INSERT INTO order_timeline',
      params: [orderId, entry],
    }));
    mocks.updateRun.mockResolvedValue({ meta: { changes: 1 } });
  });

  it('atomically updates orders and order_payloads in a single DB batch on success', async () => {
    const app = createApp();
    const db = createDb();

    const res = await app.request(
      '/api/manage/orders/order-1/logistics',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackingNo: 'T-100', carrier: 'express' }),
      },
      { DB: db }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(1);
    const batchSqls = db.batchCalls[0].map((stmt) => stmt.sql);
    expect(batchSqls[0]).toContain('UPDATE orders SET current_data = ?');
    expect(batchSqls[0]).toContain('updated_at = ?');
    expect(batchSqls[1]).toContain('changes() = 1');
    expect(batchSqls[2]).toContain('order_payloads');
    expect(batchSqls[3]).toContain('INSERT INTO order_timeline');
    expect(mocks.timelineCreateStmt).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({
        fieldName: 'logistics',
        oldValue: JSON.stringify({ trackingNo: 'OLD-1', carrier: 'sf' }),
        newValue: JSON.stringify({ trackingNo: 'T-100', carrier: 'express' }),
      })
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledTimes(1);
  });

  it('does not commit timeline or audit when the active-order logistics update is stale', async () => {
    mocks.updateRun.mockResolvedValueOnce({ meta: { changes: 0 } });
    const app = createApp();
    const db = createDb({ firstResult: null });

    const res = await app.request(
      '/api/manage/orders/order-1/logistics',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackingNo: 'T-1', carrier: 'express' }),
      },
      { DB: db }
    );

    const sql = db.prepare.mock.calls[0][0];
    expect(sql).toContain('archived_at IS NULL');
    // R9（F9）：0 行命中后按"是否归档"区分——mock first() 返回 null
    //（非归档），归因于 CAS 失败（并发修改）→ 409
    expect(res.status).toBe(409);
    expect(mocks.scheduleAuditEvent).not.toHaveBeenCalled();
  });

  it('reports 400 when the order is archived (R9 distinguishes CAS loss from archive)', async () => {
    mocks.updateRun.mockResolvedValueOnce({ meta: { changes: 0 } });
    const app = createApp();
    // fresh 查询返回已归档 → 400 归档文案
    const db = createDb({ firstResult: { archived_at: 123 } });

    const res = await app.request(
      '/api/manage/orders/order-1/logistics',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackingNo: 'T-1', carrier: 'express' }),
      },
      { DB: db }
    );

    expect(res.status).toBe(400);
    expect(mocks.scheduleAuditEvent).not.toHaveBeenCalled();
  });
});
