import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { BadRequestError } from '../../../errors.js';

const mocks = vi.hoisted(() => ({
  repoFindById: vi.fn(),
  repoFindItemById: vi.fn(),
  repoCreate: vi.fn(),
  repoUpdate: vi.fn(),
  repoAddItems: vi.fn(),
  repoDeleteIfEmptyDraft: vi.fn(),
  repoFindActiveBindingsByPreOrderIds: vi.fn(),
  repoUpdateItem: vi.fn(),
  repoRemoveItem: vi.fn(),
  serviceUpdateStatus: vi.fn(),
  serviceCreateManual: vi.fn(),
  serviceCreateFromOrders: vi.fn(),
  serviceAllocateCosts: vi.fn(),
  domainRecordReceipts: vi.fn(),
  reversalReverseReceipt: vi.fn(),
  shortageCloseShortages: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  scheduleCacheInvalidation: vi.fn(),
  randomUUID: vi.fn(),
  publish: vi.fn(async () => []),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
  commandReserve: vi.fn(),
  commandBuildDeleteStatement: vi.fn(),
  commandDeleteRun: vi.fn(async () => ({ meta: { changes: 1 } })),
  commandBuildFinalizeStatement: vi.fn(),
  commandFinalizeRun: vi.fn(async () => ({ meta: { changes: 1 } })),
}));

vi.mock('../../../../../repositories/PurchaseOrderRepository.js', () => ({
  PurchaseOrderRepository: vi.fn(() => ({
    findById: mocks.repoFindById,
    findItemById: mocks.repoFindItemById,
    create: mocks.repoCreate,
    update: mocks.repoUpdate,
    addItems: mocks.repoAddItems,
    deleteIfEmptyDraft: mocks.repoDeleteIfEmptyDraft,
    findActiveBindingsByPreOrderIds: mocks.repoFindActiveBindingsByPreOrderIds,
    updateItem: mocks.repoUpdateItem,
    removeItem: mocks.repoRemoveItem,
    list: vi.fn(async () => ({ items: [], total: 0, page: 1, limit: 20 })),
    getStats: vi.fn(async () => ({})),
  })),
}));

vi.mock('../../../../../repositories/CommandIdempotencyRepository.js', () => ({
  CommandIdempotencyRepository: vi.fn(() => ({
    reserveCommand: mocks.commandReserve,
    buildDeleteStatement: mocks.commandBuildDeleteStatement,
    buildFinalizeStatement: mocks.commandBuildFinalizeStatement,
  })),
}));

vi.mock('../../../../../services/PurchaseOrderService.js', () => ({
  PurchaseOrderService: vi.fn(() => ({
    updateStatus: mocks.serviceUpdateStatus,
    getSuggestions: vi.fn(async () => []),
    createManual: mocks.serviceCreateManual,
    createFromOrders: mocks.serviceCreateFromOrders,
    allocateCosts: mocks.serviceAllocateCosts,
  })),
}));

vi.mock('../../../../../services/OrderProcurementDomainService.js', () => ({
  OrderProcurementDomainService: vi.fn(() => ({
    recordPurchaseOrderReceipts: mocks.domainRecordReceipts,
  })),
}));

vi.mock('../../../../../services/OrderProcurementReceiptReversalService.js', () => ({
  OrderProcurementReceiptReversalService: vi.fn(() => ({
    reverseReceipt: mocks.reversalReverseReceipt,
  })),
}));

vi.mock('../../../../../services/PurchaseOrderShortageClosureService.js', () => ({
  PurchaseOrderShortageClosureService: vi.fn(() => ({
    closeShortages: mocks.shortageCloseShortages,
  })),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => next(),
}));

vi.mock('../../_shared/cache-urls.js', () => ({
  getPurchaseOrderCacheUrls: vi.fn(() => []),
  getOrderAnalyticsCacheUrls: vi.fn(() => []),
}));

vi.mock('../../../_shared/route-helpers.js', () => ({
  requireEntity: async (promise, onNotFound) => {
    const entity = await promise;
    if (!entity) throw onNotFound();
    return entity;
  },
  scheduleCacheInvalidation: mocks.scheduleCacheInvalidation,
}));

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

