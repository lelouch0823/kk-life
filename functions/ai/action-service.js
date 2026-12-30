import { AIActionOrchestrator } from './action-orchestrator.js';
import { ActionSessionRepository } from '../repositories/ActionSessionRepository.js';
import { createActionSubmitters } from './action-submitters.js';
import { getActionAdapter, getActionAdapterByActionType } from './action-registry.js';
import { detectCreateIntent } from './canonicalization.js';
import { extractActionSlots } from './slot-extraction.js';
import {
  resolveSalespersonSlot,
  resolveOrderProductSlot,
  resolveOrderVariantSlot,
  resolvePurchaseOrderItemsSlot,
  resolvePurchaseOrderOrderIdsSlot,
  resolveOrderReferenceSlot,
  resolvePurchaseOrderReferenceSlot,
  resolveCustomerReferenceSlot,
  resolveStoreReferenceSlot,
  resolveTransferVariantSlot,
  mapOrderTargetStatusSlot,
  mapPurchaseOrderTargetStatusSlot,
  mapCommunicationTypeSlot,
  resolveStoreTransferReferenceSlot,
} from './slot-resolvers.js';
import {
  validateCustomerCommunicationSlots,
  validateOrderTransitionSlots,
  validatePurchaseOrderTransitionSlots,
  validateStoreTransferSlots,
  validateStoreTransferTransitionSlots,
} from './action-domain-guards.js';
import { mapStoreTransferActionSlot } from './adapters/store-transfer-transition.js';
import { CustomerRepository } from '../repositories/CustomerRepository.js';
import { ProductRepository } from '../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../repositories/ProductVariantRepository.js';
import { PurchaseOrderRepository } from '../repositories/PurchaseOrderRepository.js';
import { OrderRepository } from '../repositories/OrderRepository.js';
import { StoreRepository } from '../repositories/StoreRepository.js';
import { PurchaseOrderService } from '../services/PurchaseOrderService.js';
import { OrderStateTransitionService } from '../services/OrderStateTransitionService.js';
import { StoreInventoryService } from '../services/StoreInventoryService.js';
import { SalespersonRepository } from '../repositories/SalespersonRepository.js';
import { bumpCacheGeneration, CACHE_SCOPES } from '../lib/hono/_shared/cache-generation.js';
import { MemberService } from '../services/MemberService.js';
import { resolveDataScope, resolveActionScope } from '../lib/hono/_shared/data-scope.js';
import { BadRequestError, ForbiddenError } from '../lib/hono/errors.js';
import { DomainOutboxPublisher } from '../services/DomainOutboxPublisher.js';
import { runOutboxPoller } from '../api/cron/outbox.js';
import { scheduleProductCacheInvalidation } from '../services/_shared/cache-invalidation.js';
import { evaluateActionPermission } from '../lib/authz/index.js';
import { scheduleAuditEvent } from '../lib/hono/_shared/audit-helpers.js';
import { safeWaitUntil } from '../lib/async/wait-until.js';
import { aiLogger } from './logger.js';

function resolveActionAuditContext(actionContext, user) {
  const c = actionContext?.c;
  const db = c?.env?.DB || actionContext?.env?.DB;
  if (!db) return null;

  if (c && c.env?.DB && typeof c.get === 'function') {
    return c;
  }

  return {
    env: { ...(actionContext?.env || {}), ...(c?.env || {}), DB: db },
    executionCtx: c?.executionCtx,
    req: c?.req,
    get(key) {
      if (key === 'user') return c?.get?.('user') || user || null;
      return c?.get?.(key) ?? null;
    },
  };
}

function scheduleOutboxNudge(c, env, workerId) {
  return safeWaitUntil(
    c,
    async () => {
      try {
        await runOutboxPoller({
          env,
          requestUrl: c?.req?.url || 'ai://action',
          workerId,
        });
      } catch (err) {
        aiLogger.error('[AI Action]', {
          event: 'outbox_poller_failed',
          workerId,
          message: err?.message || String(err),
        });
      }
    },
    'ai-action-outbox'
  );
}

