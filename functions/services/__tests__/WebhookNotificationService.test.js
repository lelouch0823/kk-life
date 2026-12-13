import { describe, expect, it, vi } from 'vitest';
import { WebhookNotificationService } from '../WebhookNotificationService.js';

describe('WebhookNotificationService', () => {
  it('does not follow redirects when sending configured notification webhooks and cancels unconsumed response body', async () => {
    const cancelSpy = vi.fn(async () => {});
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: { cancel: cancelSpy },
    }));
    const service = new WebhookNotificationService(
      {},
      {
        fetch: fetchMock,
        settingsRepo: {
          getAllGrouped: vi.fn(async () => ({
            notifications: {
              NOTIFY_WEBHOOK_GENERIC_URL: 'https://hooks.example/notify',
              NOTIFY_WEBHOOK_GENERIC_ENABLED: 'true',
            },
          })),
        },
      }
    );

    const result = await service.notify('admin_notification_created', { title: 'Notice' });

    expect(result).toEqual([
      expect.objectContaining({
        channel: 'generic',
        success: true,
        retryable: false,
        error: undefined,
      }),
    ]);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://hooks.example/notify',
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        signal: expect.anything(),
      })
    );
  });

  it('rejects private notification webhook URLs before fetching', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }));
    const service = new WebhookNotificationService(
      {},
      {
        fetch: fetchMock,
        settingsRepo: {
          getAllGrouped: vi.fn(async () => ({
            notifications: {
              NOTIFY_WEBHOOK_GENERIC_URL: 'http://[::ffff:127.0.0.1]/notify',
              NOTIFY_WEBHOOK_GENERIC_ENABLED: 'true',
            },
          })),
        },
      }
    );

    const result = await service.notify('admin_notification_created', { title: 'Notice' });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual([
      expect.objectContaining({
        channel: 'generic',
        success: false,
        retryable: false,
        error: expect.stringContaining('内网地址'),
      }),
    ]);
  });

  it('marks HTTP 5xx responses as retryable and propagates DB configuration errors', async () => {
    const cancelSpy = vi.fn(async () => {});
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 503,
      body: { cancel: cancelSpy },
    }));
    const service = new WebhookNotificationService(
      {},
      {
        fetch: fetchMock,
        settingsRepo: {
          getAllGrouped: vi.fn(async () => ({
            notifications: {
              NOTIFY_WEBHOOK_GENERIC_URL: 'https://hooks.example/notify',
              NOTIFY_WEBHOOK_GENERIC_ENABLED: 'true',
            },
          })),
        },
      }
    );

    const result = await service.notify('order_created_by_admin', {
      order_no: 'ORD-100',
      customer_name: 'Alice',
    });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual([
      expect.objectContaining({
        channel: 'generic',
        success: false,
        retryable: true,
      }),
    ]);

    const failingDbService = new WebhookNotificationService(
      {},
      {
        settingsRepo: {
          getAllGrouped: vi.fn(async () => {
            throw new Error('D1_STORAGE_DOWN');
          }),
        },
      }
    );
    await expect(failingDbService.getConfiguredChannels()).rejects.toThrow('D1_STORAGE_DOWN');
  });
});
