/**
 * AI 动作会话仓库 (Action Session Repository)
 * =============================================
 *
 * 唯一真源：封装 `ai_action_sessions` 表的持久化、用户归属隔离、乐观锁（version）
 * 与提交租约（lease_until）CAS 状态转换。
 */

import { ForbiddenError, BadRequestError } from '../lib/hono/errors.js';

export const DEFAULT_ACTION_SESSION_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_SUBMISSION_LEASE_MS = 30 * 1000;

function normalizeJson(value, fallback = {}) {
  if (value === undefined) return JSON.stringify(fallback);
  return JSON.stringify(value);
}

function assertValidUserId(userId) {
  const normalized = String(userId || '').trim();
  if (!normalized || normalized.toLowerCase() === 'anonymous') {
    throw new ForbiddenError('Valid authenticated userId is required for AI action sessions');
  }
  return normalized;
}

function assertValidSessionId(id) {
  const normalized = String(id || '').trim();
  if (!normalized) {
    throw new BadRequestError('AI action session id is required');
  }
  return normalized;
}

function toSessionRecord(payload = {}) {
  const now = Date.now();
  const id = assertValidSessionId(payload.id);
  const userId = assertValidUserId(payload.userId);
  const expiresAt = Number(payload.expiresAt) || now + DEFAULT_ACTION_SESSION_TTL_MS;
  const idempotencyKey =
    String(payload.idempotencyKey || `ai_action:${id}`).trim() || `ai_action:${id}`;

  return {
    id,
    user_id: userId,
    action_type: String(payload.actionType || '').trim(),
    entity_type: String(payload.entityType || '').trim(),
    status: String(payload.status || 'collecting').trim() || 'collecting',
    slots_json: normalizeJson(payload.slots, {}),
    preview_json:
      payload.preview === undefined || payload.preview === null
        ? null
        : normalizeJson(payload.preview, {}),
    expires_at: expiresAt,
    created_at: now,
    updated_at: now,
    version: 1,
    lease_until: payload.leaseUntil === undefined ? null : payload.leaseUntil,
    idempotency_key: idempotencyKey,
    actor_scope_hash: payload.actorScopeHash ? String(payload.actorScopeHash) : null,
    effect_status: String(payload.effectStatus || 'none').trim() || 'none',
  };
}

export class ActionSessionRepository {
  constructor(db) {
    this.db = db;
  }

