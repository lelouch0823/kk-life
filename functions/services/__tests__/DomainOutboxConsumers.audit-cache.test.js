import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  recordAuditEvent: vi.fn(async () => ({})),
  invalidateCache: vi.fn(async () => {}),
  getSalespersonAccessTokens: vi.fn(async () => []),
  getAllSalespersonAccessTokens: vi.fn(async () => []),
  refreshSystemStats: vi.fn(async () => ({})),
  refreshVariantSnapshotByOrderId: vi.fn(async () => []),
  refreshVariantSnapshotByVariantIds: vi.fn(async () => []),
  refreshVariantSnapshotAll: vi.fn(async () => []),
}));

vi.mock('../../lib/hono/_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../lib/hono/_shared/audit-helpers.js');
  return {
    ...actual,
    recordAuditEvent: mocks.recordAuditEvent,
  };
});

vi.mock('../../lib/hono/middleware/cache.js', async () => {
  const actual = await vi.importActual('../../lib/hono/middleware/cache.js');
  return {
    ...actual,
    invalidateCache: mocks.invalidateCache,
  };
});

vi.mock('../../lib/hono/_shared/route-helpers.js', async () => {
  const actual = await vi.importActual('../../lib/hono/_shared/route-helpers.js');
  return {
    ...actual,
    getSalespersonAccessTokens: mocks.getSalespersonAccessTokens,
    getAllSalespersonAccessTokens: mocks.getAllSalespersonAccessTokens,
  };
});

vi.mock('../SystemStatsProjectionRefreshService.js', () => ({
  STATS_PROJECTION_SCOPES: {
    MANAGE_STATS: 'manage.stats',
    DASHBOARD_OVERVIEW: 'manage.dashboard.overview',
  },
  SystemStatsProjectionRefreshService: vi.fn(() => ({
    refresh: mocks.refreshSystemStats,
  })),
}));

vi.mock('../VariantSnapshotProjectionRefreshService.js', () => ({
  VariantSnapshotProjectionRefreshService: vi.fn(() => ({
    refreshByOrderId: mocks.refreshVariantSnapshotByOrderId,
    refreshByVariantIds: mocks.refreshVariantSnapshotByVariantIds,
    refreshAll: mocks.refreshVariantSnapshotAll,
  })),
}));

import { DOMAIN_OUTBOX_CONSUMERS } from '../DomainOutboxConsumers.js';

