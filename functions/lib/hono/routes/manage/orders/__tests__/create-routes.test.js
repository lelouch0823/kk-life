import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  scheduleAuditEvent: vi.fn(),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
  invalidateCache: vi.fn(async () => {}),
  commandReserve: vi.fn(),
  commandBuildDeleteStatement: vi.fn(),
  commandDeleteRun: vi.fn(async () => ({ meta: { changes: 1 } })),
  commandBuildFinalizeStatement: vi.fn(),
  commandFinalizeRun: vi.fn(async () => ({ meta: { changes: 1 } })),
  validateProductVariantBinding: vi.fn(),
}));

vi.mock('../../../../../../repositories/CommandIdempotencyRepository.js', () => ({
  CommandIdempotencyRepository: vi.fn(() => ({
    reserveCommand: mocks.commandReserve,
    buildDeleteStatement: mocks.commandBuildDeleteStatement,
    buildFinalizeStatement: mocks.commandBuildFinalizeStatement,
  })),
}));

vi.mock('../../../../../../api/utils/validation.js', () => ({
  validateProductVariantBinding: mocks.validateProductVariantBinding,
  validateProductVariantBindingsBatch: vi.fn(async (db, bindings = [], options = {}) =>
    Promise.all(
      bindings.map((binding) =>
        mocks.validateProductVariantBinding(db, binding.productId, binding.variantId, options)
      )
    )
  ),
}));

vi.mock('../authz-helpers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    assertForceStatusTransitionAllowed: vi.fn(async () => {}),
    assertOrderInRequestScope: vi.fn(() => {}),
    assertSalespersonInRequestScope: vi.fn(async () => {}),
  };
});

vi.mock('../../../../middleware/cache.js', () => ({
  invalidateCache: mocks.invalidateCache,
}));

vi.mock('../../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import createRoutesApp from '../create.js';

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
  app.route('/api/manage/orders', createRoutesApp);
  return app;
}

function createAtomicDbMock({ existingOrders = [], orderLines = [], onBatch = null } = {}) {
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
          if (sql.includes('FROM orders')) return { results: existingOrders };
          if (sql.includes('FROM order_lines')) return { results: orderLines };
          return { results: [] };
        }),
        first: vi.fn(async () => null),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return statement;
    }),
    batch: vi.fn(async (statements = []) => {
      if (typeof onBatch === 'function') {
        const result = await onBatch(statements);
        if (result !== undefined) return result;
      }
      executedBatches.push(statements);
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    }),
  };
}

describe('manage order create routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.validateProductVariantBinding.mockResolvedValue({
      product: null,
      variant: null,
      normalizedProductId: null,
      normalizedVariantId: null,
    });
    mocks.commandReserve.mockResolvedValue({
      existing: false,
      ownsReservation: true,
      record: { command_id: 'cmd-order-1' },
    });
    mocks.commandBuildDeleteStatement.mockReturnValue({
      sql: 'DELETE FROM command_idempotency',
      run: mocks.commandDeleteRun,
    });
    mocks.commandBuildFinalizeStatement.mockImplementation((commandId, responseJson) => ({
      sql: 'UPDATE command_idempotency SET status = committed',
      params: [commandId, responseJson],
      run: mocks.commandFinalizeRun,
    }));
  });

  it('audits managed order creation and writes order + outbox in a single atomic batch', async () => {
    const db = createAtomicDbMock();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productName: 'A', salespersonId: 'sales-1' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(db.batch).toHaveBeenCalledTimes(1);
    const sqls = db.executedBatches[0].map((s) => String(s?.sql || ''));
    expect(sqls.some((s) => s.includes('INSERT INTO orders'))).toBe(true);
    expect(sqls.some((s) => s.includes('INSERT INTO domain_outbox'))).toBe(true);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'order.create',
        targetId: body.data.id,
        target_label: body.data.orderNo,
      })
    );
  });

  it('replays the original order create response for the same Idempotency-Key without re-running batch', async () => {
    const app = createApp();
    const storedResponses = new Map();
    const db = createAtomicDbMock({
      onBatch: async (statements) => {
        const finalizeStmt = statements.find((s) =>
          String(s?.sql || '').includes('UPDATE command_idempotency')
        );
        if (finalizeStmt) {
          storedResponses.set('order-key-1', finalizeStmt.params[1]);
        }
        return undefined;
      },
    });

    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        if (idempotencyKey === 'order-key-1' && storedResponses.has(idempotencyKey)) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: 'cmd-order-1',
              scope_key: scopeKey,
              idempotency_key: idempotencyKey,
              request_fingerprint: requestFingerprint,
              response_json: JSON.stringify(storedResponses.get(idempotencyKey)),
              status: 'committed',
            },
          };
        }

        return {
          existing: false,
          ownsReservation: true,
          record: {
            command_id: 'cmd-order-1',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );

    const request = () =>
      app.request(
        'http://localhost/api/manage/orders',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'order-key-1',
          },
          body: JSON.stringify({
            productName: 'Sample Product',
            salespersonId: 'sales-1',
            quantity: 1,
          }),
        },
        { DB: db },
        { waitUntil: vi.fn() }
      );

    const first = await request();
    const second = await request();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.clone().json());
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
  });

  it('rejects order create retries that reuse the same Idempotency-Key with a different payload', async () => {
    const db = createAtomicDbMock();
    const app = createApp();
    mocks.commandReserve.mockResolvedValue({
      existing: true,
      ownsReservation: false,
      record: {
        command_id: 'cmd-order-2',
        scope_key: 'order_create:admin-1',
        idempotency_key: 'order-key-2',
        request_fingerprint: 'different-fingerprint',
        response_json: null,
        status: 'in_flight',
      },
    });

    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'order-key-2',
        },
        body: JSON.stringify({
          productName: 'Sample Product',
          salespersonId: 'sales-1',
          quantity: 2,
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(
      expect.objectContaining({
        error: '同一个幂等键不能提交不同的订单创建请求',
      })
    );
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('deletes in_flight idempotency reservation when atomic create batch fails so client can retry cleanly', async () => {
    let attempts = 0;
    const db = createAtomicDbMock({
      onBatch: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('D1 transient write error');
        }
        return undefined;
      },
    });
    const app = createApp();

    const makeReq = () =>
      app.request(
        'http://localhost/api/manage/orders',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'order-key-atomic-retry',
          },
          body: JSON.stringify({
            productName: 'Sample Product',
            salespersonId: 'sales-1',
            quantity: 1,
          }),
        },
        { DB: db },
        { waitUntil: vi.fn() }
      );

    const first = await makeReq();
    const second = await makeReq();

    expect(first.status).toBe(500);
    expect(mocks.commandDeleteRun).toHaveBeenCalledTimes(1);
    expect(second.status).toBe(201);
    expect(db.batch).toHaveBeenCalledTimes(2);
  });

  it('audits batch order status updates and persists status + outbox atomically', async () => {
    const waitUntil = vi.fn();
    const app = createApp();
    const db = createAtomicDbMock({
      existingOrders: [
        {
          id: 'order-1',
          order_no: 'SO-1',
          salesperson_id: null,
          status: 'pending',
          variant_id: null,
          quantity: 1,
          archived_at: null,
        },
      ],
    });

    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['order-1'], action: 'status', value: 'confirmed' }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(1);
    const outboxStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('INSERT INTO domain_outbox')
    );
    expect(outboxStmt).toBeTruthy();
    expect(outboxStmt.params).toContain('order_status_changed_by_admin');
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalled();
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'order.batch_update',
        metadata: expect.objectContaining({ count: 1, status: 'confirmed' }),
      })
    );
  });
});
