import { parseJsonArray, parseJsonObject } from '../api/utils/json.js';
import { generatePrefixedId } from '../_shared/utils.js';
import { inClause } from '../api/utils/sql.js';

// D1 单条 SQL 绑定参数硬上限为 100；无固定参数查询按 90 分块，带 1 个固定参数按 89 分块留足安全余量
const DELIVERY_STATE_QUERY_CHUNK_SIZE = 90;
const ENDPOINT_STATE_QUERY_CHUNK_SIZE = 89;
const DEFAULT_WEBHOOK_LIST_LIMIT = 200;
const MAX_WEBHOOK_LIST_LIMIT = 500;
const DEFAULT_WEBHOOK_LOGS_LIMIT = 50;
const MAX_WEBHOOK_LOGS_LIMIT = 200;
const DEFAULT_WEBHOOK_DELIVERY_LEASE_MS = 60_000;
const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 20;
const MAX_MANUAL_RETRY_CLAIM_ATTEMPTS = 5;

const WEBHOOK_SAFE_COLUMNS = `
  id, url, events, headers, enabled, created_by, created_at, updated_by, updated_at,
  CASE WHEN secret IS NOT NULL AND secret != '' THEN 1 ELSE 0 END AS has_secret
`;

const WEBHOOK_WITH_SECRET_COLUMNS =
  'id, url, events, secret, headers, enabled, created_by, created_at, updated_by, updated_at';

const WEBHOOK_WITH_SECRET_COLUMNS_W =
  'w.id, w.url, w.events, w.secret, w.headers, w.enabled, w.created_by, w.created_at, w.updated_by, w.updated_at';

function rowToWebhook(row, { includeSecret = false } = {}) {
  if (!row) return null;

  return {
    id: row.id,
    url: row.url,
    events: parseJsonArray(row.events, []),
    ...(includeSecret ? { secret: row.secret || null } : {}),
    hasSecret: row.has_secret !== undefined ? Boolean(row.has_secret) : Boolean(row.secret),
    headers: parseJsonObject(row.headers, {}),
    enabled: Boolean(row.enabled),
    createdBy: row.created_by || null,
    createdAt: row.created_at || null,
    updatedBy: row.updated_by || null,
    updatedAt: row.updated_at || null,
  };
}

function resolveDeliveryStatusFromClassification(classification, { attemptNumber = 1, maxAttempts = DEFAULT_WEBHOOK_MAX_ATTEMPTS } = {}) {
  if (classification === 'delivered') return 'delivered';
  if (classification === 'terminal') return 'terminal_failed';
  if (Number(attemptNumber || 0) >= Math.max(Number(maxAttempts) || DEFAULT_WEBHOOK_MAX_ATTEMPTS, 1)) {
    return 'dead_letter';
  }
  return 'retry_wait';
}