function buildAIEventCommandId(prefix, sessionId) {
  const normalized = String(sessionId || '').trim();
  return normalized ? `${prefix}:${normalized}` : `${prefix}:${crypto.randomUUID()}`;
}

function isDuplicateOutboxIdempotencyError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return (
    message.includes('unique constraint failed') &&
    (message.includes('domain_outbox.idempotency_key') ||
      message.includes('idx_domain_outbox_idempotency_key'))
  );
}

export function detectExplicitConfirmation(text = '') {
  const normalized = String(text || '').trim();
  if (!normalized) return false;
  return /^(确认|确认创建|确认提交|confirm)$/i.test(normalized);
}

export function detectExplicitCancellation(text = '') {
  const normalized = String(text || '').trim();
  if (!normalized) return false;
  return /^(取消|撤销|放弃|算了|不要创建|取消创建|取消操作|停止创建|不用了|cancel)$/i.test(
    normalized
  );
}

export async function deriveContextActionSlots(context = {}, { productRepo, variantRepo } = {}) {
  const selectedId = String(context?.selectedId || '').trim();
  const selectedType = String(context?.selectedType || '').trim();
  if (!selectedId || !selectedType) return {};

  if (selectedType === 'variant' && variantRepo?.findById) {
    const variant = await variantRepo.findById(selectedId);
    if (!variant) return {};
    const product =
      variant.product_id && productRepo?.findById
        ? await productRepo.findById(variant.product_id)
        : null;
    return {
      productId: variant.product_id || null,
      variantId: variant.id || selectedId,
      productName: product?.name || '',
    };
  }

  if (selectedType === 'product' && productRepo?.findById) {
    const product = await productRepo.findById(selectedId);
    if (!product) return {};
    return {
      productId: product.id,
      productName: product.name || '',
    };
  }

  return {};
}

export async function publishPurchaseOrderCreatedFromAI(
  { c, env } = {},
  { created, mode, orderIds = [], items = [], sessionId = null } = {}
) {
  if (!env?.DB || !created?.id) return;

  const eventType =
    mode === 'from_orders' ? 'purchase_order_created_from_orders' : 'purchase_order_created';
  const payload =
    mode === 'from_orders'
      ? { order_ids: Array.isArray(orderIds) ? orderIds : [] }
      : { item_count: Array.isArray(items) ? items.length : 0 };

  const publisher = new DomainOutboxPublisher(env.DB);
  try {
    await publisher.publish(
      [
        {
          event_type: eventType,
          aggregate_type: 'purchase_order',
          aggregate_id: created.id,
          payload: {
            purchase_order_id: created.id,
            ...payload,
          },
        },
      ],
      {
        commandId: buildAIEventCommandId('ai_purchase_order', sessionId),
        correlationId: buildAIEventCommandId('ai_purchase_order', sessionId),
      }
    );
  } catch (error) {
    if (!isDuplicateOutboxIdempotencyError(error)) {
      throw error;
    }
  }

  scheduleOutboxNudge(c, env, `${eventType}:${created.id}:ai`);
}

export async function publishProductCreatedFromAI(
  { c, env } = {},
  { created, sessionId = null } = {}
) {
  if (!env?.DB || !created?.id) return;

  try {
    await scheduleProductCacheInvalidation(
      c,
      {
        eventType: 'product_created',
        productIds: [created.id],
      },
      {
        commandId: buildAIEventCommandId('ai_product', sessionId),
        correlationId: buildAIEventCommandId('ai_product', sessionId),
      }
    );
  } catch (error) {
    if (!isDuplicateOutboxIdempotencyError(error)) {
      throw error;
    }
  }
}

