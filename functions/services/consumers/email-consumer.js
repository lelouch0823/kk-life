/**
 * DomainOutboxConsumers — 邮件通知 consumer
 *
 * SOTA 加固（OUT-05）：
 * 1. 统一使用主事件 ID `event.event_id || event.id` 作为 `email_delivery_logs.event_id` 主键，
 *    确保正常轮询与 `OutboxReplayService` 人工重放严格命中同一去重键，杜绝重复发信；
 * 2. 基于 `0123_` 新增的 `leased_until`/`attempt_count`/`last_error`/`updated_at` 列执行租约 CAS 抢占，
 *    Worker 崩溃残留的过期 `'sending'` 行可自动接管自愈，未过期 `'sending'` 抛可重试错防止提前标 `published`；
 * 3. 严格校验 `EmailService` 返回状态（`sent`/`skipped`/`retryable_error`/`terminal_error`），
 *    绝不把发送失败或未启用误标为 `'sent'`；
 * 4. 数据库反查客户邮箱不再静默吞错（且过滤 `o.archived_at IS NULL`）。
 */
import { safeJsonParse } from '../../api/utils/json.js';
import { EmailService } from '../EmailService.js';
import { resolveCanonicalEventId } from './_event-predicates.js';

const EMAIL_NOTIFY_EVENTS = new Set([
  'order_created_by_sales',
  'order_status_changed_by_admin',
  'order_delivery_confirmed',
]);

const DEFAULT_EMAIL_SENDING_LEASE_MS = 60_000;

async function resolveCustomerEmailByOrder(db, payload) {
  const row = await db
    .prepare(
      `SELECT c.email AS email
       FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id
       WHERE ${payload.order_id ? 'o.id = ?' : 'o.order_no = ?'}
         AND o.archived_at IS NULL
       LIMIT 1`
    )
    .bind(payload.order_id || payload.order_no)
    .first();
  return String(row?.email || '').trim();
}

function isMissingDeliveryLogTableError(error) {
  const message = String(error?.message || '').toLowerCase();
  return message.includes('no such table') || message.includes('no such column');
}

async function claimEmailDeliveryLog(db, { eventId, recipient, nowTs, leaseMs }) {
  const leasedUntil = nowTs + leaseMs;
  try {
    const claimRes = await db
      .prepare(
        `INSERT INTO email_delivery_logs (
           event_id, recipient, status, created_at, leased_until, attempt_count, last_error, updated_at
         ) VALUES (?, ?, 'sending', ?, ?, 1, NULL, ?)
         ON CONFLICT(event_id) DO UPDATE SET
           recipient = excluded.recipient,
           status = 'sending',
           leased_until = excluded.leased_until,
           attempt_count = COALESCE(email_delivery_logs.attempt_count, 0) + 1,
           last_error = NULL,
           updated_at = excluded.updated_at
         WHERE email_delivery_logs.status = 'failed'
            OR (
              email_delivery_logs.status = 'sending'
              AND COALESCE(email_delivery_logs.leased_until, 0) <= ?
            )`
      )
      .bind(eventId, recipient, nowTs, leasedUntil, nowTs, nowTs)
      .run();

    if (Number(claimRes?.meta?.changes ?? 0) === 1) {
      return { claimed: true, tableAvailable: true };
    }

    const existing = await db
      .prepare('SELECT status, leased_until FROM email_delivery_logs WHERE event_id = ?')
      .bind(eventId)
      .first();

    if (existing?.status === 'sent') {
      return { claimed: false, duplicate: true, tableAvailable: true };
    }

    if (existing?.status === 'sending' && Number(existing.leased_until || 0) > nowTs) {
      const inFlightError = new Error(`Email delivery for event ${eventId} is already in flight`);
      inFlightError.nextRetryAt = Number(existing.leased_until);
      throw inFlightError;
    }

    return { claimed: false, duplicate: true, tableAvailable: true };
  } catch (error) {
    if (isMissingDeliveryLogTableError(error)) {
      return { claimed: false, tableAvailable: false };
    }
    throw error;
  }
}

