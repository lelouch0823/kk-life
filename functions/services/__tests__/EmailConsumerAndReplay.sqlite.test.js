import { describe, expect, it, vi } from 'vitest';
import { EmailService, buildOrderConfirmationEmail, escapeEmailHtml } from '../EmailService.js';
import { emailNotifyOutboxEvent } from '../consumers/email-consumer.js';
import { OutboxReplayService } from '../OutboxReplayService.js';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';

describe('EmailService, email-consumer & OutboxReplayService dedup (OUT-05)', () => {
  it('enforces fail-closed EmailService.getConfig, escapes XSS in HTML, and renders order_delivery_confirmed template', async () => {
    const disabledSvc = new EmailService({ EMAIL_ENABLED: 'yes' });
    await expect(disabledSvc.getConfig()).resolves.toEqual({ enabled: false, from: '' });
    const skippedRes = await disabledSvc.sendOrderConfirmation('a@b.com', { orderNo: 'SO-1' });
    expect(skippedRes).toEqual({ success: false, status: 'skipped', error: 'email_disabled' });

    // 生产环境缺失 SEND_EMAIL 传输器时严禁伪造 success: true
    const prodNoTransport = new EmailService({
      EMAIL_ENABLED: 'true',
      EMAIL_FROM: 'noreply@example.com',
      ENVIRONMENT: 'production',
    });
    const noTransportRes = await prodNoTransport.sendOrderConfirmation('a@b.com', {
      orderNo: 'SO-1',
    });
    expect(noTransportRes.success).toBe(false);
    expect(noTransportRes.status).toBe('skipped');
    expect(noTransportRes.error).toBe('transport_not_configured');

    expect(escapeEmailHtml('<script>alert("x")</script>')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'
    );

    const rendered = buildOrderConfirmationEmail({
      orderNo: 'ORD-<script>',
      status: '<b>delivered</b>',
      quantity: 2,
      eventType: 'order_delivery_confirmed',
    });
    expect(rendered.subject).toContain('签收确认');
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).not.toContain('<b>delivered</b>');
    expect(rendered.html).toContain('&lt;b&gt;delivered&lt;/b&gt;');
  });

  it('sends email strictly ONCE across Poller delivery and subsequent OutboxReplayService replay (canonical event_id)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const now = 1740000000000;
      await db.batch([
        db
          .prepare(
            `INSERT INTO salespersons (id, name, store, password_hash, access_token, created_at, updated_at)
             VALUES ('sp-em-1', 'Sales1', 'Store A', 'hash-1', 'tok-em-1', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO customers (id, name, email, created_at, updated_at)
             VALUES ('cust-1', 'Alice', 'alice@example.com', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO orders (id, order_no, salesperson_id, customer_id, original_data, current_data, status, created_at, updated_at)
             VALUES ('ord-1', 'SO-001', 'sp-em-1', 'cust-1', '{}', '{}', 'confirmed', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
             VALUES ('evt-email-1', 'cmd-1', 1, 'order_created_by_sales', 'order', 'ord-1', 'corr-1', 'ik-email-1', '{"order_id":"ord-1","order_no":"SO-001"}', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, created_at, updated_at)
             VALUES ('job-email-1', 'emailNotify', 'evt-email-1', 'pending', 0, ?, ?, ?)`
          )
          .bind(now, now, now),
      ]);

      const sendMock = vi.fn(async () => undefined);
      const env = {
        DB: db,
        EMAIL_ENABLED: 'true',
        EMAIL_FROM: 'noreply@example.com',
        SEND_EMAIL: { send: sendMock },
      };

      // 1) Poller 路径以规范 event_id 投递
      const firstResult = await emailNotifyOutboxEvent({
        db,
        env,
        event: {
          id: 'evt-email-1',
          event_id: 'evt-email-1',
          job_id: 'job-email-1',
          event_type: 'order_created_by_sales',
          aggregate_id: 'ord-1',
          payload_json: '{"order_id":"ord-1","order_no":"SO-001"}',
        },
        state: { services: {} },
      });
      expect(firstResult).toEqual(expect.objectContaining({ success: true, status: 'sent' }));
      expect(sendMock).toHaveBeenCalledTimes(1);

      // 2) 管理员经 OutboxReplayService 触发人工重放同一事件 -> 命中 email_delivery_logs(event_id='evt-email-1', status='sent')，零重复发信！
      const replayService = new OutboxReplayService(db, {
        env,
        consumers: { emailNotify: emailNotifyOutboxEvent },
        eventCatalog: { order_created_by_sales: { consumers: ['emailNotify'] } },
        auditRecorder: vi.fn(async () => {}),
      });

      const replayRes = await replayService.executeReplay({
        scopeType: 'event',
        scopeId: 'evt-email-1',
        consumerName: 'emailNotify',
        requestedBy: 'admin-1',
      });
      expect(replayRes.replayedCount).toBe(1);
      expect(sendMock).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('never marks sent when EmailService fails and reclaims expired sending leases via 0123 lease CAS', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const pastTs = Date.now() - 120_000;
      await db.batch([
        db
          .prepare(
            `INSERT INTO salespersons (id, name, store, password_hash, access_token, created_at, updated_at)
             VALUES ('sp-em-2', 'Sales2', 'Store B', 'hash-2', 'tok-em-2', ?, ?)`
          )
          .bind(pastTs, pastTs),
        db
          .prepare(
            `INSERT INTO customers (id, name, email, created_at, updated_at)
             VALUES ('cust-2', 'Carol', 'carol@example.com', ?, ?)`
          )
          .bind(pastTs, pastTs),
        db
          .prepare(
            `INSERT INTO orders (id, order_no, salesperson_id, customer_id, original_data, current_data, status, created_at, updated_at)
             VALUES ('ord-2', 'SO-002', 'sp-em-2', 'cust-2', '{}', '{}', 'confirmed', ?, ?)`
          )
          .bind(pastTs, pastTs),
        // 模拟前一个 Worker 在 sending 态崩溃且租约已过期
        db
          .prepare(
            `INSERT INTO email_delivery_logs (event_id, recipient, status, created_at, leased_until, attempt_count, updated_at)
             VALUES ('evt-stale-sending', 'carol@example.com', 'sending', ?, ?, 1, ?)`
          )
          .bind(pastTs, pastTs + 30_000, pastTs),
      ]);

      const sendMock = vi
        .fn()
        .mockRejectedValueOnce(new Error('SMTP 503 temporary'))
        .mockResolvedValueOnce(undefined);
      const env = {
        DB: db,
        EMAIL_ENABLED: 'true',
        EMAIL_FROM: 'noreply@example.com',
        SEND_EMAIL: { send: sendMock },
      };

      // 第 1 次接管过期 sending 租约，遇到 SMTP 临时失败 -> 必须抛错且状态落 failed（绝不标 sent）
      await expect(
        emailNotifyOutboxEvent({
          db,
          env,
          event: {
            id: 'evt-stale-sending',
            event_id: 'evt-stale-sending',
            event_type: 'order_created_by_sales',
            aggregate_id: 'ord-2',
            payload_json: '{"order_id":"ord-2","order_no":"SO-002"}',
          },
          state: { services: {} },
        })
      ).rejects.toThrow(/SMTP 503/);

      const afterFail = await db
        .prepare('SELECT status, attempt_count FROM email_delivery_logs WHERE event_id = ?')
        .bind('evt-stale-sending')
        .first();
      expect(afterFail.status).toBe('failed');
      expect(afterFail.attempt_count).toBe(2);

      // 第 2 次重试成功 -> 状态转 sent
      const retryOk = await emailNotifyOutboxEvent({
        db,
        env,
        event: {
          id: 'evt-stale-sending',
          event_id: 'evt-stale-sending',
          event_type: 'order_created_by_sales',
          aggregate_id: 'ord-2',
          payload_json: '{"order_id":"ord-2","order_no":"SO-002"}',
        },
        state: { services: {} },
      });
      expect(retryOk).toEqual(expect.objectContaining({ success: true, status: 'sent' }));

      const afterOk = await db
        .prepare('SELECT status, attempt_count FROM email_delivery_logs WHERE event_id = ?')
        .bind('evt-stale-sending')
        .first();
      expect(afterOk.status).toBe('sent');
      expect(afterOk.attempt_count).toBe(3);
    } finally {
      db.close();
    }
  });
});
