import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  validateProductVariantBinding: vi.fn(),
  invalidateCache: vi.fn(async () => {}),
  ensureOrderFolder: vi.fn(),
  moveFilesToFolder: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => await next(),
  invalidateCache: mocks.invalidateCache,
}));

vi.mock('../../../../../api/utils/validation.js', () => ({
  validateProductVariantBinding: mocks.validateProductVariantBinding,
  validateProductVariantBindingsBatch: vi.fn(async (db, bindings = [], options = {}) =>
    Promise.all(
      bindings.map((binding) =>
        mocks.validateProductVariantBinding(db, binding.productId, binding.variantId, options)
      )
    )
  ),
}));

vi.mock('../../../../../api/utils/folder-utils.js', () => ({
  ensureOrderFolder: mocks.ensureOrderFolder,
  moveFilesToFolder: mocks.moveFilesToFolder,
}));

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import ordersApp from '../orders.js';

function createApp() {
  const app = new Hono();
  app.use('/api/sales/:token/orders/*', async (c, next) => {
    c.set('salesperson', { id: 'sales-1', name: 'Alice' });
    await next();
  });
  app.route('/api/sales/:token/orders', ordersApp);
  return app;
}

function createOrderCreateDb(fileRows = []) {
  return {
    prepare: vi.fn((sql) => {
      const statement = {
        sql,
        params: [],
        bind: vi.fn((...params) => {
          statement.params = params;
          return statement;
        }),
        all: vi.fn(async () => {
          if (sql.includes('FROM files')) {
            return { results: fileRows };
          }
          return { results: [] };
        }),
        first: vi.fn(async () => null),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      };
      return statement;
    }),
    batch: vi.fn(async (stmts) => stmts.map(() => ({ success: true, meta: { changes: 1 } }))),
  };
}

describe('sales order create route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.validateProductVariantBinding.mockResolvedValue({
      product: null,
      variant: null,
      normalizedProductId: null,
      normalizedVariantId: null,
    });
    mocks.ensureOrderFolder.mockResolvedValue('folder-order-1');
    mocks.moveFilesToFolder.mockResolvedValue(undefined);
  });

  it('archives uploaded files into order folder after creating order', async () => {
    const db = createOrderCreateDb([
      {
        id: 'file-1',
        folder_id: 'root',
        created_by: 'sales-1',
        linked_to_any_order: 0,
        linked_to_target_order: 0,
      },
      {
        id: 'file-2',
        folder_id: null,
        created_by: 'sales-1',
        linked_to_any_order: 0,
        linked_to_target_order: 0,
      },
    ]);
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/token-1/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Sample Product',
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
    expect(mocks.ensureOrderFolder).toHaveBeenCalledWith(expect.anything(), expect.any(String));
    expect(mocks.moveFilesToFolder).toHaveBeenCalledWith(
      expect.anything(),
      ['file-1', 'file-2'],
      'folder-order-1'
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'sales.order.create', domain: 'sales-orders' })
    );
  });

  it('keeps files with existing folder ownership in place (C-R6/C-F4)', async () => {
    const db = createOrderCreateDb([
      {
        id: 'file-owned',
        folder_id: 'folder-product-1',
        created_by: 'sales-1',
        linked_to_any_order: 0,
        linked_to_target_order: 0,
      },
    ]);
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/token-1/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Sample Product',
          quantity: 1,
          fileIds: ['file-owned'],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(mocks.moveFilesToFolder).not.toHaveBeenCalled();
  });
});
