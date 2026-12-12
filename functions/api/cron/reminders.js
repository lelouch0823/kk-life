/**
 * 定时任务：智能提醒
 * 触发方式：外部 Cron 服务调用 GET/POST /api/cron/reminders
 * 鉴权：Header Authorization: Bearer <CRON_SECRET>
 *
 * 加固（P1-22）：
 * - 复用 outbox_runtime_state 获取租约锁（scope='cron:reminders'）防止并发重叠执行
 * - 提醒事件写入采用 ON CONFLICT(idempotency_key) DO NOTHING + 条件插入消费者任务，
 *   避免撞唯一索引抛 500 并回滚前序合法提醒
 * - 对单次处理的 pendingOrders / deadlineOrders 实施硬上限（默认 200）
 */

import { success, error } from '../utils/response.js';
import { getChinaDateStr } from '../utils/date.js';
import { OrderRepository } from '../../repositories/OrderRepository.js';
import { OutboxRuntimeStateRepository } from '../../repositories/OutboxRuntimeStateRepository.js';
import { isCronAuthorized } from '../utils/cron-auth.js';
import { getDomainEventDefinition } from '../../services/DomainEventCatalog.js';
import { runOutboxPoller } from './outbox.js';
import { inClause } from '../utils/sql.js';
import { D1_MAX_BATCH_SIZE, MS_PER_DAY } from '../utils/constants.js';
import { chunkArray } from '../../lib/db/batch.js';

// D1 单条 SQL 绑定参数上限 100，保守按 90 分块逐块查询
const REMINDER_KEY_CHUNK_SIZE = 90;
export const REMINDERS_LEASE_SCOPE = 'cron:reminders';
export const REMINDERS_LEASE_MS = 120_000;
export const MAX_REMINDER_ORDERS_PER_RUN = 200;

async function listExistingIdempotencyKeys(db, idempotencyKeys = []) {
  const keys = [...new Set((idempotencyKeys || []).filter(Boolean))];
  if (keys.length === 0) {
    return new Set();
  }

  const existingKeys = new Set();
  for (const keyChunk of chunkArray(keys, REMINDER_KEY_CHUNK_SIZE)) {
    const { results } = await db
      .prepare(
        `SELECT idempotency_key
       FROM domain_outbox
       WHERE idempotency_key IN ${inClause(keyChunk)}`
      )
      .bind(...keyChunk)
      .all();

    for (const row of results || []) {
      if (row?.idempotency_key) {
        existingKeys.add(row.idempotency_key);
      }
    }
  }

  return existingKeys;
}

function buildReminderEvent({
  eventType,
  orderId,
  orderNo,
  receiver,
  salespersonId = null,
  deadline = null,
  subType = null,
  idempotencyKey,
}) {
  return {
    event_type: eventType,
    aggregate_type: 'order',
    aggregate_id: orderId,
    idempotency_key: idempotencyKey,
    payload: {
      order_id: orderId,
      order_no: orderNo,
      receiver,
      salesperson_id: salespersonId,
      deadline,
      sub_type: subType,
    },
  };
}

/**
 * 幂等写入提醒领域事件与消费者任务：
 * - domain_outbox 使用 ON CONFLICT(idempotency_key) DO NOTHING，并发重复键静默跳过不抛 500、不回滚其他提醒
 * - outbox_consumer_jobs 使用 WHERE EXISTS (SELECT 1 FROM domain_outbox WHERE id = ?) 确保仅对真实插入的新事件建任务，满足外键约束
 */
