import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  orderFindById: vi.fn(),
  orderFindActiveById: vi.fn(),
  orderCreateTimelineStmt: vi.fn(),
  paymentFindByOrder: vi.fn(),
  paymentGetTotalPaid: vi.fn(),
  paymentGetOrderAmount: vi.fn(),
  paymentGetPaymentSummary: vi.fn(),
  paymentCreate: vi.fn(),
  paymentBuildCreateIfWithinRemaining: vi.fn(),
  paymentBuildCreateRefundIfWithinPaid: vi.fn(),
  paymentDelete: vi.fn(),
  scheduleAuditEvent: vi.fn(),
}));

vi.mock('../../../../../../repositories/OrderRepository.js', () => ({
  OrderRepository: vi.fn(() => ({
    findById: mocks.orderFindById,
    findActiveById: mocks.orderFindActiveById,
    timelineRepo: { createInsertStatement: mocks.orderCreateTimelineStmt },
  })),
}));

vi.mock('../../../../../../repositories/PaymentRepository.js', async () => {
  const actual = await vi.importActual('../../../../../../repositories/PaymentRepository.js');
  return {
    ...actual,
    PaymentRepository: vi.fn(() => ({
      findByOrder: mocks.paymentFindByOrder,
      getTotalPaid: mocks.paymentGetTotalPaid,
      getOrderAmount: mocks.paymentGetOrderAmount,
      getPaymentSummary: mocks.paymentGetPaymentSummary,
      create: mocks.paymentCreate,
      buildCreateIfWithinRemainingStatement: mocks.paymentBuildCreateIfWithinRemaining,
      buildCreateRefundIfWithinPaidStatement: mocks.paymentBuildCreateRefundIfWithinPaid,
      delete: mocks.paymentDelete,
    })),
  };
});

