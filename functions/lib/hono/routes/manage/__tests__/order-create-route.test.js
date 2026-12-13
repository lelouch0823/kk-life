import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  commandReserve: vi.fn(),
  commandBuildDeleteStatement: vi.fn(),
  commandDeleteRun: vi.fn(async () => ({ meta: { changes: 1 } })),
  commandBuildFinalizeStatement: vi.fn(),
  commandFinalizeRun: vi.fn(async () => ({ meta: { changes: 1 } })),
  validateProductVariantBinding: vi.fn(),
  getSalespersonAccessTokens: vi.fn(),
  invalidateCache: vi.fn(async () => {}),
  ensureOrderFolder: vi.fn(),
  moveFilesToFolder: vi.fn(),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
}));

vi.mock('../../../../../repositories/CommandIdempotencyRepository.js', () => ({
  CommandIdempotencyRepository: vi.fn(() => ({
    reserveCommand: mocks.commandReserve,
    buildDeleteStatement: mocks.commandBuildDeleteStatement,
    buildFinalizeStatement: mocks.commandBuildFinalizeStatement,
  })),
}));

vi.mock('../../../../../api/utils/validation.js', () => ({
  validateProductVariantBinding: mocks.validateProductVariantBinding,
  validateProductVariantBindingsBatch: async (db, bindings, options) =>
    Promise.all(
      (bindings || []).map((binding) =>
        mocks.validateProductVariantBinding(db, binding.productId, binding.variantId, options)
      )
    ),
}));

vi.mock('../../../_shared/route-helpers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getSalespersonAccessTokens: mocks.getSalespersonAccessTokens,
  };
});

vi.mock('../../../middleware/cache.js', () => ({
  invalidateCache: mocks.invalidateCache,
}));

vi.mock('../../_shared/cache-urls.js', () => ({
  getOrderAndSalespersonCacheUrls: vi.fn(() => []),
  getOrderNotificationCacheUrls: vi.fn(() => []),
  getManageOrderCacheUrls: vi.fn(() => []),
}));

vi.mock('../../../../../api/utils/folder-utils.js', () => ({
  ensureOrderFolder: mocks.ensureOrderFolder,
  moveFilesToFolder: mocks.moveFilesToFolder,
}));

vi.mock('../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import createAppRoutes from '../orders/create.js';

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
  app.route('/api/manage/orders', createAppRoutes);
  return app;
}