export async function publishReminderEventsIdempotently(db, events = [], options = {}) {
  if (!Array.isArray(events) || events.length === 0) {
    return { insertedCount: 0, skippedDuplicates: 0, attemptedCount: 0 };
  }

  const nowTs = options.nowTs ?? Date.now();
  const uuid = options.uuid || (() => crypto.randomUUID());
  const commandId = options.commandId || uuid();
  const correlationId = options.correlationId || commandId;

  const normalized = events.map((event, index) => {
    const eventType = String(event.event_type || '').trim();
    const definition = getDomainEventDefinition(eventType);
    return {
      id: event.id || uuid(),
      command_id: event.command_id || commandId,
      sequence_in_command: event.sequence_in_command ?? index + 1,
      event_type: eventType,
      event_version: event.event_version || definition.version || 1,
      aggregate_type: event.aggregate_type,
      aggregate_id: event.aggregate_id,
      correlation_id: event.correlation_id || correlationId,
      causation_id: event.causation_id || correlationId,
      idempotency_key: event.idempotency_key,
      payload_json: JSON.stringify(event.payload || {}),
      occurred_at: event.occurred_at || nowTs,
      created_at: event.created_at ?? nowTs,
      consumers: definition.consumers || [],
    };
  });

  // 按 D1 单次 batch <= 100 语句打包（单事件不可跨 batch 劈裂）
  const chunks = [];
  let currentChunk = [];
  let currentStmtCount = 0;

  for (const event of normalized) {
    const stmtsForEvent = 1 + event.consumers.length;
    if (currentChunk.length > 0 && currentStmtCount + stmtsForEvent > D1_MAX_BATCH_SIZE) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentStmtCount = 0;
    }
    currentChunk.push(event);
    currentStmtCount += stmtsForEvent;
  }
  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  let insertedCount = 0;
  let skippedDuplicates = 0;

  for (const chunk of chunks) {
    const statements = [];
    const eventResultIndices = [];

    for (const event of chunk) {
      eventResultIndices.push(statements.length);
      statements.push(
        db
          .prepare(
            `INSERT INTO domain_outbox (
              id,
              command_id,
              sequence_in_command,
              event_type,
              event_version,
              aggregate_type,
              aggregate_id,
              correlation_id,
              causation_id,
              idempotency_key,
              payload_json,
              occurred_at,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(idempotency_key) DO NOTHING`
          )
          .bind(
            event.id,
            event.command_id,
            event.sequence_in_command,
            event.event_type,
            event.event_version,
            event.aggregate_type,
            event.aggregate_id,
            event.correlation_id,
            event.causation_id || null,
            event.idempotency_key,
            event.payload_json,
            event.occurred_at,
            event.created_at
          )
      );

      for (const consumerName of event.consumers) {
        statements.push(
          db
            .prepare(
              `INSERT INTO outbox_consumer_jobs (
                id,
                consumer_name,
                event_id,
                status,
                attempt_count,
                available_at,
                leased_by,
                leased_until,
                last_error,
                processed_at,
                created_at,
                updated_at
              )
              SELECT ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, NULL, ?, ?
              WHERE EXISTS (SELECT 1 FROM domain_outbox WHERE id = ?)
              ON CONFLICT(consumer_name, event_id) DO NOTHING`
            )
            .bind(uuid(), consumerName, event.id, nowTs, nowTs, nowTs, event.id)
        );
      }
    }

    const batchResults = await db.batch(statements);
    for (const resultIdx of eventResultIndices) {
      const eventResult = Array.isArray(batchResults) ? batchResults[resultIdx] : null;
      const changes =
        eventResult?.meta?.changes !== undefined ? Number(eventResult.meta.changes) : 1;
      if (changes >= 1) {
        insertedCount += 1;
      } else {
        skippedDuplicates += 1;
      }
    }
  }

  return {
    insertedCount,
    skippedDuplicates,
    attemptedCount: normalized.length,
  };
}

