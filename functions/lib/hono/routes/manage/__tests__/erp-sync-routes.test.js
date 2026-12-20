import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { AppError, NotFoundError } from '../../../errors.js';
import { MAX_WEBHOOK_BODY_BYTES } from '../../../../../services/ErpSyncService.js';

const mocks = vi.hoisted(() => ({
  listConnections: vi.fn(),
  createConnection: vi.fn(),
  updateConnection: vi.fn(),
  deleteConnection: vi.fn(),
  handleWebhook: vi.fn(),
  testConnection: vi.fn(),
  syncAll: vi.fn(),
}));

vi.mock('../../../../../repositories/ErpSyncRepository.js', () => ({
  ErpSyncRepository: vi.fn(() => ({
    listConnections: mocks.listConnections,
    createConnection: mocks.createConnection,
    updateConnection: mocks.updateConnection,
    deleteConnection: mocks.deleteConnection,
  })),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (c, next) => {
    if (!c.get('user')) return c.json({ success: false, error: 'auth required' }, 401);
    return next();
  },
}));

vi.mock('../../../../../services/ErpSyncService.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ErpSyncService: vi.fn(() => ({
      handleWebhook: mocks.handleWebhook,
      testConnection: mocks.testConnection,
      syncAll: mocks.syncAll,
    })),
  };
});

import erpSyncApp from '../erp-sync.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/erp-sync/*', async (c, next) => {
    c.set('user', { id: 'admin-1' });
    await next();
  });
  app.route('/api/manage/erp-sync', erpSyncApp);
  return app;
}

function createPublicApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/manage/erp-sync', erpSyncApp);
  return app;
}

