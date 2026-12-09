import { describe, expect, it, vi } from 'vitest';
import { ErpSyncRepository } from '../ErpSyncRepository.js';

function createConnectionRow(overrides = {}) {
  return {
    id: 'erp_1',
    name: 'Kingdee Prod',
    adapter_type: 'rest',
    base_url: 'https://erp.example.com',
    auth_type: 'api_key',
    credentials: JSON.stringify({
      apiKey: 'live-secret-api-key',
      password: 'live-secret-password',
    }),
    config: JSON.stringify({
      webhook_secret: 'whsec_plaintext_secret',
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

describe('ErpSyncRepository secret redaction & internal secret access', () => {
  it('masks credentials and strips config.webhook_secret in public getConnectionById / listConnections', async () => {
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
    expect(single.hasWebhookSecret).toBe(true);
    expect(JSON.stringify(single)).not.toContain('live-secret-api-key');
    expect(JSON.stringify(single)).not.toContain('whsec_plaintext_secret');

    expect(list).toHaveLength(2);
    expect(list[0].hasWebhookSecret).toBe(true);
    expect(list[0].config.webhook_secret).toBeUndefined();
    expect(list[1].hasWebhookSecret).toBe(false);
    expect(JSON.stringify(list)).not.toContain('live-secret-api-key');
    expect(JSON.stringify(list)).not.toContain('whsec_plaintext_secret');
  });

  it('returns raw credentials and config.webhook_secret from getConnectionByIdWithSecrets', async () => {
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
      maxPages: 25,
      requestTimeoutMs: 8000,
    });
    expect(internal.hasWebhookSecret).toBe(true);
  });
});
