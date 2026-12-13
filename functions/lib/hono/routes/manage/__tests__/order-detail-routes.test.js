import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  findActiveById: vi.fn(),
  getFiles: vi.fn(),
  markAsRead: vi.fn(),
  setUnread: vi.fn(),
  deleteOrderCascading: vi.fn(),
  getTimeline: vi.fn(),
  createTimelineStatement: vi.fn(),
  paymentFindByOrder: vi.fn(async () => []),
  paymentGetPaymentSummary: vi.fn(async () => ({ paid: 0, refunded: 0, netPaid: 0 })),
  paymentGetTotalPaid: vi.fn(async () => 0),
  paymentGetOrderAmount: vi.fn(async () => 0),
  productFindById: vi.fn(),
  variantFindByIdAndProductId: vi.fn(),
  invalidateCache: vi.fn(async () => {}),
  getManageOrderCacheUrls: vi.fn(() => [
    'http://localhost/api/manage/orders',
    'http://localhost/api/manage/orders?page=1&limit=20',
    'http://localhost/api/manage/orders/stats',
  ]),
  getSalespersonAccessTokens: vi.fn(async () => []),
  scheduleAuditEvent: vi.fn(),
  publish: vi.fn(async () => []),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
}));

vi.mock('../../../../../repositories/OrderRepository.js', () => ({
  OrderRepository: vi.fn(() => ({
    findById: mocks.findById,
    findActiveById: mocks.findActiveById,
    getFiles: mocks.getFiles,
    markAsRead: mocks.markAsRead,
    setUnread: mocks.setUnread,
    deleteOrderCascading: mocks.deleteOrderCascading,
    getLineProgressTotals: vi.fn(async () => ({
      reserved_qty: 0,
      shipped_qty: 0,
      received_qty: 0,
      cancelled_qty: 0,
    })),
    timelineRepo: {
      addTimelineEntry: vi.fn(),
      createInsertStatement: mocks.createTimelineStatement,
    },
  })),
}));

vi.mock('../../../../../repositories/ProductRepository.js', () => ({
  ProductRepository: vi.fn(() => ({
    findById: mocks.productFindById,
  })),
}));

vi.mock('../../../../../repositories/ProductVariantRepository.js', () => ({
  ProductVariantRepository: vi.fn(() => ({
    findByIdAndProductId: mocks.variantFindByIdAndProductId,
  })),
}));

vi.mock('../../../../../repositories/OrderTimelineRepository.js', () => ({
  OrderTimelineRepository: vi.fn(() => ({
    getTimeline: mocks.getTimeline,
    createInsertStatement: mocks.createTimelineStatement,
  })),
}));

vi.mock('../../../../../repositories/PaymentRepository.js', () => ({
  PaymentRepository: vi.fn(() => ({
    findByOrder: mocks.paymentFindByOrder,
    getPaymentSummary: mocks.paymentGetPaymentSummary,
    getTotalPaid: mocks.paymentGetTotalPaid,
    getOrderAmount: mocks.paymentGetOrderAmount,
  })),
}));

vi.mock('../../../../../repositories/order/history-queries.js', () => ({
  listOrderShipmentHistory: vi.fn(async () => []),
  listOrderReturnHistory: vi.fn(async () => []),
}));

vi.mock('../../../middleware/cache.js', () => ({
  invalidateCache: mocks.invalidateCache,
  withCache: () => async (_c, next) => next(),
}));

vi.mock('../../_shared/cache-urls.js', () => ({
  getManageOrderCacheUrls: mocks.getManageOrderCacheUrls,
  getOrderAndSalespersonCacheUrls: vi.fn(() => []),
  getOrderNotificationCacheUrls: vi.fn(() => []),
}));

vi.mock('../../../_shared/route-helpers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getSalespersonAccessTokens: mocks.getSalespersonAccessTokens,
    scheduleCacheInvalidation: (c, urls) => {
      c.executionCtx.waitUntil(mocks.invalidateCache(urls));
    },
  };
});

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../../../services/DomainOutboxPublisher.js', () => ({
  DomainOutboxPublisher: vi.fn(() => ({
    publish: mocks.publish,
  })),
}));