describe('manage ERP sync routes (INV-05)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listConnections.mockResolvedValue([
      {
        id: 'erp-1',
        name: 'Generic ERP',
        stats: { total: 5, success: 3, failed: 1, pending: 1, conflict: 0 },
      },
    ]);
    mocks.createConnection.mockResolvedValue({ id: 'erp-1', name: 'Generic ERP' });
    mocks.updateConnection.mockResolvedValue({ id: 'erp-1', name: 'Generic ERP' });
    mocks.deleteConnection.mockResolvedValue(true);
    mocks.handleWebhook.mockResolvedValue({ success: true });
    mocks.testConnection.mockResolvedValue({ success: true, message: '连接成功' });
    mocks.syncAll.mockResolvedValue({ status: 'success', results: {} });
  });

  it('returns aggregated stats inline on GET /connections to eliminate N+1 stats requests', async () => {
    const response = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections',
      { method: 'GET' },
      { DB: {} }
    );

    expect(response.status).toBe(200);
    expect(mocks.listConnections).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({
      success: true,
      data: [
        {
          id: 'erp-1',
          name: 'Generic ERP',
          stats: { total: 5, success: 3, failed: 1, pending: 1, conflict: 0 },
        },
      ],
    });
  });

  it('rejects private ERP base URLs when creating connections', async () => {
    const response = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Unsafe ERP',
          adapterType: 'generic',
          baseUrl: 'http://169.254.169.254',
          authType: 'api_key',
        }),
      },
      { DB: {} }
    );

    expect(response.status).toBe(400);
    expect(mocks.createConnection).not.toHaveBeenCalled();
  });

  it('rejects private ERP base URLs when updating connections', async () => {
    const response = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections/erp-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: 'http://10.0.0.1',
        }),
      },
      { DB: {} }
    );

    expect(response.status).toBe(400);
    expect(mocks.updateConnection).not.toHaveBeenCalled();
  });

  it('rejects adapterType=rest with 400 (aligned with DB CHECK) and unimplemented adapters/auth/pull with 501', async () => {
    const restRes = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Legacy Rest',
          adapterType: 'rest',
          baseUrl: 'https://erp.example.com',
        }),
      },
      { DB: {} }
    );
    expect(restRes.status).toBe(400);

    const kingdeeRes = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Kingdee',
          adapterType: 'kingdee',
          baseUrl: 'https://erp.example.com',
        }),
      },
      { DB: {} }
    );
    expect(kingdeeRes.status).toBe(501);

    const oauthRes = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'OAuth ERP',
          adapterType: 'generic',
          baseUrl: 'https://erp.example.com',
          authType: 'oauth2',
        }),
      },
      { DB: {} }
    );
    expect(oauthRes.status).toBe(501);
  });

  it('allows null values in PUT /connections/:id credentials to delete keys and returns 404 on deleting missing connection', async () => {
    const updateRes = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections/erp-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          credentials: { apiKey: null },
        }),
      },
      { DB: {} }
    );
    expect(updateRes.status).toBe(200);
    expect(mocks.updateConnection).toHaveBeenCalledWith(
      'erp-1',
      expect.objectContaining({ credentials: { apiKey: null } })
    );

    mocks.deleteConnection.mockResolvedValueOnce(false);
    const deleteMissingRes = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections/missing-id',
      { method: 'DELETE' },
      { DB: {} }
    );
    expect(deleteMissingRes.status).toBe(404);
  });

  it('propagates service AppError status codes through Hono errorHandler on /test and /sync', async () => {
    mocks.testConnection.mockRejectedValueOnce(new NotFoundError('连接不存在'));
    const testRes = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections/missing/test',
      { method: 'POST' },
      { DB: {} }
    );
    expect(testRes.status).toBe(404);

    // 未实现 customer 同步 -> 501
    const syncCustomerRes = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections/erp-1/sync',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entityTypes: ['customer'] }),
      },
      { DB: {} }
    );
    expect(syncCustomerRes.status).toBe(501);

    // 游标分批参数转发
    const syncOkRes = await createApp().request(
      'http://localhost/api/manage/erp-sync/connections/erp-1/sync',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entityTypes: ['product'], cursor: '2', batchSize: 15 }),
      },
      { DB: {} }
    );
    expect(syncOkRes.status).toBe(200);
    expect(mocks.syncAll).toHaveBeenCalledWith(
      'erp-1',
      expect.objectContaining({ entityTypes: ['product'], cursor: '2', batchSize: 15 })
    );
  });

  it('allows signed ERP webhooks to reach HMAC handler with timestamp and blocks >256KB payload with 413', async () => {
    const response = await createPublicApp().request(
      'http://localhost/api/manage/erp-sync/connections/erp-1/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': 'abc123',
          'X-Webhook-Timestamp': '1710000000',
        },
        body: JSON.stringify({ entity_type: 'product', entity_id: 'erp-prod-1' }),
      },
      { DB: {} }
    );

    expect(response.status).toBe(200);
    expect(mocks.handleWebhook).toHaveBeenCalledWith(
      'erp-1',
      JSON.stringify({ entity_type: 'product', entity_id: 'erp-prod-1' }),
      'abc123',
      { timestamp: '1710000000' }
    );

    const oversizedRes = await createPublicApp().request(
      'http://localhost/api/manage/erp-sync/connections/erp-1/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': 'abc123',
          'X-Webhook-Timestamp': '1710000000',
        },
        body: 'a'.repeat(MAX_WEBHOOK_BODY_BYTES + 10),
      },
      { DB: {} }
    );
    expect(oversizedRes.status).toBe(413);
  });

  it('returns service status via errorHandler for invalid ERP webhook signatures', async () => {
    mocks.handleWebhook.mockRejectedValueOnce(new AppError('webhook 签名验证失败', 401));

    const response = await createPublicApp().request(
      'http://localhost/api/manage/erp-sync/connections/erp-1/webhook',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': 'bad-signature',
          'X-Webhook-Timestamp': '1710000000',
        },
        body: JSON.stringify({ entity_type: 'product', entity_id: 'erp-prod-1' }),
      },
      { DB: {} }
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(
      expect.objectContaining({ success: false, error: 'webhook 签名验证失败' })
    );
  });
});