export class WebhookRepository {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
    this.idFactory = deps.idFactory || (() => generatePrefixedId('wh_'));
    this.logIdFactory = deps.logIdFactory || (() => generatePrefixedId('whlog_'));
  }

  async listActiveByEvent(eventType) {
    const { results } = await this.db
      .prepare(
        `SELECT ${WEBHOOK_WITH_SECRET_COLUMNS_W}
         FROM webhook_event_subscriptions wes
         JOIN webhooks w ON w.id = wes.webhook_id
         WHERE wes.event_type = ?
           AND w.enabled = 1
         ORDER BY w.created_at DESC`
      )
      .bind(eventType)
      .all();

    return (results || []).map((row) => rowToWebhook(row, { includeSecret: true }));
  }

  async listAll({ limit = DEFAULT_WEBHOOK_LIST_LIMIT } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || DEFAULT_WEBHOOK_LIST_LIMIT, 1), MAX_WEBHOOK_LIST_LIMIT);
    const { results } = await this.db
      .prepare(`SELECT ${WEBHOOK_SAFE_COLUMNS} FROM webhooks ORDER BY created_at DESC LIMIT ?`)
      .bind(safeLimit)
      .all();

    return (results || []).map((row) => rowToWebhook(row));
  }

  async getById(id) {
    const row = await this.db
      .prepare(`SELECT ${WEBHOOK_SAFE_COLUMNS} FROM webhooks WHERE id = ?`)
      .bind(id)
      .first();

    return rowToWebhook(row);
  }

  async getByIdWithSecret(id) {
    const row = await this.db
      .prepare(`SELECT ${WEBHOOK_WITH_SECRET_COLUMNS} FROM webhooks WHERE id = ?`)
      .bind(id)
      .first();
    return rowToWebhook(row, { includeSecret: true });
  }

  async create({ url, events = [], secret = null, headers = {}, enabled = true, actorId = null }) {
    const id = this.idFactory();
    const timestamp = this.now();

    await this.db
      .prepare(
        `INSERT INTO webhooks (id, url, events, secret, headers, enabled, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        url,
        JSON.stringify(events || []),
        secret,
        JSON.stringify(headers || {}),
        enabled ? 1 : 0,
        actorId,
        timestamp
      )
      .run();

    return this.getById(id);
  }

  async update(id, { url, events, secret, headers, enabled, actorId = null }) {
    const timestamp = this.now();
    const current = await this.getByIdWithSecret(id);
    if (!current) return null;
    const next = {
      url: url ?? current?.url,
      events: events ?? current?.events ?? [],
      secret: secret !== undefined ? secret : current?.secret ?? null,
      headers: headers ?? current?.headers ?? {},
      enabled: enabled ?? current?.enabled ?? true,
    };

    await this.db
      .prepare(
        `UPDATE webhooks
         SET url = ?,
             events = ?,
             secret = ?,
             headers = ?,
             enabled = ?,
             updated_by = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .bind(
        next.url,
        JSON.stringify(next.events || []),
        next.secret,
        JSON.stringify(next.headers || {}),
        next.enabled ? 1 : 0,
        actorId,
        timestamp,
        id
      )
      .run();

    return this.getById(id);
  }

  async delete(id) {
    await this.db.prepare('DELETE FROM webhooks WHERE id = ?').bind(id).run();

    return true;
  }

  /**
   * 分页查询 Webhook 投递日志（收口原路由层散落 SQL）
   */
  async listLogs({ webhookId = null, success = null, eventType = null, limit = DEFAULT_WEBHOOK_LOGS_LIMIT, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || DEFAULT_WEBHOOK_LOGS_LIMIT, 1), MAX_WEBHOOK_LOGS_LIMIT);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    const conditions = [];
    const params = [];

    if (webhookId) {
      conditions.push('webhook_id = ?');
      params.push(webhookId);
    }
    if (success === true || success === 1 || success === '1' || success === 'true') {
      conditions.push('success = 1');
    } else if (success === false || success === 0 || success === '0' || success === 'false') {
      conditions.push('success = 0');
    }
    if (eventType) {
      conditions.push('event = ?');
      params.push(eventType);
    }

    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const countResult = await this.db
      .prepare(`SELECT COUNT(*) AS total FROM webhook_logs${whereClause}`)
      .bind(...params)
      .first();
    const total = Number(countResult?.total || 0);

    const { results } = await this.db
      .prepare(`SELECT * FROM webhook_logs${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .bind(...params, safeLimit, safeOffset)
      .all();

    return {
      items: results || [],
      total,
      limit: safeLimit,
      offset: safeOffset,
    };
  }

  async getLogById(logId) {
    return this.db.prepare('SELECT * FROM webhook_logs WHERE id = ?').bind(logId).first();
  }

  /**
   * 批量读取端点级投递状态机（webhook_deliveries），按 89 块满足 D1 100 绑定上限
   * @returns {Promise<Map<string, object>>} key 为 webhook_id
   */
  async getEndpointDeliveryStates(eventId, webhookIds = []) {
    const ids = [...new Set((webhookIds || []).filter(Boolean))];
    if (!eventId || ids.length === 0) {
      return new Map();
    }

    const states = new Map();
    for (let start = 0; start < ids.length; start += ENDPOINT_STATE_QUERY_CHUNK_SIZE) {
      const chunk = ids.slice(start, start + ENDPOINT_STATE_QUERY_CHUNK_SIZE);
      const { results } = await this.db
        .prepare(
          `SELECT
             event_id,
             webhook_id,
             delivery_key,
             status,
             attempt_count,
             leased_by,
             leased_until,
             next_retry_at,
             last_status_code,
             last_error,
             created_at,
             updated_at
           FROM webhook_deliveries
           WHERE event_id = ?
             AND webhook_id IN ${inClause(chunk)}`
        )
        .bind(eventId, ...chunk)
        .all();

      for (const row of results || []) {
        states.set(row.webhook_id, row);
      }
    }

    return states;
  }

  /**
   * 原子认领端点级投递租约（OUT-04）：
   * 仅允许从 pending、租约已过期的 in_flight、或已到期的 retry_wait 转换到 in_flight。
   * 已 delivered / terminal_failed / dead_letter / 未过期 in_flight / 未到期 retry_wait 均不会覆盖。
   */
  async claimEndpointDelivery({
    eventId,
    webhookId,
    deliveryKey,
    eventType,
    payload,
    leasedBy,
    leaseMs = DEFAULT_WEBHOOK_DELIVERY_LEASE_MS,
    nowTs,
  }) {
    const ts = Number.isFinite(nowTs) ? nowTs : this.now();
    const safeLeaseMs = Math.max(Number(leaseMs) || DEFAULT_WEBHOOK_DELIVERY_LEASE_MS, 1000);
    const leasedUntil = ts + safeLeaseMs;
    const leaseOwner = leasedBy || generatePrefixedId('whw_');

    const upsertResult = await this.db
      .prepare(
        `INSERT INTO webhook_deliveries (
          event_id, webhook_id, delivery_key, status, attempt_count,
          leased_by, leased_until, next_retry_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'in_flight', 1, ?, ?, NULL, ?, ?)
        ON CONFLICT(event_id, webhook_id) DO UPDATE SET
          status = 'in_flight',
          attempt_count = webhook_deliveries.attempt_count + 1,
          leased_by = excluded.leased_by,
          leased_until = excluded.leased_until,
          next_retry_at = NULL,
          updated_at = excluded.updated_at
        WHERE webhook_deliveries.status = 'pending'
           OR (webhook_deliveries.status = 'in_flight' AND COALESCE(webhook_deliveries.leased_until, 0) <= excluded.updated_at)
           OR (webhook_deliveries.status = 'retry_wait' AND COALESCE(webhook_deliveries.next_retry_at, 0) <= excluded.updated_at)`
      )
      .bind(eventId, webhookId, deliveryKey, leaseOwner, leasedUntil, ts, ts)
      .run();

    const currentRow = await this.db
      .prepare(
        `SELECT status, attempt_count, leased_by, leased_until, next_retry_at, last_status_code, last_error
         FROM webhook_deliveries
         WHERE event_id = ?
           AND webhook_id = ?`
      )
      .bind(eventId, webhookId)
      .first();

    if (Number(upsertResult?.meta?.changes || 0) !== 1 || currentRow?.leased_by !== leaseOwner) {
      const status = currentRow?.status || 'in_flight';
      return {
        status,
        claimed: false,
        attemptNumber: Number(currentRow?.attempt_count || 0),
        leasedUntil: currentRow?.leased_until ?? null,
        nextRetryAt: currentRow?.next_retry_at ?? null,
        nextWakeAt:
          status === 'in_flight'
            ? (currentRow?.leased_until ?? ts + safeLeaseMs)
            : (currentRow?.next_retry_at ?? null),
      };
    }

    let attemptNumber = Math.max(Number(currentRow?.attempt_count || 1), 1);
    let logClaim = await this.claimDeliveryAttempt({
      webhookId,
      eventId,
      eventType,
      payload,
      deliveryKey,
      attemptNumber,
    });

    // 若历史预迁移日志或手工重试已占用当前 attemptNumber，则跳至最大 attempt_number + 1 并同步回状态表
    if (!logClaim && deliveryKey) {
      for (let retry = 0; retry < MAX_MANUAL_RETRY_CLAIM_ATTEMPTS && !logClaim; retry += 1) {
        const maxRow = await this.db
          .prepare(
            `SELECT COALESCE(MAX(attempt_number), 0) AS max_attempt
             FROM webhook_logs
             WHERE webhook_id = ?
               AND delivery_key = ?`
          )
          .bind(webhookId, deliveryKey)
          .first();
        attemptNumber = Math.max(attemptNumber + 1, Number(maxRow?.max_attempt || 0) + 1);
        logClaim = await this.claimDeliveryAttempt({
          webhookId,
          eventId,
          eventType,
          payload,
          deliveryKey,
          attemptNumber,
        });
      }
      if (logClaim) {
        await this.db
          .prepare(
            `UPDATE webhook_deliveries
             SET attempt_count = ?, updated_at = ?
             WHERE event_id = ?
               AND webhook_id = ?
               AND leased_by = ?`
          )
          .bind(attemptNumber, ts, eventId, webhookId, leaseOwner)
          .run();
      }
    }

    if (!logClaim) {
      return {
        status: 'in_flight',
        claimed: false,
        attemptNumber,
        leasedUntil,
        nextWakeAt: leasedUntil,
      };
    }

    return {
      status: 'claimed',
      claimed: true,
      logId: logClaim.logId,
      attemptNumber,
      leasedBy: leaseOwner,
      leasedUntil,
    };
  }

  /**
   * 完成端点级投递：同步回填 webhook_logs 与按 leased_by 围栏更新 webhook_deliveries
   */
  async completeEndpointDelivery({
    eventId,
    webhookId,
    logId,
    leasedBy,
    statusCode = null,
    response = null,
    durationMs = null,
    classification,
    nextRetryAt = null,
    success = false,
    errorMessage = null,
    attemptNumber = 1,
    maxAttempts = DEFAULT_WEBHOOK_MAX_ATTEMPTS,
    nowTs,
  }) {
    const ts = Number.isFinite(nowTs) ? nowTs : this.now();
    const deliveryStatus = resolveDeliveryStatusFromClassification(classification, {
      attemptNumber,
      maxAttempts,
    });
    const effectiveNextRetryAt =
      deliveryStatus === 'retry_wait' ? (nextRetryAt ?? ts + DEFAULT_WEBHOOK_DELIVERY_LEASE_MS) : null;
    const lastError =
      deliveryStatus === 'delivered'
        ? null
        : String(errorMessage ?? response ?? '').slice(0, 500) || null;

    const updateLogStmt = this.db
      .prepare(
        `UPDATE webhook_logs
         SET status_code = ?, response = ?, duration_ms = ?, classification = ?, next_retry_at = ?, success = ?
         WHERE id = ?`
      )
      .bind(
        statusCode ?? null,
        response ?? null,
        durationMs ?? null,
        classification ?? null,
        effectiveNextRetryAt,
        success ? 1 : 0,
        logId
      );

    const updateStateStmt = this.db
      .prepare(
        `UPDATE webhook_deliveries
         SET status = ?,
             leased_by = NULL,
             leased_until = NULL,
             next_retry_at = ?,
             last_status_code = ?,
             last_error = ?,
             updated_at = ?
         WHERE event_id = ?
           AND webhook_id = ?
           AND leased_by = ?`
      )
      .bind(
        deliveryStatus,
        effectiveNextRetryAt,
        statusCode ?? null,
        lastError,
        ts,
        eventId,
        webhookId,
        leasedBy
      );

    if (typeof this.db?.batch === 'function') {
      await this.db.batch([updateLogStmt, updateStateStmt]);
    } else {
      await updateLogStmt.run();
      await updateStateStmt.run();
    }

    return {
      deliveryStatus,
      nextRetryAt: effectiveNextRetryAt,
    };
  }

  /**
   * 回收因进程异常中断/超时而卡死在 in_flight 的过期手工重试日志占位，防止永久阻塞后续手工重试。
   */
  async reclaimStaleManualRetryLogs({
    webhookId,
    deliveryKey = null,
    staleBeforeMs,
  }) {
    if (!webhookId || !Number.isFinite(staleBeforeMs)) return 0;
    const result = deliveryKey
      ? await this.db
          .prepare(
            `UPDATE webhook_logs
             SET classification = 'failed',
                 response = COALESCE(response, 'Manual retry lease expired (reclaimed)'),
                 success = 0
             WHERE webhook_id = ?
               AND delivery_key = ?
               AND classification = 'in_flight'
               AND created_at <= ?`
          )
          .bind(webhookId, deliveryKey, staleBeforeMs)
          .run()
      : await this.db
          .prepare(
            `UPDATE webhook_logs
             SET classification = 'failed',
                 response = COALESCE(response, 'Manual retry lease expired (reclaimed)'),
                 success = 0
             WHERE webhook_id = ?
               AND delivery_key IS NULL
               AND classification = 'in_flight'
               AND created_at <= ?`
          )
          .bind(webhookId, staleBeforeMs)
          .run();
    return Number(result?.meta?.changes || 0);
  }

  /**
   * 为手工重试认领下一次递增 attempt_number（保留原 delivery_key 保障端到端幂等）
   * - 先自动回收超租约的 stuck in_flight 占位行；
   * - 若仍存在未过期的活跃 in_flight 占位行，返回 null（由调用方映射为 409 拒绝并发重试）。
   */
  async claimManualRetryAttempt({
    webhookId,
    eventId = null,
    eventType,
    payload,
    deliveryKey = null,
    fallbackAttemptNumber = 1,
    leaseMs = DEFAULT_WEBHOOK_DELIVERY_LEASE_MS,
    nowTs,
  }) {
    const ts = Number.isFinite(nowTs) ? nowTs : this.now();
    const safeLeaseMs = Math.max(Number(leaseMs) || DEFAULT_WEBHOOK_DELIVERY_LEASE_MS, 1000);
    const staleBeforeMs = ts - safeLeaseMs;

    await this.reclaimStaleManualRetryLogs({
      webhookId,
      deliveryKey,
      staleBeforeMs,
    });

    if (!deliveryKey) {
      const attemptNumber = Math.max(Number(fallbackAttemptNumber || 1) + 1, 2);
      const claim = await this.claimDeliveryAttempt({
        webhookId,
        eventId,
        eventType,
        payload,
        deliveryKey: null,
        attemptNumber,
      });
      return claim ? { logId: claim.logId, attemptNumber } : null;
    }

    const activeInFlight = await this.db
      .prepare(
        `SELECT id
         FROM webhook_logs
         WHERE webhook_id = ?
           AND delivery_key = ?
           AND classification = 'in_flight'
           AND created_at > ?
         LIMIT 1`
      )
      .bind(webhookId, deliveryKey, staleBeforeMs)
      .first();
    if (activeInFlight) {
      return null;
    }

    for (let retry = 0; retry < MAX_MANUAL_RETRY_CLAIM_ATTEMPTS; retry += 1) {
      const maxRow = await this.db
        .prepare(
          `SELECT COALESCE(MAX(attempt_number), 0) AS max_attempt
           FROM webhook_logs
           WHERE webhook_id = ?
             AND delivery_key = ?`
        )
        .bind(webhookId, deliveryKey)
        .first();
      const attemptNumber = Math.max(
        Number(maxRow?.max_attempt || 0) + 1,
        Number(fallbackAttemptNumber || 0) + 1,
        1
      );
      const claim = await this.claimDeliveryAttempt({
        webhookId,
        eventId,
        eventType,
        payload,
        deliveryKey,
        attemptNumber,
      });
      if (claim) {
        return { logId: claim.logId, attemptNumber };
      }
    }

    return null;
  }

  /**
   * 手工重试结果回写端点级状态机：
   * 一旦手工重试成功（2xx），同步标记 webhook_deliveries='delivered'，避免 Outbox 后续重复投递。
   */
  async syncManualRetryDeliveryState({
    eventId,
    webhookId,
    deliveryKey,
    attemptNumber = 1,
    statusCode = null,
    errorMessage = null,
    success = false,
    nowTs,
  }) {
    if (!eventId || !webhookId || !deliveryKey) return;
    const ts = Number.isFinite(nowTs) ? nowTs : this.now();

    if (success) {
      await this.db
        .prepare(
          `INSERT INTO webhook_deliveries (
            event_id, webhook_id, delivery_key, status, attempt_count,
            leased_by, leased_until, next_retry_at, last_status_code, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, 'delivered', ?, NULL, NULL, NULL, ?, NULL, ?, ?)
          ON CONFLICT(event_id, webhook_id) DO UPDATE SET
            status = 'delivered',
            attempt_count = MAX(webhook_deliveries.attempt_count, excluded.attempt_count),
            leased_by = NULL,
            leased_until = NULL,
            next_retry_at = NULL,
            last_status_code = excluded.last_status_code,
            last_error = NULL,
            updated_at = excluded.updated_at`
        )
        .bind(eventId, webhookId, deliveryKey, attemptNumber, statusCode ?? null, ts, ts)
        .run();
      return;
    }

    await this.db
      .prepare(
        `UPDATE webhook_deliveries
         SET attempt_count = MAX(attempt_count, ?),
             last_status_code = ?,
             last_error = ?,
             updated_at = ?
         WHERE event_id = ?
           AND webhook_id = ?
           AND status != 'delivered'`
      )
      .bind(
        attemptNumber,
        statusCode ?? null,
        errorMessage ? String(errorMessage).slice(0, 500) : null,
        ts,
        eventId,
        webhookId
      )
      .run();
  }

  /**
   * 认领一次投递尝试（C-M5）：INSERT OR IGNORE 凭
   * (webhook_id, delivery_key, attempt_number) 唯一索引原子判赢。
   * 认领成功的行即该次尝试的日志行，发送完成后经 completeDeliveryAttempt 回填。
   * @returns {Promise<{logId: string}|null>} null 表示该尝试已被并发 worker 认领
   */
  async claimDeliveryAttempt(input) {
    const logId = this.logIdFactory();
    const result = await this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_logs (
          id, webhook_id, event, payload, status_code, response, duration_ms, success,
          event_id, delivery_key, attempt_number, classification, next_retry_at, created_at
        ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?, ?, 'in_flight', NULL, ?)`
      )
      .bind(
        logId,
        input.webhookId,
        input.eventType,
        input.payload == null ? null : JSON.stringify(input.payload),
        input.eventId ?? null,
        input.deliveryKey ?? null,
        Number(input.attemptNumber) || 1,
        this.now()
      )
      .run();

    if (Number(result?.meta?.changes || 0) !== 1) return null;
    return { logId };
  }

  /**
   * 回填认领行的发送结果
   */
  async completeDeliveryAttempt({ logId, statusCode, response, durationMs, classification, nextRetryAt, success }) {
    await this.db
      .prepare(
        `UPDATE webhook_logs
         SET status_code = ?, response = ?, duration_ms = ?, classification = ?, next_retry_at = ?, success = ?
         WHERE id = ?`
      )
      .bind(
        statusCode ?? null,
        response ?? null,
        durationMs ?? null,
        classification ?? null,
        nextRetryAt ?? null,
        success ? 1 : 0,
        logId
      )
      .run();
  }

  async logAttempt(input) {
    const record = {
      id: this.logIdFactory(),
      webhook_id: input.webhookId,
      event: input.eventType,
      payload: input.payload == null ? null : JSON.stringify(input.payload),
      status_code: input.statusCode ?? null,
      response: input.response ?? null,
      duration_ms: input.durationMs ?? null,
      success: input.success ? 1 : 0,
      event_id: input.eventId ?? null,
      delivery_key: input.deliveryKey ?? null,
      attempt_number: input.attemptNumber ?? 1,
      classification: input.classification ?? null,
      next_retry_at: input.nextRetryAt ?? null,
      created_at: this.now(),
    };

    await this.db
      .prepare(
        `INSERT INTO webhook_logs (
          id,
          webhook_id,
          event,
          payload,
          status_code,
          response,
          duration_ms,
          success,
          event_id,
          delivery_key,
          attempt_number,
          classification,
          next_retry_at,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        record.id,
        record.webhook_id,
        record.event,
        record.payload,
        record.status_code,
        record.response,
        record.duration_ms,
        record.success,
        record.event_id,
        record.delivery_key,
        record.attempt_number,
        record.classification,
        record.next_retry_at,
        record.created_at
      )
      .run();

    return record;
  }

  async hasSuccessfulDelivery(webhookId, deliveryKey) {
    const row = await this.db
      .prepare(
        `SELECT id
         FROM webhook_logs
         WHERE webhook_id = ?
           AND delivery_key = ?
           AND success = 1
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .bind(webhookId, deliveryKey)
      .first();

    return Boolean(row);
  }

  async getLatestAttempt(webhookId, deliveryKey) {
    return this.db
      .prepare(
        `SELECT *
         FROM webhook_logs
         WHERE webhook_id = ?
           AND delivery_key = ?
         ORDER BY attempt_number DESC, created_at DESC
         LIMIT 1`
      )
      .bind(webhookId, deliveryKey)
      .first();
  }

  async getDeliveryStates(deliveryKeys = []) {
    const keys = [...new Set((deliveryKeys || []).filter(Boolean))];
    if (keys.length === 0) {
      return new Map();
    }

    const states = new Map();
    for (let start = 0; start < keys.length; start += DELIVERY_STATE_QUERY_CHUNK_SIZE) {
      const chunk = keys.slice(start, start + DELIVERY_STATE_QUERY_CHUNK_SIZE);
      const { results } = await this.db
        .prepare(
          `SELECT
             delivery_key,
             MAX(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS has_success,
             MAX(attempt_number) AS latest_attempt_number
           FROM webhook_logs
           WHERE delivery_key IN ${inClause(chunk)}
           GROUP BY delivery_key`
        )
        .bind(...chunk)
        .all();

      for (const row of results || []) {
        states.set(row.delivery_key, {
          deliveryKey: row.delivery_key,
          hasSuccess: Boolean(row.has_success),
          latestAttemptNumber: Number(row.latest_attempt_number || 0),
        });
      }
    }

    return states;
  }
}

export { rowToWebhook };
