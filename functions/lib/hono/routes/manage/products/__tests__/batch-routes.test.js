import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  batchImport: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  scheduleProductCacheInvalidation: vi.fn(async () => []),
  scheduleCategoryCacheInvalidation: vi.fn(async () => undefined),
  refreshProductProjectionByVariantIds: vi.fn(async () => undefined),
  refreshProductProjectionByProductIds: vi.fn(async () => undefined),
  categoryFindById: vi.fn(),
  commandReserve: vi.fn(),
  commandBuildDeleteStatement: vi.fn(),
  commandDeleteRun: vi.fn(async () => ({ meta: { changes: 1 } })),
  commandBuildFinalizeStatement: vi.fn(),
  commandFinalizeRun: vi.fn(async () => ({ meta: { changes: 1 } })),
  randomUUID: vi.fn(),
}));

vi.mock('../../../../../../services/ProductCatalogService.js', () => ({
  ProductCatalogService: vi.fn(() => ({
    batchImport: mocks.batchImport,
  })),
  buildVariantMatchKey: vi.fn(),
  mergeIncomingWithExisting: vi.fn(),
}));

vi.mock('../../../../../../services/ProductProjectionRefreshService.js', () => ({
  ProductProjectionRefreshService: vi.fn(() => ({
    refreshByVariantIds: mocks.refreshProductProjectionByVariantIds,
    refreshByProductIds: mocks.refreshProductProjectionByProductIds,
  })),
}));

vi.mock('../../../../../../repositories/CategoryRepository.js', () => ({
  CategoryRepository: vi.fn(() => ({
    findById: mocks.categoryFindById,
  })),
}));

vi.mock('../../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../../../../services/_shared/cache-invalidation.js', () => ({
  scheduleProductCacheInvalidation: mocks.scheduleProductCacheInvalidation,
  scheduleCategoryCacheInvalidation: mocks.scheduleCategoryCacheInvalidation,
}));

vi.mock('../../../../../../repositories/CommandIdempotencyRepository.js', () => ({
  CommandIdempotencyRepository: vi.fn(() => ({
    reserveCommand: mocks.commandReserve,
    buildDeleteStatement: mocks.commandBuildDeleteStatement,
    buildFinalizeStatement: mocks.commandBuildFinalizeStatement,
  })),
}));

import batchApp from '../batch.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/manage/products/batch', batchApp);
  return app;
}

