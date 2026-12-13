import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  orderFindById: vi.fn(),
  validateProductVariantBinding: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
  demandBuildSyncStatements: vi.fn(),
  demandRefreshProjections: vi.fn(async () => {}),
}));

vi.mock('../../../../../../repositories/OrderRepository.js', () => ({
  OrderRepository: vi.fn(() => ({
    findById: mocks.orderFindById,
  })),
}));

vi.mock('../../../../../../repositories/ProductRepository.js', () => ({
  ProductRepository: vi.fn(() => ({
    findById: vi.fn(),
  })),
}));

vi.mock('../../../../../../api/utils/validation.js', () => ({
  validateProductVariantBinding: mocks.validateProductVariantBinding,
  validateProductVariantBindingsBatch: vi.fn((db, bindings = [], options = {}) =>
    Promise.all(
      bindings.map((binding) =>
        mocks.validateProductVariantBinding(
          db,
          binding.productId || null,
          binding.variantId ?? null,
          options
        )
      )
    )
  ),
}));

vi.mock('../authz-helpers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    assertAdminFull: vi.fn(async () => {}),
    assertForceStatusTransitionAllowed: vi.fn(async () => {}),
    assertOrderInRequestScope: vi.fn(() => {}),
    assertSalespersonInRequestScope: vi.fn(async () => {}),
  };
});