export async function onRequest(context) {
  const { env, request } = context;

  // 1. 鉴权
  if (!isCronAuthorized(request, env)) {
    return error('Unauthorized', 401);
  }

  const now = Date.now();
  const runtimeStateRepo = new OutboxRuntimeStateRepository(env.DB, {
    scope: REMINDERS_LEASE_SCOPE,
    leaseMs: REMINDERS_LEASE_MS,
    minRunIntervalMs: 0,
  });

  let lease = null;
  try {
    // 2. 租约锁防并发重叠执行
    lease = await runtimeStateRepo.tryAcquire({
      scope: REMINDERS_LEASE_SCOPE,
      workerId: `reminders:${now}`,
      nowTs: now,
      leaseMs: REMINDERS_LEASE_MS,
      minRunIntervalMs: 0,
    });

    if (!lease) {
      return success(
        {
          skipped: true,
          processed: {
            pending: 0,
            approaching: 0,
            notificationsSent: 0,
          },
        },
        'Reminders skipped due to active lease'
      );
    }

    const orderRepo = new OrderRepository(env.DB);
    const ONE_DAY = MS_PER_DAY;
    const THREE_DAYS = 3 * ONE_DAY;

    const outboxEvents = [];

    // 3. 检查超时未处理订单 (Pending > 24h)，施加单次硬上限
    const pendingThreshold = now - ONE_DAY;
    const rawPendingOrders = (await orderRepo.findStalePending(pendingThreshold)) || [];
    const activePendingOrders = rawPendingOrders.filter((order) => order?.archived_at == null);
    const pendingOrders = activePendingOrders.slice(0, MAX_REMINDER_ORDERS_PER_RUN);
    // C-R11（C-F14）：日期键用中国时区口径（业务时区）
    const todayKey = getChinaDateStr(now);

    for (const order of pendingOrders) {
      const idempotencyKey = `order_pending_reminder_due:${order.id}:${todayKey}`;
      outboxEvents.push(
        buildReminderEvent({
          eventType: 'order_pending_reminder_due',
          orderId: order.id,
          orderNo: order.order_no,
          receiver: 'admin',
          subType: 'pending_timeout',
          idempotencyKey,
        })
      );
    }

    // 4. 检查临近交货期 (3天内)，施加单次硬上限
    const todayStr = getChinaDateStr(now);
    const targetStr = getChinaDateStr(now + THREE_DAYS);

    const rawDeadlineOrders = (await orderRepo.findApproachingDeadline(todayStr, targetStr)) || [];
    const activeDeadlineOrders = rawDeadlineOrders.filter((order) => order?.archived_at == null);
    const deadlineOrders = activeDeadlineOrders.slice(0, MAX_REMINDER_ORDERS_PER_RUN);

    for (const order of deadlineOrders) {
      const deadline = order.deadline_date;

      const salesIdempotencyKey = `order_deadline_reminder_due:sales:${order.salesperson_id || ''}:${order.id}:${deadline}`;
      outboxEvents.push(
        buildReminderEvent({
          eventType: 'order_deadline_reminder_due',
          orderId: order.id,
          orderNo: order.order_no,
          receiver: 'sales',
          salespersonId: order.salesperson_id,
          deadline,
          idempotencyKey: salesIdempotencyKey,
        })
      );

      const adminIdempotencyKey = `order_deadline_reminder_due:admin:${order.id}:${deadline}`;
      outboxEvents.push(
        buildReminderEvent({
          eventType: 'order_deadline_reminder_due',
          orderId: order.id,
          orderNo: order.order_no,
          receiver: 'admin',
          deadline,
          idempotencyKey: adminIdempotencyKey,
        })
      );
    }

    const existingKeys = await listExistingIdempotencyKeys(
      env.DB,
      outboxEvents.map((event) => event.idempotency_key)
    );
    const freshEvents = outboxEvents.filter((event) => !existingKeys.has(event.idempotency_key));

    let publishStats = { insertedCount: 0, skippedDuplicates: 0, attemptedCount: 0 };
    if (freshEvents.length > 0) {
      publishStats = await publishReminderEventsIdempotently(env.DB, freshEvents, {
        nowTs: now,
      });

      if (publishStats.insertedCount > 0) {
        await runOutboxPoller({
          env,
          requestUrl: request.url,
          workerId: `reminders:${todayKey}`,
        });
      }
    }

    return success({
      skipped: false,
      processed: {
        pending: pendingOrders.length,
        approaching: deadlineOrders.length,
        notificationsSent: publishStats.insertedCount,
        duplicatesSkipped: publishStats.skippedDuplicates,
        truncated: {
          pending: activePendingOrders.length > MAX_REMINDER_ORDERS_PER_RUN,
          approaching: activeDeadlineOrders.length > MAX_REMINDER_ORDERS_PER_RUN,
        },
      },
    });
  } catch (err) {
    return error(`Cron Job Failed: ${err.message}`, 500);
  } finally {
    if (lease) {
      await runtimeStateRepo
        .finishLease({
          scope: lease.scope,
          leaseToken: lease.leaseToken,
          nowTs: Date.now(),
        })
        .catch((releaseError) => {
          console.error(
            '[cron/reminders] Failed to release lease:',
            releaseError?.message || releaseError
          );
        });
    }
  }
}