describe('manage products batch route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => mocks.randomUUID());
    mocks.randomUUID.mockReturnValue('generated-product-batch-idempotency-key');
    mocks.batchImport.mockResolvedValue({
      success: true,
      count: 3,
      summary: {
        createdProducts: 2,
        updatedProducts: 1,
      },
    });
    mocks.commandReserve.mockResolvedValue({
      existing: false,
      ownsReservation: true,
      record: { command_id: 'cmd-product-batch-1' },
    });
    mocks.commandBuildDeleteStatement.mockReturnValue({
      run: mocks.commandDeleteRun,
    });
    mocks.commandBuildFinalizeStatement.mockReturnValue({
      run: mocks.commandFinalizeRun,
    });
  });

  it('audits product batch import summary', async () => {
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/products/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ name: 'P1' }] }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'product.batch_import',
        result: 'success',
        metadata: expect.objectContaining({ imported: 3, created: 2, updated: 1 }),
      })
    );
  });

  it('records failed batch imports as audit failures with current summary fields', async () => {
    mocks.batchImport.mockResolvedValueOnce({
      success: false,
      count: 0,
      summary: {
        createdProducts: 0,
        updatedProducts: 0,
      },
      errors: ['Failed to process item SPU-1: invalid status'],
    });

    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/products/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ name: 'P1' }] }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'product.batch_import',
        result: 'failure',
        metadata: expect.objectContaining({ imported: 0, created: 0, updated: 0 }),
      })
    );
  });

  it('replays the original batch import response for the same Idempotency-Key', async () => {
    const storedResponses = new Map();
    mocks.commandBuildFinalizeStatement.mockImplementation((_commandId, responseJson) => ({
      run: vi.fn(async () => {
        storedResponses.set('product-batch-key-1', responseJson);
        return { meta: { changes: 1 } };
      }),
    }));
    mocks.commandReserve.mockImplementation(
      async (_commandType, scopeKey, idempotencyKey, requestFingerprint) => {
        if (idempotencyKey === 'product-batch-key-1' && storedResponses.has(idempotencyKey)) {
          return {
            existing: true,
            ownsReservation: false,
            record: {
              command_id: 'cmd-product-batch-1',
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
            command_id: 'cmd-product-batch-1',
            scope_key: scopeKey,
            idempotency_key: idempotencyKey,
            request_fingerprint: requestFingerprint,
          },
        };
      }
    );

    const app = createApp();
    const request = () =>
      app.request(
        'http://localhost/api/manage/products/batch',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'product-batch-key-1',
          },
          body: JSON.stringify({ items: [{ name: 'Batch Tee', variants: [{ sku: 'SKU-1' }] }] }),
        },
        { DB: {} },
        { waitUntil: vi.fn() }
      );

    const first = await request();
    const second = await request();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(await first.clone().json());
    expect(mocks.batchImport).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleProductCacheInvalidation).toHaveBeenCalledTimes(1);
  });

  it('rejects batch import retries that reuse the same Idempotency-Key with a different payload', async () => {
    mocks.commandReserve.mockResolvedValue({
      existing: true,
      ownsReservation: false,
      record: {
        command_id: 'cmd-product-batch-2',
        scope_key: 'product_batch_import:anonymous',
        idempotency_key: 'product-batch-key-2',
        request_fingerprint: JSON.stringify({
          items: [{ name: 'Batch Tee', variants: [{ sku: 'SKU-1' }] }],
        }),
        response_json: null,
        status: 'in_flight',
      },
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/products/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'product-batch-key-2',
        },
        body: JSON.stringify({ items: [{ name: 'Batch Pants', variants: [{ sku: 'SKU-2' }] }] }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(
      expect.objectContaining({
        error: '同一个幂等键不能提交不同的批量导入请求',
      })
    );
    expect(mocks.batchImport).not.toHaveBeenCalled();
  });

  it('refreshes projections and publishes product ids for batch status changes', async () => {
    const updateStatements = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            return stmt;
          }),
          all: vi.fn(async () => ({
            results: [{ product_id: 'prod-1' }, { product_id: 'prod-2' }],
          })),
        };
        if (sql.includes('UPDATE product_variants')) {
          updateStatements.push(stmt);
        }
        return stmt;
      }),
      batch: vi.fn(async () => updateStatements.map(() => ({ success: true }))),
    };
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/products/batch/status',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ variantIds: ['var-1', 'var-2'], status: 'archived' }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledWith(updateStatements);
    expect(mocks.refreshProductProjectionByVariantIds).toHaveBeenCalledWith(
      ['var-1', 'var-2'],
      expect.anything(),
      { strict: true }
    );
    expect(mocks.scheduleProductCacheInvalidation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventType: 'product_batch_archived',
        productIds: ['prod-1', 'prod-2'],
      }),
      expect.objectContaining({
        commandId: undefined,
        correlationId: undefined,
      })
    );
  });

  it('retries batch-import side effects without rerunning the batch after cache publish failures', async () => {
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
            command_id: 'cmd-product-batch-retry-1',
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
          commandState.set('product-batch-key-retry-1', {
            commandId,
            requestFingerprint:
              commandState.get('product-batch-key-retry-1')?.requestFingerprint ||
              JSON.stringify({ items: [{ name: 'Batch Tee', variants: [{ sku: 'SKU-1' }] }] }),
            responseJson: responseJson == null ? null : JSON.stringify(responseJson),
            status,
          });
          return { meta: { changes: 1 } };
        }),
      })
    );
    mocks.scheduleProductCacheInvalidation
      .mockRejectedValueOnce(new Error('publish failed'))
      .mockResolvedValueOnce([]);

    const app = createApp();
    const request = () =>
      app.request(
        'http://localhost/api/manage/products/batch',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'product-batch-key-retry-1',
          },
          body: JSON.stringify({ items: [{ name: 'Batch Tee', variants: [{ sku: 'SKU-1' }] }] }),
        },
        { DB: {} },
        { waitUntil: vi.fn() }
      );

    const first = await request();
    const second = await request();

    expect(first.status).toBe(500);
    expect(second.status).toBe(200);
    expect(mocks.batchImport).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleProductCacheInvalidation).toHaveBeenCalledTimes(2);
  });

  it('retries batch-import finalize failures without generating duplicate cache events', async () => {
    const commandState = new Map();
    let committedFinalizeAttempts = 0;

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
            command_id: 'cmd-product-batch-finalize-1',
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
          if (status === 'committed') {
            committedFinalizeAttempts += 1;
            if (committedFinalizeAttempts === 1) {
              throw new Error('finalize committed failed');
            }
          }
          commandState.set('product-batch-key-finalize-1', {
            commandId,
            requestFingerprint: JSON.stringify({
              items: [{ name: 'Batch Tee', variants: [{ sku: 'SKU-1' }] }],
            }),
            responseJson: responseJson == null ? null : JSON.stringify(responseJson),
            status,
          });
          return { meta: { changes: 1 } };
        }),
      })
    );
    mocks.scheduleProductCacheInvalidation
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(
        new Error('D1_ERROR: UNIQUE constraint failed: domain_outbox.idempotency_key')
      );

    const app = createApp();
    const request = () =>
      app.request(
        'http://localhost/api/manage/products/batch',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'product-batch-key-finalize-1',
          },
          body: JSON.stringify({ items: [{ name: 'Batch Tee', variants: [{ sku: 'SKU-1' }] }] }),
        },
        { DB: {} },
        { waitUntil: vi.fn() }
      );

    const first = await request();
    const second = await request();

    expect(first.status).toBe(500);
    expect(second.status).toBe(200);
    expect(mocks.batchImport).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleProductCacheInvalidation).toHaveBeenCalledTimes(2);
    expect(mocks.scheduleProductCacheInvalidation.mock.calls[0][2]).toEqual(
      expect.objectContaining({
        commandId: 'cmd-product-batch-finalize-1',
        correlationId: 'cmd-product-batch-finalize-1',
      })
    );
    expect(mocks.scheduleProductCacheInvalidation.mock.calls[1][2]).toEqual(
      expect.objectContaining({
        commandId: 'cmd-product-batch-finalize-1',
        correlationId: 'cmd-product-batch-finalize-1',
      })
    );
  });

  it('chunks > 100 variant status updates into D1-safe batches and <= 90 IN queries', async () => {
    const selectBindLengths = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            if (sql.includes('SELECT DISTINCT product_id')) {
              selectBindLengths.push(params.length);
            }
            return stmt;
          }),
          all: vi.fn(async () => ({
            results: [{ product_id: 'prod-batch-1' }],
          })),
        };
        return stmt;
      }),
      batch: vi.fn(async (statements = []) => statements.map(() => ({ success: true }))),
    };
    const app = createApp();
    const variantIds = Array.from({ length: 205 }, (_, index) => `var-${index + 1}`);

    // 不传 executionCtx 同步验证安全兜底
    const res = await app.request(
      'http://localhost/api/manage/products/batch/status',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ variantIds, status: 'archived' }),
      },
      { DB: db }
    );

    expect(res.status).toBe(200);
    expect(db.batch).toHaveBeenCalledTimes(3);
    expect(db.batch.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 5]);
    expect(selectBindLengths).toEqual([90, 90, 25]);
    expect(Math.max(...selectBindLengths)).toBeLessThanOrEqual(90);
  });

  it('batch updates product status with D1-safe chunks, projection refresh, and audit log', async () => {
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            return stmt;
          }),
          all: vi.fn(async () => ({
            results: stmt.params.map((id) => ({ id })),
          })),
        };
        return stmt;
      }),
      batch: vi.fn(async (statements = []) => statements.map(() => ({ success: true }))),
    };
    const app = createApp();
    const productIds = Array.from({ length: 55 }, (_, i) => `prod-${i + 1}`);

    const res = await app.request(
      'http://localhost/api/manage/products/batch/product-status',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productIds, status: 'archived' }),
      },
      { DB: db }
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.count).toBe(55);
    // 55 个商品：50 * 2 = 100 语句 + 5 * 2 = 10 语句，确保单批 <= 100
    expect(db.batch.mock.calls.map(([batch]) => batch.length)).toEqual([100, 10]);
    expect(mocks.refreshProductProjectionByProductIds).toHaveBeenCalledWith(
      productIds,
      null,
      { strict: true }
    );
    expect(mocks.scheduleProductCacheInvalidation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventType: 'product_batch_archived',
        productIds,
      }),
      expect.anything()
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'product.batch_status',
        result: 'success',
        metadata: expect.objectContaining({ count: 55, status: 'archived' }),
      })
    );
  });

  it('batch updates product category and invalidates product & category caches', async () => {
    mocks.categoryFindById.mockResolvedValueOnce({ id: 'cat-1', name: '家居陈设' });
    const executedSqls = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            return stmt;
          }),
          all: vi.fn(async () => ({
            results: [{ id: 'p-1' }, { id: 'p-2' }],
          })),
        };
        return stmt;
      }),
      batch: vi.fn(async (statements = []) => {
        for (const s of statements) executedSqls.push(s.sql);
        return statements.map(() => ({ success: true }));
      }),
    };
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/products/batch/category',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productIds: ['p-1', 'p-2'], categoryId: 'cat-1' }),
      },
      { DB: db }
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data).toEqual({ count: 2, categoryId: 'cat-1', categoryName: '家居陈设' });
    expect(executedSqls.filter((s) => s.includes('UPDATE products SET category'))).toHaveLength(2);
    expect(executedSqls.filter((s) => s.includes('INSERT OR IGNORE INTO product_categories'))).toHaveLength(2);
    expect(mocks.refreshProductProjectionByProductIds).toHaveBeenCalledWith(['p-1', 'p-2'], null);
    expect(mocks.scheduleCategoryCacheInvalidation).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'product.batch_category',
        result: 'success',
      })
    );
  });

  it('returns 404 when target category does not exist on batch category update', async () => {
    mocks.categoryFindById.mockResolvedValueOnce(null);
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/products/batch/category',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productIds: ['p-1'], categoryId: 'missing-cat' }),
      },
      { DB: {} }
    );

    expect(res.status).toBe(404);
  });
});
