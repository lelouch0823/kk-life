// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  storeFile: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  publishSingleDomainEventAndPoll: vi.fn(async () => []),
  ensureOrderFolder: vi.fn(),
}));

vi.mock('../../../../../api/utils/file-utils.js', () => ({
  storeFile: mocks.storeFile,
}));

vi.mock('../../../../../api/utils/folder-utils.js', () => ({
  ensureOrderFolder: mocks.ensureOrderFolder,
}));

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../_shared/domain-outbox.js', () => ({
  publishSingleDomainEventAndPoll: mocks.publishSingleDomainEventAndPoll,
}));

vi.mock('../../../_shared/utils.js', () => ({
  MSG: {
    AUTH: {
      FORBIDDEN: 'FORBIDDEN',
    },
    FILE: {
      UPLOAD_SUCCESS: 'UPLOAD_SUCCESS',
      INSTANT_UPLOAD: 'INSTANT_UPLOAD',
    },
  },
  getFileUrl: vi.fn((key) => `/file/${key}`),
  timestampToIso: vi.fn(() => '2026-03-30T00:00:00.000Z'),
}));

import filesApp from '../files.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/sales/:token/*', async (c, next) => {
    c.set('salesperson', { id: 'sales-1', name: 'Sales One' });
    await next();
  });
  app.route('/api/sales/:token', filesApp);
  return app;
}

