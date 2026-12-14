// @vitest-environment node
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  createAuditRuntimeHarness,
  expectDeclaredRouteToMatchRuntimeEvent,
} from './audit-runtime-test-utils.js';

/**
 * 已具备真实运行时审计事件对齐测试的 runtimeAssertionLevel='runtime' 路由清单。
 * 与 scripts/qa/__tests__/audit-coverage-consistency.test.js 联动，强制 100% 闭环覆盖：
 * 任何新增 runtime 声明若未在此登记并真实执行通过，门禁立即失败。
 */
export const COVERED_RUNTIME_AUDIT_ROUTES = Object.freeze([
  'functions/lib/hono/routes/manage/backups.js::POST /',
  'functions/lib/hono/routes/manage/backups.js::POST /:filename/restore',
  'functions/lib/hono/routes/manage/orders/create.js::POST /',
  'functions/lib/hono/routes/sales/files.js::POST /upload',
  'functions/lib/hono/routes/manage/audit-replay.js::POST /dry-run',
  'functions/lib/hono/routes/manage/audit-replay.js::POST /execute',
  'functions/lib/hono/routes/manage/webhooks.js::POST /',
  'functions/lib/hono/routes/manage/webhooks.js::PUT /:id',
  'functions/lib/hono/routes/manage/webhooks.js::DELETE /:id',
  'functions/lib/hono/routes/manage/webhooks.js::POST /:id/test',
]);

const executedRuntimeAuditRoutes = new Set();

