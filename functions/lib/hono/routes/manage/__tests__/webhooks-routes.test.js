import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  listAll: vi.fn(),
  listActiveByEvent: vi.fn(),
  listLogs: vi.fn(),
  getLogById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  getById: vi.fn(),
  getByIdWithSecret: vi.fn(),
  testById: vi.fn(),
  logAttempt: vi.fn(),
  scheduleAuditEvent: vi.fn(),
}));

vi.mock('../../../../../repositories/WebhookRepository.js', () => ({
  WebhookRepository: vi.fn(() => ({
    listAll: mocks.listAll,
    listActiveByEvent: mocks.listActiveByEvent,
    listLogs: mocks.listLogs,
    getLogById: mocks.getLogById,
    create: mocks.create,
    update: mocks.update,
    delete: mocks.remove,
    getById: mocks.getById,
    getByIdWithSecret: mocks.getByIdWithSecret,
    testById: mocks.testById,
    logAttempt: mocks.logAttempt,
  })),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

import webhooksApp from '../webhooks.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/webhooks/*', async (c, next) => {
    c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin' });
    await next();
  });
  app.route('/api/manage/webhooks', webhooksApp);
  return app;
}

describe('manage webhooks routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok', { status: 200 }))
    );
    mocks.listAll.mockResolvedValue([]);
    mocks.listActiveByEvent.mockResolvedValue([]);
    mocks.listLogs.mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 });
    mocks.getLogById.mockResolvedValue(null);
    mocks.create.mockResolvedValue({
      id: 'wh-1',
      url: 'https://example.com/hook',
      events: ['purchase_receipt_recorded'],
      headers: {},
      enabled: true,
    });
    mocks.update.mockResolvedValue({
      id: 'wh-1',
      url: 'https://example.com/hook-2',
      events: ['order_procurement_progressed'],
      headers: { 'X-KK': '2' },
      enabled: false,
    });
    mocks.remove.mockResolvedValue(true);
    mocks.getById.mockResolvedValue({
      id: 'wh-1',
      url: 'https://example.com/hook',
      events: ['purchase_receipt_recorded'],
      headers: {},
      enabled: true,
    });
    mocks.getByIdWithSecret.mockResolvedValue({
      id: 'wh-1',
      url: 'https://example.com/hook',
      events: ['purchase_receipt_recorded'],
      secret: 'existing-secret',
      headers: {},
      enabled: true,
    });
    mocks.testById.mockResolvedValue({ status: 200, success: true });
    mocks.logAttempt.mockResolvedValue(undefined);
  });

  it('uses runtime ENVIRONMENT binding when deciding whether localhost webhook URLs are allowed', async () => {
    const app = createApp();

    const devRes = await app.request(
      'http://localhost/api/manage/webhooks',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'http://localhost:8787/hook',
          events: ['purchase_receipt_recorded'],
        }),
      },
      { DB: {}, ENVIRONMENT: 'development' },
      { waitUntil: vi.fn() }
    );

    expect(devRes.status).toBe(201);

    const prodRes = await app.request(
      'http://localhost/api/manage/webhooks',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'http://localhost:8787/hook',
          events: ['purchase_receipt_recorded'],
        }),
      },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );

    expect(prodRes.status).toBe(400);
  });

  it('does not follow redirects when testing stored webhook URLs', async () => {
    const app = createApp();

    const response = await app.request(
      'http://localhost/api/manage/webhooks/wh-1/test',
      { method: 'POST' },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledWith(
      'https://example.com/hook',
      expect.objectContaining({
        redirect: 'manual',
      })
    );
  });

  it('does not follow redirects when retrying stored webhook deliveries', async () => {
    const app = createApp();
    mocks.getLogById.mockResolvedValueOnce({
      id: 'log-1',
      webhook_id: 'wh-1',
      event: 'purchase_receipt_recorded',
      payload: JSON.stringify({
        event_id: 'evt-1',
        event_type: 'purchase_receipt_recorded',
        event_version: 1,
        payload: { message: 'retry' },
      }),
      delivery_key: 'delivery-1',
      attempt_number: 1,
    });

    const response = await app.request(
      'http://localhost/api/manage/webhooks/logs/log-1/retry',
      { method: 'POST' },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledWith(
      'https://example.com/hook',
      expect.objectContaining({
        redirect: 'manual',
        signal: expect.anything(),
      })
    );
    expect(mocks.logAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        webhookId: 'wh-1',
        deliveryKey: 'delivery-1',
        statusCode: 200,
        success: true,
      })
    );
  });

  it('creates and updates manage webhook configs under /api/manage/webhooks', async () => {
    const app = createApp();

    const createRes = await app.request(
      'http://localhost/api/manage/webhooks',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://example.com/hook',
          events: ['purchase_receipt_recorded'],
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(createRes.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://example.com/hook',
        events: ['purchase_receipt_recorded'],
        actorId: 'admin-1',
      })
    );

    const updateRes = await app.request(
      'http://localhost/api/manage/webhooks/wh-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://example.com/hook-2',
          events: ['order_procurement_progressed'],
          enabled: false,
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(updateRes.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(
      'wh-1',
      expect.objectContaining({
        url: 'https://example.com/hook-2',
        events: ['order_procurement_progressed'],
        enabled: false,
        actorId: 'admin-1',
      })
    );
  });

  it('preserves existing webhook fields on partial update', async () => {
    const app = createApp();

    const updateRes = await app.request(
      'http://localhost/api/manage/webhooks/wh-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: false,
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(updateRes.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith('wh-1', {
      url: 'https://example.com/hook',
      events: ['purchase_receipt_recorded'],
      secret: 'existing-secret',
      headers: {},
      enabled: false,
      actorId: 'admin-1',
    });
  });

  it('lists only webhook-capable supported events and rejects cache-only event subscriptions', async () => {
    const app = createApp();

    const listRes = await app.request(
      'http://localhost/api/manage/webhooks',
      { method: 'GET' },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.supportedEvents).toContain('purchase_receipt_recorded');
    expect(listJson.supportedEvents).toContain('file_uploaded');
    expect(listJson.supportedEvents).not.toContain('product_archived');
    expect(listJson.supportedEvents).not.toContain('order_line_fulfillment_updated');

    const rejectRes = await app.request(
      'http://localhost/api/manage/webhooks',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://example.com/hook',
          events: ['product_archived'],
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(rejectRes.status).toBe(400);
    await expect(rejectRes.json()).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('invalid webhook events: product_archived'),
    });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('deletes manage webhook configs under /api/manage/webhooks/:id', async () => {
    const app = createApp();

    const deleteRes = await app.request(
      'http://localhost/api/manage/webhooks/wh-1',
      {
        method: 'DELETE',
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(deleteRes.status).toBe(200);
    expect(mocks.remove).toHaveBeenCalledWith('wh-1');
  });

  it('returns 400 when stored webhook log payload JSON is malformed or missing on manual retry', async () => {
    const app = createApp();
    mocks.getLogById.mockResolvedValueOnce({
      id: 'log-bad-json',
      webhook_id: 'wh-1',
      event: 'purchase_receipt_recorded',
      payload: '{invalid-json',
      delivery_key: 'delivery-bad',
      attempt_number: 1,
    });

    const response = await app.request(
      'http://localhost/api/manage/webhooks/logs/log-bad-json/retry',
      { method: 'POST' },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );

    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.logAttempt).not.toHaveBeenCalled();

    mocks.getLogById.mockResolvedValueOnce({
      id: 'log-null-payload',
      webhook_id: 'wh-1',
      event: 'purchase_receipt_recorded',
      payload: null,
      delivery_key: 'delivery-null',
      attempt_number: 1,
    });
    const nullRes = await app.request(
      'http://localhost/api/manage/webhooks/logs/log-null-payload/retry',
      { method: 'POST' },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );
    expect(nullRes.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves original deliveryKey on manual retry, classifies 429/408 as retryable, and returns 502 on upstream failure', async () => {
    const app = createApp();
    const logRow = {
      id: 'log-repeat',
      webhook_id: 'wh-1',
      event: 'purchase_receipt_recorded',
      payload: JSON.stringify({
        event_id: 'evt-1',
        event_type: 'purchase_receipt_recorded',
        event_version: 1,
        payload: { ok: true },
      }),
      delivery_key: 'evt-1:wh-1:v1',
      attempt_number: 1,
    };
    mocks.getLogById.mockResolvedValue(logRow);
    fetch
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('timeout', { status: 408 }));

    const first = await app.request(
      'http://localhost/api/manage/webhooks/logs/log-repeat/retry',
      { method: 'POST' },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );
    const second = await app.request(
      'http://localhost/api/manage/webhooks/logs/log-repeat/retry',
      { method: 'POST' },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );

    expect(first.status).toBe(502);
    expect(second.status).toBe(502);
    expect(mocks.logAttempt).toHaveBeenCalledTimes(2);
    const firstCall = mocks.logAttempt.mock.calls[0][0];
    const secondCall = mocks.logAttempt.mock.calls[1][0];
    expect(firstCall.deliveryKey).toBe('evt-1:wh-1:v1');
    expect(secondCall.deliveryKey).toBe('evt-1:wh-1:v1');
    expect(firstCall.classification).toBe('retryable');
    expect(secondCall.classification).toBe('retryable');
  });

  it('serves GET /api/manage/webhooks/logs without being shadowed by GET /:id (OUT-01)', async () => {
    const app = createApp();
    mocks.listLogs.mockResolvedValueOnce({
      items: [{ id: 'whlog-1', webhook_id: 'wh-1', event: 'file_uploaded', success: 1 }],
      total: 1,
      limit: 20,
      offset: 0,
    });

    const res = await app.request(
      'http://localhost/api/manage/webhooks/logs?webhook_id=wh-1&success=1&limit=20',
      { method: 'GET' },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.getById).not.toHaveBeenCalled();
    expect(mocks.listLogs).toHaveBeenCalledWith(
      expect.objectContaining({
        webhookId: 'wh-1',
        success: '1',
      })
    );
    const json = await res.json();
    expect(json.data.items).toHaveLength(1);
    expect(json.data.total).toBe(1);
  });

  it('rejects forbidden or case-colliding webhook headers with 400 and supports clearing secret via null (OUT-10)', async () => {
    const app = createApp();

    const forbiddenRes = await app.request(
      'http://localhost/api/manage/webhooks',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://example.com/hook',
          events: ['purchase_receipt_recorded'],
          headers: { 'x-webhook-signature': 'forged', Host: 'evil.example' },
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(forbiddenRes.status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();

    mocks.update.mockResolvedValueOnce({
      id: 'wh-1',
      url: 'https://example.com/hook',
      events: ['purchase_receipt_recorded'],
      secret: null,
      hasSecret: false,
      headers: {},
      enabled: true,
    });
    const clearSecretRes = await app.request(
      'http://localhost/api/manage/webhooks/wh-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: null }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(clearSecretRes.status).toBe(200);
    const clearedJson = await clearSecretRes.json();
    expect(clearedJson.data.hasSecret).toBe(false);
    expect(mocks.update).toHaveBeenCalledWith(
      'wh-1',
      expect.objectContaining({ secret: null })
    );
  });

  it('catches fetch timeout/network errors on test and retry, returning 502 with failure log & audit (OUT-10)', async () => {
    const app = createApp();
    fetch.mockRejectedValueOnce(new Error('network timeout at https://hook.example?token=supersecret123'));

    const testRes = await app.request(
      'http://localhost/api/manage/webhooks/wh-1/test',
      { method: 'POST' },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );
    expect(testRes.status).toBe(502);
    const testJson = await testRes.json();
    expect(testJson.success).toBe(false);
    expect(testJson.error).toBe(testJson.data.error);
    expect(testJson.message).toBe(testJson.data.error);
    expect(testJson.error).toBeTruthy();
    expect(testJson.data.error).not.toContain('supersecret123');
    expect(testJson.error).not.toContain('supersecret123');
    expect(mocks.logAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ webhookId: 'wh-1', success: false, classification: 'retryable' })
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'webhook.test', result: 'failed' })
    );

    mocks.getLogById.mockResolvedValueOnce({
      id: 'log-net-fail',
      webhook_id: 'wh-1',
      event: 'purchase_receipt_recorded',
      payload: JSON.stringify({ event_id: 'evt-9', event_type: 'purchase_receipt_recorded', payload: {} }),
      delivery_key: 'evt-9:wh-1:v1',
      attempt_number: 1,
    });
    fetch.mockRejectedValueOnce(new TypeError('fetch failed'));

    const retryRes = await app.request(
      'http://localhost/api/manage/webhooks/logs/log-net-fail/retry',
      { method: 'POST' },
      { DB: {}, ENVIRONMENT: 'production' },
      { waitUntil: vi.fn() }
    );
    expect(retryRes.status).toBe(502);
    const retryJson = await retryRes.json();
    expect(retryJson.success).toBe(false);
    expect(retryJson.error).toBe(retryJson.data.error);
    expect(retryJson.message).toBe(retryJson.data.error);
    expect(retryJson.error).toContain('fetch failed');
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'webhook.retry', result: 'failed' })
    );
  });

  it('serves GET /api/v1/webhooks/logs via v1 thin re-export with HTTP 200 (OUT-01)', async () => {
    const v1Webhooks = (await import('../../v1/webhooks.js')).default;
    const v1App = new Hono();
    v1App.route('/api/v1/webhooks', v1Webhooks);
    mocks.listLogs.mockResolvedValueOnce({
      items: [{ id: 'whlog-v1', webhook_id: 'wh-1', event: 'file_uploaded', success: 1 }],
      total: 1,
      limit: 20,
      offset: 0,
    });

    const res = await v1App.request(
      'http://localhost/api/v1/webhooks/logs?limit=20',
      { method: 'GET' },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(res.status).toBe(200);
    expect(mocks.getById).not.toHaveBeenCalled();
    const json = await res.json();
    expect(json.data.items).toHaveLength(1);
  });
});
