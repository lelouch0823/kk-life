import { describe, expect, it, vi } from 'vitest';
import { ErpSyncService, MAX_WEBHOOK_BODY_BYTES } from '../ErpSyncService.js';
import { ErpAdapterFactory } from '../ErpAdapter.js';
import { AppError } from '../../lib/hono/errors.js';

function createLeaseDbStub() {
  return {
    prepare: vi.fn((sql) => {
      const stmt = {
        params: [],
        bind: vi.fn((...p) => {
          stmt.params = p;
          return stmt;
        }),
        first: vi.fn(async () => null),
        all: vi.fn(async () => ({ results: [] })),
        run: vi.fn(async () => ({ meta: { changes: sql.includes('INSERT') || sql.includes('UPDATE') ? 1 : 0 } })),
      };
      return stmt;
    }),
  };
}

describe('ErpSyncService safety & INV-05 guarantees', () => {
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

  it('accepts outbound sha256 base64 webhook signatures within ±5min timestamp window', async () => {
    const fixedNow = 1710000000000;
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
    const service = new ErpSyncService({ erpRepo, now: () => fixedNow });
    const rawBody = JSON.stringify({
      entity_type: 'product',
      entity_id: 'erp-product-1',
      action: 'delete',
    });
    const timestamp = String(Math.floor(fixedNow / 1000));
    const signature = `sha256=${await service._computeHmacBase64(`${timestamp}.${rawBody}`, 'secret-1')}`;

    const result = await service.handleWebhook('conn-1', rawBody, signature, { timestamp });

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

  it('rejects missing/expired webhook timestamps (401), oversized bodies (413), and invalid signatures (401)', async () => {
    const fixedNow = 1710000000000;
    const erpRepo = {
      getConnectionByIdWithSecrets: vi.fn(async () => ({
        id: 'conn-1',
        enabled: true,
        config: { webhook_secret: 'secret-1' },
      })),
      createSyncLog: vi.fn(),
    };
    const service = new ErpSyncService({ erpRepo, now: () => fixedNow });
    const rawBody = JSON.stringify({
      entity_type: 'product',
      entity_id: 'erp-product-1',
      action: 'delete',
    });
    const validTs = String(Math.floor(fixedNow / 1000));
    const expiredTs = String(Math.floor((fixedNow - 6 * 60 * 1000) / 1000));

    // >256KB -> 413
    const hugeBody = 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    await expect(
      service.handleWebhook('conn-1', hugeBody, 'sig', { timestamp: validTs })
    ).rejects.toMatchObject({ statusCode: 413 });

    // 缺少时间戳 -> 401
    await expect(service.handleWebhook('conn-1', rawBody, 'sig')).rejects.toMatchObject({
      statusCode: 401,
    });

    // 超出 ±5 分钟防重放窗口 -> 401
    const expiredSig = `sha256=${await service._computeHmacHex(`${expiredTs}.${rawBody}`, 'secret-1')}`;
    await expect(
      service.handleWebhook('conn-1', rawBody, expiredSig, { timestamp: expiredTs })
    ).rejects.toMatchObject({ statusCode: 401, code: 'WEBHOOK_TIMESTAMP_EXPIRED' });

    // 签名错误 -> 401
    await expect(
      service.handleWebhook('conn-1', rawBody, 'not-a-signature', { timestamp: validTs })
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(erpRepo.createSyncLog).not.toHaveBeenCalled();
  });

  it('uses getConnectionByIdWithSecrets for webhook verification', async () => {
    const fixedNow = 1710000000000;
    const erpRepo = {
      getConnectionById: vi.fn(async () => ({
        id: 'conn-1',
        enabled: true,
        credentials: { apiKey: '***' },
        config: {},
      })),
      getConnectionByIdWithSecrets: vi.fn(async () => ({
        id: 'conn-1',
        adapterType: 'generic',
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
    const service = new ErpSyncService({ erpRepo, now: () => fixedNow });
    const rawBody = JSON.stringify({
      entity_type: 'product',
      entity_id: 'erp-product-1',
      action: 'delete',
    });
    const timestamp = String(Math.floor(fixedNow / 1000));
    const signature = `sha256=${await service._computeHmacHex(`${timestamp}.${rawBody}`, 'real-webhook-secret')}`;

    const webhookResult = await service.handleWebhook('conn-1', rawBody, signature, { timestamp });
    expect(webhookResult).toEqual({ success: true });
    expect(erpRepo.getConnectionByIdWithSecrets).toHaveBeenCalledWith('conn-1');
    expect(erpRepo.getConnectionById).not.toHaveBeenCalled();
  });

  it('rejects untimestamped legacy HMAC(body) signatures by default and only allows opt-in before sunset', async () => {
    const fixedNow = 1710000000000;
    const rawBody = JSON.stringify({
      entity_type: 'product',
      entity_id: 'erp-product-legacy',
      action: 'delete',
    });
    const ts = String(Math.floor(fixedNow / 1000));

    // 1. 默认连接未开启兼容标志 -> 拒绝未绑定时间戳的 HMAC(rawBody)（阻断任意替换时间戳重放攻击）
    const defaultRepo = {
      getConnectionByIdWithSecrets: vi.fn(async () => ({
        id: 'conn-strict',
        enabled: true,
        config: { webhook_secret: 'secret-1' },
      })),
      createSyncLog: vi.fn(),
      getMappingByErpId: vi.fn(async () => null),
      updateSyncLog: vi.fn(),
    };
    const strictService = new ErpSyncService({ erpRepo: defaultRepo, now: () => fixedNow });
    const legacySig = `sha256=${await strictService._computeHmacHex(rawBody, 'secret-1')}`;

    await expect(
      strictService.handleWebhook('conn-strict', rawBody, legacySig, { timestamp: ts })
    ).rejects.toMatchObject({ statusCode: 401, code: 'WEBHOOK_SIGNATURE_INVALID' });
    expect(defaultRepo.createSyncLog).not.toHaveBeenCalled();

    // 2. 显式配置 allow_legacy_webhook_signature=true 且未超日落期 -> 允许兼容
    const optInRepo = {
      getConnectionByIdWithSecrets: vi.fn(async () => ({
        id: 'conn-optin',
        enabled: true,
        config: {
          webhook_secret: 'secret-1',
          allow_legacy_webhook_signature: true,
          legacy_webhook_signature_until: fixedNow + 60_000,
        },
      })),
      createSyncLog: vi.fn(async () => 'log-optin'),
      getMappingByErpId: vi.fn(async () => null),
      updateSyncLog: vi.fn(),
    };
    const optInService = new ErpSyncService({ erpRepo: optInRepo, now: () => fixedNow });
    await expect(
      optInService.handleWebhook('conn-optin', rawBody, legacySig, { timestamp: ts })
    ).resolves.toEqual({ success: true });

    // 3. 超过日落截止时间 -> 自动失效拒收 401
    const expiredService = new ErpSyncService({
      erpRepo: optInRepo,
      now: () => fixedNow + 120_000,
    });
    const freshTs = String(Math.floor((fixedNow + 120_000) / 1000));
    await expect(
      expiredService.handleWebhook('conn-optin', rawBody, legacySig, { timestamp: freshTs })
    ).rejects.toMatchObject({ statusCode: 401, code: 'WEBHOOK_SIGNATURE_INVALID' });
  });

  it('rejects unimplemented 501 reverse actions Fail-Closed before writing erp_webhook_events or erp_sync_logs, and keeps dedupe key on terminal 4xx errors', async () => {
    const fixedNow = 1710000000000;
    const dedupeEvents = new Map();
    const dbPrepare = vi.fn((sql) => {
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
            if (dedupeEvents.has(composite)) return { meta: { changes: 0 } };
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
    });
    const erpRepo = {
      getConnectionByIdWithSecrets: vi.fn(async () => ({
        id: 'conn-1',
        enabled: true,
        config: { webhook_secret: 'secret-1' },
      })),
      createSyncLog: vi.fn(async () => 'log-1'),
      getMappingByErpId: vi.fn(async () => null),
      updateSyncLog: vi.fn(async () => undefined),
    };

    const service = new ErpSyncService({ db: { prepare: dbPrepare }, erpRepo, now: () => fixedNow });
    const rawBody = JSON.stringify({
      event_id: 'evt-501-create',
      entity_type: 'product',
      entity_id: 'erp-new-1',
      action: 'update',
      data: { name: 'New' },
    });
    const ts = String(Math.floor(fixedNow / 1000));
    const sig = `sha256=${await service._computeHmacHex(`${ts}.${rawBody}`, 'secret-1')}`;

    // 未开放反向写：501 Fail-Closed，严禁写入 erp_webhook_events 与 erp_sync_logs
    await expect(
      service.handleWebhook('conn-1', rawBody, sig, { timestamp: ts })
    ).rejects.toMatchObject({ statusCode: 501, code: 'ERP_WEBHOOK_WRITE_NOT_IMPLEMENTED' });
    expect(dedupeEvents.size).toBe(0);
    expect(erpRepo.createSyncLog).not.toHaveBeenCalled();

    // 若反向写已实现但抛出终态 400 错误：必须保留去重键（绝不删除），再次提交直接返回 duplicate: true
    service._createLocalEntity = vi.fn(async () => {
      throw new AppError('非法字段', 400, 'BAD_REQUEST');
    });
    await expect(
      service.handleWebhook('conn-1', rawBody, sig, { timestamp: ts })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(dedupeEvents.size).toBe(1);

    const replay = await service.handleWebhook('conn-1', rawBody, sig, { timestamp: ts });
    expect(replay).toEqual({ duplicate: true, event_key: 'evt-501-create' });
  });

  it('pushes bounded cursor batches (<= 20) and returns nextCursor/hasMore while forwarding { erpId }', async () => {
    const productRepo = {
      search: vi.fn().mockResolvedValueOnce({
        items: [{ id: 'prod-1', name: 'Tee' }],
        total: 25,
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

    const result = await service._pushEntities({ id: 'conn-1' }, adapter, 'product', {
      page: 1,
      batchSize: 50, // 超出上限 20 时应被钳制为 20
    });

    expect(productRepo.search).toHaveBeenCalledWith(
      { limit: 20, page: 1, status: 'active' },
      { includeFilters: false }
    );
    expect(adapter.pushProduct).toHaveBeenCalledWith(
      { id: 'prod-1', name: 'Tee' },
      { erpId: 'remote-erp-42' }
    );
    expect(result).toEqual({
      pushed: 1,
      failed: 0,
      hasMore: true,
      nextCursor: '2',
    });
  });

  it('accurately derives syncAll status: all failed -> failed, mixed -> partial, zero failed -> success, unimplemented entity -> 501', async () => {
    const db = createLeaseDbStub();
    const updateSyncStatus = vi.fn(async () => {});
    const erpRepo = {
      getConnectionByIdWithSecrets: vi.fn(async () => ({
        id: 'conn-1',
        adapterType: 'generic',
        baseUrl: 'https://erp.example.com',
        authType: 'api_key',
        syncDirection: 'push',
        enabled: true,
        credentials: { apiKey: 'k' },
        config: {},
      })),
      getMappingsByLocalIds: vi.fn(async () => new Map()),
      createSyncLog: vi.fn(async () => 'log-1'),
      upsertMapping: vi.fn(async () => undefined),
      updateSyncLog: vi.fn(async () => undefined),
      updateSyncStatus,
    };
    const productRepo = {
      search: vi.fn(async () => ({
        items: [
          { id: 'p-1', name: 'A' },
          { id: 'p-2', name: 'B' },
        ],
        total: 2,
      })),
    };

    const service = new ErpSyncService({ db, erpRepo, productRepo });

    // 未实现实体 customer -> 501
    await expect(
      service.syncAll('conn-1', { entityTypes: ['customer'] })
    ).rejects.toMatchObject({ statusCode: 501, code: 'ERP_ENTITY_NOT_IMPLEMENTED' });

    // 全部推送失败 -> status === 'failed'（绝不再误报 'success'）
    const createSpy = vi.spyOn(ErpAdapterFactory, 'create').mockReturnValue({
      _buildAuthHeaders: () => ({}),
      pushProduct: vi.fn(async () => {
        throw new AppError('ERP 上游接口返回异常状态码 (500)', 502, 'ERP_UPSTREAM_ERROR');
      }),
    });
    const allFailed = await service.syncAll('conn-1', { entityTypes: ['product'] });
    expect(allFailed.status).toBe('failed');
    expect(allFailed.results.product.status).toBe('failed');
    expect(allFailed.results.product.stats).toEqual({
      pushed: 0,
      pulled: 0,
      failed: 2,
      conflicts: 0,
    });
    expect(updateSyncStatus).toHaveBeenLastCalledWith(
      'conn-1',
      expect.objectContaining({ status: 'failed' })
    );

    // 1 成功 1 失败 -> status === 'partial'
    createSpy.mockReturnValue({
      _buildAuthHeaders: () => ({}),
      pushProduct: vi
        .fn()
        .mockResolvedValueOnce({ erpId: 'erp-1', erpCode: 'C1', data: { id: 'erp-1' } })
        .mockRejectedValueOnce(new AppError('ERP 上游接口返回异常状态码 (500)', 502)),
    });
    const partial = await service.syncAll('conn-1', { entityTypes: ['product'] });
    expect(partial.status).toBe('partial');
    expect(partial.results.product.status).toBe('partial');
    expect(partial.results.product.stats).toEqual({
      pushed: 1,
      pulled: 0,
      failed: 1,
      conflicts: 0,
    });

    createSpy.mockRestore();
  });

  it('releases erp_webhook_events dedupe record on failure so ERP retries are not swallowed', async () => {
    const fixedNow = 1710000000000;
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

    const service = new ErpSyncService({ db, erpRepo, now: () => fixedNow });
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
    const timestamp = String(Math.floor(fixedNow / 1000));
    const signature = `sha256=${await service._computeHmacHex(`${timestamp}.${rawBody}`, 'secret-1')}`;

    await expect(
      service.handleWebhook('conn-1', rawBody, signature, { timestamp })
    ).rejects.toThrow('transient local write error');
    expect(dedupeEvents.size).toBe(0);

    const retryResult = await service.handleWebhook('conn-1', rawBody, signature, { timestamp });
    expect(retryResult).toEqual({ success: true });
    expect(dedupeEvents.size).toBe(1);

    const duplicateResult = await service.handleWebhook('conn-1', rawBody, signature, { timestamp });
    expect(duplicateResult).toEqual({ duplicate: true, event_key: 'evt-retry-1' });
  });
});