describe('DomainOutboxConsumers audit and cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSalespersonAccessTokens.mockResolvedValue([]);
    mocks.getAllSalespersonAccessTokens.mockResolvedValue([]);
  });

  it('writes audit logs from purchase receipt domain events', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.audit({
      db: { prepare: vi.fn() },
      event: {
        id: 'evt-1',
        event_type: 'purchase_receipt_recorded',
        aggregate_type: 'purchase_receipt',
        aggregate_id: 'receipt-1',
        correlation_id: 'cmd-1',
        payload_json: JSON.stringify({
          purchase_order_id: 'po-1',
          purchase_order_item_id: 'poi-1',
          order_id: 'o-1',
          receipt_id: 'receipt-1',
          received_qty: 3,
        }),
      },
    });

    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        domain: 'purchase-orders',
        action: 'purchase_order.receipt.create',
        targetType: 'purchase_order',
        targetId: 'po-1',
        summary: expect.stringContaining('po-1'),
        metadata: expect.objectContaining({
          eventId: 'evt-1',
          purchaseOrderItemId: 'poi-1',
          receiptId: 'receipt-1',
          receivedQty: 3,
        }),
      })
    );
  });

  it('writes reversal audit logs with reverse action and reversal metadata', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.audit({
      db: { prepare: vi.fn() },
      event: {
        id: 'evt-2',
        event_type: 'purchase_receipt_reversed',
        aggregate_type: 'purchase_receipt_reversal',
        aggregate_id: 'reversal-1',
        correlation_id: 'cmd-2',
        payload_json: JSON.stringify({
          purchase_order_id: 'po-2',
          purchase_order_item_id: 'poi-2',
          original_receipt_id: 'receipt-2',
          reversal_id: 'reversal-1',
          reversal_qty: 2,
          order_id: 'o-2',
        }),
      },
    });

    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'purchase_order.receipt.reverse',
        severity: 'critical',
        targetId: 'po-2',
        metadata: expect.objectContaining({
          originalReceiptId: 'receipt-2',
          reversalId: 'reversal-1',
          reversalQty: 2,
        }),
      })
    );
  });

  it('falls back to an empty payload object when purchase receipt payload_json is invalid', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.audit({
      db: { prepare: vi.fn() },
      event: {
        id: 'evt-invalid-1',
        event_type: 'purchase_receipt_recorded',
        aggregate_type: 'purchase_order',
        aggregate_id: 'po-invalid-1',
        correlation_id: 'cmd-invalid-1',
        payload_json: '{',
      },
    });

    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        targetId: 'po-invalid-1',
        metadata: expect.objectContaining({
          purchaseOrderItemId: null,
          orderId: null,
          orderLineId: null,
          receiptId: null,
          originalReceiptId: null,
          reversalId: null,
          receivedQty: null,
          reversalQty: null,
        }),
      })
    );
  });

  it('does not fabricate purchase receipt audit logs for order_procurement_progressed events (H-15)', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.audit({
      db: { prepare: vi.fn() },
      event: {
        id: 'evt-prog-1',
        event_type: 'order_procurement_progressed',
        aggregate_type: 'order',
        aggregate_id: 'o-1',
        correlation_id: 'cmd-prog-1',
        payload_json: JSON.stringify({
          purchase_order_id: 'po-1',
          order_id: 'o-1',
          trigger: 'purchase_order_status_changed',
        }),
      },
    });

    expect(mocks.recordAuditEvent).not.toHaveBeenCalled();
  });

  it('invalidates purchase-order, order, and goods-overview caches idempotently', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      event: {
        id: 'evt-2',
        event_type: 'order_procurement_progressed',
        aggregate_type: 'order',
        aggregate_id: 'o-1',
        payload_json: JSON.stringify({
          purchase_order_id: 'po-1',
          order_id: 'o-1',
          order_line_id: 'line-1',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledTimes(1);
    const scopes = mocks.invalidateCache.mock.calls.flatMap((c) => c[0]);
    expect(scopes).toEqual(
      expect.arrayContaining([
        'api:manage:purchase-orders',
        'api:manage:orders',
        'api:manage:goods-overview'
      ])
    );
    expect(new Set(scopes).size).toBe(scopes.length);
  });

  it('invalidates purchase-order detail cache for replayed order procurement events using payload purchase_order_id', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      event: {
        id: 'evt-3',
        event_type: 'order_procurement_reversed',
        aggregate_type: 'order',
        aggregate_id: 'o-3',
        payload_json: JSON.stringify({
          purchase_order_id: 'po-3',
          order_id: 'o-3',
          order_line_id: 'line-3',
          reversal_qty: 1,
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    const scopes = mocks.invalidateCache.mock.calls.at(-1)[0];
    expect(scopes).toEqual(
      expect.arrayContaining([
        'api:manage:purchase-orders'
      ])
    );
  });

  it('invalidates strongly-typed sales order and stats scopes for procurement events without querying salesperson access tokens', async () => {
    mocks.getAllSalespersonAccessTokens.mockResolvedValue(['sales-token-3']);

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-4',
        event_type: 'order_procurement_progressed',
        aggregate_type: 'order',
        aggregate_id: 'o-4',
        payload_json: JSON.stringify({
          purchase_order_id: 'po-4',
          order_id: 'o-4',
          procurement_status_after: 'ordered',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    const scopes = mocks.invalidateCache.mock.calls.at(-1)[0];
    expect(scopes).toEqual(
      expect.arrayContaining([
        'api:sales:orders',
        'api:sales:stats',
        'api:manage:notifications',
        'api:sales:notifications',
      ])
    );
    expect(scopes.join(',')).not.toContain('sales-token-3');
    expect(mocks.getAllSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates manage customer list caches for customer domain events', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-customer-1',
        event_type: 'customer_created',
        aggregate_type: 'customer',
        aggregate_id: 'customer-1',
        payload_json: JSON.stringify({
          customer_id: 'customer-1',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining([
        'api:manage:customers'
      ]),
      null
    );
  });

  it('invalidates strongly-typed sales order scope for order read events without leaking salesperson token', async () => {
    mocks.getSalespersonAccessTokens.mockResolvedValue(['sales-token-1']);

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-order-read-1',
        event_type: 'order_read_by_sales',
        aggregate_type: 'order',
        aggregate_id: 'order-1',
        payload_json: JSON.stringify({
          order_id: 'order-1',
          salesperson_id: 'sales-1',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining(['api:sales:orders']),
      null
    );
    expect(mocks.getSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates order, notification, and analytics scopes for line fulfillment updates through the generic order mutation path', async () => {
    mocks.getSalespersonAccessTokens.mockResolvedValue(['sales-token-line']);

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-line-1',
        event_type: 'order_line_fulfillment_updated',
        aggregate_type: 'order',
        aggregate_id: 'order-1',
        payload_json: JSON.stringify({
          order_id: 'order-1',
          order_line_id: 'line-1',
          salesperson_id: 'sales-1',
          action: 'ship',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining([
        'api:manage:orders',
        'api:manage:goods-overview',
        'api:manage:notifications',
        'api:sales:orders',
        'api:sales:stats',
        'api:sales:notifications',
      ]),
      null
    );
    expect(mocks.getSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates sales product scopes for order status changes that change sellable availability', async () => {
    mocks.getSalespersonAccessTokens.mockResolvedValue(['sales-token-order']);
    mocks.getAllSalespersonAccessTokens.mockResolvedValue([
      'sales-token-order',
      'sales-token-peer',
    ]);

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-order-status-1',
        event_type: 'order_status_changed_by_admin',
        aggregate_type: 'order',
        aggregate_id: 'order-1',
        payload_json: JSON.stringify({
          order_id: 'order-1',
          salesperson_id: 'sales-1',
          product_id: 'product-1',
          variant_id: 'variant-1',
          status: 'confirmed',
        }),
      },
      baseUrl: 'https://kk.example.com',
      state: {
        invalidatedUrls: new Set(),
        refreshedReadModels: new Set(),
        readModelRefreshes: new Map(),
        services: {},
      },
    });

    const scopes = mocks.invalidateCache.mock.calls.at(-1)[0];
    expect(scopes).toEqual(
      expect.arrayContaining(['api:sales:products', 'api:sales:orders', 'api:sales:stats'])
    );
    expect(scopes.join(',')).not.toContain('sales-token-');
    expect(mocks.getAllSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates v1 file detail and folder caches for v1 file update events', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-v1-file-1',
        event_type: 'v1_file_updated',
        aggregate_type: 'file',
        aggregate_id: 'file-1',
        payload_json: JSON.stringify({
          file_id: 'file-1',
          folder_ids: ['folder-1', 'folder-2'],
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining([
        'api:v1:files',
        'api:v1:folders'
      ]),
      null
    );
  });

  it('refreshes manage stats and dashboard projections for plain file uploads', async () => {
    const state = {
      invalidatedUrls: new Set(),
      allSalesTokens: null,
      salesTokensById: new Map(),
      refreshedReadModels: new Set(),
      readModelRefreshes: new Map(),
      services: {},
    };

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-file-upload-1',
        event_type: 'file_uploaded',
        aggregate_type: 'file',
        aggregate_id: 'file-1',
        payload_json: JSON.stringify({
          file: { id: 'file-1', filename: 'asset.png' },
        }),
      },
      baseUrl: 'https://kk.example.com',
      state,
    });

    expect(mocks.refreshSystemStats).toHaveBeenCalledWith('manage.stats');
    expect(mocks.refreshSystemStats).toHaveBeenCalledWith('manage.dashboard.overview');
    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining([
        'api:manage:stats',
        'api:manage:dashboard'
      ]),
      null
    );
  });

  it('invalidates v1 folder caches together with share caches for v1 folder events', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-v1-folder-1',
        event_type: 'v1_folder_updated',
        aggregate_type: 'folder',
        aggregate_id: 'folder-1',
        payload_json: JSON.stringify({
          folder_id: 'folder-1',
          parent_ids: ['folder-parent-1'],
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining([
        'api:v1:folders',
        'api:manage:shares'
      ]),
      null
    );
  });

  it('invalidates manage and sales space scopes for space file reorder events without token leakage', async () => {
    mocks.getAllSalespersonAccessTokens.mockResolvedValue(['sales-token-2']);

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-space-1',
        event_type: 'space_file_reordered',
        aggregate_type: 'space',
        aggregate_id: 'space-1',
        payload_json: JSON.stringify({
          space_id: 'space-1',
          product_ids: ['product-1'],
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining(['api:manage:spaces', 'api:sales:spaces']),
      null
    );
    expect(mocks.getAllSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates manage and sales product scopes for product events without token leakage', async () => {
    mocks.getAllSalespersonAccessTokens.mockResolvedValue(['sales-token-3']);

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-product-1',
        event_type: 'product_updated',
        aggregate_type: 'product',
        aggregate_id: 'product-1',
        payload_json: JSON.stringify({
          product_id: 'product-1',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining(['api:manage:products', 'api:sales:products']),
      null
    );
    expect(mocks.getAllSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates product availability and bound space scopes for purchase receipt events', async () => {
    mocks.getAllSalespersonAccessTokens.mockResolvedValue(['sales-token-receipt']);
    const db = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn(() => ({
          all: vi.fn(async () => ({
            results: sql.includes('FROM spaces')
              ? [{ id: 'space-product-1', parent_id: null }]
              : [],
          })),
        })),
      })),
    };

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db,
      event: {
        id: 'evt-receipt-1',
        event_type: 'purchase_receipt_recorded',
        aggregate_type: 'purchase_receipt',
        aggregate_id: 'receipt-1',
        payload_json: JSON.stringify({
          purchase_order_id: 'po-11',
          product_id: 'product-11',
          variant_id: 'variant-11',
          receipt_id: 'receipt-1',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining([
        'api:manage:purchase-orders',
        'api:manage:orders',
        'api:manage:products',
        'api:manage:spaces',
        'api:sales:products',
        'api:sales:spaces',
      ]),
      null
    );
    expect(mocks.getAllSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates product availability scopes for inventory receipt events by resolving variant product bindings', async () => {
    mocks.getAllSalespersonAccessTokens.mockResolvedValue(['sales-token-inventory']);
    const db = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn(() => ({
          all: vi.fn(async () => {
            if (sql.includes('FROM product_variants')) {
              return {
                results: [{ product_id: 'product-12' }],
              };
            }
            if (sql.includes('FROM spaces')) {
              return {
                results: [{ id: 'space-product-12', parent_id: 'space-parent-12' }],
              };
            }
            return { results: [] };
          }),
        })),
      })),
    };

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db,
      event: {
        id: 'evt-inventory-1',
        event_type: 'inventory_received',
        aggregate_type: 'inventory_event',
        aggregate_id: 'inventory-1',
        payload_json: JSON.stringify({
          variant_id: 'variant-12',
          purchase_receipt_id: 'receipt-12',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining([
        'api:manage:products',
        'api:manage:spaces',
        'api:sales:products',
        'api:sales:spaces',
      ]),
      null
    );
    expect(mocks.getAllSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates bound manage and sales space scopes for product archive events', async () => {
    mocks.getAllSalespersonAccessTokens.mockResolvedValue(['sales-token-4']);
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          all: vi.fn(async () => ({
            results: [
              { id: 'space-top-1', parent_id: null },
              { id: 'space-child-1', parent_id: 'space-parent-1' },
            ],
          })),
        })),
      })),
    };

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db,
      event: {
        id: 'evt-product-archive-1',
        event_type: 'product_archived',
        aggregate_type: 'product',
        aggregate_id: 'product-9',
        payload_json: JSON.stringify({
          product_id: 'product-9',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining('FROM spaces'));
    expect(mocks.invalidateCache).toHaveBeenCalledWith(
      expect.arrayContaining(['api:manage:spaces', 'api:sales:spaces', 'api:sales:products']),
      null
    );
    expect(mocks.getAllSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('invalidates manage trash scope when files or folders are soft-deleted and never touches salesperson tokens', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-file-del-1',
        event_type: 'file_deleted',
        aggregate_type: 'file',
        aggregate_id: 'file-1',
        payload_json: JSON.stringify({ file_id: 'file-1', folder_id: 'folder-1' }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenLastCalledWith(
      expect.arrayContaining(['api:manage:files', 'api:manage:folders', 'api:manage:trash']),
      null
    );

    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-folder-del-1',
        event_type: 'folder_deleted',
        aggregate_type: 'folder',
        aggregate_id: 'folder-1',
        payload_json: JSON.stringify({ folder_id: 'folder-1' }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.invalidateCache).toHaveBeenLastCalledWith(
      expect.arrayContaining(['api:manage:folders', 'api:manage:shares', 'api:manage:trash']),
      null
    );
    expect(mocks.getAllSalespersonAccessTokens).not.toHaveBeenCalled();
    expect(mocks.getSalespersonAccessTokens).not.toHaveBeenCalled();
  });

  it('refreshes read models and still invalidates declarative cache scopes safely even when baseUrl is missing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await DOMAIN_OUTBOX_CONSUMERS.cache({
        db: {},
        event: {
          id: 'evt-no-base-url',
          event_type: 'order_status_changed_by_admin',
          aggregate_type: 'order',
          aggregate_id: 'order-no-base',
          payload_json: JSON.stringify({
            order_id: 'order-no-base',
            status: 'confirmed',
          }),
        },
        baseUrl: null,
      });

      expect(mocks.refreshSystemStats).toHaveBeenCalledWith('manage.dashboard.overview');
      expect(mocks.refreshVariantSnapshotByOrderId).toHaveBeenCalledWith('order-no-base');
      expect(mocks.invalidateCache).toHaveBeenCalledTimes(1);
      expect(mocks.invalidateCache.mock.calls[0][0]).toEqual(
        expect.arrayContaining(['api:manage:orders', 'api:manage:inventory-dashboard'])
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('invalidates inventory-dashboard, stocktakes, and sales products scopes for stocktake_adjusted events', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-stocktake-1',
        event_type: 'stocktake_adjusted',
        aggregate_type: 'stocktake',
        aggregate_id: 'st-1',
        payload_json: JSON.stringify({
          stocktake_id: 'st-1',
          variant_ids: ['var-1'],
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    const invalidatedScopes = mocks.invalidateCache.mock.calls.flatMap((call) => call[0]);
    expect(invalidatedScopes).toEqual(
      expect.arrayContaining([
        'api:manage:inventory-dashboard',
        'api:manage:stocktakes',
        'api:sales:products',
      ])
    );
  });

  it('refreshes variant snapshots for order_status_changed_by_admin and order_status_changed_by_sales', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-status-sales',
        event_type: 'order_status_changed_by_sales',
        aggregate_type: 'order',
        aggregate_id: 'order-status-sales',
        payload_json: JSON.stringify({
          order_id: 'order-status-sales',
          status: 'void',
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.refreshVariantSnapshotByOrderId).toHaveBeenCalledWith('order-status-sales');
  });

  it('refreshes both previous/removed and current variants when order update payload carries variant diff metadata', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-order-edit-diff',
        event_type: 'order_updated_by_admin',
        aggregate_type: 'order',
        aggregate_id: 'order-edit-1',
        payload_json: JSON.stringify({
          order_id: 'order-edit-1',
          previousVariantIds: ['var-old-1'],
          removedVariantIds: ['var-removed-2'],
          before: { lines: [{ variantId: 'var-before-3' }] },
          after: { lines: [{ variantId: 'var-new-4' }] },
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.refreshVariantSnapshotByVariantIds).toHaveBeenCalledWith([
      'var-before-3',
      'var-new-4',
      'var-old-1',
      'var-removed-2',
    ]);
    expect(mocks.refreshVariantSnapshotByOrderId).toHaveBeenCalledWith('order-edit-1');
    expect(mocks.refreshVariantSnapshotAll).not.toHaveBeenCalled();
  });

  it('falls back to full variant snapshot refresh on order update when payload lacks variant diff metadata', async () => {
    await DOMAIN_OUTBOX_CONSUMERS.cache({
      db: {},
      event: {
        id: 'evt-order-edit-legacy',
        event_type: 'order_updated_by_sales',
        aggregate_type: 'order',
        aggregate_id: 'order-edit-2',
        payload_json: JSON.stringify({
          order_id: 'order-edit-2',
          change_count: 2,
        }),
      },
      baseUrl: 'https://kk.example.com',
    });

    expect(mocks.refreshVariantSnapshotAll).toHaveBeenCalledTimes(1);
    expect(mocks.refreshVariantSnapshotByOrderId).not.toHaveBeenCalled();
  });
});
