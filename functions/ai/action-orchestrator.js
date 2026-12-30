import { parseJsonObject } from '../api/utils/json.js';
import { generateId } from '../api/utils/id.js';
import { sha256Hex } from '../api/utils/crypto.js';
import { ForbiddenError } from '../lib/hono/errors.js';
import { resolveDataScope, normalizeUserAssignments } from '../lib/hono/_shared/data-scope.js';
import { detectCreateIntent } from './canonicalization.js';
import { DEFAULT_SUBMISSION_LEASE_MS } from '../repositories/ActionSessionRepository.js';
import { getActionAdapterByActionType as defaultGetActionAdapterByActionType } from './action-registry.js';
import {
  isSensitiveSlotKey,
  isSealedSlotEnvelope,
  sealSensitiveSlots,
  mergeAndSealActionSlots,
  unsealSensitiveSlots,
} from './action-slot-crypto.js';

/** 无显式 sessionId 时，文本确认允许的会话最大活跃窗口（5 分钟） */
const IMPLICIT_CONFIRM_MAX_AGE_MS = 5 * 60 * 1000;

function assertAuthenticatedUserId(userId) {
  const normalized = String(userId || '').trim();
  if (!normalized || normalized.toLowerCase() === 'anonymous') {
    throw new ForbiddenError('Authenticated userId is required for AI action execution');
  }
  return normalized;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function redactSensitiveSlots(adapter, slots = {}) {
  if (Array.isArray(slots)) {
    return slots.map((item) =>
      isPlainObject(item) || Array.isArray(item) ? redactSensitiveSlots(adapter, item) : item
    );
  }
  if (!slots || typeof slots !== 'object') return {};

  const sanitized = {};
  for (const [key, value] of Object.entries(slots)) {
    if (isSensitiveSlotKey(adapter, key)) {
      if (
        isSealedSlotEnvelope(value) ||
        (value !== undefined && value !== null && String(value) !== '')
      ) {
        sanitized[key] = '[REDACTED]';
      }
      continue;
    }
    if (Array.isArray(value) || isPlainObject(value)) {
      sanitized[key] = redactSensitiveSlots(adapter, value);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

function redactPreview(adapter, preview = {}) {
  if (!preview || typeof preview !== 'object') return {};
  if (!preview.summary || typeof preview.summary !== 'object') {
    return { ...preview };
  }
  return {
    ...preview,
    summary: redactSensitiveSlots(adapter, preview.summary),
  };
}

function isCandidateResult(value) {
  return (
    value &&
    typeof value === 'object' &&
    value.kind === 'candidates' &&
    Array.isArray(value.candidates)
  );
}

function isDefinitivePreWriteError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.isPreWrite === true) return true;
  const status = Number(error.statusCode ?? error.status ?? 0);
  if (status === 400 || status === 403 || status === 422) return true;
  const code = String(error.code || '').toUpperCase();
  return (
    code === 'BAD_REQUEST' ||
    code === 'VALIDATION_ERROR' ||
    code === 'FORBIDDEN' ||
    code === 'ENCRYPTION_SECRET_MISSING' ||
    code === 'ENCRYPTION_DECRYPT_FAILED' ||
    code === 'ENCRYPTION_INVALID_ENVELOPE' ||
    code === 'AI_ACTION_SEALED_SLOT_INVALID'
  );
}

async function computeActorScopeHash(user) {
  if (!user || typeof user !== 'object') return null;
  const scope = resolveDataScope(user);
  const storeIds = Array.isArray(scope?.storeIds) ? [...scope.storeIds].map(String).sort() : [];
  const assignments = normalizeUserAssignments(user)
    .map((item) => `${item.role}|${item.scope_type}|${item.scope_id}`)
    .sort();
  const permissions = Array.isArray(user.permissions)
    ? [...new Set(user.permissions.map((p) => String(p || '').trim()).filter(Boolean))].sort()
    : [];
  const canonical = JSON.stringify({
    mode: scope?.mode || 'none',
    storeIds,
    canViewCost: Boolean(scope?.canViewCost),
    role: String(user.role || user.type || ''),
    assignments,
    permissions,
  });
  return sha256Hex(canonical);
}

function buildSubmittedActionPayload(session, adapter, created = {}) {
  return {
    sessionId: session.id,
    entityType: session.entity_type,
    actionType: session.action_type || adapter.actionType || null,
    createdEntityId: created.id,
    createdEntityLabel: created.label || created.id,
    auditTargetId: created.auditTargetId || created.id || null,
    purchaseOrderCreated: created.purchaseOrderCreated || null,
    productCreated: created.productCreated || null,
    orderCreated: created.orderCreated || null,
    communicationCreated: created.communicationCreated || null,
    statusTransitioned: created.statusTransitioned || null,
    purchaseOrderStatusUpdated: created.purchaseOrderStatusUpdated || null,
    storeTransferCreated: created.storeTransferCreated || null,
    storeTransferTransitioned: created.storeTransferTransitioned || null,
    targetModule: adapter.targetModule,
    successMessage: created.message || '已完成操作，请前往对应模块查看。',
  };
}

export class AIActionOrchestrator {
  constructor({
    sessionStore,
    getActionAdapter,
    getActionAdapterByActionType = defaultGetActionAdapterByActionType,
    submitters = {},
    slotResolvers = {},
    extractActionSlots = () => ({}),
    canAccessAction = async () => true,
    slotEncryptionEnv = null,
    slotEncryptionSecret = '',
    submissionLeaseMs = DEFAULT_SUBMISSION_LEASE_MS,
    domainValidators = {},
    previewDeps = {},
  }) {
    this.sessionStore = sessionStore;
    this.getActionAdapter = getActionAdapter;
    this.getActionAdapterByActionType = getActionAdapterByActionType;
    this.submitters = submitters;
    this.slotResolvers = slotResolvers;
    this.extractActionSlots = extractActionSlots;
    this.canAccessAction = canAccessAction;
    this.domainValidators = domainValidators || {};
    this.previewDeps = previewDeps || {};
    this.slotEncryptionEnv = slotEncryptionEnv || slotEncryptionSecret || {};
    this.submissionLeaseMs =
      Number.isFinite(Number(submissionLeaseMs)) && Number(submissionLeaseMs) > 0
        ? Number(submissionLeaseMs)
        : DEFAULT_SUBMISSION_LEASE_MS;
  }

  async advance({
    userId,
    user = null,
    text = '',
    slots = {},
    resolveContextSlots = null,
    confirmation = false,
    cancellation = false,
    sessionId = null,
  }) {
    const normalizedUserId = assertAuthenticatedUserId(userId);
    const normalizedSessionId = String(sessionId || '').trim() || null;
    const currentActorScopeHash = await computeActorScopeHash(user);

    let activeSession = null;
    if (normalizedSessionId) {
      if (typeof this.sessionStore.getSessionById === 'function') {
        activeSession = await this.sessionStore.getSessionById(
          normalizedSessionId,
          normalizedUserId
        );
      } else {
        const latest = await this.sessionStore.getLatestActiveSession(normalizedUserId);
        activeSession = latest && latest.id === normalizedSessionId ? latest : null;
      }
      if (!activeSession && (confirmation || cancellation)) {
        return null;
      }
    } else {
      activeSession = await this.sessionStore.getLatestActiveSession(normalizedUserId);
    }

    if (activeSession) {
      const resumed = await this.#resumeSession({
        session: activeSession,
        userId: normalizedUserId,
        user,
        actorScopeHash: currentActorScopeHash,
        text,
        confirmation,
        cancellation,
        sessionId: normalizedSessionId,
      });
      if (resumed !== null) {
        return resumed;
      }
      // 若处于 awaiting_confirmation 的陈旧会话被无关消息自动取消，继续评估本轮是否为新创建意图
    }

    const intent = detectCreateIntent(text);
    if (!intent) return null;

    const adapter = this.getActionAdapter(intent.entityType);
    if (!adapter) return null;
    if (!(await this.canAccessAction(user, adapter))) {
      return {
        kind: 'action_denied',
        payload: {
          entityType: adapter.entityType,
          requiredPermission: adapter.requiredPermission || null,
        },
      };
    }

    // 仅在意图命中且鉴权通过后惰性推导上下文槽位，避免普通对话与越权请求触发额外 DB 查询
    let contextualSlots = slots && typeof slots === 'object' ? slots : {};
    if (typeof resolveContextSlots === 'function') {
      const lazySlots = await resolveContextSlots(adapter);
      if (lazySlots && typeof lazySlots === 'object') {
        contextualSlots = { ...lazySlots, ...contextualSlots };
      }
    }

    const extractedSlots = this.extractActionSlots(adapter.entityType, text);
    const mergedSlots = await this.#applySlotResolvers(adapter.entityType, {
      ...extractedSlots,
      ...contextualSlots,
    });

    return this.#createDraftSession({
      adapter,
      normalizedUserId,
      user,
      mergedSlots,
      actorScopeHash: currentActorScopeHash,
    });
  }

  /**
   * LLM 提案入口：只创建两阶段确认草稿（collecting / awaiting_confirmation），绝不触碰业务落库。
   * - 提案参数完整但领域预校验失败时直接返回 proposal_rejected，不生成注定失败的会话；
   * - 用户存在陈旧 collecting / awaiting_confirmation 草稿时原子取消旧草稿后再建新草稿；
   * - 存在未过期的 submitting 会话时拒绝并发新建，返回 action_conflict。
   */
  async proposeDraft({
    userId,
    user = null,
    actionType = null,
    entityType = null,
    slots = {},
    contextualSlots = {},
  }) {
    const normalizedUserId = assertAuthenticatedUserId(userId);
    const currentActorScopeHash = await computeActorScopeHash(user);
    const adapter = actionType
      ? (typeof this.getActionAdapterByActionType === 'function'
          ? this.getActionAdapterByActionType(actionType)
          : null) || this.#findAdapterByActionType(actionType)
      : entityType
        ? this.getActionAdapter(entityType)
        : null;
    if (!adapter) return null;

    if (!(await this.canAccessAction(user, adapter))) {
      return {
        kind: 'action_denied',
        payload: {
          entityType: adapter.entityType,
          actionType: adapter.actionType,
          requiredPermission: adapter.requiredPermission || null,
        },
      };
    }

    if (typeof this.sessionStore.getLatestActiveSession === 'function') {
      const activeSession = await this.sessionStore.getLatestActiveSession(normalizedUserId);
      if (
        activeSession &&
        (!activeSession.user_id || String(activeSession.user_id) === normalizedUserId)
      ) {
        const leaseUntil = Number(activeSession.lease_until);
        const leaseActive =
          Number.isFinite(leaseUntil) && leaseUntil > 0 && leaseUntil > Date.now();
        if (activeSession.status === 'submitting' && leaseActive) {
          return {
            kind: 'action_conflict',
            payload: {
              sessionId: activeSession.id,
              entityType: adapter.entityType,
              actionType: adapter.actionType,
              message: '上一笔写操作正在提交中，请稍后再试。',
              successMessage: '上一笔写操作正在提交中，请稍后再试。',
            },
          };
        }
        if (
          activeSession.status === 'collecting' ||
          activeSession.status === 'awaiting_confirmation'
        ) {
          const oldAdapter = this.getActionAdapter(activeSession.entity_type) || adapter;
          const oldSlots = parseJsonObject(activeSession.slots_json, {});
          const oldPreview = parseJsonObject(activeSession.preview_json, {});
          const cancelRes = await this.sessionStore.updateSession(activeSession.id, {
            userId: normalizedUserId,
            status: 'cancelled',
            slots: redactSensitiveSlots(oldAdapter, oldSlots),
            preview: redactPreview(oldAdapter, oldPreview),
            leaseUntil: null,
            expectedVersion: activeSession.version ?? null,
          });
          if (cancelRes?.updated === false) {
            return {
              kind: 'action_conflict',
              payload: {
                sessionId: activeSession.id,
                entityType: adapter.entityType,
                actionType: adapter.actionType,
                message: '当前操作会话状态已变化，请刷新后重试。',
                successMessage: '当前操作会话状态已变化，请刷新后重试。',
              },
            };
          }
        }
      }
    }

    const mergedSlots = await this.#applySlotResolvers(adapter.entityType, {
      ...(contextualSlots && typeof contextualSlots === 'object' ? contextualSlots : {}),
      ...(slots && typeof slots === 'object' ? slots : {}),
    });
    const missingSlots = this.#getMissingSlots(adapter, mergedSlots);

    let precomputedSummary = null;
    if (
      missingSlots.length === 0 &&
      typeof this.domainValidators?.[adapter.entityType] === 'function'
    ) {
      try {
        const validated = await this.domainValidators[adapter.entityType](mergedSlots, {
          ...this.previewDeps,
          user,
        });
        precomputedSummary = validated?.summary || null;
      } catch (err) {
        return {
          kind: 'proposal_rejected',
          payload: {
            entityType: adapter.entityType,
            actionType: adapter.actionType,
            message: String(err?.message || '提案参数未通过校验').slice(0, 300),
          },
        };
      }
    }

    return this.#createDraftSession({
      adapter,
      normalizedUserId,
      user,
      mergedSlots,
      actorScopeHash: currentActorScopeHash,
      precomputedSummary,
    });
  }

  #findAdapterByActionType(actionType) {
    return typeof this.getActionAdapterByActionType === 'function'
      ? this.getActionAdapterByActionType(actionType)
      : null;
  }

  async #createDraftSession({
    adapter,
    normalizedUserId,
    user,
    mergedSlots,
    actorScopeHash,
    precomputedSummary = null,
  }) {
    const missingSlots = this.#getMissingSlots(adapter, mergedSlots);
    // 先生成 sessionId 再加密，保证从首轮起即强制绑定完整 AAD（sessionId|userId|entityType|slotKey）
    const newSessionId = generateId();
    const cryptoContext = {
      sessionId: newSessionId,
      userId: normalizedUserId,
      entityType: adapter.entityType,
    };
    const persistedSlots = await sealSensitiveSlots(
      adapter,
      mergedSlots,
      this.slotEncryptionEnv,
      cryptoContext
    );

    const idempotencyKey = `ai_action:${newSessionId}`;

    if (missingSlots.length > 0) {
      await this.sessionStore.createSession({
        id: newSessionId,
        userId: normalizedUserId,
        actionType: adapter.actionType,
        entityType: adapter.entityType,
        status: 'collecting',
        slots: persistedSlots,
        idempotencyKey,
        actorScopeHash,
        effectStatus: 'none',
      });

      return {
        kind: 'slot_request',
        payload: {
          sessionId: newSessionId,
          entityType: adapter.entityType,
          actionType: adapter.actionType,
          missingSlots,
          prompt: this.#buildPrompt(adapter, missingSlots, mergedSlots),
          fields: this.#buildFieldMeta(adapter, missingSlots, mergedSlots),
        },
      };
    }

    const preview = await this.#buildPreview(adapter, mergedSlots, user, precomputedSummary);
    await this.sessionStore.createSession({
      id: newSessionId,
      userId: normalizedUserId,
      actionType: adapter.actionType,
      entityType: adapter.entityType,
      status: 'awaiting_confirmation',
      slots: persistedSlots,
      preview,
      idempotencyKey,
      actorScopeHash,
      effectStatus: 'none',
    });

    return {
      kind: 'action_preview',
      payload: {
        sessionId: newSessionId,
        entityType: adapter.entityType,
        actionType: adapter.actionType,
        title: preview.title,
        summary: preview.summary,
      },
    };
  }

  async #resumeSession({
    session,
    userId,
    user,
    actorScopeHash = null,
    text,
    confirmation,
    cancellation = false,
    sessionId = null,
  }) {
    const adapter = this.getActionAdapter(session.entity_type);
    if (!adapter) {
      throw new Error(`Missing action adapter for ${session.entity_type}`);
    }

    // 强制归属校验（防存储桩返回跨用户记录）
    if (session.user_id && String(session.user_id) !== userId) {
      return null;
    }

    const persistedSlots = parseJsonObject(session.slots_json, {});
    const preview = parseJsonObject(session.preview_json, {});
    const redactedSlots = redactSensitiveSlots(adapter, persistedSlots);
    const redactedPreview = redactPreview(adapter, preview);
    const cryptoContext = {
      sessionId: session.id,
      userId,
      entityType: adapter.entityType,
    };

    // 权限变更或门店作用域变化：立即取消草稿并拒绝继续推进/确认
    const scopeChanged = Boolean(
      session.actor_scope_hash &&
      actorScopeHash &&
      String(session.actor_scope_hash) !== String(actorScopeHash)
    );
    if (scopeChanged || !(await this.canAccessAction(user, adapter))) {
      await this.sessionStore.updateSession(session.id, {
        userId,
        status: 'cancelled',
        slots: redactedSlots,
        preview: redactedPreview,
        leaseUntil: null,
      });
      return {
        kind: 'action_denied',
        payload: {
          sessionId: session.id,
          entityType: adapter.entityType,
          requiredPermission: adapter.requiredPermission || null,
          ...(scopeChanged ? { reason: 'actor_scope_changed' } : {}),
        },
      };
    }

    // submitting 状态：检查租约是否过期；未过期直接返回冲突；已过期且用户显式确认则允许 CAS 原子接管并幂等重放
    if (session.status === 'submitting') {
      const leaseUntil = Number(session.lease_until);
      const leaseExpired =
        Number.isFinite(leaseUntil) && leaseUntil > 0 && leaseUntil <= Date.now();
      if (!leaseExpired || !confirmation) {
        return {
          kind: 'action_conflict',
          payload: {
            sessionId: session.id,
            entityType: adapter.entityType,
            message: '该操作正在提交中，请勿重复确认。',
            successMessage: '该操作正在提交中，请勿重复确认。',
          },
        };
      }
    }

    if (
      cancellation &&
      (session.status === 'collecting' || session.status === 'awaiting_confirmation')
    ) {
      await this.sessionStore.updateSession(session.id, {
        userId,
        status: 'cancelled',
        slots: redactedSlots,
        preview: redactedPreview,
        leaseUntil: null,
      });
      return {
        kind: 'action_cancelled',
        payload: {
          sessionId: session.id,
          entityType: adapter.entityType,
          message: '已取消当前创建操作。',
          successMessage: '已取消当前创建操作。',
        },
      };
    }

    if (session.status === 'collecting' && !confirmation) {
      const extractedSlots = this.extractActionSlots(adapter.entityType, text);
      const incomingKeys = new Set(Object.keys(extractedSlots || {}));
      const nextSlots = this.#mergeCollectedSlots(
        adapter.entityType,
        persistedSlots,
        extractedSlots
      );
      const normalizedText = String(text || '').trim();
      const chosenSlot = this.#applyCandidateChoiceFromText(nextSlots, normalizedText);
      if (chosenSlot) {
        incomingKeys.add(chosenSlot);
      }

      const missingSlots = this.#getMissingSlots(adapter, nextSlots);
      if (
        normalizedText &&
        missingSlots.length > 0 &&
        Object.keys(extractedSlots || {}).length === 0
      ) {
        const targetSlot = missingSlots[0];
        if (!this.#hasValue(nextSlots[targetSlot])) {
          nextSlots[targetSlot] = await this.#resolveSlotValue(
            adapter.entityType,
            targetSlot,
            normalizedText,
            nextSlots
          );
          incomingKeys.add(targetSlot);
        }
      }

      await this.#applySlotResolvers(adapter.entityType, nextSlots);

      const persistedNextSlots = await mergeAndSealActionSlots(
        adapter,
        persistedSlots,
        nextSlots,
        incomingKeys,
        this.slotEncryptionEnv,
        cryptoContext
      );

      const nextMissingSlots = this.#getMissingSlots(adapter, nextSlots);
      if (nextMissingSlots.length > 0) {
        const updateRes = await this.sessionStore.updateSession(session.id, {
          userId,
          status: 'collecting',
          slots: persistedNextSlots,
          expectedVersion: session.version ?? null,
        });
        if (updateRes?.updated === false) {
          return {
            kind: 'action_conflict',
            payload: {
              sessionId: session.id,
              entityType: adapter.entityType,
              message: '会话状态已发生变化，请勿并发操作后重试。',
              successMessage: '会话状态已发生变化，请勿并发操作后重试。',
            },
          };
        }
        return {
          kind: 'slot_request',
          payload: {
            sessionId: session.id,
            entityType: session.entity_type,
            missingSlots: nextMissingSlots,
            prompt: this.#buildPrompt(adapter, nextMissingSlots, nextSlots),
            fields: this.#buildFieldMeta(adapter, nextMissingSlots, nextSlots),
          },
        };
      }

      let nextPreview;
      try {
        nextPreview = await this.#buildPreview(adapter, nextSlots, user);
      } catch (previewErr) {
        if (!previewErr?.isPreWrite) throw previewErr;
        // 领域预校验未通过（如库存不足、非法状态流转）：回滚到本轮前的已加密槽位并继续补槽，绝不中断会话
        await this.sessionStore.updateSession(session.id, {
          userId,
          status: 'collecting',
          slots: persistedSlots,
          expectedVersion: session.version ?? null,
        });
        const missingToReport =
          missingSlots.length > 0 ? missingSlots : this.#getRequiredSlots(adapter, nextSlots);
        const labels = this.#buildFieldMeta(adapter, missingToReport, nextSlots).map(
          (f) => f.label
        );
        return {
          kind: 'slot_request',
          payload: {
            sessionId: session.id,
            entityType: session.entity_type,
            actionType: adapter.actionType,
            missingSlots: missingToReport,
            prompt: `${previewErr.message}。请重新确认或补充：${labels.join('、')}`,
            fields: this.#buildFieldMeta(adapter, missingToReport, nextSlots),
          },
        };
      }
      const previewUpdateRes = await this.sessionStore.updateSession(session.id, {
        userId,
        status: 'awaiting_confirmation',
        slots: persistedNextSlots,
        preview: nextPreview,
        expectedVersion: session.version ?? null,
      });
      if (previewUpdateRes?.updated === false) {
        return {
          kind: 'action_conflict',
          payload: {
            sessionId: session.id,
            entityType: adapter.entityType,
            message: '会话状态已发生变化，请勿并发操作后重试。',
            successMessage: '会话状态已发生变化，请勿并发操作后重试。',
          },
        };
      }

      return {
        kind: 'action_preview',
        payload: {
          sessionId: session.id,
          entityType: adapter.entityType,
          title: nextPreview.title,
          summary: nextPreview.summary,
        },
      };
    }

    if (session.status !== 'awaiting_confirmation' && session.status !== 'submitting') {
      return null;
    }

    if (!confirmation) {
      // 用户在预览确认态发送了非确认、非取消的无关消息：自动终止陈旧待确认会话，避免后续误确认
      if (String(text || '').trim()) {
        await this.sessionStore.updateSession(session.id, {
          userId,
          status: 'cancelled',
          slots: redactedSlots,
          preview: redactedPreview,
          leaseUntil: null,
        });
      }
      return null;
    }

    // 显式传 sessionId 时必须严格匹配
    if (sessionId && session.id !== sessionId) {
      return null;
    }

    // 未传 sessionId 的纯文本确认：拒绝超时陈旧会话，避免无关对话误触发写操作
    if (
      session.status === 'awaiting_confirmation' &&
      !sessionId &&
      Number.isFinite(Number(session.updated_at))
    ) {
      const ageMs = Date.now() - Number(session.updated_at);
      if (ageMs > IMPLICIT_CONFIRM_MAX_AGE_MS) {
        await this.sessionStore.updateSession(session.id, {
          userId,
          status: 'cancelled',
          slots: redactedSlots,
          preview: redactedPreview,
          leaseUntil: null,
        });
        return null;
      }
    }

    const submitter = this.submitters[session.action_type];
    if (typeof submitter !== 'function') {
      throw new Error(`Missing submitter for ${session.action_type}`);
    }

    // CAS 原子抢占 submitting（强绑定 userId + version + lease_until），防止并发双击重提
    const usedCasClaim = typeof this.sessionStore.claimForSubmission === 'function';
    if (usedCasClaim) {
      const claimed = await this.sessionStore.claimForSubmission(session.id, {
        userId,
        expectedVersion: session.version ?? null,
        leaseMs: this.submissionLeaseMs,
      });
      if (!claimed) {
        return {
          kind: 'action_conflict',
          payload: {
            sessionId: session.id,
            entityType: adapter.entityType,
            message: '该操作正在提交或已处理，请勿重复确认。',
            successMessage: '该操作正在提交或已处理，请勿重复确认。',
          },
        };
      }
    }

    const idempotencyKey =
      String(session.idempotency_key || `ai_action:${session.id}`).trim() ||
      `ai_action:${session.id}`;

    let created;
    try {
      const submitSlots = await unsealSensitiveSlots(
        adapter,
        persistedSlots,
        this.slotEncryptionEnv,
        cryptoContext
      );
      created = await submitter(submitSlots, {
        idempotencyKey,
        sessionId: session.id,
        userId,
        user,
      });
    } catch (error) {
      if (usedCasClaim && isDefinitivePreWriteError(error)) {
        // 明确未触发核心落库的校验/权限/解密错误：终止会话并清空敏感槽位，不再盲目回退 awaiting_confirmation
        await this.sessionStore
          .updateSession(session.id, {
            userId,
            status: 'failed',
            slots: redactedSlots,
            preview: redactedPreview,
            leaseUntil: null,
          })
          .catch(() => {});
      }
      // 瞬态/未知异常保持 submitting + lease_until，禁止无条件回退 awaiting_confirmation；
      // 租约过期后可由显式确认安全接管并通过 CommandIdempotencyRepository 幂等重放。
      throw error;
    }

    const submittedPayload = buildSubmittedActionPayload(session, adapter, created);
    const hasPostEffects = Boolean(
      created?.purchaseOrderCreated || created?.productCreated || created?.orderCreated
    );

    // 彻底废除会劫持后续对话的 submitted_pending_effects 状态：
    // 核心写提交成功立即转入终态 completed，后置副作用通过 effect_status='pending' 追踪与补偿
    await this.sessionStore.updateSession(session.id, {
      userId,
      status: 'completed',
      effectStatus: hasPostEffects ? 'pending' : 'none',
      leaseUntil: null,
      slots: redactedSlots,
      preview: redactedPreview,
    });

    return {
      kind: 'action_submitted',
      payload: submittedPayload,
    };
  }

  async #buildPreview(adapter, slots, user = null, precomputedSummary = null) {
    let summary = precomputedSummary;
    if (!summary && typeof this.domainValidators?.[adapter.entityType] === 'function') {
      const validated = await this.domainValidators[adapter.entityType](slots, {
        ...this.previewDeps,
        user,
      });
      summary = validated?.summary || null;
    }
    const safeSummary =
      summary && typeof summary === 'object'
        ? redactSensitiveSlots(adapter, summary)
        : redactSensitiveSlots(adapter, slots);
    return {
      title: adapter.previewTitle || `${adapter.entityType} 创建预览`,
      summary: safeSummary,
    };
  }

  #buildPrompt(adapter, missingSlots = [], slots = {}) {
    const labels = this.#buildFieldMeta(adapter, missingSlots, slots).map((item) => item.label);
    return labels.length > 0 ? `还需要补充：${labels.join('、')}` : '请继续补充创建所需的信息。';
  }

  #buildFieldMeta(adapter, missingSlots = [], slots = {}) {
    const requiredSlots = this.#getRequiredSlots(adapter, slots);
    return missingSlots.map((slot) => ({
      key: slot,
      label: adapter.fieldLabels?.[slot] || slot,
      type: requiredSlots.includes(slot) ? 'required' : 'optional',
      candidates: this.#getCandidateChoicesForField(slots, slot),
    }));
  }

  #getRequiredSlots(adapter, slots = {}) {
    if (typeof adapter?.getRequiredSlots === 'function') {
      return adapter.getRequiredSlots(slots);
    }
    return Array.isArray(adapter?.requiredSlots) ? adapter.requiredSlots : [];
  }

  #getMissingSlots(adapter, slots = {}) {
    if (typeof adapter?.getMissingSlots === 'function') {
      return adapter.getMissingSlots(slots);
    }
    const requiredSlots = this.#getRequiredSlots(adapter, slots);
    return requiredSlots.filter((slot) => !this.#hasValue(slots[slot]));
  }

  #mergeCollectedSlots(entityType, currentSlots = {}, extractedSlots = {}) {
    const merged = { ...currentSlots, ...extractedSlots };

    if (
      entityType === 'purchase_order' &&
      String(merged.mode || currentSlots.mode || '').trim() === 'manual' &&
      Array.isArray(currentSlots.items) &&
      Array.isArray(extractedSlots.items)
    ) {
      const resolvedExistingItems = currentSlots.items.filter(
        (item) => item?.product_id && item?.variant_id
      );
      merged.items = [...resolvedExistingItems, ...extractedSlots.items];
    }

    return merged;
  }

  #hasValue(value) {
    if (Array.isArray(value)) return value.length > 0;
    if (isSealedSlotEnvelope(value)) return true;
    return value !== undefined && value !== null && String(value).trim() !== '';
  }

  async #resolveSlotValue(entityType, slotName, rawValue, slots = {}) {
    const resolverGroup = this.slotResolvers?.[entityType];
    const resolver = resolverGroup?.[slotName];
    if (typeof resolver !== 'function') return rawValue;
    return resolver(rawValue, slots);
  }

  async #applySlotResolvers(entityType, slots = {}) {
    const resolverGroup = this.slotResolvers?.[entityType] || {};
    const slotNames = new Set([...Object.keys(slots), ...Object.keys(resolverGroup)]);

    for (const slotName of slotNames) {
      const resolvedValue = await this.#resolveSlotValue(
        entityType,
        slotName,
        slots[slotName],
        slots
      );
      if (isCandidateResult(resolvedValue)) {
        if (!slots.__candidateChoices || typeof slots.__candidateChoices !== 'object') {
          slots.__candidateChoices = {};
        }
        slots.__candidateChoices[slotName] = resolvedValue.candidates;
        slots[slotName] = '';
        continue;
      }
      if (
        slots.__candidateChoices &&
        Object.prototype.hasOwnProperty.call(slots.__candidateChoices, slotName)
      ) {
        delete slots.__candidateChoices[slotName];
      }
      slots[slotName] = resolvedValue;
    }

    return slots;
  }

  #applyCandidateChoiceFromText(slots = {}, text = '') {
    const pending = slots.__candidateChoices;
    if (!pending || typeof pending !== 'object') return null;
    const normalizedText = String(text || '').trim();
    if (!normalizedText) return null;

    const entries = Object.entries(pending);
    if (entries.length !== 1) return null;

    const [slotName, candidates] = entries[0];
    if (!Array.isArray(candidates) || candidates.length === 0) return null;

    let matched = null;
    const numeric = Number.parseInt(normalizedText, 10);
    if (Number.isFinite(numeric) && numeric >= 1 && numeric <= candidates.length) {
      matched = candidates[numeric - 1];
    } else {
      const comparable = normalizedText.toLowerCase();
      matched =
        candidates.find((candidate) => {
          const label = String(candidate?.label || '').toLowerCase();
          const value = String(candidate?.value || '').toLowerCase();
          return comparable === label || comparable === value;
        }) || null;
    }

    if (!matched) return null;

    slots[slotName] = matched.value;
    delete slots.__candidateChoices[slotName];
    if (Object.keys(slots.__candidateChoices).length === 0) {
      delete slots.__candidateChoices;
    }
    return slotName;
  }

  #getCandidateChoicesForField(slots = {}, slotName) {
    const pending = slots.__candidateChoices;
    if (!pending || typeof pending !== 'object') return undefined;
    return Array.isArray(pending[slotName]) ? pending[slotName] : undefined;
  }
}