vi.mock('../../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

import paymentsApp from '../payments.js';

function createDbMock({ batchError = null } = {}) {
  const batchedStatements = [];
  const db = {
    batchedStatements,
    prepare: vi.fn((sql) => {
      const statement = {
        sql,
        params: [],
        bind: vi.fn((...params) => {
          statement.params = params;
          return statement;
        }),
        all: vi.fn(async () => ({ results: [] })),
        first: vi.fn(async () => {
          if (sql.includes('SELECT status FROM command_idempotency')) {
            return { status: 'in_flight' };
          }
          return null;
        }),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return statement;
    }),
    batch: vi.fn(async (statements = []) => {
      batchedStatements.push(...statements);
      if (batchError) {
        throw batchError;
      }
      return statements.map(() => ({ meta: { changes: 1 } }));
    }),
  };
  return db;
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
  app.route('/api/manage/orders', paymentsApp);
  return app;
}

describe('manage order payment routes', () => {
  let app;
  let db;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createApp();
    db = createDbMock();
    mocks.orderFindById.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'confirmed',
      quantity: 2,
    });
    mocks.orderFindActiveById.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'confirmed',
      quantity: 2,
    });
    mocks.orderCreateTimelineStmt.mockImplementation((orderId, entry) => ({
      sql: 'INSERT INTO order_timeline',
      orderId,
      entry,
    }));
    mocks.paymentFindByOrder.mockResolvedValue([]);
    mocks.paymentGetTotalPaid.mockResolvedValue(40);
    mocks.paymentGetOrderAmount.mockResolvedValue(200);
    mocks.paymentGetPaymentSummary.mockResolvedValue({
      paid: 40,
      refunded: 0,
      netPaid: 40,
    });
    mocks.paymentCreate.mockResolvedValue({ id: 'pay-1', amount: 150 });
    mocks.paymentBuildCreateIfWithinRemaining.mockReturnValue({
      statement: { sql: 'INSERT INTO payments (payment)' },
      payment: {
        id: 'pay-1',
        amount: 150,
        method: 'cash',
        referenceNo: 'REF-001',
        type: 'payment',
      },
    });
    mocks.paymentBuildCreateRefundIfWithinPaid.mockReturnValue({
      statement: { sql: 'INSERT INTO payments (refund)' },
      refund: {
        id: 'refund-1',
        amount: -30,
        method: 'bank',
        referenceNo: 'REF-R1',
        type: 'refund',
      },
    });
    mocks.paymentDelete.mockResolvedValue(true);
  });

  it('summarizes receivable amount from order monetary total instead of order quantity', async () => {
    const response = await app.request('/api/manage/orders/order-1/payments', {}, { DB: db });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.paymentGetOrderAmount).toHaveBeenCalledWith('order-1');
    expect(mocks.paymentGetPaymentSummary).toHaveBeenCalledWith('order-1');
    expect(payload.data.summary).toEqual({
      orderAmount: 200,
      totalPaid: 40,
      paid: 40,
      refunded: 0,
      outstanding: 160,
    });
  });

  it('commits payment, timeline, and idempotency finalize inside one atomic D1 batch', async () => {
    const response = await app.request(
      '/api/manage/orders/order-1/payments',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-pay-1' },
        body: JSON.stringify({ amount: 150, method: 'cash' }),
      },
      { DB: db }
    );

    expect(response.status).toBe(200);
    expect(mocks.paymentBuildCreateIfWithinRemaining).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 'order-1',
        amount: 150,
      })
    );
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(db.batchedStatements.length).toBeGreaterThanOrEqual(5);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'order.payment.create',
        summary: 'Admin 收款 150 元（订单 SO-1）',
        changes_json: {
          after: { amount: 150, method: 'cash', referenceNo: 'REF-001' },
        },
        metadata: { paymentId: 'pay-1' },
      })
    );
    expect(mocks.orderCreateTimelineStmt).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({
        comment: '收款 150 元（cash，参考号 REF-001）',
      })
    );
  });

  it('rejects with 400 when the atomic payment insert assertion fails due to stale remaining balance', async () => {
    db = createDbMock({ batchError: new Error('malformed JSON') });

    const response = await app.request(
      '/api/manage/orders/order-1/payments',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-pay-1' },
        body: JSON.stringify({ amount: 150, method: 'cash' }),
      },
      { DB: db }
    );

    expect(response.status).toBe(400);
    expect(mocks.paymentBuildCreateIfWithinRemaining).toHaveBeenCalledTimes(1);
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
  });

  it('rejects refund exceeding refundable net amount when atomic batch guard fails', async () => {
    db = createDbMock({ batchError: new Error('malformed JSON') });

    const response = await app.request(
      '/api/manage/orders/order-1/refunds',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-refund-1' },
        body: JSON.stringify({ amount: 999, method: 'cash' }),
      },
      { DB: db }
    );

    expect(response.status).toBe(400);
    expect(mocks.paymentBuildCreateRefundIfWithinPaid).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 'order-1', amount: 999 })
    );
  });

  it('records refund atomically with audit and timeline on success', async () => {
    const response = await app.request(
      '/api/manage/orders/order-1/refunds',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-refund-1' },
        body: JSON.stringify({ amount: 30, method: 'bank' }),
      },
      { DB: db }
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.data.type).toBe('refund');
    expect(payload.data.amount).toBe(-30);
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'order.payment.refund',
        severity: 'high',
        summary: 'Admin 退款 30 元（订单 SO-1）',
        changes_json: {
          after: { amount: 30, method: 'bank', referenceNo: 'REF-R1' },
        },
        metadata: { paymentId: 'refund-1' },
      })
    );
    expect(mocks.orderCreateTimelineStmt).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({
        comment: '退款 30 元（bank，参考号 REF-R1）',
      })
    );
  });

  it('rejects payments exceeding MAX_MONEY_AMOUNT via shared moneyAmountSchema', async () => {
    const response = await app.request(
      '/api/manage/orders/order-1/payments',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-pay-huge' },
        body: JSON.stringify({ amount: 999999999, method: 'cash' }),
      },
      { DB: db }
    );

    expect(response.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('does not return payment data for archived orders', async () => {
    mocks.orderFindById.mockResolvedValueOnce({
      id: 'order-archived',
      status: 'confirmed',
      archivedAt: 1710000000000,
    });
    mocks.orderFindActiveById.mockResolvedValueOnce(null);

    const response = await app.request('/api/manage/orders/order-archived/payments', {}, { DB: db });

    expect(response.status).toBe(404);
    expect(mocks.orderFindActiveById).toHaveBeenCalledWith('order-archived');
    expect(mocks.orderFindById).not.toHaveBeenCalled();
    expect(mocks.paymentFindByOrder).not.toHaveBeenCalled();
    expect(mocks.paymentGetTotalPaid).not.toHaveBeenCalled();
    expect(mocks.paymentGetOrderAmount).not.toHaveBeenCalled();
  });

  it('rejects creating payments on archived orders', async () => {
    mocks.orderFindById.mockResolvedValueOnce({
      id: 'order-1',
      status: 'confirmed',
      archivedAt: 1710000000000,
    });

    const response = await app.request(
      '/api/manage/orders/order-1/payments',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-pay-1' },
        body: JSON.stringify({ amount: 50, method: 'cash' }),
      },
      { DB: db }
    );

    expect(response.status).toBe(400);
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
    expect(mocks.paymentBuildCreateIfWithinRemaining).not.toHaveBeenCalled();
  });

  it('deletes payment scoped to the order and writes audit', async () => {
    const response = await app.request(
      '/api/manage/orders/order-1/payments/pay-1',
      { method: 'DELETE' },
      { DB: db }
    );

    expect(response.status).toBe(200);
    expect(mocks.paymentDelete).toHaveBeenCalledWith('pay-1', 'order-1');
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'order.payment.delete' })
    );
  });

  it('returns 404 when the payment does not belong to the order', async () => {
    mocks.paymentDelete.mockResolvedValueOnce(false);

    const response = await app.request(
      '/api/manage/orders/order-1/payments/pay-404',
      { method: 'DELETE' },
      { DB: db }
    );

    expect(response.status).toBe(404);
  });
});
