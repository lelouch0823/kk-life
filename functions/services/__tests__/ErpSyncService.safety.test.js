import { describe, expect, it, vi } from 'vitest';
import { ErpSyncService } from '../ErpSyncService.js';

describe('ErpSyncService safety limits', () => {
  it('falls back when crypto.subtle.timingSafeEqual is unavailable', () => {
    const service = new ErpSyncService({ erpRepo: {} });
    const original = globalThis.crypto.subtle.timingSafeEqual;
    globalThis.crypto.subtle.timingSafeEqual = undefined;

    try {
      expect(service._timingSafeEqual('abc', 'abc')).toBe(true);
      expect(service._timingSafeEqual('abc', 'abd')).toBe(false);
      expect(service._timingSafeEqual('abc', 'abcd')).toBe(false);
    } finally {
      globalThis.crypto.subtle.timingSafeEqual = original;
    }
  });

  it('stops pull pagination at configured maxPages even when remote keeps hasMore true', async () => {
    const service = new ErpSyncService({
      erpRepo: {
        createSyncLog: vi.fn(async () => 'log-1'),
        getMappingByErpId: vi.fn(async () => null),
        upsertMapping: vi.fn(async () => undefined),
        updateSyncLog: vi.fn(async () => undefined),
      },
    });
    service._createLocalEntity = vi.fn(async () => 'local-1');
    const adapter = {
      listRemote: vi
        .fn()
        .mockResolvedValueOnce({ items: [{ id: 'erp-1' }], hasMore: true })
        .mockResolvedValueOnce({ items: [{ id: 'erp-2' }], hasMore: true })
        .mockResolvedValueOnce({ items: [{ id: 'erp-3' }], hasMore: false }),
    };

    const result = await service._pullEntities(
      { id: 'conn-1', config: { maxPages: 2 } },
      adapter,
      'product'
    );

    expect(adapter.listRemote).toHaveBeenCalledTimes(2);
    expect(result.pulled).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it('accepts outbound sha256 base64 webhook signatures', async () => {
    const erpRepo = {
      getConnectionById: vi.fn(async () => ({
        id: 'conn-1',
        enabled: true,
        config: { webhook_secret: 'secret-1' },
      })),
      createSyncLog: vi.fn(async () => 'log-1'),
      getMappingByErpId: vi.fn(async () => null),
      updateSyncLog: vi.fn(async () => undefined),
    };
    const service = new ErpSyncService({ erpRepo });
    const rawBody = JSON.stringify({
      entity_type: 'product',
      entity_id: 'erp-product-1',
      action: 'delete',
    });
    const signature = `sha256=${await service._computeHmacBase64(rawBody, 'secret-1')}`;

    const result = await service.handleWebhook('conn-1', rawBody, signature);

    expect(result).toEqual({ success: true });
    expect(erpRepo.createSyncLog).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-1',
        entityType: 'product',
        erpId: 'erp-product-1',
      })
    );
    expect(erpRepo.updateSyncLog).toHaveBeenCalledWith('log-1', { status: 'success' });
  });

  it('marks invalid webhook signatures as unauthorized', async () => {
    const erpRepo = {
      getConnectionById: vi.fn(async () => ({
        id: 'conn-1',
        enabled: true,
        config: { webhook_secret: 'secret-1' },
      })),
      createSyncLog: vi.fn(),
    };
    const service = new ErpSyncService({ erpRepo });
    const rawBody = JSON.stringify({
      entity_type: 'product',
      entity_id: 'erp-product-1',
      action: 'delete',
    });

    await expect(service.handleWebhook('conn-1', rawBody, 'not-a-signature')).rejects.toMatchObject(
      { statusCode: 401 }
    );
    expect(erpRepo.createSyncLog).not.toHaveBeenCalled();
  });

  it('uses getConnectionByIdWithSecrets for webhook verification and outbound testConnection', async () => {
    const erpRepo = {
      getConnectionById: vi.fn(async () => ({
        id: 'conn-1',
        enabled: true,
        credentials: { apiKey: '***' },
        config: {},
      })),
      getConnectionByIdWithSecrets: vi.fn(async () => ({
        id: 'conn-1',
        adapterType: 'rest',
        baseUrl: 'https://erp.example.com',
        authType: 'api_key',
        enabled: true,
        credentials: { apiKey: 'real-secret-token' },
        config: { webhook_secret: 'real-webhook-secret' },
      })),
      createSyncLog: vi.fn(async () => 'log-1'),
      getMappingByErpId: vi.fn(async () => null),
      updateSyncLog: vi.fn(async () => undefined),
    };
    const service = new ErpSyncService({ erpRepo });
    const rawBody = JSON.stringify({
      entity_type: 'product',
      entity_id: 'erp-product-1',
      action: 'delete',
    });
    const signature = `sha256=${await service._computeHmacHex(rawBody, 'real-webhook-secret')}`;

    const webhookResult = await service.handleWebhook('conn-1', rawBody, signature);
    expect(webhookResult).toEqual({ success: true });
    expect(erpRepo.getConnectionByIdWithSecrets).toHaveBeenCalledWith('conn-1');
    expect(erpRepo.getConnectionById).not.toHaveBeenCalled();
  });

  it('reads productRepo.search().items with includeFilters: false and forwards { erpId } to push adapters', async () => {
    const productRepo = {
      search: vi
        .fn()
        .mockResolvedValueOnce({
          items: [{ id: 'prod-1', name: 'Tee' }],
          total: 1,
        }),
    };
    const erpRepo = {
      getMapping: vi.fn(async () => ({ id: 'map-1', erpId: 'remote-erp-42' })),
      createSyncLog: vi.fn(async () => 'log-1'),
      upsertMapping: vi.fn(async () => undefined),
      updateSyncLog: vi.fn(async () => undefined),
    };
    const service = new ErpSyncService({ erpRepo, productRepo });
    const adapter = {
      pushProduct: vi.fn(async (entity, opts) => ({
        erpId: opts?.erpId || 'new-erp-id',
        erpCode: 'CODE-42',
        data: { id: opts?.erpId, name: entity.name },
      })),
    };

    const result = await service._pushEntities({ id: 'conn-1' }, adapter, 'product');

    expect(productRepo.search).toHaveBeenCalledWith(
      { limit: 100, page: 1, status: 'active' },
      { includeFilters: false }
    );
    expect(adapter.pushProduct).toHaveBeenCalledWith(
      { id: 'prod-1', name: 'Tee' },
      { erpId: 'remote-erp-42' }
    );
    expect(erpRepo.createSyncLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'update', entityId: 'prod-1' })
    );
    expect(result).toEqual({ pushed: 1, failed: 0 });
  });

  it('releases erp_webhook_events dedupe record on failure so ERP retries are not swallowed', async () => {
    const dedupeEvents = new Map();
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            return stmt;
          }),
          run: vi.fn(async () => {
            if (sql.includes('INSERT OR IGNORE INTO erp_webhook_events')) {
              const [id, connectionId, eventKey] = stmt.params;
              const composite = `${connectionId}:${eventKey}`;
              if (dedupeEvents.has(composite)) {
                return { meta: { changes: 0 } };
              }
              dedupeEvents.set(composite, id);
              return { meta: { changes: 1 } };
            }
            if (sql.includes('DELETE FROM erp_webhook_events WHERE id = ?')) {
              const [id] = stmt.params;
              for (const [key, storedId] of dedupeEvents.entries()) {
                if (storedId === id) dedupeEvents.delete(key);
              }
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 1 } };
          }),
        };
        return stmt;
      }),
    };

    const erpRepo = {
      getConnectionByIdWithSecrets: vi.fn(async () => ({
        id: 'conn-1',
        enabled: true,
        config: { webhook_secret: 'secret-1' },
      })),
      createSyncLog: vi.fn(async () => 'log-1'),
      getMappingByErpId: vi.fn(async () => ({ localId: 'local-1' })),
      updateSyncLog: vi.fn(async () => undefined),
    };

    const service = new ErpSyncService({ db, erpRepo });
    // 第一次处理失败，第二次重试成功
    service._updateLocalEntity = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient local write error'))
      .mockResolvedValueOnce(undefined);

    const rawBody = JSON.stringify({
      event_id: 'evt-retry-1',
      entity_type: 'product',
      entity_id: 'erp-prod-1',
      action: 'update',
      data: { name: 'Updated' },
    });
    const signature = `sha256=${await service._computeHmacHex(rawBody, 'secret-1')}`;

    await expect(service.handleWebhook('conn-1', rawBody, signature)).rejects.toThrow(
      'transient local write error'
    );
    expect(dedupeEvents.size).toBe(0);

    // ERP 重试同一 event_id 应被执行而不是返回 duplicate
    const retryResult = await service.handleWebhook('conn-1', rawBody, signature);
    expect(retryResult).toEqual({ success: true });
    expect(dedupeEvents.size).toBe(1);

    // 成功后再次重放应幂等去重
    const duplicateResult = await service.handleWebhook('conn-1', rawBody, signature);
    expect(duplicateResult).toEqual({ duplicate: true, event_key: 'evt-retry-1' });
  });
});
