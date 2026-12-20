/**
 * 定时任务：智能提醒
 * 触发方式：外部 Cron 服务调用 GET/POST /api/cron/reminders
 * 鉴权：Header Authorization: Bearer <CRON_SECRET>
 *
 * SOTA 加固（OUT-09）：
 * - 接入统一 guardCronRoute（405 / 401 恒时鉴权 / UUID 租约锁 / 安全响应头 / 500 脱敏 / 审计）
 * - 查询待提醒订单直接通过 NOT EXISTS (SELECT 1 FROM domain_outbox ...) 排除当日/当期已提醒订单，
 *   彻底根治 >200 订单被固定前 200 条无限覆盖导致的尾部饿死
 * - 严禁对 salesperson_id 为空的订单写入 receiver='sales' 孤儿提醒
 * - 显式以 mode: 'cron' 唤醒 Outbox Poller，避免被误判为请求路径而限流到 10 条
 */

import { success } from '../utils/response.js';
import { getChinaDateStr } from '../utils/date.js';
import { guardCronRoute } from '../../lib/cron/runner.js';
import { getDomainEventDefinition } from '../../services/DomainEventCatalog.js';
import { runOutboxPoller } from './outbox.js';
import { inClause } from '../utils/sql.js';
import { D1_MAX_BATCH_SIZE, MS_PER_DAY } from '../utils/constants.js';
import { chunkArray } from '../../lib/db/batch.js';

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

/**
 * 查询超时未处理且当日尚未生成提醒事件的订单（NOT EXISTS 防止 >200 订单饿死）
 */
async function findUnremindedStalePendingOrders(db, pendingThreshold, todayKey, limit) {
  const { results = [] } = await db
    .prepare(
      `SELECT o.id, o.order_no, o.salesperson_id, o.status, o.created_at, o.archived_at
       FROM orders o
       WHERE o.status = 'pending'
         AND o.archived_at IS NULL
         AND o.created_at < ?
         AND NOT EXISTS (
           SELECT 1
           FROM domain_outbox d
           WHERE d.idempotency_key = 'order_pending_reminder_due:' || o.id || ':' || ?
         )
       ORDER BY o.created_at ASC, o.id ASC
       LIMIT ?`
    )
    .bind(pendingThreshold, todayKey, limit + 1)
    .all();

  return results || [];
}

/**
 * P1-10：查询临近交期且本交期仍存在 `admin` 或 `sales` 提醒缺口的活跃订单
 * （分别判定 admin 与 sales 幂等键，避免 admin 已写但 sales 部分失败或后补销售员时被永久跳过）。
 */
async function findUnremindedApproachingDeadlineOrders(db, startDate, endDate, limit) {
  const { results = [] } = await db
    .prepare(
      `SELECT o.id, o.order_no, o.salesperson_id, o.deadline_date, o.archived_at
       FROM orders o
       WHERE o.status IN ('confirmed', 'production', 'shipping', 'arrived')
         AND o.archived_at IS NULL
         AND o.deadline_date IS NOT NULL
         AND o.deadline_date BETWEEN ? AND ?
         AND (
           NOT EXISTS (
             SELECT 1
             FROM domain_outbox d
             WHERE d.idempotency_key = 'order_deadline_reminder_due:admin:' || o.id || ':' || o.deadline_date
           )
           OR (
             o.salesperson_id IS NOT NULL
             AND TRIM(o.salesperson_id) != ''
             AND NOT EXISTS (
               SELECT 1
               FROM domain_outbox d
               WHERE d.idempotency_key = 'order_deadline_reminder_due:sales:' || o.salesperson_id || ':' || o.id || ':' || o.deadline_date
             )
           )
         )
       ORDER BY o.deadline_date ASC, o.created_at ASC, o.id ASC
       LIMIT ?`
    )
    .bind(startDate, endDate, limit + 1)
    .all();

  return results || [];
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
  return guardCronRoute(context, {
    scope: 'reminders',
    leaseMs: REMINDERS_LEASE_MS,
    allowedMethods: ['GET', 'POST'],
    handler: async ({ env, request }) => {
      const now = Date.now();
      const ONE_DAY = MS_PER_DAY;
      const THREE_DAYS = 3 * ONE_DAY;
      // C-R11（C-F14）：日期键使用中国时区口径（业务时区）
      const todayKey = getChinaDateStr(now);
      const todayStr = todayKey;
      const targetStr = getChinaDateStr(now + THREE_DAYS);

      const outboxEvents = [];

      // 1. 检查超时未处理订单 (Pending > 24h) 且当日未提醒，单批硬上限 200
      const pendingThreshold = now - ONE_DAY;
      const rawPendingOrders = await findUnremindedStalePendingOrders(
        env.DB,
        pendingThreshold,
        todayKey,
        MAX_REMINDER_ORDERS_PER_RUN
      );
      const activePendingOrders = rawPendingOrders.filter((order) => order?.archived_at == null);
      const pendingOrders = activePendingOrders.slice(0, MAX_REMINDER_ORDERS_PER_RUN);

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

      // 2. 检查临近交货期 (3天内) 且本交期尚未提醒，单批硬上限 200
      const rawDeadlineOrders = await findUnremindedApproachingDeadlineOrders(
        env.DB,
        todayStr,
        targetStr,
        MAX_REMINDER_ORDERS_PER_RUN
      );
      const activeDeadlineOrders = rawDeadlineOrders.filter((order) => order?.archived_at == null);
      const deadlineOrders = activeDeadlineOrders.slice(0, MAX_REMINDER_ORDERS_PER_RUN);

      for (const order of deadlineOrders) {
        const deadline = order.deadline_date;
        const normalizedSalespersonId = String(order.salesperson_id || '').trim();

        // 仅当存在明确归属销售员时才推送 sales 提醒，避免产生不可读的 salesperson_id=NULL/空白 孤儿行
        if (normalizedSalespersonId) {
          const salesIdempotencyKey = `order_deadline_reminder_due:sales:${normalizedSalespersonId}:${order.id}:${deadline}`;
          outboxEvents.push(
            buildReminderEvent({
              eventType: 'order_deadline_reminder_due',
              orderId: order.id,
              orderNo: order.order_no,
              receiver: 'sales',
              salespersonId: normalizedSalespersonId,
              deadline,
              idempotencyKey: salesIdempotencyKey,
            })
          );
        }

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
          // P1-10：仅以 dispatchOnly 轻量投递模式唤醒 Outbox（跳过 9 表 Retention 与 R2 Blob GC，
          // 并使用独立 scope 避免与主 Cron 的 default 租约互锁；保留 mode: 'cron' 防 10 条限流）
          await runOutboxPoller({
            env,
            requestUrl: request.url,
            mode: 'cron',
            dispatchOnly: true,
            scope: 'reminders_dispatch',
            minRunIntervalMs: 0,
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
    },
  });
}