afterEach(() => {
  vi.doUnmock('../../../authz/index.js');
  vi.resetModules();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

afterAll(() => {
  expect([...executedRuntimeAuditRoutes].sort()).toEqual([...COVERED_RUNTIME_AUDIT_ROUTES].sort());
});

describe('audit runtime alignment', () => {
  it('matches manage backup create runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (_c, next) => next(),
    }));
    vi.doMock('../../../../api/utils/backup-utils.js', () => ({
      performStreamingBackup: vi.fn(async () => ({
        filename: 'backup-1.zip',
        key: 'backup-1.zip',
      })),
    }));

    const mod = await import('../../routes/manage/backups.js');
    const route = mod.default;
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.route('/api/manage/backups', route);

    const res = await app.request(
      'http://localhost/api/manage/backups',
      { method: 'POST' },
      { ...harness.env, R2_BACKUP_BUCKET: {} },
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add('functions/lib/hono/routes/manage/backups.js::POST /');
  });

  it('matches manage backup restore runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (c, next) => {
        c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin', isOwner: true });
        await next();
      },
    }));
    vi.doMock('../../../../services/BackupRestoreService.js', () => ({
      BackupRestoreService: vi.fn(() => ({
        validateBackup: vi.fn(async () => ({
          allowed: true,
          filename: 'backup-2026-04-01.sql.gz',
          size: 1024,
        })),
        executeRestore: vi.fn(async () => ({
          filename: 'backup-2026-04-01.sql.gz',
          status: 'prepared',
        })),
      })),
    }));

    const mod = await import('../../routes/manage/backups.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/:filename/restore'
    );
    const harness = createAuditRuntimeHarness({
      prepare: (sql) => {
        if (sql.includes('FROM users') && sql.includes('is_owner')) {
          return {
            bind: () => ({
              first: async () => ({
                id: 'admin-1',
                is_owner: 1,
                is_active: 1,
                has_global_admin: 1,
              }),
            }),
          };
        }
        return null;
      },
    });
    const app = new Hono();
    app.route('/api/manage/backups', mod.default);

    const res = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-01.sql.gz/restore',
      { method: 'POST' },
      { ...harness.env, R2_BACKUP_BUCKET: {} },
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add(
      'functions/lib/hono/routes/manage/backups.js::POST /:filename/restore'
    );
  });

  it('matches manage order create runtime event to its declaration', async () => {
    vi.doMock('../../routes/manage/orders/create-order.js', () => ({
      createManagedOrder: vi.fn(async () => ({ id: 'order-1', orderNo: 'SO-1' })),
      publishOrderCreatedByAdmin: vi.fn(async () => undefined),
    }));
    const mod = await import('../../routes/manage/orders/create.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.use('/api/manage/orders/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin' });
      await next();
    });
    app.route('/api/manage/orders', mod.default);

    const res = await app.request(
      'http://localhost/api/manage/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ salespersonId: 'sales-1', productName: 'Test Product' }),
      },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(201);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add('functions/lib/hono/routes/manage/orders/create.js::POST /');
  });

  it('matches sales file upload runtime event to its declaration', async () => {
    vi.doMock('../../../../api/utils/file-utils.js', () => ({
      storeFile: vi.fn(async () => ({ id: 'file-1', name: 'proof.png', instantUpload: false })),
    }));
    vi.doMock('../../../../api/utils/folder-utils.js', () => ({
      ensureOrderFolder: vi.fn(async () => 'folder-order-1'),
    }));

    const mod = await import('../../routes/sales/files.js');
    const declaration = mod.auditRouteDeclarations[0];
    const harness = createAuditRuntimeHarness({
      prepare(sql) {
        if (sql.includes('SELECT order_no FROM orders')) {
          return {
            bind: () => ({
              first: async () => ({ order_no: 'SO-1' }),
            }),
          };
        }
        return harness.createStatement(sql);
      },
    });
    const app = new Hono();
    app.use('/api/sales/:token/*', async (c, next) => {
      c.set('salesperson', { id: 'sales-1', name: 'Alice' });
      await next();
    });
    app.route('/api/sales/:token/files', mod.default);

    const formData = new FormData();
    formData.append('file', new Blob(['img'], { type: 'image/png' }), 'proof.png');
    const res = await app.request(
      'http://localhost/api/sales/token-1/files/upload?orderId=order-1',
      { method: 'POST', body: formData },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add('functions/lib/hono/routes/sales/files.js::POST /upload');
  }, 15000);

  it('matches v1 webhook create runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (c, next) => {
        c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
        await next();
      },
    }));
    vi.doMock('../../../../repositories/WebhookRepository.js', () => ({
      WebhookRepository: vi.fn(() => ({
        create: vi.fn(async () => ({ id: 'wh_1', url: 'https://example.com/hook' })),
        listAll: vi.fn(async () => []),
        getById: vi.fn(async () => null),
      })),
    }));
    vi.doMock('../../../../services/DomainEventCatalog.js', () => ({
      DOMAIN_EVENT_CATALOG: {
        order_created_by_admin: { version: 1, consumers: ['webhook'] },
      },
    }));

    const mod = await import('../../routes/v1/webhooks.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.route('/api/v1/webhooks', mod.default);

    const res = await app.request(
      'http://localhost/api/v1/webhooks',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/hook', events: ['order_created_by_admin'] }),
      },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(201);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add('functions/lib/hono/routes/manage/webhooks.js::POST /');
  });

  it('matches manage order batch update runtime event to its declaration', async () => {
    vi.doMock('../../routes/manage/orders/authz-helpers.js', () => ({
      assertForceStatusTransitionAllowed: vi.fn(async () => {}),
      assertOrderInRequestScope: vi.fn(() => {}),
      assertSalespersonInRequestScope: vi.fn(async () => {}),
    }));
    vi.doMock('../../../../../repositories/OrderRepository.js', () => ({
      OrderRepository: vi.fn(() => ({
        batchUpdateStatus: vi.fn(async () => undefined),
      })),
    }));
    vi.doMock('../../../../../api/utils/order-state-machine.js', () => ({
      canTransitionOrderStatus: vi.fn(() => true),
    }));
    vi.doMock('../../routes/manage/orders/error-helpers.js', () => ({
      isInsufficientStockError: vi.fn(() => false),
      isInvalidStatusTransitionError: vi.fn(() => false),
    }));
    vi.doMock('../../../../services/DomainOutboxPublisher.js', () => ({
      DomainOutboxPublisher: vi.fn(() => ({
        publish: vi.fn(async () => []),
      })),
    }));
    vi.doMock('../../../../api/cron/outbox.js', () => ({
      runOutboxPoller: vi.fn(async () => {}),
    }));

    const mod = await import('../../routes/manage/orders/create.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/batch'
    );
    const harness = createAuditRuntimeHarness({
      prepare(sql) {
        if (sql.includes('SELECT id, order_no')) {
          return {
            bind: () => ({
              all: async () => ({
                results: [
                  { id: 'order-1', order_no: 'SO-1', salesperson_id: null, status: 'pending' },
                ],
              }),
            }),
          };
        }
        return harness.createStatement(sql);
      },
    });
    const app = new Hono();
    app.use('/api/manage/orders/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin' });
      await next();
    });
    app.route('/api/manage/orders', mod.default);

    const res = await app.request(
      'http://localhost/api/manage/orders/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['order-1'], action: 'status', value: 'confirmed' }),
      },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
  });

  it('matches v1 webhook update runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (c, next) => {
        c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
        await next();
      },
    }));
    vi.doMock('../../../../repositories/WebhookRepository.js', () => ({
      WebhookRepository: vi.fn(() => ({
        getById: vi.fn(async () => ({ id: 'wh_1', url: 'https://example.com/hook' })),
        getByIdWithSecret: vi.fn(async () => ({
          id: 'wh_1',
          url: 'https://example.com/hook',
          events: [],
          secret: null,
          headers: {},
          enabled: true,
        })),
        update: vi.fn(async () => ({ id: 'wh_1', url: 'https://example.com/hook' })),
        listAll: vi.fn(async () => []),
      })),
    }));
    vi.doMock('../../../../services/DomainEventCatalog.js', () => ({
      DOMAIN_EVENT_CATALOG: {},
    }));

    const mod = await import('../../routes/v1/webhooks.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'PUT' && item.path === '/:id'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.route('/api/v1/webhooks', mod.default);

    const res = await app.request(
      'http://localhost/api/v1/webhooks/wh_1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/hook', enabled: true }),
      },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add('functions/lib/hono/routes/manage/webhooks.js::PUT /:id');
  });

  it('matches audit replay dry-run runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (c, next) => {
        c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
        await next();
      },
    }));
    vi.doMock('../../../../services/OutboxReplayService.js', () => ({
      OutboxReplayService: vi.fn(() => ({
        dryRun: vi.fn(async () => ({ runId: 'replay-1', dryRun: true })),
        executeReplay: vi.fn(async () => ({ runId: 'replay-2', dryRun: false })),
      })),
    }));

    const mod = await import('../../routes/manage/audit-replay.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/dry-run'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.use('/api/manage/audit-replay/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
      await next();
    });
    app.route('/api/manage/audit-replay', mod.default);

    const res = await app.request(
      'http://localhost/api/manage/audit-replay/dry-run',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopeType: 'event',
          scopeId: 'evt-1',
          consumerName: 'notification',
        }),
      },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add(
      'functions/lib/hono/routes/manage/audit-replay.js::POST /dry-run'
    );
  });

  it('matches audit replay execute runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (c, next) => {
        c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
        await next();
      },
    }));
    vi.doMock('../../../authz/index.js', async () => {
      const actual = await vi.importActual('../../../authz/index.js');
      return {
        ...actual,
        evaluateActionPermission: vi.fn(async () => true),
      };
    });
    vi.doMock('../../../../services/OutboxReplayService.js', () => ({
      OutboxReplayService: vi.fn(() => ({
        dryRun: vi.fn(async () => ({ runId: 'replay-1', dryRun: true })),
        executeReplay: vi.fn(async () => ({ runId: 'replay-2', dryRun: false })),
      })),
    }));

    const mod = await import('../../routes/manage/audit-replay.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/execute'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.use('/api/manage/audit-replay/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
      await next();
    });
    app.route('/api/manage/audit-replay', mod.default);

    const res = await app.request(
      'http://localhost/api/manage/audit-replay/execute',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopeType: 'event',
          scopeId: 'evt-1',
          consumerName: 'notification',
        }),
      },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add(
      'functions/lib/hono/routes/manage/audit-replay.js::POST /execute'
    );
  });

  it('matches purchase order receipt reversal runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (c, next) => {
        c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
        await next();
      },
    }));
    vi.doMock('../../../../services/OrderProcurementReceiptReversalService.js', () => ({
      OrderProcurementReceiptReversalService: vi.fn(() => ({
        reverseReceipt: vi.fn(async () => ({
          purchase_order_id: 'po-1',
          receipt_id: 'receipt-1',
          reversal_qty: 2,
        })),
      })),
    }));
    vi.doMock('../../../../repositories/PurchaseOrderRepository.js', () => ({
      PurchaseOrderRepository: vi.fn(() => ({
        findById: vi.fn(async () => ({ id: 'po-1', status: 'ordered', items: [] })),
        addItems: vi.fn(),
        updateItem: vi.fn(),
        removeItem: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        list: vi.fn(async () => ({ items: [], total: 0 })),
        getStats: vi.fn(async () => ({})),
      })),
    }));
    vi.doMock('../../../../services/PurchaseOrderService.js', () => ({
      PurchaseOrderService: vi.fn(() => ({
        updateStatus: vi.fn(async () => ({ success: true })),
        getSuggestions: vi.fn(async () => []),
        createFromOrders: vi.fn(),
        allocateCosts: vi.fn(),
      })),
    }));
    vi.doMock('../../../../services/OrderProcurementDomainService.js', () => ({
      OrderProcurementDomainService: vi.fn(() => ({
        recordPurchaseOrderReceipts: vi.fn(async () => ({
          purchase_order_id: 'po-1',
          receipt_count: 1,
        })),
      })),
    }));
    vi.doMock('../../middleware/cache.js', () => ({
      withCache: () => async (_c, next) => next(),
    }));
    vi.doMock('../../routes/manage/_shared/cache-urls.js', async () => {
      const actual = await vi.importActual('../../routes/manage/_shared/cache-urls.js');
      return {
        ...actual,
        getPurchaseOrderCacheUrls: vi.fn(() => []),
        getOrderAnalyticsCacheUrls: vi.fn(() => []),
      };
    });

    const mod = await import('../../routes/manage/purchase-orders/index.js');
    const receiptsMod = await import('../../routes/manage/purchase-orders/receipts.js');
    const declaration = receiptsMod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/:id/receipts/:receiptId/reversal'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.use('/api/manage/purchase-orders/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
      await next();
    });
    app.route('/api/manage/purchase-orders', mod.default);

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts/receipt-1/reversal',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'rollback' }),
      },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(201);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
  });

  it('matches v1 webhook delete runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (c, next) => {
        c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
        await next();
      },
    }));
    vi.doMock('../../../../repositories/WebhookRepository.js', () => ({
      WebhookRepository: vi.fn(() => ({
        getById: vi.fn(async () => ({ id: 'wh_1', url: 'https://example.com/hook' })),
        delete: vi.fn(async () => true),
        listAll: vi.fn(async () => []),
      })),
    }));
    vi.doMock('../../../../services/DomainEventCatalog.js', () => ({
      DOMAIN_EVENT_CATALOG: {},
    }));

    const mod = await import('../../routes/v1/webhooks.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'DELETE' && item.path === '/:id'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.route('/api/v1/webhooks', mod.default);

    const res = await app.request(
      'http://localhost/api/v1/webhooks/wh_1',
      { method: 'DELETE' },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add('functions/lib/hono/routes/manage/webhooks.js::DELETE /:id');
  });

  it('matches manage webhook test runtime event to its declaration', async () => {
    vi.doMock('../../middleware/auth.js', () => ({
      requirePermission: () => async (c, next) => {
        c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin' });
        await next();
      },
    }));
    vi.doMock('../../../../repositories/WebhookRepository.js', () => ({
      WebhookRepository: vi.fn(() => ({
        getByIdWithSecret: vi.fn(async () => ({
          id: 'wh_1',
          url: 'https://example.com/hook',
          secret: 'whsec_test_123',
          headers: {},
          events: ['order_created_by_admin'],
          enabled: true,
        })),
        logDelivery: vi.fn(async () => undefined),
      })),
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok', { status: 200 }))
    );

    const mod = await import('../../routes/manage/webhooks.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/:id/test'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.route('/api/manage/webhooks', mod.default);

    const res = await app.request(
      'http://localhost/api/manage/webhooks/wh_1/test',
      { method: 'POST' },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(200);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
    executedRuntimeAuditRoutes.add(
      'functions/lib/hono/routes/manage/webhooks.js::POST /:id/test'
    );
  });

  it('records denied write attempts through requirePermission runtime path', async () => {
    vi.doUnmock('../../middleware/auth.js');
    const { requirePermission } = await import('../../middleware/auth.js');
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.post('/api/manage/secure', requirePermission('files:write'), (c) =>
      c.json({ success: true })
    );

    const res = await app.request(
      'http://localhost/api/manage/secure',
      { method: 'POST' },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(401);
    await harness.flush();
    const event = harness.getLastEvent();
    expect(event.result).toBe('denied');
    expect(event.action).toBe('secure.post.unauthorized');
  });

  it('records failed write attempts through the global error handler runtime path', async () => {
    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.onError(errorHandler);
    app.post('/api/manage/failing', () => {
      throw new Error('boom');
    });

    const res = await app.request(
      'http://localhost/api/manage/failing',
      { method: 'POST' },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(500);
    await harness.flush();
    const event = harness.getLastEvent();
    expect(event.result).toBe('failed');
    expect(event.action).toBe('failing.post.failed');
  });

  it('matches sales order create runtime event to its declaration', async () => {
    vi.doMock('../../../../services/OrderCreationService.js', () => ({
      OrderCreationService: vi.fn(() => ({
        prepareCreateOrder: vi.fn(async () => ({
          normalizedLines: [{ productId: null, variantId: null }],
          primaryLine: { productId: null, variantId: null },
          bindingSnapshot: {
            name: 'Product',
            brand: '',
            category: '',
            series: '',
            sku: '',
            size: '',
            color: '',
            material: '',
          },
          totalQuantity: 1,
          effectiveVariantId: null,
        })),
        syncDemand: vi.fn(async () => undefined),
        archiveFiles: vi.fn(async () => undefined),
        publishEvents: vi.fn(async () => []),
        // F6：主图回填解析（服务契约扩展）
        resolveBoundMainImageFileId: vi.fn(async () => null),
      })),
    }));
    vi.doMock('../../../../api/cron/outbox.js', () => ({
      runOutboxPoller: vi.fn(async () => {}),
    }));
    vi.doMock('../../../../_shared/utils.js', async () => {
      const actual = await vi.importActual('../../../../_shared/utils.js');
      return {
        ...actual,
        generateId: vi.fn(() => 'order-1'),
        generateOrderNo: vi.fn(() => 'SO-1'),
      };
    });

    const mod = await import('../../routes/sales/orders.js');
    const declaration = mod.auditRouteDeclarations.find(
      (item) => item.method === 'POST' && item.path === '/'
    );
    const harness = createAuditRuntimeHarness();
    const app = new Hono();
    app.use('/api/sales/:token/orders/*', async (c, next) => {
      c.set('salesperson', { id: 'sales-1', name: 'Alice' });
      await next();
    });
    app.route('/api/sales/:token/orders', mod.default);

    const res = await app.request(
      'http://localhost/api/sales/token-1/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Product',
          quantity: 1,
          fileIds: [],
          productId: null,
          variantId: null,
        }),
      },
      harness.env,
      harness.executionCtx
    );

    expect(res.status).toBe(201);
    await harness.flush();
    expectDeclaredRouteToMatchRuntimeEvent(declaration, harness.getLastEvent(), {
      result: 'success',
    });
  });
});