vi.mock('../../../../../../services/DemandService.js', () => ({
  DemandService: vi.fn(() => ({
    buildSyncStatements: mocks.demandBuildSyncStatements,
    refreshProjectionsByVariantIds: mocks.demandRefreshProjections,
  })),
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

import detailRoutesApp from '../detail/index.js';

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
  app.route('/api/manage/orders', detailRoutesApp);
  return app;
}

function createAtomicDetailDb({ currentOrderRow = null, orderLineRows = [], onBatch = null } = {}) {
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
          return { results: [] };
        }),
        first: vi.fn(async () => {
          if (sql.includes('SELECT id, archived_at FROM orders') || sql.includes('SELECT archived_at FROM orders')) {
            return { id: currentOrderRow?.id || 'o-1', archived_at: null };
          }
          if (sql.includes('FROM orders WHERE id = ?')) {
            return (
              currentOrderRow || {
                id: 'o-1',
                status: 'pending',
                variant_id: 'v-old',
                quantity: 1,
                archived_at: null,
              }
            );
          }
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

describe('manage order detail update demand sync (atomic batch)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'pending',
      quantity: 1,
      variantId: 'v-old',
      productId: 'p-1',
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
    });
    mocks.validateProductVariantBinding.mockResolvedValue({
      product: null,
      variant: null,
      normalizedProductId: null,
      normalizedVariantId: null,
    });
    mocks.demandBuildSyncStatements.mockReturnValue({
      statements: [],
      affectedVariantIds: [],
    });
  });

  it('clears variantId and computes demand sync transitions when admin unbinds a product', async () => {
    const db = createAtomicDetailDb({
      currentOrderRow: { id: 'o-1', status: 'pending', variant_id: 'v-old', quantity: 1, archived_at: null },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'unbind',
          productId: null,
          variantId: null,
          updates: { remark: 'manual order now' },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(1);
    const updateStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('UPDATE orders SET')
    );
    expect(updateStmt.sql).toContain('product_id = ?');
    expect(updateStmt.sql).toContain('variant_id = ?');
    expect(mocks.demandBuildSyncStatements).toHaveBeenCalledTimes(1);
  });

  it('unbinds header variant when a single bound order line is rewritten as manual', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'pending',
      quantity: 1,
      variantId: 'v-old',
      productId: 'p-1',
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
      lines: [{ id: 'line-1', productId: 'p-1', variantId: 'v-old', quantity: 1 }],
    });

    const db = createAtomicDetailDb({
      currentOrderRow: { id: 'o-1', status: 'pending', variant_id: 'v-old', quantity: 1, archived_at: null },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'rewrite bound line as manual',
          updates: {
            lines: [{ productName: 'Manual A', quantity: 1, sku: 'SKU-MANUAL' }],
          },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(mocks.demandBuildSyncStatements).toHaveBeenCalledTimes(1);
  });

  it('emits a single net-delta demand adjustment (+2) when admin changes quantity on a confirmed order (ORD-02)', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'confirmed',
      quantity: 1,
      variantId: 'v-old',
      productId: 'p-1',
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
    });

    const db = createAtomicDetailDb({
      currentOrderRow: { id: 'o-1', status: 'confirmed', variant_id: 'v-old', quantity: 1, archived_at: null },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'quantity changed',
          updates: { quantity: 3 },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.demandBuildSyncStatements).toHaveBeenCalledTimes(1);
    const [transitions] = mocks.demandBuildSyncStatements.mock.calls[0];
    expect(transitions).toEqual([
      expect.objectContaining({
        orderId: 'o-1',
        variantId: 'v-old',
        reservedDelta: 2,
        fromStatus: 'confirmed',
        toStatus: 'confirmed',
      }),
    ]);
  });

  it('builds single-batch demand transition for confirmed multi-line rewrite without fake void', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'pending',
      quantity: 2,
      variantId: null,
      productId: null,
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
      lines: [
        { id: 'line-old-1', productId: 'p-1', variantId: 'v-1', quantity: 1 },
        { id: 'line-old-2', productId: 'p-1', variantId: 'v-1', quantity: 1 },
      ],
    });
    mocks.validateProductVariantBinding.mockImplementation(async (_db, productId, variantId) => ({
      product: null,
      variant: null,
      normalizedProductId: productId,
      normalizedVariantId: variantId,
    }));

    const db = createAtomicDetailDb({
      currentOrderRow: { id: 'o-1', status: 'pending', variant_id: null, quantity: 2, archived_at: null },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'confirm same variant multiline rewrite',
          updates: {
            status: 'confirmed',
            lines: [
              { name: 'Line A', quantity: 1, productId: 'p-1', variantId: 'v-1' },
              { name: 'Line B', quantity: 2, productId: 'p-1', variantId: 'v-1' },
            ],
          },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const [transitions] = mocks.demandBuildSyncStatements.mock.calls[0];
    expect(transitions).toEqual([
      expect.objectContaining({
        orderId: 'o-1',
        variantId: 'v-1',
        reservedDelta: 3,
        fromStatus: 'pending',
        toStatus: 'confirmed',
      }),
    ]);
  });

  it('rejects binding edits when admin changes a confirmed order', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'confirmed',
      quantity: 1,
      variantId: 'v-old',
      productId: 'p-1',
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
    });

    const db = createAtomicDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'unbind confirmed',
          productId: null,
          variantId: null,
          updates: { remark: 'manual order now' },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('rejects quantity edits when admin changes a shipping order', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'shipping',
      quantity: 1,
      variantId: 'v-old',
      productId: 'p-1',
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
    });

    const db = createAtomicDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'quantity changed in shipping',
          updates: { quantity: 3 },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('rejects multi-line updates when any line has an invalid product binding', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'pending',
      quantity: 2,
      variantId: null,
      productId: null,
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
      lines: [],
    });
    mocks.validateProductVariantBinding.mockImplementation(async (_db, productId, variantId) => {
      if (productId === 'p-bad' && variantId === 'v-bad') {
        throw new Error('variantId does not belong to productId');
      }
      return {
        product: null,
        variant: null,
        normalizedProductId: productId,
        normalizedVariantId: variantId,
      };
    });

    const db = createAtomicDetailDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'reshape lines with invalid binding',
          updates: {
            lines: [
              { name: 'Line A', quantity: 1, productId: 'p-1', variantId: 'v-1' },
              { name: 'Line B', quantity: 1, productId: 'p-bad', variantId: 'v-bad' },
            ],
          },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(500);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('hydrates binding snapshot fields from variant options during admin rebind', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'pending',
      quantity: 1,
      variantId: null,
      productId: null,
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
    });
    mocks.validateProductVariantBinding.mockResolvedValue({
      product: {
        id: 'p-1',
        status: 'active',
        name: 'Hydrated Tee',
        brand: 'ACME',
        category: 'Outerwear',
        series: 'S1',
        dimension_map: {
          'dim-color': 'Color',
          'dim-material': 'Material',
          'dim-size': 'Size',
        },
      },
      variant: {
        id: 'v-1',
        sku: 'SKU-RED-M',
        options_values: {
          'dim-color': 'Red',
          'dim-material': 'Cotton',
          'dim-size': 'M',
        },
      },
      normalizedProductId: 'p-1',
      normalizedVariantId: 'v-1',
    });

    const db = createAtomicDetailDb({
      currentOrderRow: { id: 'o-1', status: 'pending', variant_id: null, quantity: 1, archived_at: null },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'bind hydrated variant',
          productId: 'p-1',
          variantId: 'v-1',
          updates: { remark: 'manual order now' },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const updateStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('UPDATE orders SET')
    );
    const updatedData = JSON.parse(updateStmt.params[0]);
    expect(updatedData).toEqual(
      expect.objectContaining({
        category: 'Outerwear',
        sku: 'SKU-RED-M',
        color: 'Red',
        material: 'Cotton',
        size: 'Size: M',
      })
    );
  });

  it('forwards salesperson reassignment through atomic admin order update', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'pending',
      quantity: 1,
      variantId: null,
      productId: null,
      salespersonId: 'sp-1',
      currentData: { name: 'A' },
    });

    const db = createAtomicDetailDb({
      currentOrderRow: { id: 'o-1', status: 'pending', variant_id: null, quantity: 1, archived_at: null },
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: 'reassign salesperson',
          updates: { salespersonId: 'sp-2' },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const updateStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('UPDATE orders SET')
    );
    expect(updateStmt.sql).toContain('salesperson_id = ?');
    expect(updateStmt.params).toContain('sp-2');
  });

  it('enforces expectedUpdatedAt CAS inside single atomic batch and returns 409 on conflict', async () => {
    mocks.orderFindById.mockResolvedValue({
      id: 'o-1',
      orderNo: 'SO-1',
      status: 'pending',
      quantity: 1,
      variantId: null,
      productId: null,
      salespersonId: 'sp-1',
      updatedAt: 1710000000000,
      currentData: { name: 'A' },
    });
    const db = createAtomicDetailDb({
      currentOrderRow: { id: 'o-1', status: 'pending', variant_id: null, quantity: 1, archived_at: null },
      onBatch: async () => {
        throw new Error('D1_ERROR: malformed JSON');
      },
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/o-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedUpdatedAt: 1710000000000,
          updates: { remark: 'raced patch' },
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(409);
  });
});
