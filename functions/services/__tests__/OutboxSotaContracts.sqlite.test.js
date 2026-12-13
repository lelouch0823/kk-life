import { describe, expect, it, vi } from 'vitest';
import { DOMAIN_EVENT_CATALOG } from '../DomainEventCatalog.js';
import {
  DOMAIN_OUTBOX_CONSUMER_REGISTRY,
  getActiveOutboxConsumerEntries,
  getReplayableConsumerNames,
} from '../DomainOutboxConsumers.js';
import {
  DomainOutboxDispatchService,
  OUTBOX_MAX_ATTEMPTS,
} from '../DomainOutboxDispatchService.js';
import { OutboxReplayService } from '../OutboxReplayService.js';
import { auditOutboxEvent } from '../consumers/audit-consumer.js';
import { notifyOutboxEvent } from '../consumers/notification-consumer.js';
import { invalidateCacheOnce, createPollerState } from '../consumers/_shared.js';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';

describe('Outbox SOTA contracts: registry parity, poison pill HOL, lease_epoch, replay fencing & consumers', () => {
  it('keeps DomainEventCatalog, ConsumerRegistry, and ReplayableConsumers strictly aligned (OUT-11)', () => {
    const registryNames = new Set(Object.keys(DOMAIN_OUTBOX_CONSUMER_REGISTRY));
    const activeEntries = getActiveOutboxConsumerEntries();
    const activeNames = activeEntries.map((e) => e.name);
    const replayable = getReplayableConsumerNames();

    // Stage 1 消费者全部排在 Stage 2 (cache) 之前，Stage 3 (webhook/emailNotify) 排在最后
    expect(activeNames.indexOf('notification')).toBeLessThan(activeNames.indexOf('cache'));
    expect(activeNames.indexOf('audit')).toBeLessThan(activeNames.indexOf('cache'));
    expect(activeNames.indexOf('cache')).toBeLessThan(activeNames.indexOf('webhook'));
    expect(activeNames).not.toContain('channelNotify');

    // Catalog 中每个消费者必须存在于注册表中，且 product_variant_image_* 不再空转 visualIndex
    for (const [eventType, def] of Object.entries(DOMAIN_EVENT_CATALOG)) {
      for (const consumer of def.consumers) {
        expect(registryNames.has(consumer)).toBe(true);
        expect(replayable.has(consumer)).toBe(true);
      }
      if (eventType.startsWith('product_variant_image_')) {
        expect(def.consumers).not.toContain('visualIndex');
      }
    }

    // stocktake_adjusted 完整保留供 w2-inventory 发射消费
    expect(DOMAIN_EVENT_CATALOG.stocktake_adjusted.consumers).toContain('cache');
  });

  it('prevents poison pills from HOL-blocking healthy jobs and enforces lease_epoch fencing on real SQLite (OUT-07)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const t0 = 1740000000000;
      await db.batch([
        db
          .prepare(
            `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
             VALUES ('evt-poison', 'cmd-1', 1, 'file_updated', 'file', 'f1', 'c1', 'ik-poison', '{}', ?, ?)`
          )
          .bind(t0, t0),
        db
          .prepare(
            `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
             VALUES ('evt-healthy', 'cmd-2', 1, 'file_updated', 'file', 'f2', 'c2', 'ik-healthy', '{}', ?, ?)`
          )
          .bind(t0 + 1000, t0 + 1000),
        // 毒丸任务已过期且处于第 19 次重试边缘（下次超期即死信），available_at 更早
        db
          .prepare(
            `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, leased_by, leased_until, lease_epoch, created_at, updated_at)
             VALUES ('job-poison', 'cache', 'evt-poison', 'processing', ?, ?, 'dead-worker', ?, 1, ?, ?)`
          )
          .bind(OUTBOX_MAX_ATTEMPTS - 1, t0 - 5000, t0 - 1000, t0 - 5000, t0 - 5000),
        // 健康任务排在毒丸之后
        db
          .prepare(
            `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, lease_epoch, created_at, updated_at)
             VALUES ('job-healthy', 'cache', 'evt-healthy', 'pending', 0, ?, 0, ?, ?)`
          )
          .bind(t0, t0, t0),
      ]);

      const dispatch = new DomainOutboxDispatchService(db, { now: () => t0 + 5000 });

      // limit=1 首次认领：毒丸被死信（claimed=0, deadLettered=1），下轮立即认领到健康任务！
      const round1 = await dispatch.claimJobsWithMeta('cache', 'worker-new', t0 + 5000, 1);
      expect(round1.claimed).toHaveLength(0);
      expect(round1.deadLettered).toBe(1);

      const round2 = await dispatch.claimJobsWithMeta('cache', 'worker-new', t0 + 5000, 1);
      expect(round2.claimed).toHaveLength(1);
      expect(round2.claimed[0].id).toBe('job-healthy');
      expect(round2.claimed[0].lease_epoch).toBe(1);

      // 校验 lease_epoch 围栏：用旧 epoch=0 尝试 markPublished 必须命中 0 行，防止脑裂覆盖！
      const staleFenceRes = await dispatch.markPublished('job-healthy', t0 + 6000, 'worker-new', 0);
      expect(staleFenceRes.meta.changes).toBe(0);

      const validFenceRes = await dispatch.markPublished('job-healthy', t0 + 6000, 'worker-new', 1);
      expect(validFenceRes.meta.changes).toBe(1);
    } finally {
      db.close();
    }
  });

  it('prevents failed manual replay of a previously published job from re-entering background auto-retry and rejects missing scopes with 404 (OUT-08)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const now = 1740000000000;
      await db.batch([
        db
          .prepare(
            `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
             VALUES ('evt-pub-1', 'cmd-pub', 1, 'file_updated', 'file', 'f1', 'c1', 'ik-pub', '{}', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, processed_at, created_at, updated_at)
             VALUES ('job-pub-1', 'cache', 'evt-pub-1', 'published', 1, ?, ?, ?, ?)`
          )
          .bind(now, now, now, now),
      ]);

      const service = new OutboxReplayService(db, {
        consumers: {
          cache: vi.fn(async () => {
            throw new Error('manual replay boom');
          }),
        },
        eventCatalog: { file_updated: { consumers: ['cache'] } },
        auditRecorder: vi.fn(async () => {}),
      });

      // 0 事件作用域抛 404 NotFoundError
      await expect(
        service.executeReplay({ scopeType: 'event', scopeId: 'non-existent', requestedBy: 'admin-1' })
      ).rejects.toMatchObject({ statusCode: 404 });

      // 人工重放原已 published 的任务失败后，attempt_count 保持 >= OUTBOX_MAX_ATTEMPTS，绝不被后台 Poller 重新拉起
      await expect(
        service.executeReplay({
          scopeType: 'event',
          scopeId: 'evt-pub-1',
          consumerName: 'cache',
          requestedBy: 'admin-1',
        })
      ).rejects.toThrow('manual replay boom');

      const dispatch = new DomainOutboxDispatchService(db);
      const pollerClaimed = await dispatch.claimJobs('cache', 'poller-1', now + 600_000, 10);
      expect(pollerClaimed).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('replays multi-consumer events in strict Stage 1 -> Stage 2 -> Stage 3 order (notification before cache) (OUT-06)', async () => {
    const executionOrder = [];
    const replayRepoStub = {
      findEventsByScope: vi.fn(async () => [
        {
          id: 'evt-stage-order-1',
          event_type: 'order_created_by_admin',
          payload_json: '{}',
        },
      ]),
      createReplayRun: vi.fn(async () => ({ id: 'run-stage-1' })),
      finalizeReplayRun: vi.fn(async () => ({ id: 'run-stage-1', status: 'completed' })),
    };

    const service = new OutboxReplayService(
      {},
      {
        outboxReplayRepo: replayRepoStub,
        consumers: {
          cache: vi.fn(async () => {
            executionOrder.push('cache');
          }),
          notification: vi.fn(async () => {
            executionOrder.push('notification');
          }),
          webhook: vi.fn(async () => {
            executionOrder.push('webhook');
          }),
        },
        // 故意按 cache 在前、notification 在后的目录原序传入，验证 OutboxReplayService 按 stage 强制重排
        eventCatalog: {
          order_created_by_admin: { consumers: ['cache', 'webhook', 'notification'] },
        },
        auditRecorder: vi.fn(async () => {}),
      }
    );

    await service.executeReplay({
      scopeType: 'event',
      scopeId: 'evt-stage-order-1',
      requestedBy: 'admin-1',
    });

    expect(executionOrder).toEqual(['notification', 'cache', 'webhook']);
  });

  it('propagates KV put errors in invalidateCacheOnce without poisoning invalidatedScopes, succeeds on retry with dedup, makes audit-consumer idempotent, and skips orphan sales notifications (OUT-06 / OUT-11)', async () => {
    // 1) 严格按 invalidateCacheOnce(urlsOrScopes, state, env) 参数序测试：
    //    KV 失败时抛错以供 Outbox 重试，且不写入 state.invalidatedScopes；
    //    随后在同一 state 上 KV 恢复成功写入 cache:gen:api:manage:orders 并记入 invalidatedScopes，二次调用被去重（0 额外 KV put）
    const state = createPollerState();
    const failingEnv = {
      KV: {
        put: vi.fn(async () => {
          throw new Error('KV_WRITE_QUOTA_EXCEEDED');
        }),
      },
    };
    await expect(
      invalidateCacheOnce(['api:manage:orders'], state, failingEnv)
    ).rejects.toThrow('KV_WRITE_QUOTA_EXCEEDED');
    expect(state.invalidatedScopes.has('api:manage:orders')).toBe(false);

    const okPut = vi.fn(async () => undefined);
    const okEnv = { KV: { put: okPut } };
    await invalidateCacheOnce(['api:manage:orders'], state, okEnv);
    expect(okPut).toHaveBeenCalledTimes(1);
    expect(okPut.mock.calls[0][0]).toBe('cache:gen:api:manage:orders');
    expect(state.invalidatedScopes.has('api:manage:orders')).toBe(true);

    // 同轮二次调用同一 scope 必须命中去重，不产生额外 KV put
    await invalidateCacheOnce(['api:manage:orders'], state, okEnv);
    expect(okPut).toHaveBeenCalledTimes(1);

    // 2) audit-consumer 幂等落库 & 订单事件正确归类 domain='orders'；notification-consumer 跳过空 salesperson_id
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const orderEvent = {
        id: 'evt-ord-audit-1',
        event_id: 'evt-ord-audit-1',
        event_type: 'order_created_by_admin',
        aggregate_type: 'order',
        aggregate_id: 'ord-99',
        payload_json: JSON.stringify({ order_id: 'ord-99', order_no: 'SO-99', salesperson_id: null }),
      };

      await auditOutboxEvent({ db, event: orderEvent });
      await auditOutboxEvent({ db, event: orderEvent }); // 重试/重放不得重复插审计行

      const auditRows = await db.prepare('SELECT id, domain, target_type FROM audit_logs').all();
      expect(auditRows.results).toHaveLength(1);
      expect(auditRows.results[0]).toEqual(
        expect.objectContaining({
          domain: 'orders',
          target_type: 'order',
        })
      );

      // notification-consumer 对无 salesperson_id 的 order_created_by_admin 安全跳过，不写 salesperson_id=NULL 孤儿行
      const notifyRes = await notifyOutboxEvent({ db, env: {}, event: orderEvent, baseUrl: null });
      expect(notifyRes.skipped).toBe(true);
      const notifRows = await db.prepare('SELECT id FROM notifications').all();
      expect(notifRows.results).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
