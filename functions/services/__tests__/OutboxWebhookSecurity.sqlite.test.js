/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { DomainOutboxPublisher, toSafeEventActor } from '../DomainOutboxPublisher.js';
import { WebhookRepository } from '../../repositories/WebhookRepository.js';
import {
  WebhookDeliveryService,
  shouldAllowLocalhostWebhook,
} from '../WebhookDeliveryService.js';
import { BadRequestError } from '../../lib/hono/errors.js';

describe('Outbox/Webhook PII projection, manual retry state machine & SSRF hardening', () => {
  it('projects user/actor objects to { id, name } and strips session/credential fields in DomainOutboxPublisher and buildEnvelope', async () => {
    const db = createRealSqliteD1();
    try {
      const publisher = new DomainOutboxPublisher(db);
      const leakedUser = {
        id: 'u-1',
        name: 'Alice',
        username: 'alice',
        email: 'alice@secret.example.com',
        phone: '13800138000',
        sid: 'sess-secret-123',
        jti: 'jwt-id-456',
        tv: 3,
        isOwner: true,
        permissions: ['admin:full'],
        assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
        iat: 1700000000,
        exp: 1700003600,
      };

      expect(toSafeEventActor(leakedUser)).toEqual({ id: 'u-1', name: 'Alice' });

      const [published] = await publisher.publish([
        {
          event_type: 'file_uploaded',
          aggregate_type: 'file',
          aggregate_id: 'file-1',
          payload: {
            file: { id: 'file-1', filename: 'a.png', size: 123 },
            user: leakedUser,
            secret: 'should-be-stripped',
            accessToken: 'tok-should-be-stripped',
          },
        },
      ]);

      const storedPayload = JSON.parse(published.payload_json);
      expect(storedPayload).toEqual({
        file: { id: 'file-1', filename: 'a.png', size: 123 },
        user: { id: 'u-1', name: 'Alice' },
      });
      expect(published.payload_json).not.toContain('alice@secret.example.com');
      expect(published.payload_json).not.toContain('13800138000');
      expect(published.payload_json).not.toContain('sess-secret-123');
      expect(published.payload_json).not.toContain('admin:full');
      expect(published.payload_json).not.toContain('should-be-stripped');

      // 第二道出站防线：即使历史 domain_outbox 行已有未裁剪的原始 user，buildEnvelope 出站边界仍必须裁剪干净
      const service = new WebhookDeliveryService(db, { fetch: vi.fn() });
      const envelope = service.buildEnvelope({
        event_id: 'evt-legacy-1',
        event_type: 'file_uploaded',
        aggregate_type: 'file',
        aggregate_id: 'file-1',
        payload_json: JSON.stringify({
          file: { id: 'file-1', filename: 'legacy.png' },
          user: leakedUser,
          actor: leakedUser,
          refresh_token: 'rt-secret',
        }),
      });

      expect(envelope.payload).toEqual({
        file: { id: 'file-1', filename: 'legacy.png' },
        user: { id: 'u-1', name: 'Alice' },
        actor: { id: 'u-1', name: 'Alice' },
      });
      const serialized = JSON.stringify(envelope);
      expect(serialized).not.toContain('alice@secret.example.com');
      expect(serialized).not.toContain('sess-secret-123');
      expect(serialized).not.toContain('rt-secret');
      expect(serialized).not.toContain('isOwner');
    } finally {
      db.close();
    }
  });

  it('never leaves claimed webhook_logs stuck in in_flight when retryDeliveryLog fails on URL validation or sync throw, and reclaims stale in_flight leases', async () => {
    const db = createRealSqliteD1();
    try {
      let nowTs = 1750000000000;
      await db
        .prepare(
          `INSERT INTO webhooks (id, url, events, secret, headers, enabled, created_at)
           VALUES ('wh-retry-1', 'https://example.com/hook', '["file_uploaded"]', 'sec-1', '{}', 1, ?)`
        )
        .bind(nowTs)
        .run();

      await db
        .prepare(
          `INSERT INTO webhook_logs (
            id, webhook_id, event, payload, status_code, response, duration_ms, success,
            event_id, delivery_key, attempt_number, classification, next_retry_at, created_at
          ) VALUES (
            'log-orig-1', 'wh-retry-1', 'file_uploaded',
            '{"event_id":"evt-r1","event_type":"file_uploaded","payload":{"file":{"id":"f1"}}}',
            503, 'upstream unavailable', 120, 0,
            'evt-r1', 'evt-r1:wh-retry-1:v1', 1, 'retryable', NULL, ?
          )`
        )
        .bind(nowTs)
        .run();

      const repo = new WebhookRepository(db, { now: () => nowTs });

      // 场景 1：claim 后在 _executeHttpPost 内部触发 URL 校验失败（BadRequestError）
      const urlFailService = new WebhookDeliveryService(db, {
        webhookRepo: repo,
        fetch: vi.fn(async () => {
          throw new BadRequestError('Blocked private IP redirect target');
        }),
        now: () => nowTs,
      });

      await expect(urlFailService.retryDeliveryLog('log-orig-1')).rejects.toMatchObject({
        statusCode: 400,
      });

      const attempt2 = await db
        .prepare(
          `SELECT id, classification, success, response, attempt_number
           FROM webhook_logs
           WHERE delivery_key = 'evt-r1:wh-retry-1:v1' AND attempt_number = 2`
        )
        .first();
      expect(attempt2).toMatchObject({
        attempt_number: 2,
        classification: 'failed',
        success: 0,
      });
      expect(attempt2.response).toContain('Blocked private IP redirect target');

      // 场景 2：claim 后签名函数同步抛异常，finally 仍必须写回 failed，绝不残留 in_flight
      const signThrowService = new WebhookDeliveryService(db, {
        webhookRepo: repo,
        fetch: vi.fn(),
        signPayload: vi.fn(() => {
          throw new Error('crypto hmac failure');
        }),
        now: () => nowTs,
      });
      await expect(signThrowService.retryDeliveryLog('log-orig-1')).rejects.toThrow(
        'crypto hmac failure'
      );

      const attempt3 = await db
        .prepare(
          `SELECT classification, success, response FROM webhook_logs
           WHERE delivery_key = 'evt-r1:wh-retry-1:v1' AND attempt_number = 3`
        )
        .first();
      expect(attempt3.classification).toBe('failed');
      expect(attempt3.success).toBe(0);
      expect(attempt3.response).toContain('crypto hmac failure');

      // 场景 3：模拟崩溃遗留 stuck in_flight 日志占位 -> 租约期内返回 409，超租约后自动回收为 failed 并允许新重试成功
      await db
        .prepare(
          `INSERT INTO webhook_logs (
            id, webhook_id, event, payload, status_code, response, duration_ms, success,
            event_id, delivery_key, attempt_number, classification, next_retry_at, created_at
          ) VALUES (
            'log-stuck-4', 'wh-retry-1', 'file_uploaded',
            '{"event_id":"evt-r1","event_type":"file_uploaded","payload":{"file":{"id":"f1"}}}',
            NULL, NULL, NULL, 0,
            'evt-r1', 'evt-r1:wh-retry-1:v1', 4, 'in_flight', NULL, ?
          )`
        )
        .bind(nowTs)
        .run();

      const okFetch = vi.fn(async () => new Response('ok', { status: 200 }));
      const healthyService = new WebhookDeliveryService(db, {
        webhookRepo: repo,
        fetch: okFetch,
        now: () => nowTs,
        leaseMs: 60_000,
      });

      // 租约未过期：409 拒收并发重试
      nowTs += 10_000;
      await expect(healthyService.retryDeliveryLog('log-orig-1')).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(okFetch).not.toHaveBeenCalled();

      // 推进时钟超出租约窗口：自动回收 stuck in_flight -> failed，并认领 attempt 5 成功投递
      nowTs += 60_000;
      const recovered = await healthyService.retryDeliveryLog('log-orig-1');
      expect(recovered.success).toBe(true);
      expect(recovered.attemptNumber).toBe(5);
      expect(okFetch).toHaveBeenCalledTimes(1);

      const reclaimedRow = await db
        .prepare('SELECT classification, success FROM webhook_logs WHERE id = ?')
        .bind('log-stuck-4')
        .first();
      expect(reclaimedRow).toEqual({ classification: 'failed', success: 0 });
    } finally {
      db.close();
    }
  });

  it('removes RUN_REAL_API_TESTS from production SSRF decision and enforces fail-closed in protected remote envs', () => {
    // 即使设置 RUN_REAL_API_TESTS='1' 也不得绕过 localhost SSRF 拦截
    expect(shouldAllowLocalhostWebhook({ RUN_REAL_API_TESTS: '1' })).toBe(false);
    // production / preview 下任何开关或测试选项均无法放行 localhost
    expect(
      shouldAllowLocalhostWebhook(
        { ENVIRONMENT: 'production', ALLOW_LOCALHOST_WEBHOOKS: '1', RUN_REAL_API_TESTS: '1' },
        { allowLocalhostForTest: true }
      )
    ).toBe(false);
    expect(
      shouldAllowLocalhostWebhook(
        { ENVIRONMENT: 'preview', ALLOW_LOCALHOST_WEBHOOKS: '1' },
        { allowLocalhostForTest: true }
      )
    ).toBe(false);
    // 非受保护环境下支持受控测试选项或 development/test
    expect(shouldAllowLocalhostWebhook({}, { allowLocalhostForTest: true })).toBe(true);
    expect(shouldAllowLocalhostWebhook({ ENVIRONMENT: 'development' })).toBe(true);
  });
});
