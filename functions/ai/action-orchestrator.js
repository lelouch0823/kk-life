import { parseJsonObject } from '../api/utils/json.js';
import { generateId } from '../api/utils/id.js';
import { detectCreateIntent } from './canonicalization.js';
import {
  isSensitiveSlotKey,
  sealSensitiveSlots,
  unsealSensitiveSlots,
} from './action-slot-crypto.js';

/** 无显式 sessionId 时，文本确认允许的会话最大活跃窗口（5 分钟） */
const IMPLICIT_CONFIRM_MAX_AGE_MS = 5 * 60 * 1000;

function redactSensitiveSlots(adapter, slots = {}) {
  if (!slots || typeof slots !== 'object') return {};
  const sanitized = {};
  for (const [key, value] of Object.entries(slots)) {
    if (isSensitiveSlotKey(adapter, key)) {
      if (value !== undefined && value !== null && String(value) !== '') {
        sanitized[key] = '[REDACTED]';
      }
      continue;
    }
    sanitized[key] = value;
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

function buildSubmittedActionPayload(session, adapter, created = {}) {
  return {
    sessionId: session.id,
    entityType: session.entity_type,
    createdEntityId: created.id,
    createdEntityLabel: created.label || created.id,
    purchaseOrderCreated: created.purchaseOrderCreated || null,
    productCreated: created.productCreated || null,
    orderCreated: created.orderCreated || null,
    targetModule: adapter.targetModule,
    successMessage: created.message || '已完成创建，请前往对应模块查看。',
  };
}

export class AIActionOrchestrator {
  constructor({
    sessionStore,
    getActionAdapter,
    submitters = {},
    slotResolvers = {},
    extractActionSlots = () => ({}),
    canAccessAction = async () => true,
    slotEncryptionSecret = '',
  }) {
    this.sessionStore = sessionStore;
    this.getActionAdapter = getActionAdapter;
    this.submitters = submitters;
    this.slotResolvers = slotResolvers;
    this.extractActionSlots = extractActionSlots;
    this.canAccessAction = canAccessAction;
    this.slotEncryptionSecret = slotEncryptionSecret;
  }

  async advance({
    userId,
    user = null,
    text = '',
    slots = {},
    confirmation = false,
    cancellation = false,
    sessionId = null,
  }) {
    const normalizedSessionId = String(sessionId || '').trim() || null;
    let activeSession = null;
    if (normalizedSessionId) {
      if (typeof this.sessionStore.getSessionById === 'function') {
        activeSession = await this.sessionStore.getSessionById(normalizedSessionId, userId);
      } else {
        const latest = await this.sessionStore.getLatestActiveSession(userId);
        activeSession = latest && latest.id === normalizedSessionId ? latest : null;
      }
      if (!activeSession && (confirmation || cancellation)) {
        return null;
      }
    } else {
      activeSession = await this.sessionStore.getLatestActiveSession(userId);
    }

    if (activeSession) {
      const resumed = await this.#resumeSession({
        session: activeSession,
        user,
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

    const extractedSlots = this.extractActionSlots(adapter.entityType, text);
    const mergedSlots = await this.#applySlotResolvers(adapter.entityType, {
      ...extractedSlots,
      ...slots,
    });
    const missingSlots = this.#getMissingSlots(adapter, mergedSlots);

    const persistedSlots = await sealSensitiveSlots(
      adapter,
      mergedSlots,
      this.slotEncryptionSecret
    );

    const newSessionId = generateId();
    await this.sessionStore.createSession({
      id: newSessionId,
      userId,
      actionType: adapter.actionType,
      entityType: adapter.entityType,
      slots: persistedSlots,
    });

    if (missingSlots.length > 0) {
      await this.sessionStore.updateSession(newSessionId, {
        status: 'collecting',
        slots: persistedSlots,
      });

      return {
        kind: 'slot_request',
        payload: {
          sessionId: newSessionId,
          entityType: adapter.entityType,
          missingSlots,
          prompt: this.#buildPrompt(adapter, missingSlots, mergedSlots),
          fields: this.#buildFieldMeta(adapter, missingSlots, mergedSlots),
        },
      };
    }

    const preview = this.#buildPreview(adapter, mergedSlots);
    await this.sessionStore.updateSession(newSessionId, {
      status: 'awaiting_confirmation',
      slots: persistedSlots,
      preview,
    });

    return {
      kind: 'action_preview',
      payload: {
        sessionId: newSessionId,
        entityType: adapter.entityType,
        title: preview.title,
        summary: preview.summary,
      },
    };
  }

  async #resumeSession({ session, user, text, confirmation, cancellation = false, sessionId = null }) {
    const adapter = this.getActionAdapter(session.entity_type);
    if (!adapter) {
      throw new Error(`Missing action adapter for ${session.entity_type}`);
    }
    const slots = parseJsonObject(session.slots_json, {});
    const preview = parseJsonObject(session.preview_json, {});
    const redactedSlots = redactSensitiveSlots(adapter, slots);
    const redactedPreview = redactPreview(adapter, preview);

    if (!(await this.canAccessAction(user, adapter))) {
      await this.sessionStore.updateSession(session.id, {
        status: 'cancelled',
        slots: redactedSlots,
        preview: redactedPreview,
      });
      return {
        kind: 'action_denied',
        payload: {
          sessionId: session.id,
          entityType: adapter.entityType,
          requiredPermission: adapter.requiredPermission || null,
        },
      };
    }

    if (session.status === 'submitted_pending_effects' && preview?.submittedPayload) {
      return {
        kind: 'action_submitted',
        payload: preview.submittedPayload,
      };
    }

    if (session.status === 'submitting') {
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

    if (cancellation && (session.status === 'collecting' || session.status === 'awaiting_confirmation')) {
      await this.sessionStore.updateSession(session.id, {
        status: 'cancelled',
        slots: redactedSlots,
        preview: redactedPreview,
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
      const nextSlots = this.#mergeCollectedSlots(adapter.entityType, slots, extractedSlots);
      const normalizedText = String(text || '').trim();
      this.#applyCandidateChoiceFromText(nextSlots, normalizedText);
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
        }
      }

      await this.#applySlotResolvers(adapter.entityType, nextSlots);

      const persistedNextSlots = await sealSensitiveSlots(
        adapter,
        nextSlots,
        this.slotEncryptionSecret
      );

      const nextMissingSlots = this.#getMissingSlots(adapter, nextSlots);
      if (nextMissingSlots.length > 0) {
        await this.sessionStore.updateSession(session.id, {
          status: 'collecting',
          slots: persistedNextSlots,
        });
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

      const preview = this.#buildPreview(adapter, nextSlots);
      await this.sessionStore.updateSession(session.id, {
        status: 'awaiting_confirmation',
        slots: persistedNextSlots,
        preview,
      });

      return {
        kind: 'action_preview',
        payload: {
          sessionId: session.id,
          entityType: adapter.entityType,
          title: preview.title,
          summary: preview.summary,
        },
      };
    }

    if (session.status !== 'awaiting_confirmation') {
      return null;
    }

    if (!confirmation) {
      // 用户在预览确认态发送了非确认、非取消的无关消息：自动终止陈旧待确认会话，避免后续误确认
      if (String(text || '').trim()) {
        await this.sessionStore.updateSession(session.id, {
          status: 'cancelled',
          slots: redactedSlots,
          preview: redactedPreview,
        });
      }
      return null;
    }

    // 显式传 sessionId 时必须严格匹配
    if (sessionId && session.id !== sessionId) {
      return null;
    }

    // 未传 sessionId 的纯文本确认：拒绝超时陈旧会话，避免无关对话误触发写操作
    if (!sessionId && Number.isFinite(Number(session.updated_at))) {
      const ageMs = Date.now() - Number(session.updated_at);
      if (ageMs > IMPLICIT_CONFIRM_MAX_AGE_MS) {
        await this.sessionStore.updateSession(session.id, {
          status: 'cancelled',
          slots: redactedSlots,
          preview: redactedPreview,
        });
        return null;
      }
    }

    const submitter = this.submitters[session.action_type];
    if (typeof submitter !== 'function') {
      throw new Error(`Missing submitter for ${session.action_type}`);
    }

    // CAS 原子抢占 submitting，防止并发双击重提
    const usedCasClaim = typeof this.sessionStore.claimForSubmission === 'function';
    if (usedCasClaim) {
      const claimed = await this.sessionStore.claimForSubmission(session.id);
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

    let created;
    try {
      const submitSlots = await unsealSensitiveSlots(adapter, slots, this.slotEncryptionSecret);
      created = await submitter(submitSlots);
    } catch (error) {
      if (usedCasClaim) {
        await this.sessionStore
          .updateSession(session.id, {
            status: 'awaiting_confirmation',
          })
          .catch(() => {});
      }
      throw error;
    }

    const submittedPayload = buildSubmittedActionPayload(session, adapter, created);

    if (created?.purchaseOrderCreated || created?.productCreated || created?.orderCreated) {
      await this.sessionStore.updateSession(session.id, {
        status: 'submitted_pending_effects',
        slots: redactedSlots,
        preview: {
          ...redactedPreview,
          submittedPayload,
        },
      });
    } else {
      await this.sessionStore.updateSession(session.id, {
        status: 'completed',
        slots: redactedSlots,
        preview: redactedPreview,
      });
    }

    return {
      kind: 'action_submitted',
      payload: submittedPayload,
    };
  }

  #buildPreview(adapter, slots) {
    return {
      title: `${adapter.entityType} 创建预览`,
      summary: redactSensitiveSlots(adapter, slots),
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
    if (!pending || typeof pending !== 'object') return;
    const normalizedText = String(text || '').trim();
    if (!normalizedText) return;

    const entries = Object.entries(pending);
    if (entries.length !== 1) return;

    const [slotName, candidates] = entries[0];
    if (!Array.isArray(candidates) || candidates.length === 0) return;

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

    if (!matched) return;

    slots[slotName] = matched.value;
    delete slots.__candidateChoices[slotName];
    if (Object.keys(slots.__candidateChoices).length === 0) {
      delete slots.__candidateChoices;
    }
  }

  #getCandidateChoicesForField(slots = {}, slotName) {
    const pending = slots.__candidateChoices;
    if (!pending || typeof pending !== 'object') return undefined;
    return Array.isArray(pending[slotName]) ? pending[slotName] : undefined;
  }
}
