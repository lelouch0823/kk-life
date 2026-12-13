import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  prepareReserveLine: vi.fn(),
  prepareReleaseLine: vi.fn(),
  prepareShipLine: vi.fn(),
  prepareUnshipLine: vi.fn(),
  prepareReturnLine: vi.fn(),
  prepareCancelReturn: vi.fn(),
  refreshInventoryProjections: vi.fn(async () => undefined),
  mapBatchError: vi.fn((err) => err),
  orderFindById: vi.fn(),
  createTimelineStmt: vi.fn(),
  outboxBuildInsertStatements: vi.fn(() => [{ sql: 'INSERT INTO domain_outbox' }]),
  scheduleAuditEvent: vi.fn(),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
}));

vi.mock('../../../../../../services/OrderLineFulfillmentService/index.js', () => ({
  OrderLineFulfillmentService: vi.fn(() => ({
    prepareReserveLine: mocks.prepareReserveLine,
    prepareReleaseLine: mocks.prepareReleaseLine,
    prepareShipLine: mocks.prepareShipLine,
    prepareUnshipLine: mocks.prepareUnshipLine,
    prepareReturnLine: mocks.prepareReturnLine,
    prepareCancelReturn: mocks.prepareCancelReturn,
    refreshInventoryProjections: mocks.refreshInventoryProjections,
    mapBatchError: mocks.mapBatchError,
  })),
}));

vi.mock('../../../../../../repositories/OrderTimelineRepository.js', () => ({
  OrderTimelineRepository: vi.fn(() => ({
    createInsertStatement: mocks.createTimelineStmt,
  })),
}));

vi.mock('../../../../../../repositories/OrderRepository.js', () => ({
  OrderRepository: vi.fn(() => ({
    findById: mocks.orderFindById,
  })),
}));

vi.mock('../../../../../../repositories/DomainOutboxRepository.js', () => ({
  DomainOutboxRepository: vi.fn(() => ({
    buildInsertStatements: mocks.outboxBuildInsertStatements,
  })),
}));

vi.mock('../../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../../../../repositories/CommandIdempotencyRepository.js', () => ({
  CommandIdempotencyRepository: vi.fn(() => ({
    reserveCommand: vi.fn(async () => ({
      existing: false,
      ownsReservation: true,
      record: { command_id: 'cmd-line-test' },
    })),
    buildFinalizeStatement: vi.fn(() => ({
      sql: 'UPDATE command_idempotency SET status = committed',
      run: vi.fn(async () => ({ meta: { changes: 1 } })),
    })),
    buildAbortInFlightCommandStatement: vi.fn(() => ({
      run: vi.fn(async () => ({ meta: { changes: 1 } })),
    })),
    buildDeleteStatement: vi.fn(() => ({
      run: vi.fn(async () => ({ meta: { changes: 1 } })),
    })),
  })),
}));