describe('sales files routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureOrderFolder.mockResolvedValue('folder-order-1');
    mocks.storeFile.mockResolvedValue({
      id: 'file-sales-1',
      name: 'sales-upload.txt',
      size: 21,
      type: 'text/plain',
      storageKey: 'storage-sales-1',
      instantUpload: false,
    });
  });

  it('publishes file_uploaded through outbox after salesperson upload', async () => {
    const app = createApp();
    const formData = new FormData();
    formData.append(
      'file',
      new Blob(['sales-upload-body'], { type: 'text/plain' }),
      'sales-upload.txt'
    );

    const res = await app.request(
      'http://localhost/api/sales/token-1/upload?orderId=order-1',
      { method: 'POST', body: formData },
      {
        DB: {
          prepare: vi.fn(() => ({
            bind: vi.fn(() => ({
              first: vi.fn(async () => ({ order_no: 'SO-1001' })),
            })),
          })),
          batch: vi.fn(async () => []),
        },
      },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.storeFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(File),
      expect.objectContaining({
        createdBy: 'sales-1',
      })
    );
    expect(mocks.publishSingleDomainEventAndPoll).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        event_type: 'file_uploaded',
        aggregate_type: 'file',
        aggregate_id: 'file-sales-1',
        payload: expect.objectContaining({
          file: expect.objectContaining({
            id: 'file-sales-1',
            filename: 'sales-upload.txt',
          }),
        }),
      }),
      'file-uploaded:file-sales-1'
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sales.file.upload',
        targetId: 'file-sales-1',
      })
    );
  });

  it('rejects upload attempts against another salesperson order', async () => {
    const app = createApp();
    const formData = new FormData();
    formData.append(
      'file',
      new Blob(['sales-upload-body'], { type: 'text/plain' }),
      'sales-upload.txt'
    );

    const res = await app.request(
      'http://localhost/api/sales/token-1/upload?orderId=order-foreign',
      { method: 'POST', body: formData },
      {
        DB: {
          prepare: vi.fn(() => ({
            bind: vi.fn(() => ({
              first: vi.fn(async () => null),
            })),
          })),
        },
      },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(403);
    expect(mocks.storeFile).not.toHaveBeenCalled();
  });

  it('requires salesperson uploads to target a non-archived order', async () => {
    const app = createApp();
    const formData = new FormData();
    formData.append(
      'file',
      new Blob(['sales-upload-body'], { type: 'text/plain' }),
      'sales-upload.txt'
    );
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        first: vi.fn(async () => null),
      })),
    }));

    const res = await app.request(
      'http://localhost/api/sales/token-1/upload?orderId=order-archived',
      { method: 'POST', body: formData },
      {
        DB: {
          prepare,
        },
      },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(403);
    expect(prepare.mock.calls[0][0]).toContain('archived_at IS NULL');
    expect(mocks.storeFile).not.toHaveBeenCalled();
  });

  it('returns 400 when file field is missing or not a File object', async () => {
    const app = createApp();
    const formData = new FormData();
    formData.append('file', 'not-a-file-string');

    const res = await app.request(
      'http://localhost/api/sales/token-1/upload',
      { method: 'POST', body: formData },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.storeFile).not.toHaveBeenCalled();
  });

  it('maps invalid contentHash or hash mismatch errors from storeFile to HTTP 400', async () => {
    mocks.storeFile.mockRejectedValueOnce(new Error('Invalid contentHash'));
    const app = createApp();
    const formData = new FormData();
    formData.append('file', new Blob(['hello'], { type: 'text/plain' }), 'a.txt');

    const res = await app.request(
      'http://localhost/api/sales/token-1/upload?contentHash=bad-hash',
      { method: 'POST', body: formData },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Invalid contentHash');
  });

  it('[ORD-08] rejects salesperson file upload against confirmed/fulfilled orders with 400 and redacts sensitive salesperson fields from file_uploaded outbox payload', async () => {
    const appWithSensitiveUser = new Hono();
    appWithSensitiveUser.onError((err, c) =>
      c.json(
        { success: false, error: err?.message || 'Internal Error' },
        Number(err?.statusCode || 500)
      )
    );
    appWithSensitiveUser.use('/api/sales/:token/*', async (c, next) => {
      c.set('salesperson', {
        id: 'sales-1',
        name: 'Sales One',
        phone: '13800138000',
        sessionId: 'sess-secret-1',
        token_version: 7,
        salesStoreIds: ['store-a'],
      });
      await next();
    });
    appWithSensitiveUser.route('/api/sales/:token', filesApp);

    // 1. 已确认订单禁止上传附件（返回 400）
    const formDataBlocked = new FormData();
    formDataBlocked.append('file', new Blob(['x'], { type: 'text/plain' }), 'x.txt');
    const blockedRes = await appWithSensitiveUser.request(
      'http://localhost/api/sales/token-1/upload?orderId=order-confirmed',
      { method: 'POST', body: formDataBlocked },
      {
        DB: {
          prepare: vi.fn((sql) => ({
            bind: vi.fn(() => ({
              first: vi.fn(async () => {
                if (sql.includes('SELECT order_no FROM orders')) return null;
                if (sql.includes('SELECT status, archived_at FROM orders')) {
                  return { status: 'confirmed', archived_at: null };
                }
                return null;
              }),
            })),
          })),
        },
      },
      { waitUntil: vi.fn() }
    );
    expect(blockedRes.status).toBe(400);
    expect(mocks.storeFile).not.toHaveBeenCalled();

    // 2. 普通上传成功后，file_uploaded Outbox payload 仅含 { id, name }，绝不泄露 phone / sessionId / token_version
    const formDataOk = new FormData();
    formDataOk.append('file', new Blob(['ok'], { type: 'text/plain' }), 'ok.txt');
    const okRes = await appWithSensitiveUser.request(
      'http://localhost/api/sales/token-1/upload',
      { method: 'POST', body: formDataOk },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(okRes.status).toBe(200);
    const outboxEvent = mocks.publishSingleDomainEventAndPoll.mock.calls[0][1];
    expect(outboxEvent.payload.user).toEqual({ id: 'sales-1', name: 'Sales One' });
    expect(outboxEvent.payload.user).not.toHaveProperty('phone');
    expect(outboxEvent.payload.user).not.toHaveProperty('sessionId');
    expect(outboxEvent.payload.user).not.toHaveProperty('token_version');
    expect(outboxEvent.payload.user).not.toHaveProperty('salesStoreIds');
  });
});