  /**
   * 单次原子写入新建会话（含初始 status / preview / version=1 / idempotency_key / actor_scope_hash / effect_status）
   * @param {Object} payload
   * @returns {Promise<Object>}
   */
  async createSession(payload = {}) {
    const record = toSessionRecord(payload);

    await this.db
      .prepare(
        `
      INSERT INTO ai_action_sessions (
        id,
        user_id,
        action_type,
        entity_type,
        status,
        slots_json,
        preview_json,
        expires_at,
        created_at,
        updated_at,
        version,
        lease_until,
        idempotency_key,
        actor_scope_hash,
        effect_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      )
      .bind(
        record.id,
        record.user_id,
        record.action_type,
        record.entity_type,
        record.status,
        record.slots_json,
        record.preview_json,
        record.expires_at,
        record.created_at,
        record.updated_at,
        record.version,
        record.lease_until,
        record.idempotency_key,
        record.actor_scope_hash,
        record.effect_status
      )
      .run();

    return record;
  }

  /**
   * 查询当前用户最近一条活跃会话（严格排除 completed / cancelled / failed）
   * @param {string} userId
   * @returns {Promise<Object|null>}
   */
  async getLatestActiveSession(userId) {
    const normalizedUserId = assertValidUserId(userId);
    return this.db
      .prepare(
        `
      SELECT id, user_id, action_type, entity_type, status, slots_json, preview_json,
             expires_at, created_at, updated_at, version, lease_until,
             idempotency_key, actor_scope_hash, effect_status
      FROM ai_action_sessions
      WHERE user_id = ?
        AND status NOT IN ('completed', 'cancelled', 'failed')
        AND expires_at > ?
      ORDER BY updated_at DESC
      LIMIT 1
    `
      )
      .bind(normalizedUserId, Date.now())
      .first();
  }

  /**
   * 按 sessionId + userId 精确查询活跃会话（强制隔离归属权）
   * @param {string} id
   * @param {string} userId
   * @returns {Promise<Object|null>}
   */
  async getSessionById(id, userId) {
    const normalizedId = String(id || '').trim();
    if (!normalizedId) return null;
    const normalizedUserId = assertValidUserId(userId);
    return this.db
      .prepare(
        `
      SELECT id, user_id, action_type, entity_type, status, slots_json, preview_json,
             expires_at, created_at, updated_at, version, lease_until,
             idempotency_key, actor_scope_hash, effect_status
      FROM ai_action_sessions
      WHERE id = ?
        AND user_id = ?
        AND status NOT IN ('completed', 'cancelled', 'failed')
        AND expires_at > ?
      LIMIT 1
    `
      )
      .bind(normalizedId, normalizedUserId, Date.now())
      .first();
  }

  /**
   * CAS 原子抢占会话进入 submitting 状态并设置租约 lease_until：
   * - 仅允许归属用户（user_id = ?）且未过期（expires_at > now）抢占；
   * - 允许从 awaiting_confirmation 抢占，或在原提交方崩溃导致 lease_until <= now 过期后原子接管；
   * - 可选强制乐观锁 version = expectedVersion，成功时原子递增 version + 1。
   *
   * @param {string} id
   * @param {Object} options
   * @param {string} options.userId
   * @param {number|null} [options.expectedVersion=null]
   * @param {number} [options.leaseMs=30000]
   * @returns {Promise<boolean>}
   */
  async claimForSubmission(id, options = {}) {
    const normalizedId = assertValidSessionId(id);
    const normalizedUserId = assertValidUserId(options?.userId);
    const now = Date.now();
    const leaseMs =
      Number.isFinite(Number(options?.leaseMs)) && Number(options.leaseMs) > 0
        ? Number(options.leaseMs)
        : DEFAULT_SUBMISSION_LEASE_MS;
    const leaseUntil = now + leaseMs;
    const expectedVersion =
      options?.expectedVersion !== undefined && options?.expectedVersion !== null
        ? Number(options.expectedVersion)
        : null;

    const result = await this.db
      .prepare(
        `
      UPDATE ai_action_sessions
      SET status = 'submitting',
          lease_until = ?,
          version = version + 1,
          updated_at = ?
      WHERE id = ?
        AND user_id = ?
        AND expires_at > ?
        AND (
          status = 'awaiting_confirmation'
          OR (status = 'submitting' AND lease_until IS NOT NULL AND lease_until <= ?)
        )
        AND (? IS NULL OR version = ?)
    `
      )
      .bind(
        leaseUntil,
        now,
        normalizedId,
        normalizedUserId,
        now,
        now,
        expectedVersion,
        expectedVersion
      )
      .run();

    return Number(result?.meta?.changes ?? 0) === 1;
  }

  /**
   * 更新会话状态与字段（支持 userId 归属守卫、expectedStatus / expectedVersion CAS 与原子 version 递增）
   * @param {string} id
   * @param {Object} patch
   * @returns {Promise<Object>}
   */
  async updateSession(id, patch = {}) {
    const normalizedId = assertValidSessionId(id);
    const normalizedUserId = assertValidUserId(patch.userId);
    const updatedAt = Date.now();
    const nextStatus = patch.status || 'collecting';
    const replaceSlots = patch.slots !== undefined ? 1 : 0;
    const slotsJson = replaceSlots ? normalizeJson(patch.slots, {}) : null;
    const replacePreview = patch.preview !== undefined ? 1 : 0;
    const previewJson = replacePreview
      ? patch.preview === null
        ? null
        : normalizeJson(patch.preview, {})
      : null;
    const replaceLease = patch.leaseUntil !== undefined ? 1 : 0;
    const leaseUntil = replaceLease ? patch.leaseUntil : null;
    const replaceEffectStatus = patch.effectStatus !== undefined ? 1 : 0;
    const effectStatus = replaceEffectStatus ? String(patch.effectStatus || 'none') : null;
    const expectedStatus = patch.expectedStatus ? String(patch.expectedStatus) : null;
    const expectedVersion =
      patch.expectedVersion !== undefined && patch.expectedVersion !== null
        ? Number(patch.expectedVersion)
        : null;

    const result = await this.db
      .prepare(
        `
      UPDATE ai_action_sessions
      SET status = ?,
          slots_json = CASE WHEN ? = 1 THEN ? ELSE slots_json END,
          preview_json = CASE WHEN ? = 1 THEN ? ELSE preview_json END,
          lease_until = CASE WHEN ? = 1 THEN ? ELSE lease_until END,
          effect_status = CASE WHEN ? = 1 THEN ? ELSE effect_status END,
          version = version + 1,
          updated_at = ?
      WHERE id = ?
        AND user_id = ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR version = ?)
    `
      )
      .bind(
        nextStatus,
        replaceSlots,
        slotsJson,
        replacePreview,
        previewJson,
        replaceLease,
        leaseUntil,
        replaceEffectStatus,
        effectStatus,
        updatedAt,
        normalizedId,
        normalizedUserId,
        expectedStatus,
        expectedStatus,
        expectedVersion,
        expectedVersion
      )
      .run();

    return {
      id: normalizedId,
      status: nextStatus,
      slots_json: slotsJson,
      preview_json: previewJson,
      lease_until: leaseUntil,
      effect_status: effectStatus,
      updated_at: updatedAt,
      updated: Number(result?.meta?.changes ?? 0) === 1,
    };
  }

  /**
   * 原子标记后置 Outbox/缓存失效副作用已完成（仅针对 status='completed' 且 effect_status='pending'）
   * @param {string} id
   * @param {{ userId: string }} options
   * @returns {Promise<boolean>}
   */
  async markEffectsCompleted(id, options = {}) {
    const normalizedId = assertValidSessionId(id);
    const normalizedUserId = assertValidUserId(options?.userId);
    const result = await this.db
      .prepare(
        `
      UPDATE ai_action_sessions
      SET effect_status = 'completed',
          updated_at = ?
      WHERE id = ?
        AND user_id = ?
        AND status = 'completed'
        AND effect_status = 'pending'
    `
      )
      .bind(Date.now(), normalizedId, normalizedUserId)
      .run();
    return Number(result?.meta?.changes ?? 0) === 1;
  }

  /**
   * 原子标记后置副作用失败（便于 Outbox/运维补偿，绝不回滚或重提已落库业务实体）
   * @param {string} id
   * @param {{ userId: string }} options
   * @returns {Promise<boolean>}
   */
  async markEffectsFailed(id, options = {}) {
    const normalizedId = assertValidSessionId(id);
    const normalizedUserId = assertValidUserId(options?.userId);
    const result = await this.db
      .prepare(
        `
      UPDATE ai_action_sessions
      SET effect_status = 'failed',
          updated_at = ?
      WHERE id = ?
        AND user_id = ?
        AND status = 'completed'
        AND effect_status = 'pending'
    `
      )
      .bind(Date.now(), normalizedId, normalizedUserId)
      .run();
    return Number(result?.meta?.changes ?? 0) === 1;
  }
}