vi.mock('../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import purchaseOrdersApp from '../purchase-orders/index.js';

function createDb({
  variantRows = [],
  orderRows = [],
  orderLineRows = [],
  poBindingRows = [],
} = {}) {
  return {
    prepare: vi.fn((sql) => ({
      bind: vi.fn(() => ({
        all: vi.fn(async () => {
          if (sql.includes('FROM product_variants')) return { results: variantRows };
          if (sql.includes('FROM orders')) return { results: orderRows };
          if (sql.includes('FROM order_lines')) return { results: orderLineRows };
          if (sql.includes('FROM purchase_order_items poi')) return { results: poBindingRows };
          return { results: [] };
        }),
        first: vi.fn(async () => {
          if (sql.includes('SELECT id FROM purchase_orders WHERE id = ?')) {
            return { id: 'po-1' };
          }
          return null;
        }),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      })),
    })),
  };
}

function normalizeScalarFingerprintValue(value) {
  if (value == null || value === '') return null;
  return String(value);
}

function normalizeNumericFingerprintValue(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function buildCreateFingerprintForTest(body = {}) {
  return JSON.stringify({
    remark: normalizeScalarFingerprintValue(body.remark),
    currency: normalizeScalarFingerprintValue(body.currency),
    allocation_method: normalizeScalarFingerprintValue(body.allocation_method),
    estimated_shipping_cost: normalizeNumericFingerprintValue(body.estimated_shipping_cost),
    estimated_tariff_cost: normalizeNumericFingerprintValue(body.estimated_tariff_cost),
    items: [...(Array.isArray(body.items) ? body.items : [])]
      .map((item = {}) => ({
        product_id: normalizeScalarFingerprintValue(item.product_id),
        variant_id: normalizeScalarFingerprintValue(item.variant_id),
        pre_order_id: normalizeScalarFingerprintValue(item.pre_order_id),
        order_line_id: normalizeScalarFingerprintValue(item.order_line_id),
        quantity: normalizeNumericFingerprintValue(item.quantity),
        unit_cost: normalizeNumericFingerprintValue(item.unit_cost),
      }))
      .sort((left, right) => {
        const keys = ['product_id', 'variant_id', 'pre_order_id', 'order_line_id'];
        for (const key of keys) {
          const compare = String(left[key] || '').localeCompare(String(right[key] || ''));
          if (compare !== 0) return compare;
        }

        const quantityCompare = Number(left.quantity || 0) - Number(right.quantity || 0);
        if (quantityCompare !== 0) return quantityCompare;
        return Number(left.unit_cost || 0) - Number(right.unit_cost || 0);
      }),
  });
}

function buildCreateFromOrdersFingerprintForTest(orderIds = [], body = {}) {
  return JSON.stringify({
    order_ids: [...new Set((Array.isArray(orderIds) ? orderIds : []).filter(Boolean))].sort(),
    remark: normalizeScalarFingerprintValue(body.remark),
    allocation_method: normalizeScalarFingerprintValue(body.allocation_method),
    estimated_shipping_cost: normalizeNumericFingerprintValue(body.estimated_shipping_cost),
    estimated_tariff_cost: normalizeNumericFingerprintValue(body.estimated_tariff_cost),
  });
}

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/purchase-orders/*', async (c, next) => {
    c.set('user', { id: 'admin-1', role: 'admin', permissions: ['products:manage'] });
    await next();
  });
  app.route('/api/manage/purchase-orders', purchaseOrdersApp);
  return app;
}

describe('manage purchase-orders routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => mocks.randomUUID());
    mocks.randomUUID.mockReturnValue('generated-idempotency-key');
    mocks.commandReserve.mockResolvedValue({
      existing: false,
      ownsReservation: true,
      record: { command_id: 'cmd-1' },
    });
    mocks.commandBuildDeleteStatement.mockReturnValue({
      run: mocks.commandDeleteRun,
    });
    mocks.commandBuildFinalizeStatement.mockReturnValue({
      run: mocks.commandFinalizeRun,
    });
    mocks.repoFindById.mockResolvedValue({ id: 'po-1', status: 'draft', items: [] });
    mocks.repoFindItemById.mockResolvedValue({
      id: 'item-1',
      po_id: 'po-1',
      product_id: 'prod-1',
      variant_id: 'var-1',
      pre_order_id: null,
      quantity: 10,
      unit_cost: 5,
    });
    mocks.repoCreate.mockResolvedValue({ id: 'po-1', po_no: 'PO-1', status: 'draft' });
    mocks.repoUpdate.mockResolvedValue(true);
    mocks.repoAddItems.mockResolvedValue(['poi-1']);
    mocks.repoDeleteIfEmptyDraft.mockResolvedValue(true);
    mocks.repoFindActiveBindingsByPreOrderIds.mockResolvedValue([]);
    mocks.repoUpdateItem.mockResolvedValue(true);
    mocks.repoRemoveItem.mockResolvedValue(true);
    mocks.serviceUpdateStatus.mockResolvedValue({
      success: true,
      cascadedOrders: 2,
      changedOrderIds: ['o-1', 'o-2'],
      targetProcurementStatus: 'ordered',
    });
    mocks.serviceCreateManual.mockResolvedValue({ id: 'po-1', po_no: 'PO-1', status: 'draft', items: [] });
    mocks.serviceCreateFromOrders.mockResolvedValue({ id: 'po-2', po_no: 'PO-2', status: 'draft' });
    mocks.serviceAllocateCosts.mockResolvedValue(undefined);
    mocks.domainRecordReceipts.mockResolvedValue({ purchase_order_id: 'po-1', receipt_count: 1 });
    mocks.reversalReverseReceipt.mockResolvedValue({
      purchase_order_id: 'po-1',
      receipt_id: 'receipt-1',
      reversal_qty: 2,
    });
    mocks.shortageCloseShortages.mockResolvedValue({
      purchase_order_id: 'po-1',
      closed_count: 1,
      items: [{ purchase_order_item_id: 'poi-1', close_qty: 2 }],
      changedOrderStatuses: [],
      changedOrderProgressions: [
        {
          orderId: 'o-1',
          orderLineId: 'line-1',
          orderLineDisplayStatus: 'partially_received',
          procurementStatus: 'partially_arrived',
        },
      ],
    });
  });

  it('enqueues purchase-order create cache side effects through outbox', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remark: 'draft' }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(201);
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_created',
          aggregate_type: 'purchase_order',
          aggregate_id: 'po-1',
          payload: expect.objectContaining({
            purchase_order_id: 'po-1',
          }),
        }),
      ],
      expect.objectContaining({
        commandId: 'cmd-1',
        correlationId: 'cmd-1',
      })
    );
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalled();
  });

  it('replays the original draft-create response for the same Idempotency-Key', async () => {
    const app = createApp();
    const db = createDb();
    const storedResponses = new Map();

    mocks.commandBuildFinalizeStatement.mockImplementation((_commandId, responseJson) => ({
      run: vi.fn(async () => {
        storedResponses.set('create-key-1', responseJson);
        return { meta: { changes: 1 } };
      }),
    }));
    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        if (idempotencyKey === 'create-key-1' && storedResponses.has(idempotencyKey)) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: 'cmd-1',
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
            command_id: 'cmd-1',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );

    const request = () =>
      app.request(
        'http://localhost/api/manage/purchase-orders',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'create-key-1',
          },
          body: JSON.stringify({ remark: 'dedupe draft' }),
        },
        { DB: db },
        { waitUntil: vi.fn() }
      );

    const first = await request();
    const second = await request();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.clone().json());
    expect(mocks.repoCreate).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it('rejects draft-create retries that reuse the same Idempotency-Key with a different payload', async () => {
    const app = createApp();
    const db = createDb();
    let reservedFingerprint = null;

    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        if (idempotencyKey === 'create-key-2' && reservedFingerprint) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: 'cmd-2',
              scope_key: scopeKey,
              idempotency_key: idempotencyKey,
              request_fingerprint: reservedFingerprint,
              response_json: null,
              status: 'in_flight',
            },
          };
        }
        reservedFingerprint = requestFingerprint;
        return {
          existing: false,
          ownsReservation: true,
          record: {
            command_id: 'cmd-2',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );

    const first = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'create-key-2',
        },
        body: JSON.stringify({ remark: 'first payload' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    const second = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'create-key-2',
        },
        body: JSON.stringify({ remark: 'second payload' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(400);
    expect((await second.json()).error).toContain('同一个幂等键不能提交不同的建单请求');
    expect(mocks.repoCreate).toHaveBeenCalledTimes(1);
  });

  it('treats order_line_id as part of the draft-create idempotency fingerprint', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
      orderRows: [
        {
          id: 'o-1',
          order_no: 'SO-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          status: 'confirmed',
          quantity: 2,
        },
      ],
      orderLineRows: [
        {
          id: 'line-1',
          order_id: 'o-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          ordered_qty: 1,
          cancelled_qty: 0,
          shipped_qty: 0,
        },
        {
          id: 'line-2',
          order_id: 'o-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          ordered_qty: 1,
          cancelled_qty: 0,
          shipped_qty: 0,
        },
      ],
    });
    let reservedFingerprint = null;

    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        if (idempotencyKey === 'create-key-order-line-1' && reservedFingerprint) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: 'cmd-line-1',
              scope_key: scopeKey,
              idempotency_key: idempotencyKey,
              request_fingerprint: reservedFingerprint,
              response_json: null,
              status: 'in_flight',
            },
          };
        }
        reservedFingerprint = requestFingerprint;
        return {
          existing: false,
          ownsReservation: true,
          record: {
            command_id: 'cmd-line-1',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );

    const first = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'create-key-order-line-1',
        },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              pre_order_id: 'o-1',
              order_line_id: 'line-1',
              quantity: 1,
              unit_cost: 10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    const second = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'create-key-order-line-1',
        },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              pre_order_id: 'o-1',
              order_line_id: 'line-2',
              quantity: 1,
              unit_cost: 10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(400);
    expect((await second.json()).error).toContain('同一个幂等键不能提交不同的建单请求');
    expect(mocks.serviceCreateManual).toHaveBeenCalledTimes(1);
  });

  it('retries draft-create side effects without duplicating the purchase order after an outbox failure', async () => {
    const app = createApp();
    const db = createDb();
    const commandState = new Map();

    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        const existing = commandState.get(idempotencyKey);
        if (existing) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: existing.commandId,
              scope_key: scopeKey,
              idempotency_key: idempotencyKey,
              request_fingerprint: existing.requestFingerprint,
              response_json: existing.responseJson,
              status: existing.status,
            },
          };
        }

        return {
          existing: false,
          ownsReservation: true,
          record: {
            command_id: 'cmd-create-retry-1',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );
    mocks.commandBuildFinalizeStatement.mockImplementation(
      (commandId, responseJson, status = 'committed') => ({
        run: vi.fn(async () => {
          commandState.set('create-key-retry-1', {
            commandId,
            requestFingerprint: commandState.get('create-key-retry-1')?.requestFingerprint || null,
            responseJson: responseJson == null ? null : JSON.stringify(responseJson),
            status,
          });
          return { meta: { changes: 1 } };
        }),
      })
    );
    mocks.publish.mockRejectedValueOnce(new Error('publish failed')).mockResolvedValueOnce([]);

    const first = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'create-key-retry-1',
        },
        body: JSON.stringify({ remark: 'retry after publish failure' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(first.status).toBe(500);

    const recorded = commandState.get('create-key-retry-1');
    if (recorded) {
      recorded.requestFingerprint = buildCreateFingerprintForTest({
        remark: 'retry after publish failure',
      });
      commandState.set('create-key-retry-1', recorded);
    }

    const second = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'create-key-retry-1',
        },
        body: JSON.stringify({ remark: 'retry after publish failure' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(second.status).toBe(201);
    expect(mocks.repoCreate).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledTimes(2);
  });

  it('retries draft-create finalize failures without generating duplicate create events', async () => {
    const app = createApp();
    const db = createDb();
    const commandState = new Map();
    const responsePayload = {
      id: 'po-1',
      po_no: 'PO-1',
      status: 'draft',
      items: [],
      receipts: [],
    };

    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        const existing = commandState.get(idempotencyKey);
        if (existing) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: existing.commandId,
              scope_key: scopeKey,
              idempotency_key: idempotencyKey,
              request_fingerprint: existing.requestFingerprint,
              response_json: existing.responseJson,
              status: existing.status,
            },
          };
        }

        return {
          existing: false,
          ownsReservation: true,
          record: {
            command_id: 'cmd-create-finalize-retry-1',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );
    let committedFinalizeAttempts = 0;
    mocks.commandBuildFinalizeStatement.mockImplementation(
      (commandId, responseJson, status = 'committed') => ({
        run: vi.fn(async () => {
          if (status === 'committed') {
            committedFinalizeAttempts += 1;
            if (committedFinalizeAttempts === 1) {
              throw new Error('finalize committed failed');
            }
          }
          commandState.set('create-key-finalize-1', {
            commandId,
            requestFingerprint: buildCreateFingerprintForTest({
              remark: 'retry after finalize failure',
            }),
            responseJson: responseJson == null ? null : JSON.stringify(responseJson),
            status,
          });
          return { meta: { changes: 1 } };
        }),
      })
    );
    mocks.publish
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(
        new Error('D1_ERROR: UNIQUE constraint failed: domain_outbox.idempotency_key')
      );
    mocks.repoFindById.mockResolvedValue(responsePayload);

    const first = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'create-key-finalize-1',
        },
        body: JSON.stringify({ remark: 'retry after finalize failure' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(first.status).toBe(500);

    const second = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'create-key-finalize-1',
        },
        body: JSON.stringify({ remark: 'retry after finalize failure' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(second.status).toBe(201);
    expect(mocks.repoCreate).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledTimes(2);
    expect(mocks.publish.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        commandId: 'cmd-create-finalize-retry-1',
        correlationId: 'cmd-create-finalize-retry-1',
      })
    );
    expect(mocks.publish.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        commandId: 'cmd-create-finalize-retry-1',
        correlationId: 'cmd-create-finalize-retry-1',
      })
    );
  });

  it('enqueues purchase-order create-from-orders cache side effects through outbox', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/from-orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_ids: ['o-1'] }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(201);
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_created_from_orders',
          aggregate_id: 'po-2',
        }),
      ],
      expect.objectContaining({
        commandId: 'cmd-1',
        correlationId: 'cmd-1',
      })
    );
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalled();
  });

  it('replays the original create-from-orders response for the same Idempotency-Key', async () => {
    const app = createApp();
    const db = createDb();
    const storedResponses = new Map();

    mocks.commandBuildFinalizeStatement.mockImplementation((_commandId, responseJson) => ({
      run: vi.fn(async () => {
        storedResponses.set('from-orders-key-1', responseJson);
        return { meta: { changes: 1 } };
      }),
    }));
    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        if (idempotencyKey === 'from-orders-key-1' && storedResponses.has(idempotencyKey)) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: 'cmd-3',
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
            command_id: 'cmd-3',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );

    const request = () =>
      app.request(
        'http://localhost/api/manage/purchase-orders/from-orders',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'from-orders-key-1',
          },
          body: JSON.stringify({ order_ids: ['o-1', 'o-1'], remark: 'dedupe from orders' }),
        },
        { DB: db },
        { waitUntil: vi.fn() }
      );

    const first = await request();
    const second = await request();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.clone().json());
    expect(mocks.serviceCreateFromOrders).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it('retries create-from-orders side effects without duplicating the purchase order after an outbox failure', async () => {
    const app = createApp();
    const db = createDb();
    const commandState = new Map();

    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        const existing = commandState.get(idempotencyKey);
        if (existing) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: existing.commandId,
              scope_key: scopeKey,
              idempotency_key: idempotencyKey,
              request_fingerprint: existing.requestFingerprint,
              response_json: existing.responseJson,
              status: existing.status,
            },
          };
        }

        return {
          existing: false,
          ownsReservation: true,
          record: {
            command_id: 'cmd-create-from-orders-retry-1',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );
    mocks.commandBuildFinalizeStatement.mockImplementation(
      (commandId, responseJson, status = 'committed') => ({
        run: vi.fn(async () => {
          commandState.set('from-orders-key-retry-1', {
            commandId,
            requestFingerprint:
              commandState.get('from-orders-key-retry-1')?.requestFingerprint || null,
            responseJson: responseJson == null ? null : JSON.stringify(responseJson),
            status,
          });
          return { meta: { changes: 1 } };
        }),
      })
    );
    mocks.publish.mockRejectedValueOnce(new Error('publish failed')).mockResolvedValueOnce([]);

    const first = await app.request(
      'http://localhost/api/manage/purchase-orders/from-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'from-orders-key-retry-1',
        },
        body: JSON.stringify({ order_ids: ['o-1'], remark: 'retry from orders' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(first.status).toBe(500);

    const recorded = commandState.get('from-orders-key-retry-1');
    if (recorded) {
      recorded.requestFingerprint = buildCreateFromOrdersFingerprintForTest(['o-1'], {
        order_ids: ['o-1'],
        remark: 'retry from orders',
      });
      commandState.set('from-orders-key-retry-1', recorded);
    }

    const second = await app.request(
      'http://localhost/api/manage/purchase-orders/from-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'from-orders-key-retry-1',
        },
        body: JSON.stringify({ order_ids: ['o-1'], remark: 'retry from orders' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(second.status).toBe(201);
    expect(mocks.serviceCreateFromOrders).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledTimes(2);
  });

  it('retries create-from-orders finalize failures without generating duplicate create events', async () => {
    const app = createApp();
    const db = createDb();
    const commandState = new Map();

    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        const existing = commandState.get(idempotencyKey);
        if (existing) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: existing.commandId,
              scope_key: scopeKey,
              idempotency_key: idempotencyKey,
              request_fingerprint: existing.requestFingerprint,
              response_json: existing.responseJson,
              status: existing.status,
            },
          };
        }

        return {
          existing: false,
          ownsReservation: true,
          record: {
            command_id: 'cmd-from-orders-finalize-retry-1',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );
    let committedFinalizeAttempts = 0;
    mocks.commandBuildFinalizeStatement.mockImplementation(
      (commandId, responseJson, status = 'committed') => ({
        run: vi.fn(async () => {
          if (status === 'committed') {
            committedFinalizeAttempts += 1;
            if (committedFinalizeAttempts === 1) {
              throw new Error('finalize committed failed');
            }
          }
          commandState.set('from-orders-key-finalize-1', {
            commandId,
            requestFingerprint: buildCreateFromOrdersFingerprintForTest(['o-1'], {
              order_ids: ['o-1'],
              remark: 'retry from-orders finalize failure',
            }),
            responseJson: responseJson == null ? null : JSON.stringify(responseJson),
            status,
          });
          return { meta: { changes: 1 } };
        }),
      })
    );
    mocks.publish
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(
        new Error('D1_ERROR: UNIQUE constraint failed: domain_outbox.idempotency_key')
      );
    mocks.serviceCreateFromOrders.mockResolvedValue({
      id: 'po-2',
      po_no: 'PO-2',
      status: 'draft',
      items: [],
      receipts: [],
    });

    const first = await app.request(
      'http://localhost/api/manage/purchase-orders/from-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'from-orders-key-finalize-1',
        },
        body: JSON.stringify({ order_ids: ['o-1'], remark: 'retry from-orders finalize failure' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(first.status).toBe(500);

    const second = await app.request(
      'http://localhost/api/manage/purchase-orders/from-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'from-orders-key-finalize-1',
        },
        body: JSON.stringify({ order_ids: ['o-1'], remark: 'retry from-orders finalize failure' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(second.status).toBe(201);
    expect(mocks.serviceCreateFromOrders).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledTimes(2);
    expect(mocks.publish.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        commandId: 'cmd-from-orders-finalize-retry-1',
        correlationId: 'cmd-from-orders-finalize-retry-1',
      })
    );
    expect(mocks.publish.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        commandId: 'cmd-from-orders-finalize-retry-1',
        correlationId: 'cmd-from-orders-finalize-retry-1',
      })
    );
  });

  it('dedupes create-from-orders order ids before publishing side effects and audit metadata', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/from-orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_ids: ['o-1', 'o-1', 'o-2', '', null] }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(201);
    expect(mocks.serviceCreateFromOrders).toHaveBeenCalledWith(['o-1', 'o-2'], expect.any(Object));
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_created_from_orders',
          payload: expect.objectContaining({
            order_ids: ['o-1', 'o-2'],
          }),
        }),
      ],
      expect.objectContaining({
        commandId: 'cmd-1',
        correlationId: 'cmd-1',
      })
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: { orderIds: ['o-1', 'o-2'] },
      })
    );
    expect(waitUntil).toHaveBeenCalled();
  });

  it('enqueues purchase-order update cache side effects through outbox', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remark: 'updated' }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_updated',
          aggregate_id: 'po-1',
        }),
      ],
      expect.objectContaining({
        commandId: undefined,
        correlationId: undefined,
      })
    );
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalled();
  });

  it('recomputes allocation when settlement fields change on a completed purchase order', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();
    mocks.repoFindById.mockResolvedValue({ id: 'po-1', status: 'completed', items: [] });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actual_shipping_cost: 18.5 }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.serviceAllocateCosts).toHaveBeenCalledWith('po-1');
  });

  it('rolls completed purchase-order field updates back when cost reallocation fails', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();
    mocks.repoFindById
      .mockResolvedValueOnce({
        id: 'po-1',
        status: 'completed',
        remark: 'before',
        actual_shipping_cost: 10,
        actual_tariff_cost: 5,
        estimated_shipping_cost: 0,
        estimated_tariff_cost: 0,
        currency: 'CNY',
        allocation_method: 'by_quantity',
        items: [],
      })
      .mockResolvedValueOnce({
        id: 'po-1',
        status: 'completed',
        remark: 'after',
        actual_shipping_cost: 99,
        actual_tariff_cost: 5,
        estimated_shipping_cost: 0,
        estimated_tariff_cost: 0,
        currency: 'CNY',
        allocation_method: 'by_quantity',
        items: [],
      });
    mocks.serviceAllocateCosts.mockRejectedValueOnce(new Error('allocation failed'));

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actual_shipping_cost: 99, remark: 'after' }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(500);
    expect(mocks.repoUpdate).toHaveBeenNthCalledWith(1, 'po-1', {
      actual_shipping_cost: 99,
      remark: 'after',
    });
    expect(mocks.repoUpdate).toHaveBeenNthCalledWith(2, 'po-1', {
      actual_shipping_cost: 10,
      remark: 'before',
    });
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('rejects adding item when pre_order_id product/variant mismatch', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
      orderRows: [{ id: 'o-1', product_id: 'prod-x', variant_id: 'var-x', status: 'confirmed' }],
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              pre_order_id: 'o-1',
              quantity: 1,
              unit_cost: 10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
  });

  it('rejects adding item when pre_order_id is already linked to another active purchase order', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
      orderRows: [
        {
          id: 'o-1',
          order_no: 'SO-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          status: 'confirmed',
        },
      ],
    });
    mocks.repoFindActiveBindingsByPreOrderIds.mockResolvedValueOnce([
      { pre_order_id: 'o-1', po_id: 'po-9', po_no: 'PO-009', po_status: 'draft' },
    ]);

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              pre_order_id: 'o-1',
              quantity: 1,
              unit_cost: 10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('SO-1 已在采购单 PO-009 中');
    expect(mocks.repoAddItems).not.toHaveBeenCalled();
  });

  it('allows adding another bound order line when the existing binding is on the same purchase order', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
      orderRows: [
        {
          id: 'o-1',
          order_no: 'SO-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          status: 'confirmed',
          quantity: 3,
        },
      ],
      orderLineRows: [
        {
          id: 'line-1',
          order_id: 'o-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          ordered_qty: 1,
          cancelled_qty: 0,
          shipped_qty: 0,
        },
        {
          id: 'line-2',
          order_id: 'o-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          ordered_qty: 2,
          cancelled_qty: 0,
          shipped_qty: 0,
        },
      ],
      poBindingRows: [{ pre_order_id: 'o-1', po_id: 'po-1', po_no: 'PO-001', po_status: 'draft' }],
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              pre_order_id: 'o-1',
              order_line_id: 'line-2',
              quantity: 2,
              unit_cost: 10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.repoAddItems).toHaveBeenCalledWith('po-1', [
      expect.objectContaining({
        pre_order_id: 'o-1',
        order_line_id: 'line-2',
      }),
    ]);
  });

  it('rejects adding item when pre_order_id quantity does not match the linked order', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
      orderRows: [
        {
          id: 'o-1',
          order_no: 'SO-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          status: 'confirmed',
          quantity: 1,
        },
      ],
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              pre_order_id: 'o-1',
              quantity: 10,
              unit_cost: 10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.repoAddItems).not.toHaveBeenCalled();
  });

  it('rejects adding item when unit_cost is negative', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              quantity: 1,
              unit_cost: -10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.repoAddItems).not.toHaveBeenCalled();
  });

  it('rejects updating item outside current po scope', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
    });
    mocks.repoUpdateItem.mockImplementation(
      async (poId, itemId) => !(poId === 'po-1' && itemId === 'item-foreign')
    );

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-foreign',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 2 }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(404);
  });

  it('rejects purchase-order item patch when variant_id is supplied', async () => {
    const app = createApp();
    const db = createDb();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ variant_id: 'var-2' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.repoUpdateItem).not.toHaveBeenCalled();
  });

  it('re-validates quantity rules when patching a draft purchase-order item', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 5,
          pack_size: 1,
          order_step: 5,
        },
      ],
      orderRows: [{ id: 'o-1', product_id: 'prod-1', variant_id: 'var-1', status: 'confirmed' }],
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 3 }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.repoUpdateItem).not.toHaveBeenCalled();
  });

  it('rejects purchase-order item patch when unit_cost is negative', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unit_cost: -5 }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.repoUpdateItem).not.toHaveBeenCalled();
  });

  it('rejects purchase-order item quantity patch when a linked pre_order quantity would diverge', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
      orderRows: [
        {
          id: 'o-1',
          order_no: 'SO-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          status: 'confirmed',
          quantity: 5,
        },
      ],
    });
    mocks.repoFindItemById.mockResolvedValueOnce({
      id: 'item-1',
      po_id: 'po-1',
      product_id: 'prod-1',
      variant_id: 'var-1',
      pre_order_id: 'o-1',
      quantity: 5,
      unit_cost: 5,
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 10 }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.repoUpdateItem).not.toHaveBeenCalled();
  });

  it('allows updating quantity when immutable linked records changed state after the line was created', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'archived',
          moq: 5,
          pack_size: 1,
          order_step: 5,
        },
      ],
      orderRows: [{ id: 'o-1', product_id: 'prod-1', variant_id: 'var-1', status: 'cancelled' }],
    });
    mocks.repoFindItemById.mockResolvedValueOnce({
      id: 'item-1',
      po_id: 'po-1',
      product_id: 'prod-1',
      variant_id: 'var-1',
      pre_order_id: 'o-1',
      quantity: 5,
      unit_cost: 5,
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 10 }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.repoUpdateItem).toHaveBeenCalledWith('po-1', 'item-1', { quantity: 10 });
  });

  it('rejects deleting item outside current po scope', async () => {
    const app = createApp();
    const db = createDb();
    mocks.repoRemoveItem.mockImplementation(
      async (poId, itemId) => !(poId === 'po-1' && itemId === 'item-foreign')
    );

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-foreign',
      { method: 'DELETE' },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(404);
  });

  it('returns procurement-specific cascade message on status update', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();
    mocks.serviceUpdateStatus.mockResolvedValueOnce({
      success: true,
      cascadedOrders: 2,
      changedOrderIds: ['o-1', 'o-2'],
      changedOrderStatuses: [
        { orderId: 'o-1', procurementStatus: 'ordered' },
        { orderId: 'o-2', procurementStatus: 'ordered' },
      ],
      targetProcurementStatus: null,
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/status',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'ordered' }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json?.data?.message || '').toContain('预订单采购状态');
    expect(mocks.publish).toHaveBeenCalledWith([
      expect.objectContaining({
        event_type: 'purchase_order_status_changed',
        aggregate_id: 'po-1',
      }),
      expect.objectContaining({
        event_type: 'order_procurement_progressed',
        aggregate_type: 'order',
        aggregate_id: 'o-1',
        payload: expect.objectContaining({
          purchase_order_id: 'po-1',
          order_id: 'o-1',
          procurement_status_after: 'ordered',
          order_procurement_status_after: 'ordered',
          trigger: 'purchase_order_status_changed',
        }),
      }),
      expect.objectContaining({
        event_type: 'order_procurement_progressed',
        aggregate_type: 'order',
        aggregate_id: 'o-2',
      }),
    ]);
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalled();
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'purchase_order.status.change', domain: 'purchase-orders' })
    );
  });

  it('enqueues purchase-order item create cache side effects through outbox', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
    });
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              quantity: 1,
              unit_cost: 10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(201);
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_item_created',
          aggregate_id: 'po-1',
        }),
      ],
      expect.objectContaining({
        commandId: undefined,
        correlationId: undefined,
      })
    );
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalled();
  });

  it('enqueues purchase-order item update cache side effects through outbox', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
    });
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 2 }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_item_updated',
          aggregate_id: 'po-1',
        }),
      ],
      expect.objectContaining({
        commandId: undefined,
        correlationId: undefined,
      })
    );
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalled();
  });

  it('rejects purchase-order item quantity updates that exceed the bound order line quantity', async () => {
    mocks.repoFindItemById.mockResolvedValue({
      id: 'item-1',
      po_id: 'po-1',
      product_id: 'prod-1',
      variant_id: 'var-1',
      pre_order_id: 'order-1',
      order_line_id: 'line-2',
      quantity: 2,
      unit_cost: 5,
    });

    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
      orderRows: [
        { id: 'order-1', status: 'confirmed', product_id: null, variant_id: null, quantity: 99 },
      ],
      orderLineRows: [
        {
          id: 'line-2',
          order_id: 'order-1',
          product_id: 'prod-1',
          variant_id: 'var-1',
          ordered_qty: 2,
          cancelled_qty: 0,
          shipped_qty: 0,
        },
      ],
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-1',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 5 }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.repoUpdateItem).not.toHaveBeenCalled();
  });

  it('enqueues purchase-order item delete cache side effects through outbox', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items/item-1',
      { method: 'DELETE' },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_item_deleted',
          aggregate_id: 'po-1',
        }),
      ],
      expect.objectContaining({
        commandId: undefined,
        correlationId: undefined,
      })
    );
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalled();
  });

  it('enqueues purchase-order allocation cache side effects through outbox', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();
    mocks.repoFindById.mockResolvedValue({ id: 'po-1', status: 'completed', items: [] });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/allocate',
      { method: 'POST' },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_cost_allocated',
          aggregate_id: 'po-1',
        }),
      ],
      expect.objectContaining({
        commandId: undefined,
        correlationId: undefined,
      })
    );
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalled();
  });

  it('rejects manual cost allocation before the purchase order reaches completed', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();
    mocks.repoFindById.mockResolvedValue({ id: 'po-1', status: 'arrived', items: [] });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/allocate',
      { method: 'POST' },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      success: false,
      error: '仅已结算采购单允许执行成本分摊',
    });
    expect(mocks.serviceAllocateCosts).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('creates receipts via domain service and returns 201', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'receipt-key-1',
        },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', received_qty: 2, note: 'ok' }],
        }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(201);
    expect(mocks.domainRecordReceipts).toHaveBeenCalledWith(
      'po-1',
      {
        items: [{ purchase_order_item_id: 'poi-1', received_qty: 2, note: 'ok' }],
      },
      {
        idempotencyKey: 'receipt-key-1',
      }
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        domain: 'purchase-orders',
        action: 'purchase_order.receipt.create',
        targetId: 'po-1',
      })
    );
    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('skips duplicate audit and outbox publish on idempotent replay for receipts, reversal, and shortage closure (H-15)', async () => {
    const app = createApp();
    const db = createDb();

    const replayedReceipt = { purchase_order_id: 'po-1', receipts: [] };
    Object.defineProperty(replayedReceipt, 'replayed', { value: true, enumerable: false });
    mocks.domainRecordReceipts.mockResolvedValueOnce(replayedReceipt);

    const r1 = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'replay-1' },
        body: JSON.stringify({ items: [{ purchase_order_item_id: 'poi-1', received_qty: 2 }] }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(r1.status).toBe(201);

    const replayedReversal = { purchase_order_id: 'po-1', reversal_id: 'rev-1', reversal_qty: 2 };
    Object.defineProperty(replayedReversal, 'replayed', { value: true, enumerable: false });
    mocks.reversalReverseReceipt.mockResolvedValueOnce(replayedReversal);

    const r2 = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts/receipt-1/reversal',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'replay-2' },
        body: JSON.stringify({ reason: 'dup' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(r2.status).toBe(201);

    const replayedShortage = { purchase_order_id: 'po-1', closed_count: 1, items: [] };
    Object.defineProperty(replayedShortage, 'replayed', { value: true, enumerable: false });
    mocks.shortageCloseShortages.mockResolvedValueOnce(replayedShortage);

    const r3 = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/shortage-closures',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'replay-3' },
        body: JSON.stringify({ items: [{ purchase_order_item_id: 'poi-1', close_qty: 1 }] }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(r3.status).toBe(201);

    expect(mocks.scheduleAuditEvent).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('derives an idempotency key when the header is absent', async () => {
    const app = createApp();
    const db = createDb();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', received_qty: 1 }],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.domainRecordReceipts).toHaveBeenCalledWith(
      'po-1',
      {
        items: [{ purchase_order_item_id: 'poi-1', received_qty: 1 }],
      },
      {
        idempotencyKey: 'generated-idempotency-key',
      }
    );
  });

  it('derives an idempotency key when the receipt header is blank', async () => {
    const app = createApp();
    const db = createDb();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': '   ',
        },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', received_qty: 1 }],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.domainRecordReceipts).toHaveBeenCalledWith(
      'po-1',
      {
        items: [{ purchase_order_item_id: 'poi-1', received_qty: 1 }],
      },
      {
        idempotencyKey: 'generated-idempotency-key',
      }
    );
  });

  it('returns 400 when the domain rejects receipts because of invalid status', async () => {
    const app = createApp();
    const db = createDb();
    mocks.domainRecordReceipts.mockRejectedValueOnce(new BadRequestError('采购单状态不允许收货'));

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', received_qty: 1 }],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json?.error).toBe('采购单状态不允许收货');
  });

  it('returns 400 when the domain rejects receipts because quantity exceeds remaining', async () => {
    const app = createApp();
    const db = createDb();
    mocks.domainRecordReceipts.mockRejectedValueOnce(new BadRequestError('超出剩余收货数量'));

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', received_qty: 5 }],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json?.error).toBe('超出剩余收货数量');
  });

  it('reverses a receipt through POST /:id/receipts/:receiptId/reversal and returns 201', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts/receipt-1/reversal',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'reversal-key-1',
        },
        body: JSON.stringify({ reason: 'rollback' }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(201);
    expect(mocks.reversalReverseReceipt).toHaveBeenCalledWith(
      'po-1',
      'receipt-1',
      {
        reason: 'rollback',
      },
      {
        idempotencyKey: 'reversal-key-1',
      }
    );
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('passes Idempotency-Key through to the reversal service', async () => {
    const app = createApp();
    const db = createDb();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts/receipt-1/reversal',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'reversal-key-2',
        },
        body: JSON.stringify({ reason: 'rollback' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.reversalReverseReceipt).toHaveBeenCalledWith(
      'po-1',
      'receipt-1',
      { reason: 'rollback' },
      { idempotencyKey: 'reversal-key-2' }
    );
  });

  it('derives an idempotency key when the reversal header is blank', async () => {
    const app = createApp();
    const db = createDb();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts/receipt-1/reversal',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': '   ',
        },
        body: JSON.stringify({ reason: 'rollback' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.reversalReverseReceipt).toHaveBeenCalledWith(
      'po-1',
      'receipt-1',
      { reason: 'rollback' },
      { idempotencyKey: 'generated-idempotency-key' }
    );
  });

  it('returns 400 when the reversal command is rejected by domain invariants', async () => {
    const app = createApp();
    const db = createDb();
    mocks.reversalReverseReceipt.mockRejectedValueOnce(
      new BadRequestError('当前库存不足，无法执行收货冲销')
    );

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/receipts/receipt-1/reversal',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'rollback' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json?.error).toBe('当前库存不足，无法执行收货冲销');
  });

  it('closes purchase-order shortages through POST /:id/shortage-closures and returns 201', async () => {
    const app = createApp();
    const db = createDb();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/shortage-closures',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'shortage-key-1',
        },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', close_qty: 2 }],
        }),
      },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(201);
    expect(mocks.shortageCloseShortages).toHaveBeenCalledWith(
      'po-1',
      {
        items: [{ purchase_order_item_id: 'poi-1', close_qty: 2 }],
      },
      {
        idempotencyKey: 'shortage-key-1',
      }
    );
    expect(mocks.publish).toHaveBeenCalledWith([
      expect.objectContaining({
        event_type: 'purchase_order_updated',
        aggregate_id: 'po-1',
        payload: expect.objectContaining({
          purchase_order_id: 'po-1',
          shortage_closed_count: 1,
        }),
      }),
      expect.objectContaining({
        event_type: 'order_procurement_progressed',
        aggregate_type: 'order',
        aggregate_id: 'o-1',
        payload: expect.objectContaining({
          purchase_order_id: 'po-1',
          order_id: 'o-1',
          order_line_id: 'line-1',
          order_line_display_status_after: 'partially_received',
          procurement_status_after: 'partially_arrived',
          order_procurement_status_after: 'partially_arrived',
          trigger: 'purchase_order_shortage_closed',
        }),
      }),
    ]);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'purchase_order.shortage.close',
        targetId: 'po-1',
      })
    );
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('derives an idempotency key for shortage closure when the header is absent', async () => {
    const app = createApp();
    const db = createDb();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/shortage-closures',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', close_qty: 1 }],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.shortageCloseShortages).toHaveBeenCalledWith(
      'po-1',
      {
        items: [{ purchase_order_item_id: 'poi-1', close_qty: 1 }],
      },
      {
        idempotencyKey: 'generated-idempotency-key',
      }
    );
  });

  it('derives an idempotency key for shortage closure when the header is blank', async () => {
    const app = createApp();
    const db = createDb();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/shortage-closures',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': '   ',
        },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', close_qty: 1 }],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.shortageCloseShortages).toHaveBeenCalledWith(
      'po-1',
      {
        items: [{ purchase_order_item_id: 'poi-1', close_qty: 1 }],
      },
      {
        idempotencyKey: 'generated-idempotency-key',
      }
    );
  });

  it('returns 400 when shortage closure is rejected by domain invariants', async () => {
    const app = createApp();
    const db = createDb();
    mocks.shortageCloseShortages.mockRejectedValueOnce(
      new BadRequestError('关闭数量超过剩余待收数量')
    );

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/shortage-closures',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ purchase_order_item_id: 'poi-1', close_qty: 5 }],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json?.error).toBe('关闭数量超过剩余待收数量');
  });

  it('accepts add-items validation when variant lookups must be chunked', async () => {
    const variantBinds = [];
    const items = Array.from({ length: 105 }, (_, index) => ({
      product_id: `prod-${index + 1}`,
      variant_id: `var-${index + 1}`,
      quantity: 1,
      unit_cost: 10,
    }));
    const db = {
      prepare: vi.fn((sql) => ({
        bind: (...args) => {
          if (sql.includes('FROM product_variants')) {
            variantBinds.push(args);
          }
          return {
            all: vi.fn(async () => {
              if (sql.includes('FROM product_variants')) {
                return {
                  results: args.map((variantId) => {
                    const suffix = String(variantId).replace('var-', '');
                    return {
                      id: variantId,
                      product_id: `prod-${suffix}`,
                      status: 'active',
                      moq: 1,
                      pack_size: 1,
                      order_step: 1,
                    };
                  }),
                };
              }
              if (sql.includes('FROM orders')) {
                return { results: [] };
              }
              return { results: [] };
            }),
            first: vi.fn(async () => {
          if (sql.includes('SELECT id FROM purchase_orders WHERE id = ?')) {
            return { id: 'po-1' };
          }
          return null;
        }),
            run: vi.fn(async () => ({ meta: { changes: 1 } })),
          };
        },
      })),
    };
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(variantBinds.length).toBeGreaterThan(1);
    expect(Math.max(...variantBinds.map((args) => args.length))).toBeLessThanOrEqual(100);
    expect(mocks.repoAddItems).toHaveBeenCalledWith('po-1', items);
  });

  it('accepts add-items validation when linked preorder lookups must be chunked', async () => {
    const orderBinds = [];
    const items = Array.from({ length: 105 }, (_, index) => ({
      product_id: `prod-${index + 1}`,
      variant_id: `var-${index + 1}`,
      pre_order_id: `order-${index + 1}`,
      quantity: 1,
      unit_cost: 10,
    }));
    const db = {
      prepare: vi.fn((sql) => ({
        bind: (...args) => {
          if (sql.includes('FROM orders')) {
            orderBinds.push(args);
          }
          return {
            all: vi.fn(async () => {
              if (sql.includes('FROM product_variants')) {
                return {
                  results: items.map((item) => ({
                    id: item.variant_id,
                    product_id: item.product_id,
                    status: 'active',
                    moq: 1,
                    pack_size: 1,
                    order_step: 1,
                  })),
                };
              }
              if (sql.includes('FROM orders')) {
                return {
                  results: args.map((orderId) => {
                    const suffix = String(orderId).replace('order-', '');
                    return {
                      id: orderId,
                      status: 'confirmed',
                      product_id: `prod-${suffix}`,
                      variant_id: `var-${suffix}`,
                    };
                  }),
                };
              }
              return { results: [] };
            }),
            first: vi.fn(async () => {
          if (sql.includes('SELECT id FROM purchase_orders WHERE id = ?')) {
            return { id: 'po-1' };
          }
          return null;
        }),
            run: vi.fn(async () => ({ meta: { changes: 1 } })),
          };
        },
      })),
    };
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(orderBinds.length).toBeGreaterThan(1);
    expect(Math.max(...orderBinds.map((args) => args.length))).toBeLessThanOrEqual(100);
    expect(mocks.repoAddItems).toHaveBeenCalledWith('po-1', items);
  });

  it('allows adding archived variants when they still match a confirmed preorder binding', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-archived',
          product_id: 'prod-1',
          status: 'archived',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
      orderRows: [
        {
          id: 'o-1',
          order_no: 'SO-1',
          product_id: 'prod-1',
          variant_id: 'var-archived',
          status: 'confirmed',
          quantity: 2,
        },
      ],
    });

    const payload = {
      items: [
        {
          product_id: 'prod-1',
          variant_id: 'var-archived',
          pre_order_id: 'o-1',
          quantity: 2,
          unit_cost: 10,
        },
      ],
    };

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders/po-1/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    expect(mocks.repoAddItems).toHaveBeenCalledWith('po-1', payload.items);
  });

  it('cleans up idempotency reservation without phantom commit when createManual fails', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
    });
    mocks.serviceCreateManual.mockRejectedValueOnce(new Error('insert items failed'));

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              quantity: 1,
              unit_cost: 10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(500);
    expect(mocks.serviceCreateManual).toHaveBeenCalledTimes(1);
    expect(mocks.commandBuildDeleteStatement).toHaveBeenCalledWith('cmd-1');
    expect(mocks.commandBuildFinalizeStatement).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('rejects invalid create-route items before creating a draft purchase order', async () => {
    const app = createApp();
    const db = createDb({
      variantRows: [
        {
          id: 'var-1',
          product_id: 'prod-1',
          status: 'active',
          moq: 1,
          pack_size: 1,
          order_step: 1,
        },
      ],
    });

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              product_id: 'prod-1',
              variant_id: 'var-1',
              quantity: 1,
              unit_cost: -10,
            },
          ],
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.repoCreate).not.toHaveBeenCalled();
    expect(mocks.repoDeleteIfEmptyDraft).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('returns the created purchase-order shell when the create-route read-after-write lookup misses', async () => {
    const app = createApp();
    const db = createDb();
    mocks.repoFindById.mockResolvedValueOnce(null);

    const res = await app.request(
      'http://localhost/api/manage/purchase-orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remark: 'draft shell' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json?.data).toEqual(
      expect.objectContaining({
        id: 'po-1',
        po_no: 'PO-1',
        status: 'draft',
        items: [],
        receipts: [],
      })
    );
    expect(mocks.publish).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          event_type: 'purchase_order_created',
          aggregate_id: 'po-1',
        }),
      ],
      expect.objectContaining({
        commandId: 'cmd-1',
        correlationId: 'cmd-1',
      })
    );
  });
});