vi.mock('../../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import lineRoutesApp from '../lines.js';

function createDbMock() {
  return {
    prepare: vi.fn((sql) => {
      const stmt = {
        sql,
        params: [],
        bind: vi.fn((...params) => {
          stmt.params = params;
          return stmt;
        }),
        first: vi.fn(async () => null),
        all: vi.fn(async () => ({ results: [] })),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return stmt;
    }),
    batch: vi.fn(async (stmts = []) => stmts.map(() => ({ meta: { changes: 1 } }))),
  };
}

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
  app.route('/api/manage/orders', lineRoutesApp);
  return app;
}

describe('manage order line command routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createTimelineStmt.mockImplementation((orderId, entry) => ({
      sql: 'INSERT INTO order_timeline',
      orderId,
      entry,
    }));
    mocks.prepareReserveLine.mockResolvedValue({
      statements: [{ sql: 'UPDATE order_lines (reserve)' }],
      variantId: 'var-1',
      refreshProjections: false,
      result: { order_id: 'order-1', order_line_id: 'line-1', action: 'reserve', quantity: 2 },
    });
    mocks.prepareReleaseLine.mockResolvedValue({
      statements: [{ sql: 'UPDATE order_lines (release)' }],
      variantId: 'var-1',
      refreshProjections: false,
      result: { order_id: 'order-1', order_line_id: 'line-1', action: 'release', quantity: 1 },
    });
    mocks.prepareShipLine.mockResolvedValue({
      statements: [{ sql: 'UPDATE order_lines (ship)' }],
      variantId: 'var-1',
      refreshProjections: true,
      result: { order_id: 'order-1', order_line_id: 'line-1', action: 'ship', quantity: 1 },
    });
    mocks.prepareUnshipLine.mockResolvedValue({
      statements: [{ sql: 'UPDATE order_lines (unship)' }],
      variantId: 'var-1',
      refreshProjections: true,
      result: { order_id: 'order-1', order_line_id: 'line-1', action: 'unship', quantity: 1 },
    });
    mocks.prepareReturnLine.mockResolvedValue({
      statements: [{ sql: 'INSERT INTO order_returns' }],
      variantId: 'var-1',
      refreshProjections: true,
      result: { order_id: 'order-1', order_line_id: 'line-1', action: 'return', quantity: 1 },
    });
    mocks.orderFindById.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      salespersonId: 'sales-1',
      status: 'confirmed',
    });
  });

  it('commits reserve, release, ship, unship, and return commands atomically with idempotency finalize and keeps top-level success', async () => {
    const app = createApp();
    const waitUntil = vi.fn();
    const db = createDbMock();

    const reserveRes = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/reserve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 2 }),
      },
      { DB: db },
      { waitUntil }
    );
    const releaseRes = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/release',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 1 }),
      },
      { DB: db },
      { waitUntil }
    );
    const shipRes = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/ship',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 1 }),
      },
      { DB: db },
      { waitUntil }
    );
    const unshipRes = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/unship',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 1 }),
      },
      { DB: db },
      { waitUntil }
    );
    const returnRes = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/return',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 1, reason: 'damage', note: 'box crushed' }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(reserveRes.status).toBe(200);
    expect(releaseRes.status).toBe(200);
    expect(shipRes.status).toBe(200);
    expect(unshipRes.status).toBe(200);
    expect(returnRes.status).toBe(200);
    expect(await shipRes.json()).toEqual({
      success: true,
      order_id: 'order-1',
      order_line_id: 'line-1',
      action: 'ship',
      quantity: 1,
    });
    expect(db.batch).toHaveBeenCalledTimes(5);
    expect(mocks.prepareReserveLine).toHaveBeenCalledWith(
      'order-1',
      'line-1',
      { quantity: 2 },
      expect.any(Object)
    );
    expect(mocks.prepareReleaseLine).toHaveBeenCalledWith(
      'order-1',
      'line-1',
      { quantity: 1 },
      expect.any(Object)
    );
    expect(mocks.prepareShipLine).toHaveBeenCalledWith(
      'order-1',
      'line-1',
      { quantity: 1 },
      expect.any(Object)
    );
    expect(mocks.prepareUnshipLine).toHaveBeenCalledWith(
      'order-1',
      'line-1',
      { quantity: 1 },
      expect.any(Object)
    );
    expect(mocks.prepareReturnLine).toHaveBeenCalledWith(
      'order-1',
      'line-1',
      { quantity: 1, reason: 'damage', note: 'box crushed' },
      expect.any(Object)
    );
    expect(mocks.createTimelineStmt).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({
        actionType: 'comment',
        comment: '订单行 line-1 出货 1 件',
      })
    );
    expect(mocks.createTimelineStmt).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({
        actionType: 'comment',
        comment: '订单行 line-1 撤销出货 1 件',
      })
    );
    expect(mocks.createTimelineStmt).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({
        actionType: 'comment',
        comment: '订单行 line-1 退回 1 件，原因：damage，备注：box crushed',
      })
    );
    expect(mocks.outboxBuildInsertStatements).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ event_type: 'order_return_created', aggregate_id: 'order-1' }),
        expect.objectContaining({ event_type: 'order_return_restocked', aggregate_id: 'order-1' }),
      ]),
      expect.any(Function)
    );
    expect(mocks.refreshInventoryProjections).toHaveBeenCalledTimes(3);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(5);
    expect(waitUntil).toHaveBeenCalledTimes(5);
  });

  it('rejects missing positive quantity payloads for line commands', async () => {
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/reserve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 0 }),
      },
      { DB: createDbMock() },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.prepareReserveLine).not.toHaveBeenCalled();
  });

  it('returns typed 400 for malformed JSON line commands without side effects', async () => {
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/reserve',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{ bad',
      },
      { DB: createDbMock() },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(
      expect.objectContaining({
        error: expect.stringMatching(/invalid json/i),
      })
    );
    expect(mocks.orderFindById).not.toHaveBeenCalled();
    expect(mocks.prepareReserveLine).not.toHaveBeenCalled();
  });

  it('rejects line commands on archived orders before fulfillment side effects', async () => {
    mocks.orderFindById.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1',
      salespersonId: 'sales-1',
      archivedAt: 1710000000000,
    });
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/ship',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 1 }),
      },
      { DB: createDbMock() },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.prepareShipLine).not.toHaveBeenCalled();
  });

  it('replays the stored ship response for a retried Idempotency-Key without re-executing the command', async () => {
    const storedResponse = {
      success: true,
      order_id: 'order-1',
      order_line_id: 'line-1',
      action: 'ship',
      quantity: 1,
    };
    let reserveCallCount = 0;
    const { CommandIdempotencyRepository } = await import(
      '../../../../../../repositories/CommandIdempotencyRepository.js'
    );
    CommandIdempotencyRepository.mockImplementation(() => ({
      reserveCommand: vi.fn(async (_commandType, _scopeKey, idempotencyKey, fingerprint) => {
        reserveCallCount += 1;
        if (reserveCallCount === 1) {
          return { existing: false, ownsReservation: true, record: { command_id: 'cmd-line-1' } };
        }
        return {
          existing: true,
          ownsReservation: false,
          record: {
            command_id: 'cmd-line-1',
            idempotency_key: idempotencyKey,
            request_fingerprint: fingerprint,
            response_json: JSON.stringify(storedResponse),
            status: 'committed',
          },
        };
      }),
      buildFinalizeStatement: vi.fn(() => ({
        sql: 'UPDATE command_idempotency SET status = committed',
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      })),
      buildAbortInFlightCommandStatement: vi.fn(() => ({
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      })),
      buildDeleteStatement: vi.fn(() => ({
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      })),
    }));

    const app = createApp();
    const db = createDbMock();
    const request = () =>
      app.request(
        'http://localhost/api/manage/orders/order-1/lines/line-1/ship',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'ship-key-1' },
          body: JSON.stringify({ quantity: 1 }),
        },
        { DB: db },
        { waitUntil: vi.fn() }
      );

    const first = await request();
    const second = await request();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(await first.clone().json());
    expect(mocks.prepareShipLine).toHaveBeenCalledTimes(1);
    expect(db.batch).toHaveBeenCalledTimes(1);
  });

  it('rejects line commands without an Idempotency-Key when ALLOW_MISSING_IDEMPOTENCY_KEY=false', async () => {
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/ship',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 1 }),
      },
      { DB: createDbMock(), ALLOW_MISSING_IDEMPOTENCY_KEY: 'false' },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(
      expect.objectContaining({
        error: expect.stringContaining('Idempotency-Key'),
      })
    );
    expect(mocks.prepareShipLine).not.toHaveBeenCalled();
  });

  it('allows line commands without an Idempotency-Key under the default relaxed switch', async () => {
    const app = createApp();
    const db = createDbMock();

    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/lines/line-1/ship',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 1 }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.prepareShipLine).toHaveBeenCalledTimes(1);
    expect(db.batch).toHaveBeenCalledTimes(1);
  });
});