vi.mock('../../../../../services/ProfitService.js', () => ({
  ProfitService: vi.fn(() => ({
    calculateOrderProfit: vi.fn(async () => ({
      revenue: 0,
      cost: 0,
      profit: 0,
      margin: null,
      costComplete: false,
      lines: [],
    })),
  })),
}));

vi.mock('../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import detailApp from '../orders/detail/index.js';

function createApp(
  user = { id: 'u-1', name: 'Admin', type: 'admin', permissions: ['admin:full'] }
) {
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
  app.route('/api/manage/orders', detailApp);
  return app;
}

function createDetailDb({
  currentOrderRow = { id: 'order-1', status: 'pending', variant_id: null, quantity: 1, archived_at: null },
  orderLineRows = [],
  paymentCount = 0,
  products = [],
  variants = [],
  onBatch = null,
} = {}) {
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
          if (sql.includes('FROM order_lines')) return { results: orderLineRows };
          if (sql.includes('FROM products')) return { results: products };
          if (sql.includes('FROM product_variants')) return { results: variants };
          return { results: [] };
        }),
        first: vi.fn(async () => {
          if (sql.includes('FROM payments')) return { count: paymentCount };
          if (sql.includes('SELECT id, archived_at FROM orders') || sql.includes('SELECT archived_at FROM orders')) {
            return { id: currentOrderRow?.id || 'order-1', archived_at: currentOrderRow?.archived_at ?? null };
          }
          if (sql.includes('FROM orders WHERE id = ?')) return currentOrderRow;
          return null;
        }),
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