export async function emailNotifyOutboxEvent({ db, env, event, state, now = () => Date.now() }) {
  const eventType = event?.event_type;
  if (!EMAIL_NOTIFY_EVENTS.has(eventType)) return null;

  if (!env) {
    throw new Error('[EmailConsumer] env context is required for emailNotify consumer');
  }

  const payload = safeJsonParse(
    typeof event?.payload_json === 'string' ? event.payload_json : null,
    {}
  );

  let customerEmail = String(payload.customer_email || payload.email || '').trim();
  if (!customerEmail && db && typeof db.prepare === 'function' && (payload.order_id || payload.order_no)) {
    customerEmail = await resolveCustomerEmailByOrder(db, payload);
  }
  if (!customerEmail) {
    return { skipped: true, reason: 'no_customer_email' };
  }

  const eventId = resolveCanonicalEventId(event);
  const nowTs = typeof now === 'function' ? now() : Date.now();
  let claimedDeliveryLog = false;

  if (eventId && db && typeof db.prepare === 'function') {
    const claim = await claimEmailDeliveryLog(db, {
      eventId,
      recipient: customerEmail,
      nowTs,
      leaseMs: DEFAULT_EMAIL_SENDING_LEASE_MS,
    });
    if (claim.duplicate) {
      return { skipped: true, duplicate: true, eventId };
    }
    claimedDeliveryLog = claim.claimed;
  }

  const serviceKey = 'EmailService';
  const services = state?.services || {};
  if (!services[serviceKey]) {
    services[serviceKey] = new EmailService(env);
    if (state) state.services = services;
  }
  const emailService = services[serviceKey];
  const order = {
    orderNo: payload.order_no || payload.order_id,
    eventType,
    status: payload.status || (eventType === 'order_delivery_confirmed' ? 'delivered' : null),
    deliveryStatus: payload.delivery_status || null,
    quantity: payload.quantity || 0,
    createdAt: event?.occurred_at || nowTs,
  };

  try {
    const result = await emailService.sendOrderConfirmation(customerEmail, order);
    const outcomeStatus =
      result?.status || (result?.success ? 'sent' : 'retryable_error');

    if (outcomeStatus === 'sent' && result?.success === true) {
      if (claimedDeliveryLog) {
        try {
          await db
            .prepare(
              `UPDATE email_delivery_logs
               SET status = 'sent', leased_until = NULL, last_error = NULL, updated_at = ?
               WHERE event_id = ?`
            )
            .bind(typeof now === 'function' ? now() : Date.now(), eventId)
            .run();
        } catch (markErr) {
          console.warn(
            '[EmailConsumer] Failed to finalize email_delivery_logs:',
            markErr?.message || markErr
          );
        }
      }
      return result;
    }

    if (outcomeStatus === 'skipped') {
      // 未开启邮件或未配置发件人/传输层：释放 sending 占位而不误写 sent
      if (claimedDeliveryLog) {
        try {
          await db
            .prepare("DELETE FROM email_delivery_logs WHERE event_id = ? AND status = 'sending'")
            .bind(eventId)
            .run();
        } catch (releaseErr) {
          console.warn(
            '[EmailConsumer] Failed to clean skipped email_delivery_logs:',
            releaseErr?.message || releaseErr
          );
        }
      }
      return { skipped: true, reason: result?.error || 'skipped', eventId };
    }

    if (outcomeStatus === 'terminal_error') {
      if (claimedDeliveryLog) {
        try {
          await db
            .prepare(
              `UPDATE email_delivery_logs
               SET status = 'failed', leased_until = NULL, last_error = ?, updated_at = ?
               WHERE event_id = ?`
            )
            .bind(
              String(result?.error || 'terminal_error').slice(0, 500),
              typeof now === 'function' ? now() : Date.now(),
              eventId
            )
            .run();
        } catch (markErr) {
          console.warn(
            '[EmailConsumer] Failed to record terminal email failure:',
            markErr?.message || markErr
          );
        }
      }
      return { skipped: true, terminal: true, reason: result?.error || 'terminal_error', eventId };
    }

    throw new Error(String(result?.error || 'email_send_failed'));
  } catch (sendError) {
    if (claimedDeliveryLog) {
      try {
        await db
          .prepare(
            `UPDATE email_delivery_logs
             SET status = 'failed', leased_until = NULL, last_error = ?, updated_at = ?
             WHERE event_id = ? AND status = 'sending'`
          )
          .bind(
            String(sendError?.message || sendError || 'email_send_failed').slice(0, 500),
            typeof now === 'function' ? now() : Date.now(),
            eventId
          )
          .run();
      } catch (releaseErr) {
        console.error(
          '[EmailConsumer] Failed to mark email_delivery_logs failed:',
          releaseErr?.message || releaseErr
        );
      }
    }
    throw sendError;
  }
}