function createOrderCreateDb({ fileRows = [], onBatch = null } = {}) {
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
          if (sql.includes('FROM files')) return { results: fileRows };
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

describe('manage order create route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
    mocks.validateProductVariantBinding.mockResolvedValue({
      product: null,
      variant: null,
      normalizedProductId: null,
      normalizedVariantId: null,
    });
    mocks.getSalespersonAccessTokens.mockResolvedValue([]);
    mocks.ensureOrderFolder.mockResolvedValue('folder-order-1');
    mocks.moveFilesToFolder.mockResolvedValue(undefined);
  });

  it('archives uploaded files into order folder after creating order', async () => {
    const db = createOrderCreateDb({
      fileRows: [
        { id: 'file-1', folder_id: 'root' },
        { id: 'file-2', folder_id: null },
      ],
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: 'Sample Product',
          salespersonId: 'sales-1',
          quantity: 1,
          fileIds: ['file-1', 'file-2'],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(mocks.ensureOrderFolder).toHaveBeenCalledTimes(1);
    expect(mocks.moveFilesToFolder).toHaveBeenCalledWith(
      expect.anything(),
      ['file-1', 'file-2'],
      'folder-order-1'
    );
  });

  it('skips moving files that already belong to another folder during order creation', async () => {
    const db = createOrderCreateDb({
      fileRows: [
        { id: 'file-staging', folder_id: 'root' },
        { id: 'file-owned', folder_id: 'folder-existing' },
      ],
    });
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: 'Sample Product',
          salespersonId: 'sales-1',
          quantity: 1,
          fileIds: ['file-staging', 'file-owned'],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.moveFilesToFolder).toHaveBeenCalledWith(
      expect.anything(),
      ['file-staging'],
      'folder-order-1'
    );
  });

  it('normalizes multi-line admin create payloads into atomic order + order_lines batch', async () => {
    const db = createOrderCreateDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salespersonId: 'sales-1',
          fileIds: ['file-1'],
          lines: [
            { productName: 'Line A', quantity: 2, sku: 'SKU-A' },
            { productName: 'Line B', quantity: 3, sku: 'SKU-B' },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    const insertOrderStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('INSERT INTO orders')
    );
    expect(insertOrderStmt.params[8]).toBe(5);
    const serializedData = JSON.parse(insertOrderStmt.params[4]);
    expect(serializedData.name).toBe('Line A');
    expect(serializedData.sku).toBe('SKU-A');
    expect(serializedData.lines).toEqual([
      expect.objectContaining({ name: 'Line A', sku: 'SKU-A', quantity: 2 }),
      expect.objectContaining({ name: 'Line B', sku: 'SKU-B', quantity: 3 }),
    ]);
  });

  it('forwards variant binding for ordinary single-line create payloads without explicit lines', async () => {
    mocks.validateProductVariantBinding.mockResolvedValueOnce({
      normalizedProductId: 'p-1',
      normalizedVariantId: 'v-1',
      product: {
        id: 'p-1',
        name: 'Bound Product',
        brand: 'KK',
        category: 'Workflow',
        series: 'S1',
      },
      variant: {
        id: 'v-1',
        sku: 'SKU-V1',
        size: 'L',
        color: 'Black',
        material: 'Cotton',
      },
    });

    const db = createOrderCreateDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: 'Bound Product',
          salespersonId: 'sales-1',
          productId: 'p-1',
          variantId: 'v-1',
          quantity: 2,
          fileIds: [],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    const insertOrderStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('INSERT INTO orders')
    );
    expect(insertOrderStmt.params[8]).toBe(2);
    expect(insertOrderStmt.params[15]).toBe('p-1');
    expect(insertOrderStmt.params[16]).toBe('v-1');
  });

  it('validates every bound line in a multi-line create payload before persisting order lines', async () => {
    mocks.validateProductVariantBinding
      .mockResolvedValueOnce({
        normalizedProductId: 'p-1',
        normalizedVariantId: 'v-1',
        product: { id: 'p-1', name: 'Line A', brand: 'KK', category: 'Workflow', series: 'S1' },
        variant: { id: 'v-1', sku: 'SKU-A', size: 'L', color: 'Black', material: 'Cotton' },
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('variant must be active'), { statusCode: 400 })
      );

    const db = createOrderCreateDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salespersonId: 'sales-1',
          fileIds: [],
          lines: [
            { productName: 'Line A', quantity: 1, productId: 'p-1', variantId: 'v-1' },
            { productName: 'Line B', quantity: 1, productId: 'p-2', variantId: 'v-2' },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.validateProductVariantBinding).toHaveBeenCalledTimes(3);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('embeds confirmed multi-line demand reservations inside the same atomic batch', async () => {
    mocks.validateProductVariantBinding
      .mockResolvedValueOnce({
        normalizedProductId: 'p-1',
        normalizedVariantId: 'v-1',
        product: { id: 'p-1', name: 'Line A', brand: 'KK', category: 'Workflow', series: 'S1' },
        variant: { id: 'v-1', sku: 'SKU-A' },
      })
      .mockResolvedValueOnce({
        normalizedProductId: 'p-2',
        normalizedVariantId: 'v-2',
        product: { id: 'p-2', name: 'Line B', brand: 'KK', category: 'Workflow', series: 'S2' },
        variant: { id: 'v-2', sku: 'SKU-B' },
      })
      .mockResolvedValueOnce({
        normalizedProductId: null,
        normalizedVariantId: null,
        product: null,
        variant: null,
      });

    const db = createOrderCreateDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salespersonId: 'sales-1',
          status: 'confirmed',
          fileIds: [],
          lines: [
            { productName: 'Line A', quantity: 2, productId: 'p-1', variantId: 'v-1' },
            { productName: 'Line B', quantity: 3, productId: 'p-2', variantId: 'v-2' },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(db.executedBatches.length).toBeGreaterThanOrEqual(1);
    const balanceStmts = db.executedBatches[0].filter((s) =>
      String(s?.sql || '').includes('INSERT INTO inventory_balances')
    );
    expect(balanceStmts.length).toBeGreaterThanOrEqual(2);
    expect(balanceStmts.some((s) => s.params.includes('v-1'))).toBe(true);
    expect(balanceStmts.some((s) => s.params.includes('v-2'))).toBe(true);
  });

  it('enqueues order-created side effects through outbox inside the atomic batch', async () => {
    const db = createOrderCreateDb();
    const waitUntil = vi.fn();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: 'Sample Product',
          salespersonId: 'sales-1',
          quantity: 1,
        }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(201);
    const outboxStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('INSERT INTO domain_outbox')
    );
    expect(outboxStmt).toBeTruthy();
    expect(outboxStmt.params).toContain('order_created_by_admin');
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalled();
  });

  it('returns 400 when required order fields are missing', async () => {
    const db = createOrderCreateDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salespersonId: 'sales-1',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('returns 400 when order status is invalid', async () => {
    const db = createOrderCreateDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: 'Sample Product',
          salespersonId: 'sales-1',
          status: 'invalid-status',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it.each(['production', 'shipping', 'arrived', 'fulfilled', 'delivered'])(
    'rejects admin create payloads that start directly in %s',
    async (status) => {
      const db = createOrderCreateDb();
      const app = createApp();
      const res = await app.request(
        'http://localhost/api/manage/orders',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            productName: 'Sample Product',
            salespersonId: 'sales-1',
            status,
          }),
        },
        { DB: db },
        { waitUntil: vi.fn() }
      );

      expect(res.status).toBe(400);
      expect(db.batch).not.toHaveBeenCalled();
    }
  );

  it('preserves manual category snapshot for unbound single-line creates', async () => {
    const db = createOrderCreateDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: 'Manual Product',
          salespersonId: 'sales-1',
          category: 'Manual Category',
          quantity: 1,
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    const insertOrderStmt = db.executedBatches[0].find((s) =>
      String(s?.sql || '').includes('INSERT INTO orders')
    );
    expect(JSON.parse(insertOrderStmt.params[4]).category).toBe('Manual Category');
  });

  it('rejects create order when bound variant is out of stock or archived', async () => {
    const error = Object.assign(new Error('variant must be active'), { statusCode: 400 });
    mocks.validateProductVariantBinding.mockRejectedValueOnce(error);

    const db = createOrderCreateDb();
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productName: 'Sample Product',
          salespersonId: 'sales-1',
          productId: 'p-1',
          variantId: 'v-1',
          quantity: 1,
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('continues order creation when best-effort file archiving fails after atomic commit', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.ensureOrderFolder.mockRejectedValueOnce(new Error('folder unavailable'));
    const db = createOrderCreateDb({
      fileRows: [{ id: 'file-1', folder_id: 'root' }],
    });

    try {
      const app = createApp();
      const res = await app.request(
        'http://localhost/api/manage/orders',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            productName: 'Sample Product',
            salespersonId: 'sales-1',
            quantity: 1,
            fileIds: ['file-1'],
          }),
        },
        { DB: db },
        { waitUntil: vi.fn() }
      );

      expect(res.status).toBe(201);
      expect(db.batch).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
