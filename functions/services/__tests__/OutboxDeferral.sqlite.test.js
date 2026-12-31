import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { runOutboxPoller } from '../../api/cron/outbox.js';
import { WebhookRepository } from '../../repositories/WebhookRepository.js';
import {
  DomainOutboxDispatchService,
  OUTBOX_MAX_ATTEMPTS,
} from '../DomainOutboxDispatchService.js';
import { OutboxReplayService } from '../OutboxReplayService.js';

const start = 1740000000000;

describe('Outbox 无损延期（真实 SQLite）', () => {
  let db;
  let now;
  let dispatch;
  let post;

  beforeEach(() => {
    db = createRealSqliteD1();
    now = start;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    post = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', post);
    dispatch = new DomainOutboxDispatchService(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  });

  async function seed(consumer, attempts = 0, status = attempts ? 'failed' : 'pending') {
    await db.batch([
      db
        .prepare(
          `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, aggregate_type,
           aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
         VALUES ('evt', 'cmd', 1, 'file_updated', 'file', 'f', 'c', 'ik', '{}', ?, ?)`
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count,
           available_at, created_at, updated_at) VALUES ('job', ?, 'evt', ?, ?, ?, ?, ?)`
        )
        .bind(consumer, status, attempts, now, now, now),
    ]);
  }

  function webhook(id) {
    return db
      .prepare(
        `INSERT INTO webhooks (id, url, events, enabled, created_at) VALUES (?, ?, '["file_updated"]', 1, ?)`
      )
      .bind(id, `https://example.com/${id}`, now)
      .run();
  }

  function job() {
    return db.prepare("SELECT * FROM outbox_consumer_jobs WHERE id = 'job'").first();
  }

  function poll() {
    return runOutboxPoller({ env: { DB: db }, dispatchOnly: true, force: true, maxRounds: 1 });
  }

  it.each([200, 429])(
    '快端点第 20 次返回 %i，慢端点仍按自己的 Retry-After 唤醒',
    async (lastStatus) => {
      await seed('webhook');
      await webhook('a');
      await webhook('b');
      let fast = 0;
      let slow = 0;
      post.mockImplementation(async (url) => {
        if (url.endsWith('/a')) {
          return new Response('', {
            status: ++fast === 20 ? lastStatus : 429,
            headers: { 'Retry-After': '5' },
          });
        }
        return new Response('', {
          status: ++slow === 1 ? 503 : 200,
          headers: { 'Retry-After': '300' },
        });
      });

      for (let i = 0; i < 20; i++) {
        now = start + i * 5000;
        const result = await poll();
        expect(result.consumers.webhook).toEqual({ claimed: 1, published: 0, failed: 0 });
        expect(result.backlog).toBe(0);
      }
      expect(await job()).toMatchObject({
        status: 'pending',
        attempt_count: 0,
        available_at: start + 300_000,
        leased_by: null,
        leased_until: null,
      });
      const states = await db
        .prepare(
          'SELECT webhook_id, status, attempt_count FROM webhook_deliveries ORDER BY webhook_id'
        )
        .all();
      expect(states.results).toEqual([
        {
          webhook_id: 'a',
          status: lastStatus === 200 ? 'delivered' : 'dead_letter',
          attempt_count: 20,
        },
        { webhook_id: 'b', status: 'retry_wait', attempt_count: 1 },
      ]);
      now = start + 299_999;
      expect((await poll()).claimed).toBe(0);
      now += 1;
      expect(await dispatch.countAvailableJobs()).toBe(1);
      expect(await poll()).toMatchObject({ claimed: 1, published: 1, failed: 0, backlog: 0 });
      expect(await job()).toMatchObject({ status: 'published', attempt_count: 0 });
      expect([fast, slow]).toEqual([20, 2]);
    }
  );

  it('旧任务等待端点租约不扣次数，真正异常即使带 nextRetryAt 也仍有界', async () => {
    await seed('webhook', OUTBOX_MAX_ATTEMPTS - 1);
    await webhook('a');
    await db
      .prepare(
        `INSERT INTO webhook_deliveries (event_id, webhook_id, delivery_key, status, attempt_count,
       leased_by, leased_until, created_at, updated_at)
       VALUES ('evt', 'a', 'evt:a:v1', 'in_flight', 1, 'other', ?, ?, ?)`
      )
      .bind(now + 60_000, now, now)
      .run();
    expect(await poll()).toMatchObject({ claimed: 1, published: 0, failed: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(await job()).toMatchObject({ attempt_count: 19, available_at: now + 60_000 });

    now += 60_000;
    const failure = Object.assign(new Error('D1 unavailable'), { nextRetryAt: now + 5000 });
    vi.spyOn(WebhookRepository.prototype, 'listActiveByEvent').mockRejectedValueOnce(failure);
    expect(await poll()).toMatchObject({ claimed: 1, published: 0, failed: 1 });
    expect(await job()).toMatchObject({
      status: 'failed',
      attempt_count: 20,
      last_error: failure.message,
    });
    now += 600_000;
    expect(await dispatch.countAvailableJobs()).toBe(0);
    expect(await dispatch.claimJobs('webhook', 'worker')).toEqual([]);
  });

  it('人工重放已发布任务时，端点等待仍须抛错且不能交还自动轮询', async () => {
    await seed('webhook', 0, 'published');
    await webhook('a');
    post.mockResolvedValueOnce(new Response('', { status: 503 }));
    const replay = new OutboxReplayService(db, {
      eventCatalog: { file_updated: { consumers: ['webhook'] } },
      auditRecorder: vi.fn(),
    });
    await expect(
      replay.executeReplay({
        scopeType: 'event',
        scopeId: 'evt',
        consumerName: 'webhook',
        requestedBy: 'admin',
      })
    ).rejects.toThrow(/retryable webhook delivery/i);
    expect(await job()).toMatchObject({ status: 'failed', attempt_count: OUTBOX_MAX_ATTEMPTS });
    now += 600_000;
    expect((await poll()).claimed).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('临期主动跳过并延期，旧任务仍能执行最后一次，不污染轮询统计', async () => {
    await seed('cache', OUTBOX_MAX_ATTEMPTS - 1);
    const claim = DomainOutboxDispatchService.prototype.claimJobsWithMeta;
    vi.spyOn(DomainOutboxDispatchService.prototype, 'claimJobsWithMeta').mockImplementation(
      async function (...args) {
        const result = await claim.apply(this, args);
        if (result.claimed.length && now === start) now += 26_000;
        return result;
      }
    );
    expect(await poll()).toMatchObject({ claimed: 1, published: 0, failed: 0, backlog: 0 });
    expect(await job()).toMatchObject({
      status: 'pending',
      attempt_count: 19,
      lease_epoch: 1,
      leased_by: null,
      leased_until: null,
      available_at: now + 5000,
    });
    expect(await dispatch.claimJobs('cache', 'early')).toEqual([]);
    now += 6000;
    expect(await poll()).toMatchObject({ claimed: 1, published: 1, failed: 0 });
    expect(await job()).toMatchObject({ status: 'published', attempt_count: 19, lease_epoch: 2 });
  });

  it('延期必须同时匹配 owner 和 epoch；未释放的崩溃租约仍触发死信', async () => {
    await seed('cache', OUTBOX_MAX_ATTEMPTS - 2);
    const [original] = await dispatch.claimJobs('cache', 'worker');
    now += 31_000;
    // 同名 worker 重新认领，旧请求此时才尝试释放，不能破坏新租约。
    const [claimed] = await dispatch.claimJobs('cache', 'worker');
    expect(claimed).toMatchObject({ leased_by: 'worker', lease_epoch: 2, attempt_count: 19 });
    for (const stale of [
      original,
      { ...claimed, leased_by: 'wrong' },
      { ...claimed, leased_by: null },
      { ...claimed, lease_epoch: null },
    ]) {
      expect((await dispatch.deferJob(stale, now + 5000)).meta.changes).toBe(0);
    }
    expect(await job()).toMatchObject({
      status: 'processing',
      leased_by: 'worker',
      lease_epoch: 2,
      leased_until: claimed.leased_until,
      available_at: claimed.available_at,
      attempt_count: 19,
    });
    now += 31_000;
    expect(await dispatch.claimJobsWithMeta('cache', 'next')).toEqual({
      claimed: [],
      deadLettered: 1,
    });
    expect(await job()).toMatchObject({ status: 'failed', attempt_count: 20 });
  });
});