describe('manage order detail routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findById.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'pending',
      salespersonId: 'sp-1',
      unreadByAdmin: true,
      quantity: 1,
      currentData: {},
    });
    mocks.findActiveById.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'pending',
      salespersonId: 'sp-1',
      unreadByAdmin: true,
      quantity: 1,
      currentData: {},
    });
    mocks.getFiles.mockResolvedValue([]);
    mocks.markAsRead.mockResolvedValue(true);
    mocks.setUnread.mockResolvedValue(true);
    mocks.deleteOrderCascading.mockResolvedValue(true);
    mocks.getTimeline.mockResolvedValue([]);
    mocks.paymentFindByOrder.mockResolvedValue([]);
    mocks.paymentGetPaymentSummary.mockResolvedValue({ paid: 0, refunded: 0, netPaid: 0 });
    mocks.paymentGetTotalPaid.mockResolvedValue(0);
    mocks.paymentGetOrderAmount.mockResolvedValue(0);
    mocks.createTimelineStatement.mockImplementation((orderId, entry) => ({
      sql: 'INSERT INTO order_timeline',
      params: [orderId, entry],
    }));
    mocks.productFindById.mockResolvedValue({
      id: 'p-1',
      name: 'P',
      brand: 'B',
      series: 'S',
      status: 'active',
      specifications: {},
      dimension_map: {},
    });
    mocks.variantFindByIdAndProductId.mockResolvedValue({
      id: 'v-1',
      product_id: 'p-1',
      sku: 'SKU-1',
      status: 'active',
    });
  });

  it('enqueues admin read outbox event after GET /:id only when unreadByAdmin is true (ORD-09)', async () => {
    const waitUntil = vi.fn();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      { method: 'GET' },
      { DB: createDetailDb() },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.markAsRead).toHaveBeenCalledWith('order-1', 'admin');
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalled();

    // 已读订单再次 GET 不应触发任何写操作或 Outbox
    vi.clearAllMocks();
    mocks.findActiveById.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'pending',
      salespersonId: 'sp-1',
      unreadByAdmin: false,
      currentData: {},
    });
    const resAlreadyRead = await app.request(
      'http://localhost/api/manage/orders/order-1',
      { method: 'GET' },
      { DB: createDetailDb() },
      { waitUntil: vi.fn() }
    );
    expect(resAlreadyRead.status).toBe(200);
    expect(mocks.markAsRead).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('does not load archived orders or emit read side effects on ordinary admin detail reads', async () => {
    mocks.findActiveById.mockResolvedValueOnce(null);

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-archived',
      { method: 'GET' },
      { DB: createDetailDb() },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(404);
    expect(mocks.findActiveById).toHaveBeenCalledWith('order-archived');
    expect(mocks.findById).not.toHaveBeenCalled();
    expect(mocks.markAsRead).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('atomically marks sales side unread, writes timeline, and enqueues outbox when admin adds comment', async () => {
    const db = createDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/comment',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: 'need follow-up' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(1);
    const sqls = db.executedBatches[0].map((s) => String(s?.sql || ''));
    expect(sqls.some((s) => s.includes('SET unread_by_sales = 1') && s.includes('archived_at IS NULL'))).toBe(true);
    expect(sqls.some((s) => s.includes('INSERT INTO domain_outbox'))).toBe(true);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'order.comment.create', domain: 'orders' })
    );
  });

  it('returns 400 when admin submits an empty comment payload', async () => {
    const db = createDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/comment',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: '' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('rejects comments on archived orders before side effects run', async () => {
    mocks.findById.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'confirmed',
      salespersonId: 'sp-1',
      currentData: {},
      archivedAt: 1710000000000,
    });
    const db = createDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/comment',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: 'should not write' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('atomically persists order update + outbox with variant_ids after PATCH /:id', async () => {
    const db = createDetailDb();
    const waitUntil = vi.fn();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates: { remark: 'next' }, reason: 'ops' }),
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
    expect(outboxStmt.params).toContain('order_updated_by_admin');
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalled();
  });

  it('atomically persists status change + demand + outbox after PATCH /:id/status', async () => {
    const db = createDetailDb({
      currentOrderRow: { id: 'order-1', status: 'pending', variant_id: 'v-1', quantity: 2, archived_at: null },
      orderLineRows: [{ id: 'line-1', order_id: 'order-1', product_id: 'p-1', variant_id: 'v-1', ordered_qty: 2, shipped_qty: 0, cancelled_qty: 0, line_count: 1 }],
    });
    mocks.findById.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'pending',
      salespersonId: 'sp-1',
      variantId: 'v-1',
      quantity: 2,
      currentData: {},
      lines: [{ id: 'line-1', productId: 'p-1', variantId: 'v-1', quantity: 2 }],
    });
    const waitUntil = vi.fn();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'confirmed' }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(db.executedBatches.length).toBeGreaterThanOrEqual(1);
    const batch = db.executedBatches[0];
    expect(batch.some((s) => String(s?.sql || '').includes('UPDATE orders'))).toBe(true);
    expect(batch.some((s) => String(s?.sql || '').includes('INSERT INTO inventory_balances'))).toBe(true);
    const outboxStmt = batch.find((s) => String(s?.sql || '').includes('INSERT INTO domain_outbox'));
    expect(outboxStmt.params).toContain('order_status_changed_by_admin');
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalled();
  });

  it('rejects status changes on archived orders', async () => {
    mocks.findById.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'pending',
      salespersonId: 'sp-1',
      currentData: {},
      archivedAt: 1710000000000,
    });
    const db = createDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'confirmed' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('allows privileged admin user to delete order', async () => {
    const waitUntil = vi.fn();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      { method: 'DELETE' },
      { DB: createDetailDb({ paymentCount: 0 }) },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.deleteOrderCascading).toHaveBeenCalledWith('order-1');
    expect(mocks.publish).toHaveBeenCalledWith([
      expect.objectContaining({
        event_type: 'order_deleted_by_admin',
        aggregate_id: 'order-1',
      }),
    ]);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'order.delete', severity: 'critical' })
    );
  });

  it('refuses to delete an order that still has payment records (R7/F7)', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      { method: 'DELETE' },
      { DB: createDetailDb({ paymentCount: 2 }) },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(409);
    expect(mocks.deleteOrderCascading).not.toHaveBeenCalled();
  });

  it('allows role=admin user to force status transition through OPA decision', async () => {
    const db = createDetailDb({
      orderLineRows: [{ id: 'l-1', order_id: 'order-1', ordered_qty: 1, shipped_qty: 1, cancelled_qty: 0, line_count: 1 }],
    });
    const app = createApp({
      id: 'u-opa',
      name: 'DB Admin',
      type: 'user',
      role: 'admin',
      permissions: [],
    });
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'delivered', force: true, note: 'opa allows admin role' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const updateStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('UPDATE orders')
    );
    expect(updateStmt.params[0]).toBe('fulfilled');
  });

  it('returns 403 when non-admin user tries to delete order or force status transition', async () => {
    const app = createApp({
      id: 'u-viewer',
      name: 'ViewerUser',
      type: 'user',
      role: 'viewer',
      permissions: [],
    });
    const delRes = await app.request(
      'http://localhost/api/manage/orders/order-1',
      { method: 'DELETE' },
      { DB: createDetailDb() },
      { waitUntil: vi.fn() }
    );
    expect(delRes.status).toBe(403);

    const forceRes = await app.request(
      'http://localhost/api/manage/orders/order-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'delivered', force: true, note: 'try force as viewer' }),
      },
      { DB: createDetailDb() },
      { waitUntil: vi.fn() }
    );
    expect(forceRes.status).toBe(403);
  });

  it('rejects invalid status value and out-of-flow status without force in PATCH /:id/status', async () => {
    const db = createDetailDb();
    const app = createApp();
    const invalidRes = await app.request(
      'http://localhost/api/manage/orders/order-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'unknown-status' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(invalidRes.status).toBe(400);

    const jumpRes = await app.request(
      'http://localhost/api/manage/orders/order-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'delivered' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(jumpRes.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('returns 409 when PATCH /:id/status hits concurrent modification assertion error', async () => {
    const db = createDetailDb({
      onBatch: async () => {
        throw new Error('D1_ERROR: malformed JSON');
      },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'confirmed' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(409);
  });

  it('rejects updates.unitPrice on confirmed orders or variant-bound orders (ORD-04)', async () => {
    mocks.findById.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'confirmed',
      salespersonId: 'sp-1',
      productId: null,
      variantId: null,
      quantity: 2,
      currentData: { name: 'Manual' },
    });
    const db = createDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: { unitPrice: 1 },
          reason: 'bypass test',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('rejects order patch when bound variant is archived', async () => {
    mocks.variantFindByIdAndProductId.mockResolvedValue({
      id: 'v-1',
      product_id: 'p-1',
      sku: 'SKU-1',
      status: 'archived',
    });

    const db = createDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: { remark: 'updated' },
          productId: 'p-1',
          variantId: 'v-1',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('preserves existing bound snapshots during ordinary edits', async () => {
    mocks.findById
      .mockResolvedValueOnce({
        id: 'order-1',
        orderNo: 'SO-1',
        status: 'pending',
        salespersonId: 'sp-1',
        productId: 'p-1',
        variantId: 'v-1',
        quantity: 2,
        currentData: {
          name: 'Frozen Name',
          brand: 'Frozen Brand',
          series: 'Frozen Series',
          sku: 'FROZEN-SKU',
          size: 'Size: M',
          color: 'Black',
          material: 'Leather',
        },
      })
      .mockResolvedValueOnce({
        id: 'order-1',
        orderNo: 'SO-1',
        status: 'pending',
        salespersonId: 'sp-1',
        productId: 'p-1',
        variantId: 'v-1',
        quantity: 2,
        currentData: {
          name: 'Frozen Name',
          brand: 'Frozen Brand',
          series: 'Frozen Series',
          sku: 'FROZEN-SKU',
          size: 'Size: M',
          color: 'Black',
          material: 'Leather',
          remark: 'updated',
        },
      });

    const db = createDetailDb({
      currentOrderRow: { id: 'order-1', status: 'pending', variant_id: 'v-1', quantity: 2, archived_at: null },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: {
            remark: 'updated',
            name: 'Live Rename',
            brand: 'Live Brand',
            sku: 'LIVE-SKU',
          },
          reason: 'ordinary edit',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.productFindById).not.toHaveBeenCalled();
    expect(mocks.variantFindByIdAndProductId).not.toHaveBeenCalled();
    const updateStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('UPDATE orders SET')
    );
    const updatedData = JSON.parse(updateStmt.params[0]);
    expect(updatedData.name).toBe('Frozen Name');
    expect(updatedData.sku).toBe('FROZEN-SKU');
    expect(updatedData.remark).toBe('updated');
  });

  it('normalizes multi-line updates and backfills header binding when collapsed to a single bound line', async () => {
    mocks.findById.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'pending',
      salespersonId: 'sp-1',
      productId: null,
      variantId: null,
      quantity: 5,
      currentData: {},
      lines: [
        { id: 'line-1', productId: 'p-1', variantId: 'v-1', quantity: 2 },
        { id: 'line-2', productId: 'p-2', variantId: 'v-2', quantity: 3 },
      ],
    });

    const db = createDetailDb({
      currentOrderRow: { id: 'order-1', status: 'pending', variant_id: null, quantity: 5, archived_at: null },
      products: [
        {
          id: 'p-1',
          name: 'P',
          brand: 'B',
          series: 'S',
          status: 'active',
          specifications: '{}',
          images: '[]',
          options: '[]',
        },
      ],
      variants: [
        {
          id: 'v-1',
          product_id: 'p-1',
          sku: 'SKU-A',
          status: 'active',
          stock_quantity: 10,
          available_quantity: 10,
        },
      ],
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: {
            lines: [
              {
                productName: 'Line A',
                quantity: 2,
                sku: 'SKU-A',
                productId: 'p-1',
                variantId: 'v-1',
              },
            ],
          },
          reason: 'collapse to one line',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const updateStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('UPDATE orders SET')
    );
    expect(updateStmt.params).toContain('p-1');
    expect(updateStmt.params).toContain('v-1');
  });

  it('allows PATCH /:id status jump with force and reason and rejects without force', async () => {
    const dbNoForce = createDetailDb();
    const app = createApp();
    const noForceRes = await app.request(
      'http://localhost/api/manage/orders/order-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: { status: 'delivered' },
          reason: 'normal edit',
        }),
      },
      { DB: dbNoForce },
      { waitUntil: vi.fn() }
    );
    expect(noForceRes.status).toBe(400);
    expect(dbNoForce.batch).not.toHaveBeenCalled();

    const dbForce = createDetailDb({
      orderLineRows: [{ id: 'l-1', order_id: 'order-1', ordered_qty: 1, shipped_qty: 1, cancelled_qty: 0, line_count: 1 }],
    });
    const forceRes = await app.request(
      'http://localhost/api/manage/orders/order-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: { status: 'delivered' },
          force: true,
          reason: 'backfill legacy order state',
        }),
      },
      { DB: dbForce },
      { waitUntil: vi.fn() }
    );
    expect(forceRes.status).toBe(200);
    expect(dbForce.batch).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'order.update', severity: 'high' })
    );
  });

  it('returns 5-field paymentSummary from getPaymentSummary and injects availableStock onto lines (B-P1-3)', async () => {
    mocks.findActiveById.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1',
      status: 'confirmed',
      salespersonId: 'sp-1',
      unreadByAdmin: false,
      quantity: 3,
      currentData: {},
      lines: [
        { id: 'line-zero', variantId: 'v-zero', orderedQuantity: 2 },
        { id: 'line-pos', variantId: 'v-pos', orderedQuantity: 1 },
        { id: 'line-manual', variantId: null, orderedQuantity: 1 },
      ],
    });
    mocks.paymentGetPaymentSummary.mockResolvedValueOnce({
      paid: 900,
      refunded: 150,
      netPaid: 750,
    });
    mocks.paymentGetOrderAmount.mockResolvedValueOnce(1200);

    const db = createDetailDb({
      variants: [
        { variant_id: 'v-zero', available_stock: 0 },
        { variant_id: 'v-pos', available_stock: 6 },
      ],
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/order-1',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.paymentGetPaymentSummary).toHaveBeenCalledWith('order-1');
    expect(mocks.paymentGetTotalPaid).not.toHaveBeenCalled();

    const body = await res.json();
    expect(body.data.paymentSummary).toEqual({
      orderAmount: 1200,
      totalPaid: 750,
      paid: 900,
      refunded: 150,
      outstanding: 450,
    });
    expect(body.data.lines).toEqual([
      expect.objectContaining({
        id: 'line-zero',
        availableStock: 0,
        currentAvailableStock: 0,
      }),
      expect.objectContaining({
        id: 'line-pos',
        availableStock: 6,
        currentAvailableStock: 6,
      }),
      expect.objectContaining({
        id: 'line-manual',
        availableStock: null,
        currentAvailableStock: null,
      }),
    ]);
  });
});
