import { describe, expect, it, vi } from 'vitest';
import { WebhookRepository } from '../../repositories/WebhookRepository.js';
import { WebhookDeliveryService } from '../WebhookDeliveryService.js';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';

describe('WebhookDeliveryService real SQLite state machine (OUT-04 / OUT-10)', () => {
  async function seedWebhook(db, { id = 'wh-1', url = 'https://example.com/hook', eventType = 'purchase_receipt_recorded', secret = 'sec-1', headers = {} } = {}) {
    const now = 1740000000000;
    // webhooks 表触发器会自动同步 webhook_event_subscriptions，无需手工二次插入
    await db
      .prepare(
        `INSERT INTO webhooks (id, url, events, secret, headers, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      )
      .bind(id, url, JSON.stringify([eventType]), secret, JSON.stringify(headers), now)
      .run();
  }

  it('prevents double-POST and silent message loss when two workers contend on the same endpoint delivery (OUT-04)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      await seedWebhook(db);

      let releaseFirstPost;
      let firstPostStarted;
      const firstStartedPromise = new Promise((r) => {
        firstPostStarted = r;
      });
      const firstHoldPromise = new Promise((r) => {
        releaseFirstPost = r;
      });

      const fetchA = vi.fn(async () => {
        firstPostStarted();
        await firstHoldPromise;
        return new Response('ok', { status: 200 });
      });
      const fetchB = vi.fn(async () => new Response('should-not-run', { status: 200 }));

      let nowTs = 1740000010000;
      const serviceA = new WebhookDeliveryService(db, {
        webhookRepo: new WebhookRepository(db, { now: () => nowTs }),
        fetch: fetchA,
        now: () => nowTs,
        workerId: 'worker-A',
        leaseMs: 60_000,
      });
      const serviceB = new WebhookDeliveryService(db, {
        webhookRepo: new WebhookRepository(db, { now: () => nowTs }),
        fetch: fetchB,
        now: () => nowTs,
        workerId: 'worker-B',
        leaseMs: 60_000,
      });

      const event = {
        event_id: 'evt-race-1',
        event_type: 'purchase_receipt_recorded',
        aggregate_type: 'purchase_receipt',
        aggregate_id: 'rec-1',
        payload_json: '{"ok":true}',
      };

      const promiseA = serviceA.deliverDomainEvent(event);
      await firstStartedPromise;

      // Worker B 在 Worker A 尚在 in_flight 时介入：禁止二次 POST，且必须返回 shouldRetry=true 防止误标 published 丢消息！
      const resultB = await serviceB.deliverDomainEvent(event);
      expect(fetchB).not.toHaveBeenCalled();
      expect(resultB.shouldRetry).toBe(true);
      expect(resultB.nextRetryAt).toBe(nowTs + 60_000);
      expect(resultB.deliveries[0].classification).toBe('in_flight');

      // Worker A 完成后，状态转 delivered；后续再投递直接跳过且 shouldRetry=false
      releaseFirstPost();
      const resultA = await promiseA;
      expect(fetchA).toHaveBeenCalledTimes(1);
      expect(resultA.shouldRetry).toBe(false);

      const afterRes = await serviceB.deliverDomainEvent(event);
      expect(fetchB).not.toHaveBeenCalled();
      expect(afterRes.shouldRetry).toBe(false);
      expect(afterRes.deliveries[0].classification).toBe('already_delivered');
    } finally {
      db.close();
    }
  });

  it('classifies 3xx as terminal_failed, respects 429 Retry-After, and skips terminal endpoints on subsequent retries', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      await seedWebhook(db, { id: 'wh-redirect', url: 'https://example.com/redir' });
      await seedWebhook(db, { id: 'wh-429', url: 'https://example.com/rate-limit' });

      const cancelRedirectBody = vi.fn(async () => {});
      const fetchMock = vi.fn(async (url) => {
        if (url.includes('/redir')) {
          return {
            status: 302,
            ok: false,
            headers: new Headers({ Location: 'http://127.0.0.1/internal' }),
            body: { cancel: cancelRedirectBody },
          };
        }
        return new Response('slow down', {
          status: 429,
          headers: { 'Retry-After': '120' },
        });
      });

      let nowTs = 1740000100000;
      const service = new WebhookDeliveryService(db, {
        webhookRepo: new WebhookRepository(db, { now: () => nowTs }),
        fetch: fetchMock,
        now: () => nowTs,
      });

      const event = {
        event_id: 'evt-redir-429',
        event_type: 'purchase_receipt_recorded',
        payload_json: '{}',
      };

      const firstRun = await service.deliverDomainEvent(event);
      expect(cancelRedirectBody).toHaveBeenCalledTimes(1);
      expect(firstRun.shouldRetry).toBe(true);
      expect(firstRun.nextRetryAt).toBe(nowTs + 120_000);

      const states = await db
        .prepare('SELECT webhook_id, status, next_retry_at FROM webhook_deliveries ORDER BY webhook_id ASC')
        .all();
      expect(states.results).toEqual([
        { webhook_id: 'wh-429', status: 'retry_wait', next_retry_at: nowTs + 120_000 },
        { webhook_id: 'wh-redirect', status: 'terminal_failed', next_retry_at: null },
      ]);

      // 推进时钟越过 Retry-After 后第二次投递：wh-redirect(terminal_failed) 必须直接跳过、不再被请求！
      nowTs += 125_000;
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(new Response('ok', { status: 200 }));

      const secondRun = await service.deliverDomainEvent(event);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://example.com/rate-limit');
      expect(secondRun.shouldRetry).toBe(false);
    } finally {
      db.close();
    }
  });

  it('syncs manual retry success back to webhook_deliveries so Outbox never re-delivers the same event (OUT-10)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      await seedWebhook(db, {
        id: 'wh-manual',
        url: 'https://example.com/manual',
        secret: 's3cr3t',
        headers: { 'x-webhook-signature': 'spoofed', 'X-App': 'kk' },
      });

      let nowTs = 1740000200000;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('upstream 503', { status: 503 }))
        .mockResolvedValueOnce(new Response('ok on manual retry', { status: 200 }));

      const repo = new WebhookRepository(db, { now: () => nowTs });
      const service = new WebhookDeliveryService(db, {
        webhookRepo: repo,
        fetch: fetchMock,
        now: () => nowTs,
      });

      const event = {
        event_id: 'evt-manual-sync',
        event_type: 'purchase_receipt_recorded',
        payload_json: '{"order_id":"o-1"}',
      };

      const failedRun = await service.deliverDomainEvent(event);
      expect(failedRun.shouldRetry).toBe(true);

      // 校验系统签名头绝不被自定义小写头 x-webhook-signature 污染
      const firstSentHeaders = fetchMock.mock.calls[0][1].headers;
      expect(firstSentHeaders.get('X-App')).toBe('kk');
      expect(firstSentHeaders.get('X-Webhook-Signature')).not.toContain('spoofed');
      expect(firstSentHeaders.get('X-Webhook-Signature-V2')).toMatch(/^t=\d+,v1=/);

      const failedLog = await db.prepare('SELECT id, delivery_key FROM webhook_logs LIMIT 1').first();
      expect(failedLog.delivery_key).toBe('evt-manual-sync:wh-manual:v1');

      // 管理员手工重试成功 -> 保留原始 delivery_key，并将 webhook_deliveries 同步置为 delivered
      const retryRes = await service.retryDeliveryLog(failedLog.id);
      expect(retryRes.success).toBe(true);
      expect(retryRes.deliveryKey).toBe('evt-manual-sync:wh-manual:v1');
      expect(retryRes.attemptNumber).toBe(2);

      // 推进时钟触发 Outbox 重试 -> 识别 delivered，零二次发送！
      nowTs += 120_000;
      const afterManualRun = await service.deliverDomainEvent(event);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(afterManualRun.shouldRetry).toBe(false);
      expect(afterManualRun.deliveries[0].classification).toBe('already_delivered');
    } finally {
      db.close();
    }
  });

  it('allows two sendTest calls within the exact same millisecond without unique-index collision and throws 409 ConflictError when manual retry claim fails (OUT-10)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      await seedWebhook(db, { id: 'wh-same-ms', url: 'https://example.com/test-ms' });
      const frozenNow = 1740000300000;
      const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
      const repo = new WebhookRepository(db, { now: () => frozenNow });
      const service = new WebhookDeliveryService(db, {
        webhookRepo: repo,
        fetch: fetchMock,
        now: () => frozenNow,
      });

      const webhook = await repo.getByIdWithSecret('wh-same-ms');
      const r1 = await service.sendTest(webhook, { id: 'admin-1', name: 'Admin' });
      const r2 = await service.sendTest(webhook, { id: 'admin-1', name: 'Admin' });
      expect(r1.success).toBe(true);
      expect(r2.success).toBe(true);
      expect(r1.deliveryKey).not.toBe(r2.deliveryKey);

      const logRows = await db
        .prepare('SELECT id, delivery_key FROM webhook_logs WHERE webhook_id = ?')
        .bind('wh-same-ms')
        .all();
      expect(logRows.results).toHaveLength(2);

      // 模拟 claimManualRetryAttempt 并发竞争返回 null：必须立即抛 409 ConflictError，绝不降级继续发 HTTP POST
      const conflictFetch = vi.fn();
      const contendedService = new WebhookDeliveryService(db, {
        webhookRepo: {
          getLogById: vi.fn(async () => ({
            id: logRows.results[0].id,
            webhook_id: 'wh-same-ms',
            event: 'webhook.test',
            payload: JSON.stringify({ event_id: 'e-1', event_type: 'webhook.test', payload: {} }),
            delivery_key: logRows.results[0].delivery_key,
            attempt_number: 1,
          })),
          getByIdWithSecret: vi.fn(async () => webhook),
          claimManualRetryAttempt: vi.fn(async () => null),
          logAttempt: vi.fn(),
        },
        fetch: conflictFetch,
        now: () => frozenNow,
      });

      await expect(contendedService.retryDeliveryLog(logRows.results[0].id)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(conflictFetch).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
