import { describe, expect, it, vi } from 'vitest';
import { ErpSyncRepository, ERP_SEALED_PREFIX } from '../ErpSyncRepository.js';

function createConnectionRow(overrides = {}) {
  return {
    id: 'erp_1',
    name: 'Generic ERP Prod',
    adapter_type: 'generic',
    base_url: 'https://erp.example.com',
    auth_type: 'api_key',
    credentials: JSON.stringify({
      apiKey: 'live-secret-api-key',
      password: 'live-secret-password',
    }),
    config: JSON.stringify({
      webhook_secret: 'whsec_plaintext_secret',
      custom_api_token: 'tok_hidden_secret',
      maxPages: 25,
      requestTimeoutMs: 8000,
    }),
    sync_direction: 'push',
    enabled: 1,
    last_sync_at: null,
    last_sync_status: null,
    last_error: null,
    created_by: 'admin-1',
    created_at: 1700000000000,
    updated_by: 'admin-1',
    updated_at: 1700000000000,
    ...overrides,
  };
}

describe('ErpSyncRepository secret redaction, zero-decrypt listing & delete status (INV-05)', () => {
  it('masks credentials and strips ALL sensitive config keys in public getConnectionById / listConnections', async () => {
    const rowWithSecret = createConnectionRow();
    const rowWithoutSecret = createConnectionRow({
      id: 'erp_2',
      config: JSON.stringify({ maxPages: 10 }),
    });

    const db = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => rowWithSecret),
        })),
        all: vi.fn(async () => ({
          results: sql.includes('ORDER BY') ? [rowWithSecret, rowWithoutSecret] : [],
        })),
      })),
    };

    const repo = new ErpSyncRepository(db);
    const single = await repo.getConnectionById('erp_1');
    const list = await repo.listConnections();

    expect(single.credentials).toEqual({ apiKey: '***', password: '***' });
    expect(single.config).toEqual({ maxPages: 25, requestTimeoutMs: 8000 });
    expect(single.config.webhook_secret).toBeUndefined();
    expect(single.config.custom_api_token).toBeUndefined();
    expect(single.hasWebhookSecret).toBe(true);
    expect(JSON.stringify(single)).not.toContain('live-secret-api-key');
    expect(JSON.stringify(single)).not.toContain('whsec_plaintext_secret');
    expect(JSON.stringify(single)).not.toContain('tok_hidden_secret');

    expect(list).toHaveLength(2);
    expect(list[0].hasWebhookSecret).toBe(true);
    expect(list[0].config.webhook_secret).toBeUndefined();
    expect(list[0].config.custom_api_token).toBeUndefined();
    expect(list[1].hasWebhookSecret).toBe(false);
    expect(JSON.stringify(list)).not.toContain('live-secret-api-key');
    expect(JSON.stringify(list)).not.toContain('whsec_plaintext_secret');
    expect(JSON.stringify(list)).not.toContain('tok_hidden_secret');
  });

  it('listConnections performs ZERO AES-GCM decryption so corrupt/rotated sealed rows never break GET /connections', async () => {
    const corruptSealedRow = createConnectionRow({
      id: 'erp_corrupt',
      credentials: `${ERP_SEALED_PREFIX}INVALID_IV:INVALID_CIPHER`,
      config: JSON.stringify({
        webhook_secret: `${ERP_SEALED_PREFIX}BAD:DATA`,
        api_key: `${ERP_SEALED_PREFIX}BAD:KEY`,
        maxPages: 10,
      }),
    });

    const db = {
      prepare: vi.fn(() => ({
        all: vi.fn(async () => ({ results: [corruptSealedRow] })),
        bind: vi.fn(() => ({
          first: vi.fn(async () => corruptSealedRow),
        })),
      })),
    };

    const decryptSpy = vi.spyOn(crypto.subtle, 'decrypt');
    const repo = new ErpSyncRepository(db);

    const list = await repo.listConnections();
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(list).toHaveLength(1);
    expect(list[0].credentials).toEqual({ configured: true });
    expect(list[0].hasCredentials).toBe(true);
    expect(list[0].hasWebhookSecret).toBe(true);
    expect(list[0].config).toEqual({ maxPages: 10 });
    expect(JSON.stringify(list)).not.toContain('INVALID_CIPHER');

    // getConnectionById 面对损坏密文也安全降级不抛 500
    const detail = await repo.getConnectionById('erp_corrupt');
    expect(detail.credentials).toEqual({ configured: true });
    expect(detail.config).toEqual({ maxPages: 10 });
    decryptSpy.mockRestore();
  });

  it('returns raw credentials and config secrets from getConnectionByIdWithSecrets', async () => {
    const row = createConnectionRow();
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => row),
        })),
      })),
    };

    const repo = new ErpSyncRepository(db);
    const internal = await repo.getConnectionByIdWithSecrets('erp_1');

    expect(internal.credentials).toEqual({
      apiKey: 'live-secret-api-key',
      password: 'live-secret-password',
    });
    expect(internal.config).toEqual({
      webhook_secret: 'whsec_plaintext_secret',
      custom_api_token: 'tok_hidden_secret',
      maxPages: 25,
      requestTimeoutMs: 8000,
    });
    expect(internal.hasWebhookSecret).toBe(true);
  });

  it('preserves existing secrets on masked/empty updates, supports null deletion, and encrypts SENSITIVE_KEY_PATTERN config keys', async () => {
    let persistedRow = createConnectionRow();
    const db = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn((...args) => ({
          first: vi.fn(async () => persistedRow),
          run: vi.fn(async () => {
            if (sql.startsWith('UPDATE erp_connections')) {
              // buildSetClause sorts keys alphabetically: config, credentials, name, updated_at, updated_by
              persistedRow = {
                ...persistedRow,
                config: args[0],
                credentials: args[1],
                name: args[2],
              };
            }
            return { meta: { changes: 1 } };
          }),
        })),
      })),
    };

    const repo = new ErpSyncRepository(db);
    const updated = await repo.updateConnection('erp_1', {
      name: 'Generic ERP Renamed',
      credentials: { apiKey: '***', password: null },
      config: { maxPages: 50, requestTimeoutMs: 12000 },
      actorId: 'admin-2',
    });

    expect(updated.name).toBe('Generic ERP Renamed');
    expect(updated.hasWebhookSecret).toBe(true);
    expect(updated.config).toEqual({ maxPages: 50, requestTimeoutMs: 12000 });
    // custom_api_token 也已被加密落库，不含明文
    expect(persistedRow.config).not.toContain('tok_hidden_secret');

    const internalAfter = await repo.getConnectionByIdWithSecrets('erp_1');
    expect(internalAfter.credentials).toEqual({
      apiKey: 'live-secret-api-key',
    });
    expect(internalAfter.config).toEqual({
      webhook_secret: 'whsec_plaintext_secret',
      custom_api_token: 'tok_hidden_secret',
      maxPages: 50,
      requestTimeoutMs: 12000,
    });
  });

  it('deleteConnection returns boolean based on real DB changes', async () => {
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn((id) => ({
          run: vi.fn(async () => ({ meta: { changes: id === 'erp_existing' ? 1 : 0 } })),
        })),
      })),
    };
    const repo = new ErpSyncRepository(db);
    await expect(repo.deleteConnection('erp_existing')).resolves.toBe(true);
    await expect(repo.deleteConnection('erp_missing')).resolves.toBe(false);
  });
});