export async function publishOrderCreatedFromAI(
  { c, env, user } = {},
  { created, salespersonId = null, sessionId = null } = {}
) {
  if (!env?.DB || !created?.id) return;

  const publisher = new DomainOutboxPublisher(env.DB);
  try {
    await publisher.publish(
      [
        {
          event_type: 'order_created_by_admin',
          aggregate_type: 'order',
          aggregate_id: created.id,
          payload: {
            order_id: created.id,
            order_no: created.orderNo || null,
            salesperson_id: salespersonId,
            actor_name: user?.name || user?.id || 'AI',
          },
        },
      ],
      {
        commandId: buildAIEventCommandId('ai_order', sessionId),
        correlationId: buildAIEventCommandId('ai_order', sessionId),
      }
    );
  } catch (error) {
    if (!isDuplicateOutboxIdempotencyError(error)) {
      throw error;
    }
  }

  scheduleOutboxNudge(c, env, `order_created_by_admin:${created.id}:ai`);
}

export function createActionOrchestrator({
  c,
  env,
  user,
  createManagedOrder,
  createManagedProduct,
  deps: rawDeps = {},
  repos: injectedRepos = null,
  proposeOnly = false,
}) {
  const deps =
    injectedRepos && typeof injectedRepos === 'object' ? { ...injectedRepos, ...rawDeps } : rawDeps;
  const customerRepo = deps.customerRepo || new CustomerRepository(env.DB);
  const productRepo = deps.productRepo || new ProductRepository(env.DB);
  const variantRepo = deps.variantRepo || new ProductVariantRepository(env.DB);
  const orderRepo = deps.orderRepo || new OrderRepository(env.DB);
  const storeRepo = deps.storeRepo || new StoreRepository(env.DB);
  const purchaseOrderRepo = deps.purchaseOrderRepo || new PurchaseOrderRepository(env.DB);
  const purchaseOrderService = deps.purchaseOrderService || new PurchaseOrderService(env.DB);
  const orderStateTransitionService =
    deps.orderStateTransitionService || new OrderStateTransitionService(env.DB);
  const storeInventoryService = deps.storeInventoryService || new StoreInventoryService(env.DB);
  const salespersonRepo =
    deps.salespersonRepo ||
    new SalespersonRepository(env.DB, env.PASSWORD_PEPPER || env.JWT_SECRET);
  const dataScope = c?.get?.('dataScope') || resolveDataScope(user);
  const scopedStoreIds = dataScope?.mode === 'stores' ? dataScope.storeIds || [] : null;
  const ordersActionScope = resolveActionScope(user, 'orders:manage');
  const ordersScopedStoreIds =
    ordersActionScope?.mode === 'stores' ? ordersActionScope.storeIds || [] : null;
  const actorIdentifiers = [
    ...new Set([user?.id, user?.name].map((v) => String(v || '').trim()).filter(Boolean)),
  ];

  const domainPreviewDeps = {
    db: env.DB,
    customerRepo,
    orderRepo,
    purchaseOrderRepo,
    variantRepo,
    productRepo,
    storeRepo,
    storeInventoryService,
  };

  const createUnifiedSalespersonViaMemberService = async (payload = {}) => {
    const memberService = new MemberService(env.DB, {
      passwordPepper: env.PASSWORD_PEPPER || env.JWT_SECRET,
      legacyPasswordPepper: env.JWT_SECRET,
    });
    const actionScope = resolveActionScope(user, 'users:write');
    const allowedStoreIds =
      actionScope?.mode === 'stores' ? actionScope.storeIds || [] : scopedStoreIds;

    let targetStoreId = null;
    const requestedStore = String(payload.store || '').trim();

    if (requestedStore) {
      const matched = await env.DB.prepare(
        `SELECT id, name FROM stores WHERE is_active = 1 AND (id = ? OR name = ? OR code = ?) LIMIT 1`
      )
        .bind(requestedStore, requestedStore, requestedStore)
        .first();
      if (!matched) {
        throw new BadRequestError(`未找到启用中的门店「${requestedStore}」，请先确认门店名称`);
      }
      targetStoreId = matched.id;
    } else if (allowedStoreIds && allowedStoreIds.length === 1) {
      targetStoreId = allowedStoreIds[0];
    } else {
      throw new BadRequestError('创建销售成员必须明确指定归属门店');
    }

    if (actionScope?.mode === 'none') {
      throw new ForbiddenError('当前账号没有创建销售成员的门店权限');
    }
    if (allowedStoreIds && !allowedStoreIds.includes(targetStoreId)) {
      throw new ForbiddenError('门店店长只能在本管辖门店内创建销售成员');
    }

    const baseUsername =
      String(payload.phone || '')
        .replace(/[^a-zA-Z0-9_]/g, '')
        .trim() || `sales_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;

    const created = await memberService.createMember(
      {
        username: baseUsername.length >= 3 ? baseUsername : `sales_${baseUsername}`,
        password: payload.password,
        name: payload.name,
        phone: payload.phone || null,
        primaryStoreId: targetStoreId,
        isActive: true,
        mustChangePassword: true,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: targetStoreId }],
      },
      { actor: user, scope: actionScope?.mode ? actionScope : dataScope }
    );
    return {
      id: created?.id,
      name: created?.name || payload.name,
    };
  };

  const submitters = proposeOnly
    ? {}
    : createActionSubmitters({
        db: env.DB,
        idempotencyRepo: deps.idempotencyRepo || undefined,
        customerRepo: {
          create: (payload) =>
            customerRepo.create({
              ...payload,
              createdBy: user?.id || user?.name || 'AI',
            }),
          findById: (id) => customerRepo.findById(id),
          addCommunication: (id, type, content, createdBy, options) =>
            customerRepo.addCommunication(id, type, content, createdBy, options),
        },
        orderRepo,
        purchaseOrderRepo,
        purchaseOrderService,
        orderStateTransitionService,
        storeRepo,
        variantRepo,
        storeInventoryService,
        memberSalespersonCreator: {
          create: createUnifiedSalespersonViaMemberService,
        },
        orderService: {
          create: (payload, meta) =>
            createManagedOrder(c, payload, user, {
              skipOrderCreatedEvent: true,
              idempotencyKey: meta?.idempotencyKey || null,
            }),
        },
        productService: {
          create: (payload) =>
            createManagedProduct(c, payload, {
              skipCacheInvalidation: true,
            }),
        },
      });

  return new AIActionOrchestrator({
    sessionStore: deps.sessionStore || new ActionSessionRepository(env.DB),
    getActionAdapter,
    getActionAdapterByActionType,
    slotEncryptionEnv: env,
    submitters,
    domainValidators: {
      customer_communication: validateCustomerCommunicationSlots,
      order_transition: validateOrderTransitionSlots,
      purchase_order_transition: validatePurchaseOrderTransitionSlots,
      store_transfer: validateStoreTransferSlots,
      store_transfer_transition: validateStoreTransferTransitionSlots,
    },
    previewDeps: domainPreviewDeps,
    slotResolvers: {
      order: {
        salespersonId: async (rawValue, slots) =>
          resolveSalespersonSlot(rawValue, slots, { salespersonRepo, storeIds: scopedStoreIds }),
        productId: async (rawValue, slots) =>
          resolveOrderProductSlot(rawValue, slots, { productRepo }),
        variantId: async (rawValue, slots) =>
          resolveOrderVariantSlot(rawValue, slots, { variantRepo }),
      },
      purchase_order: {
        items: async (items) => resolvePurchaseOrderItemsSlot(items, { variantRepo }),
        order_ids: async (orderIds) =>
          resolvePurchaseOrderOrderIdsSlot(orderIds, {
            db: env.DB,
            storeIds: scopedStoreIds,
          }),
      },
      order_transition: {
        orderId: async (rawValue, slots) =>
          resolveOrderReferenceSlot(rawValue || slots?.orderNo, {
            orderRepo,
            storeIds: ordersScopedStoreIds,
          }),
        targetStatus: async (rawValue) => mapOrderTargetStatusSlot(rawValue),
      },
      purchase_order_transition: {
        purchaseOrderId: async (rawValue, slots) =>
          resolvePurchaseOrderReferenceSlot(rawValue || slots?.poNo, { purchaseOrderRepo }),
        targetStatus: async (rawValue) => mapPurchaseOrderTargetStatusSlot(rawValue),
      },
      customer_communication: {
        customerId: async (rawValue, slots) =>
          resolveCustomerReferenceSlot(rawValue || slots?.customerName, {
            customerRepo,
            storeIds: ordersScopedStoreIds,
            actorIdentifiers,
          }),
        type: async (rawValue) => mapCommunicationTypeSlot(rawValue),
      },
      store_transfer: {
        fromStoreId: async (rawValue, slots) =>
          resolveStoreReferenceSlot(rawValue || slots?.fromStore, { storeRepo }),
        toStoreId: async (rawValue, slots) =>
          resolveStoreReferenceSlot(rawValue || slots?.toStore, { storeRepo }),
        variantId: async (rawValue, slots) =>
          resolveTransferVariantSlot(rawValue || slots?.sku || slots?.variantQuery, {
            variantRepo,
          }),
        quantity: async (rawValue) => {
          if (rawValue === undefined || rawValue === null || rawValue === '') return rawValue;
          const num = Number(rawValue);
          return Number.isFinite(num) ? Math.trunc(num) : rawValue;
        },
      },
      store_transfer_transition: {
        transferId: async (rawValue, slots) =>
          resolveStoreTransferReferenceSlot(rawValue || slots?.transferNo, {
            storeInventoryService,
            scope: dataScope?.mode !== 'none' ? dataScope : ordersActionScope,
          }),
        action: async (rawValue) => mapStoreTransferActionSlot(rawValue),
      },
    },
    extractActionSlots,
    canAccessAction: async (subject, adapter) => {
      const permissions = [
        adapter?.requiredPermission,
        ...(Array.isArray(adapter?.extraPermissions) ? adapter.extraPermissions : []),
      ].filter(Boolean);
      if (permissions.length === 0) return false;
      for (const permission of permissions) {
        const actionScope = resolveActionScope(subject, permission);
        if (actionScope.mode === 'none') return false;
      }
      for (const permission of permissions) {
        const resource =
          adapter.actionType === 'create_salesperson' && permission === adapter.requiredPermission
            ? { target_roles: ['sales'] }
            : {};
        const ok = await evaluateActionPermission({
          user: subject,
          permission,
          resource,
        });
        if (!ok) return false;
      }
      return true;
    },
  });
}

async function markPostEffectsCompleted(sessionStore, sessionId, userId) {
  if (!sessionId || !sessionStore) return;
  if (typeof sessionStore.markEffectsCompleted === 'function') {
    await sessionStore.markEffectsCompleted(sessionId, { userId });
    return;
  }
  if (typeof sessionStore.updateSession === 'function') {
    await sessionStore.updateSession(sessionId, {
      userId,
      status: 'completed',
      effectStatus: 'completed',
    });
  }
}

export function createAIActionService(deps = {}) {
  const deriveSlots = deps.deriveContextActionSlots || deriveContextActionSlots;
  const detectConfirmation = deps.detectExplicitConfirmation || detectExplicitConfirmation;
  const detectCancellation = deps.detectExplicitCancellation || detectExplicitCancellation;
  const createOrchestrator = deps.createActionOrchestrator || createActionOrchestrator;
  const publishPurchaseOrderCreated =
    deps.publishPurchaseOrderCreated || publishPurchaseOrderCreatedFromAI;
  const publishProductCreated = deps.publishProductCreated || publishProductCreatedFromAI;
  const publishOrderCreated = deps.publishOrderCreated || publishOrderCreatedFromAI;
  const createSessionStore =
    deps.createSessionStore ||
    ((actionContext = {}) =>
      actionContext?.env?.DB ? new ActionSessionRepository(actionContext.env.DB) : null);

  return {
    async handleTurn({ text = '', context = {}, user = null, actionContext = null } = {}) {
      const authenticatedUserId = String(user?.id || '').trim();
      if (!authenticatedUserId || authenticatedUserId.toLowerCase() === 'anonymous') {
        return {
          handled: false,
          actionResult: null,
          event: null,
          refreshEvent: null,
        };
      }

      const auditCtx = resolveActionAuditContext(actionContext, user);
      const sessionId =
        String(
          context?.actionSessionId || context?.sessionId || actionContext?.sessionId || ''
        ).trim() || null;

      let actionResult;
      try {
        const orchestrator = createOrchestrator(actionContext || {});
        const isRealOrchestrator = orchestrator instanceof AIActionOrchestrator;
        const lazyResolveContextSlots = () => deriveSlots(context, actionContext?.repos || {});

        // 真实编排器内部仅在意图匹配且鉴权通过后才惰性推导上下文槽位；
        // 兼容直接 mock orchestrator 的单测，仅在命中创建意图时预解析上下文槽位
        const preDerivedSlots =
          !isRealOrchestrator && detectCreateIntent(text) ? await lazyResolveContextSlots() : {};

        actionResult = await orchestrator.advance({
          userId: authenticatedUserId,
          user,
          text,
          slots: preDerivedSlots,
          resolveContextSlots: isRealOrchestrator ? lazyResolveContextSlots : null,
          confirmation: detectConfirmation(text),
          cancellation: detectCancellation(text),
          sessionId,
        });
      } catch (error) {
        if (auditCtx) {
          await scheduleAuditEvent(auditCtx, {
            domain: 'ai-action',
            action: 'ai.action.failed',
            result: 'failed',
            severity: 'high',
            targetType: 'ai_action',
            targetId: sessionId,
            summary: 'AI action execution failed',
            metadata: {
              sessionId,
              errorCode: error?.code || error?.name || 'ERROR',
              message: String(error?.message || '').slice(0, 200),
            },
          });
        }
        throw error;
      }

      if (!actionResult) {
        return {
          handled: false,
          actionResult: null,
          event: null,
          refreshEvent: null,
        };
      }

      if (actionResult.kind === 'action_denied') {
        const entityType = actionResult.payload?.entityType || 'entity';
        const deniedActionType =
          actionResult.payload?.actionType ||
          getActionAdapter(entityType)?.actionType ||
          `create_${entityType}`;
        if (auditCtx) {
          await scheduleAuditEvent(auditCtx, {
            domain: 'ai-action',
            action: `ai.action.${entityType}.denied`,
            result: 'denied',
            severity: 'high',
            targetType: entityType,
            targetId: actionResult.payload?.sessionId || sessionId,
            summary: `Denied AI action ${deniedActionType}`,
            metadata: {
              sessionId: actionResult.payload?.sessionId || sessionId,
              entityType,
              requiredPermission: actionResult.payload?.requiredPermission || null,
            },
          });
        }
        const deniedPayload = {
          ...actionResult.payload,
          message: '当前账号没有执行该 AI 写操作的权限。',
          successMessage: '当前账号没有执行该 AI 写操作的权限。',
        };
        return {
          handled: true,
          actionResult: {
            kind: 'action_denied',
            payload: deniedPayload,
          },
          event: {
            type: 'action_denied',
            data: deniedPayload,
          },
          refreshEvent: null,
        };
      }

      try {
        if (
          actionResult.kind === 'action_submitted' &&
          actionResult.payload?.entityType === 'purchase_order' &&
          actionResult.payload?.purchaseOrderCreated
        ) {
          await publishPurchaseOrderCreated(actionContext || {}, {
            ...actionResult.payload.purchaseOrderCreated,
            sessionId: actionResult.payload.sessionId || null,
          });
          const sessionStore = createSessionStore(actionContext || {});
          await markPostEffectsCompleted(
            sessionStore,
            actionResult.payload?.sessionId,
            authenticatedUserId
          );
        }

        if (
          actionResult.kind === 'action_submitted' &&
          actionResult.payload?.entityType === 'product' &&
          actionResult.payload?.productCreated
        ) {
          await publishProductCreated(actionContext || {}, {
            ...actionResult.payload.productCreated,
            sessionId: actionResult.payload.sessionId || null,
          });
          const sessionStore = createSessionStore(actionContext || {});
          await markPostEffectsCompleted(
            sessionStore,
            actionResult.payload?.sessionId,
            authenticatedUserId
          );
        }

        if (
          actionResult.kind === 'action_submitted' &&
          actionResult.payload?.entityType === 'order' &&
          actionResult.payload?.orderCreated
        ) {
          await publishOrderCreated(
            {
              ...(actionContext || {}),
              user,
            },
            {
              ...actionResult.payload.orderCreated,
              sessionId: actionResult.payload.sessionId || null,
            }
          );
          const sessionStore = createSessionStore(actionContext || {});
          await markPostEffectsCompleted(
            sessionStore,
            actionResult.payload?.sessionId,
            authenticatedUserId
          );
        }
      } catch (effectError) {
        const sessionStore = createSessionStore(actionContext || {});
        if (actionResult.payload?.sessionId && sessionStore?.markEffectsFailed) {
          await sessionStore
            .markEffectsFailed(actionResult.payload.sessionId, { userId: authenticatedUserId })
            .catch(() => {});
        }
        if (auditCtx) {
          await scheduleAuditEvent(auditCtx, {
            domain: 'ai-action',
            action: 'ai.action.failed',
            result: 'failed',
            severity: 'high',
            targetType: actionResult.payload?.entityType || 'ai_action',
            targetId:
              actionResult.payload?.createdEntityId || actionResult.payload?.sessionId || sessionId,
            summary: 'AI action post-submit effect failed',
            metadata: {
              sessionId: actionResult.payload?.sessionId || sessionId,
              entityType: actionResult.payload?.entityType || null,
              createdEntityId: actionResult.payload?.createdEntityId || null,
              errorCode: effectError?.code || effectError?.name || 'ERROR',
            },
          });
        }
        throw effectError;
      }

      // 新受控动作的非阻塞后置副作用（Outbox 投递 nudge + 缓存代际失效）：
      // 核心写已提交，任何副作用异常仅记录告警，绝不向上抛出误导前端重试造成重复扣账
      if (actionResult.kind === 'action_submitted') {
        try {
          const envForEffects = {
            ...(actionContext?.env || {}),
            ...(actionContext?.c?.env || {}),
            DB: actionContext?.c?.env?.DB || actionContext?.env?.DB || null,
          };
          const cForEffects = actionContext?.c || null;
          const entityType = actionResult.payload?.entityType || '';
          const workerId = `${actionResult.payload?.actionType || entityType}:${actionResult.payload?.createdEntityId || ''}:ai`;

          if (entityType === 'order_transition') {
            const scopes = [
              CACHE_SCOPES.MANAGE_ORDERS,
              CACHE_SCOPES.SALES_ORDERS,
              CACHE_SCOPES.MANAGE_DASHBOARD,
            ];
            if (envForEffects.DB) await bumpCacheGeneration(envForEffects, scopes).catch(() => {});
            if (envForEffects.DB) scheduleOutboxNudge(cForEffects, envForEffects, workerId);
          } else if (entityType === 'purchase_order_transition') {
            const scopes = [
              CACHE_SCOPES.MANAGE_PURCHASE_ORDERS,
              CACHE_SCOPES.MANAGE_GOODS_OVERVIEW,
              CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
            ];
            if (envForEffects.DB) await bumpCacheGeneration(envForEffects, scopes).catch(() => {});
            if (envForEffects.DB) scheduleOutboxNudge(cForEffects, envForEffects, workerId);
          } else if (
            entityType === 'store_transfer' ||
            entityType === 'store_transfer_transition'
          ) {
            const scopes = [
              CACHE_SCOPES.SALES_PRODUCTS,
              CACHE_SCOPES.MANAGE_STORES,
              CACHE_SCOPES.MANAGE_STOCK_TRANSFERS,
            ];
            if (envForEffects.DB) await bumpCacheGeneration(envForEffects, scopes).catch(() => {});
          } else if (entityType === 'customer_communication') {
            const scopes = [CACHE_SCOPES.MANAGE_CUSTOMERS, CACHE_SCOPES.MANAGE_DASHBOARD];
            if (envForEffects.DB) await bumpCacheGeneration(envForEffects, scopes).catch(() => {});
          }
        } catch (sideEffectErr) {
          aiLogger.warn('[AI Action]', {
            event: 'nonblocking_side_effect_failed',
            entityType: actionResult.payload?.entityType || null,
            message: sideEffectErr?.message || String(sideEffectErr),
          });
        }
      }

      if (actionResult.kind === 'action_submitted' && auditCtx) {
        const entityType = actionResult.payload?.entityType || 'entity';
        const actionType = actionResult.payload?.actionType || null;
        const createdId = actionResult.payload?.createdEntityId || null;
        const auditTargetId = actionResult.payload?.auditTargetId || createdId;
        const createdLabel = actionResult.payload?.createdEntityLabel || createdId;
        const defaultCreateAudit = {
          action: `ai.action.${entityType}.create`,
          targetType: entityType,
          summary: `Created ${entityType} ${createdLabel || ''} via AI action`.trim(),
        };
        const specializedAuditByEntity = {
          customer_communication: {
            action: 'ai.action.customer_communication.add',
            targetType: 'customer',
            summary:
              actionResult.payload?.successMessage ||
              `Added customer communication ${auditTargetId}`,
          },
          order_transition: {
            action: 'ai.action.order.transition_status',
            targetType: 'order',
            summary:
              actionResult.payload?.successMessage || `Transitioned order status ${auditTargetId}`,
          },
          purchase_order_transition: {
            action: 'ai.action.purchase_order.transition_status',
            targetType: 'purchase_order',
            summary:
              actionResult.payload?.successMessage ||
              `Transitioned purchase order status ${auditTargetId}`,
          },
          store_transfer: {
            action: 'ai.action.store_transfer.create',
            targetType: 'store_transfer',
            summary:
              actionResult.payload?.successMessage || `Created store transfer ${auditTargetId}`,
          },
          store_transfer_transition: {
            action: 'ai.action.store_transfer.transition',
            targetType: 'store_transfer',
            summary:
              actionResult.payload?.successMessage ||
              `Transitioned store transfer ${auditTargetId}`,
          },
        };
        const auditSpec = specializedAuditByEntity[entityType] || defaultCreateAudit;
        await scheduleAuditEvent(auditCtx, {
          domain: 'ai-action',
          action: auditSpec.action,
          result: 'success',
          severity: entityType === 'salesperson' ? 'critical' : 'high',
          targetType: auditSpec.targetType,
          targetId: auditTargetId,
          target_label: createdLabel,
          summary: auditSpec.summary,
          metadata: {
            sessionId: actionResult.payload?.sessionId || sessionId,
            entityType,
            actionType,
            createdEntityId: createdId,
            targetModule: actionResult.payload?.targetModule || null,
          },
        });
      }

      const refreshEvent =
        actionResult.kind === 'action_submitted' && actionResult.payload?.targetModule
          ? {
              type: 'module_refresh',
              data: {
                module: actionResult.payload.targetModule,
                reason: 'ai_created',
                entityId: actionResult.payload.createdEntityId || null,
                timestamp: Date.now(),
                silent: true,
              },
            }
          : null;

      return {
        handled: true,
        actionResult,
        event: {
          type: actionResult.kind,
          data: actionResult.payload || {},
        },
        refreshEvent,
      };
    },
  };
}
