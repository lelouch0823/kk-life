import { z } from 'zod';
import { sha256Hex } from '../api/utils/crypto.js';
import { BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { CommandIdempotencyRepository } from '../repositories/CommandIdempotencyRepository.js';
import { CreateCustomerSchema } from '../lib/hono/schemas/customer.js';
import { CreateAdminOrderSchema } from '../lib/hono/schemas/order.js';
import { CreateProductSchema } from '../lib/hono/schemas/product.js';
import {
  CreatePurchaseOrderSchema,
  CreateFromOrdersSchema,
  PURCHASE_ORDER_TARGET_STATUSES,
} from '../lib/hono/schemas/purchase-order.js';
import { CreateStoreTransferSchema } from '../lib/hono/schemas/store.js';
import { mapStoreTransferActionSlot } from './adapters/store-transfer-transition.js';
import { COMMUNICATION_TYPES } from '../lib/hono/schemas/customer.js';
import { resolveActionScope, resolveDataScope } from '../lib/hono/_shared/data-scope.js';
import {
  validateCustomerCommunicationSlots,
  validateOrderTransitionSlots,
  validatePurchaseOrderTransitionSlots,
  validateStoreTransferSlots,
  validateStoreTransferTransitionSlots,
  preWriteError,
} from './action-domain-guards.js';

const AI_ALLOWED_INITIAL_ORDER_STATUSES = new Set(['pending', 'confirmed']);

const CreateAISalespersonSchema = z
  .object({
    name: z.string().trim().min(1, '销售员姓名必填').max(100),
    store: z.string().trim().max(100).optional(),
    phone: z.string().trim().max(30).optional(),
    password: z.string().min(6, '销售员初始密码至少 6 位').max(128),
  })
  .strict();

function pickDefined(source = {}, keys = []) {
  return keys.reduce((acc, key) => {
    if (source[key] !== undefined) {
      acc[key] = source[key];
    }
    return acc;
  }, {});
}

function assertZodValid(schema, payload, label) {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const firstIssue = parsed.error?.issues?.[0];
    const path = firstIssue?.path?.length ? `${firstIssue.path.join('.')}: ` : '';
    const err = new BadRequestError(
      `Invalid ${label} payload (${path}${firstIssue?.message || 'validation failed'})`
    );
    err.isPreWrite = true;
    throw err;
  }
  return parsed.data;
}

function isPreWriteFailure(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.isPreWrite === true) return true;
  const status = Number(error.statusCode ?? error.status ?? 0);
  return status === 400 || status === 403 || status === 422;
}

async function computeFingerprint(actionType, payload) {
  // 对整个结构（含敏感槽位如 password）做单向摘要，绝不将明文写入 command_idempotency
  return sha256Hex(JSON.stringify({ actionType, payload }));
}

const PENDING_COMMIT_FINALIZE_STATE = 'pending_commit_finalize';
const EXECUTION_FAILED_STATE = 'execution_failed';

function parseStoredCommandResponse(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

function createIdempotentRunner(deps = {}) {
  const resolveRepo = () => {
    if (deps.idempotencyRepo) return deps.idempotencyRepo;
    if (deps.db && typeof deps.db.prepare === 'function') {
      return new CommandIdempotencyRepository(deps.db);
    }
    return null;
  };

  return async function runWithIdempotency(actionType, payload, meta = {}, executor) {
    const repo = resolveRepo();
    const idempotencyKey = String(meta?.idempotencyKey || '').trim();
    if (!repo || !idempotencyKey) {
      return executor();
    }

    const commandType = `ai_action_${actionType}`;
    const scopeKey = String(meta?.userId || meta?.sessionId || 'ai_action').trim();
    const fingerprint = await computeFingerprint(actionType, payload);
    const reservation = await repo.reserveCommand(
      commandType,
      scopeKey,
      idempotencyKey,
      fingerprint
    );

    if (reservation.existing) {
      const existing = reservation.record;
      const stored = parseStoredCommandResponse(existing?.response_json);

      if (existing?.status === 'committed' && stored !== null) {
        return stored;
      }

      if (existing?.status === 'failed') {
        // 若业务 executor 已落库并产出结果，仅终结 committed 失败：只补写终结并返回原结果，严禁二次执行 executor
        if (
          stored?.__aiActionState === PENDING_COMMIT_FINALIZE_STATE &&
          stored.result !== undefined
        ) {
          const claimed = await repo.claimFailedCommandForResume(existing.command_id);
          if (!claimed) {
            throw new ConflictError('该 AI 写操作正在恢复提交中，请稍后查询结果');
          }
          await finalizeCommittedSafely(repo, existing.command_id, stored.result);
          return stored.result;
        }
        // 非 preWrite 未知执行异常：严禁静默重跑 executor 造成双写
        throw new ConflictError(
          '该 AI 写操作上次执行异常，为防止重复创建已阻止自动重试，请核实后重新发起'
        );
      }

      throw new ConflictError('该 AI 写操作正在处理中，请勿重复提交');
    }

    return executeAndFinalize(repo, reservation.record.command_id, executor);
  };
}

async function finalizeCommittedSafely(repo, commandId, result) {
  try {
    await repo.buildFinalizeStatement(commandId, result, 'committed').run();
  } catch (finalizeError) {
    await repo
      .buildFinalizeStatement(
        commandId,
        {
          __aiActionState: PENDING_COMMIT_FINALIZE_STATE,
          result,
        },
        'failed'
      )
      .run()
      .catch(() => {});
    throw finalizeError;
  }
}

async function executeAndFinalize(repo, commandId, executor) {
  let result;
  try {
    result = await executor();
  } catch (execError) {
    if (isPreWriteFailure(execError)) {
      await repo
        .buildAbortInFlightCommandStatement(commandId)
        .run()
        .catch(() => {});
    } else {
      await repo
        .buildFinalizeStatement(
          commandId,
          {
            __aiActionState: EXECUTION_FAILED_STATE,
            code: String(execError?.code || 'INTERNAL_ERROR').slice(0, 64),
          },
          'failed'
        )
        .run()
        .catch(() => {});
    }
    throw execError;
  }

  await finalizeCommittedSafely(repo, commandId, result);
  return result;
}

export function createActionSubmitters(deps = {}) {
  const runIdempotent = createIdempotentRunner(deps);

  return {
    async create_customer(slots = {}, meta = {}) {
      if (!deps.customerRepo?.create) throw new Error('Customer create dependency is unavailable');
      const rawPayload = pickDefined(slots, [
        'name',
        'phone',
        'company',
        'email',
        'address',
        'tags',
        'remark',
      ]);
      assertZodValid(CreateCustomerSchema, rawPayload, 'create_customer');

      return runIdempotent('create_customer', rawPayload, meta, async () => {
        const created = await deps.customerRepo.create(rawPayload);
        return {
          id: created.id,
          label: created.name || rawPayload.name || created.id,
        };
      });
    },

    async create_product(slots = {}, meta = {}) {
      if (!deps.productService?.create) throw new Error('Product create dependency is unavailable');
      if (!Array.isArray(slots.variants) || slots.variants.length === 0) {
        const err = new BadRequestError('At least one variant is required');
        err.isPreWrite = true;
        throw err;
      }
      const rawPayload = pickDefined(slots, [
        'name',
        'currency',
        'spu',
        'brand',
        'category',
        'description',
        'images',
        'dimensions',
      ]);
      rawPayload.variants = slots.variants;
      const validated = assertZodValid(CreateProductSchema, rawPayload, 'create_product');

      return runIdempotent('create_product', validated, meta, async () => {
        const created = await deps.productService.create(validated);
        return {
          id: created.id,
          label: created.name || validated.name || created.id,
          productCreated: {
            created,
          },
        };
      });
    },

    async create_order(slots = {}, meta = {}) {
      if (!deps.orderService?.create) throw new Error('Order create dependency is unavailable');
      const rawPayload = pickDefined(slots, [
        'productName',
        'salespersonId',
        'productId',
        'variantId',
        'quantity',
        'brand',
        'series',
        'sku',
        'size',
        'color',
        'material',
        'remark',
        'deadline',
        'status',
        'fileIds',
      ]);
      const validated = assertZodValid(CreateAdminOrderSchema, rawPayload, 'create_order');
      if (validated.status && !AI_ALLOWED_INITIAL_ORDER_STATUSES.has(validated.status)) {
        const err = new BadRequestError(
          `AI 建单仅允许初始状态为 pending 或 confirmed，拒绝状态: ${validated.status}`
        );
        err.isPreWrite = true;
        throw err;
      }

      return runIdempotent('create_order', validated, meta, async () => {
        const created = await deps.orderService.create(validated, meta);
        return {
          id: created.id,
          label: created.orderNo || created.id,
          orderCreated: {
            created,
            salespersonId: validated.salespersonId || null,
          },
        };
      });
    },

    async create_purchase_order(slots = {}, meta = {}) {
      const mode = String(slots.mode || 'manual').trim();
      if (mode !== 'manual' && mode !== 'from_orders') {
        const err = new BadRequestError(`Invalid purchase-order mode: ${mode}`);
        err.isPreWrite = true;
        throw err;
      }

      if (mode === 'from_orders') {
        if (!deps.purchaseOrderService?.createFromOrders) {
          throw new Error('Purchase order from-orders dependency is unavailable');
        }
        const orderIds = Array.isArray(slots.order_ids)
          ? slots.order_ids.map((id) => String(id || '').trim()).filter(Boolean)
          : [];
        if (orderIds.length === 0) {
          const err = new BadRequestError('At least one order id is required');
          err.isPreWrite = true;
          throw err;
        }
        const payload = pickDefined(slots, [
          'remark',
          'currency',
          'allocation_method',
          'estimated_shipping_cost',
          'estimated_tariff_cost',
        ]);
        const fromOrdersValidationInput = pickDefined({ ...payload, order_ids: orderIds }, [
          'order_ids',
          'remark',
          'allocation_method',
          'estimated_shipping_cost',
          'estimated_tariff_cost',
        ]);
        assertZodValid(
          CreateFromOrdersSchema,
          fromOrdersValidationInput,
          'create_purchase_order_from_orders'
        );

        return runIdempotent(
          'create_purchase_order',
          { mode, orderIds, payload },
          meta,
          async () => {
            const created = await deps.purchaseOrderService.createFromOrders(orderIds, payload);
            return {
              id: created.id,
              label: created.po_no || created.id,
              purchaseOrderCreated: {
                created,
                mode: 'from_orders',
                orderIds,
                items: [],
              },
            };
          }
        );
      }

      const rawItems = Array.isArray(slots.items) ? slots.items : [];
      if (rawItems.length === 0) {
        const err = new BadRequestError('At least one purchase-order item is required');
        err.isPreWrite = true;
        throw err;
      }
      if (rawItems.some((item) => !item?.product_id || !item?.variant_id)) {
        const err = new BadRequestError(
          'Resolved product_id and variant_id are required for every purchase-order item'
        );
        err.isPreWrite = true;
        throw err;
      }

      const normalizedItems = rawItems.map((item) =>
        pickDefined(item, [
          'product_id',
          'variant_id',
          'pre_order_id',
          'order_line_id',
          'quantity',
          'unit_cost',
        ])
      );
      const payload = pickDefined(slots, [
        'remark',
        'currency',
        'allocation_method',
        'estimated_shipping_cost',
        'estimated_tariff_cost',
      ]);
      assertZodValid(
        CreatePurchaseOrderSchema,
        { ...payload, items: normalizedItems },
        'create_purchase_order_manual'
      );

      return runIdempotent(
        'create_purchase_order',
        { mode: 'manual', payload, items: normalizedItems },
        meta,
        async () => {
          if (typeof deps.purchaseOrderService?.createManual === 'function') {
            const created = await deps.purchaseOrderService.createManual(payload, normalizedItems);
            return {
              id: created.id,
              label: created.po_no || created.id,
              purchaseOrderCreated: {
                created,
                mode: 'manual',
                orderIds: [],
                items: normalizedItems,
              },
            };
          }
          if (!deps.purchaseOrderRepo?.create) {
            throw new Error('Purchase order create dependency is unavailable');
          }
          if (typeof deps.purchaseOrderRepo.addItems !== 'function') {
            throw new Error('Purchase order item creation dependency is unavailable');
          }
          const created = await deps.purchaseOrderRepo.create(payload);
          try {
            await deps.purchaseOrderRepo.addItems(created.id, normalizedItems);
          } catch (error) {
            if (typeof deps.purchaseOrderRepo.deleteIfEmptyDraft === 'function') {
              try {
                await deps.purchaseOrderRepo.deleteIfEmptyDraft(created.id);
              } catch {
                // best-effort cleanup; preserve original item insertion error
              }
            }
            throw error;
          }
          return {
            id: created.id,
            label: created.po_no || created.id,
            purchaseOrderCreated: {
              created,
              mode: 'manual',
              orderIds: [],
              items: normalizedItems,
            },
          };
        }
      );
    },

    async create_salesperson(slots = {}, meta = {}) {
      if (!deps.memberSalespersonCreator?.create) {
        throw new Error('Unified member salesperson create dependency is unavailable');
      }
      const rawPayload = pickDefined(slots, ['name', 'store', 'phone', 'password']);
      const validated = assertZodValid(CreateAISalespersonSchema, rawPayload, 'create_salesperson');

      return runIdempotent('create_salesperson', validated, meta, async () => {
        const created = await deps.memberSalespersonCreator.create(validated);
        return {
          id: created.id,
          label: created.name || validated.name || created.id,
        };
      });
    },

    async add_customer_communication(slots = {}, meta = {}) {
      if (!deps.customerRepo?.addCommunication) {
        throw new Error('Customer communication create dependency is unavailable');
      }
      const user = meta.user || null;
      const guard = await validateCustomerCommunicationSlots(slots, {
        customerRepo: deps.customerRepo,
        orderRepo: deps.orderRepo || null,
        user,
      });
      const { payload } = guard;
      assertZodValid(
        z.object({
          customerId: z.string().min(1),
          type: z.enum(COMMUNICATION_TYPES),
          content: z.string().min(1).max(2000),
        }),
        { customerId: payload.customerId, type: payload.type, content: payload.content },
        'add_customer_communication'
      );

      return runIdempotent('add_customer_communication', payload, meta, async () => {
        const comm = await deps.customerRepo.addCommunication(
          payload.customerId,
          payload.type,
          payload.content,
          user?.name || user?.id || meta.userId || 'AI',
          { storeId: payload.storeId }
        );
        return {
          id: comm.id,
          auditTargetId: payload.customerId,
          label: `${guard.summary.customerName || payload.customerId} · ${payload.type}`,
          message: `已为客户「${guard.summary.customerName || payload.customerId}」添加沟通记录`,
          communicationCreated: { communication: comm },
        };
      });
    },

    async transition_order_status(slots = {}, meta = {}) {
      if (!deps.orderStateTransitionService?.transitionOrderStatus || !deps.orderRepo) {
        throw new Error('Order state transition dependency is unavailable');
      }
      const user = meta.user || null;
      const fingerprintPayload = assertZodValid(
        z.object({
          orderId: z.string().trim().min(1),
          targetStatus: z.string().trim().min(1),
          note: z.string().max(500).nullable().optional(),
        }),
        {
          orderId: String(slots.orderId || '').trim(),
          targetStatus: String(slots.targetStatus || '').trim(),
          note: slots.note || undefined,
        },
        'transition_order_status'
      );

      // 领域状态守卫放在 runIdempotent 的 executor 内部：已 committed 的幂等重放直接返回首次结果，
      // 不因业务状态已推进而被前置状态机误拒。
      return runIdempotent('transition_order_status', fingerprintPayload, meta, async () => {
        const guard = await validateOrderTransitionSlots(slots, {
          orderRepo: deps.orderRepo,
          user,
        });
        const { payload } = guard;
        const result = await deps.orderStateTransitionService.transitionOrderStatus({
          order: guard.order,
          targetStatus: guard.targetStatus,
          actor: {
            id: user?.id || meta.userId || 'ai',
            name: user?.name || user?.id || 'AI',
          },
          actorType: 'admin',
          note: guard.note || 'AI 助手受控流转',
          forceStatusTransition: false,
          expectedCurrentStatus: guard.currentStatus,
          commandId: meta?.sessionId || null,
          correlationId: meta?.sessionId || null,
        });
        if (!result || result.transitioned === false) {
          throw preWriteError(new ConflictError('订单状态已变更或本次流转未生效，请刷新后重试'));
        }
        return {
          id: payload.orderId,
          auditTargetId: payload.orderId,
          label: guard.summary.orderNo || payload.orderId,
          message: `订单 ${guard.summary.orderNo} 已从 ${guard.currentStatus} 流转至 ${guard.targetStatus}`,
          statusTransitioned: {
            orderId: payload.orderId,
            fromStatus: result.fromStatus || guard.currentStatus,
            toStatus: result.toStatus || guard.targetStatus,
            affectedVariantIds: result.affectedVariantIds || [],
          },
        };
      });
    },

    async transition_purchase_order_status(slots = {}, meta = {}) {
      if (!deps.purchaseOrderService?.updateStatus || !deps.purchaseOrderRepo) {
        throw new Error('Purchase order status update dependency is unavailable');
      }
      const fingerprintPayload = assertZodValid(
        z.object({
          purchaseOrderId: z.string().trim().min(1),
          targetStatus: z.enum(PURCHASE_ORDER_TARGET_STATUSES),
        }),
        {
          purchaseOrderId: String(slots.purchaseOrderId || '').trim(),
          targetStatus: String(slots.targetStatus || '').trim(),
        },
        'transition_purchase_order_status'
      );

      return runIdempotent(
        'transition_purchase_order_status',
        fingerprintPayload,
        meta,
        async () => {
          const guard = await validatePurchaseOrderTransitionSlots(slots, {
            purchaseOrderRepo: deps.purchaseOrderRepo,
          });
          const { payload } = guard;
          let result;
          try {
            result = await deps.purchaseOrderService.updateStatus(
              payload.purchaseOrderId,
              payload.targetStatus,
              { commandId: meta?.sessionId || undefined }
            );
          } catch (err) {
            const status = Number(err?.statusCode ?? err?.status ?? 0);
            const msg = String(err?.message || '');
            if (status === 409 || /状态已变化|concurrently|modified concurrently/i.test(msg)) {
              throw preWriteError(new ConflictError(msg || '采购单并发冲突，请刷新后重试'));
            }
            if (status === 400) {
              throw preWriteError(err);
            }
            throw err;
          }
          const poLabel = guard.summary.poNo || payload.purchaseOrderId;
          return {
            id: payload.purchaseOrderId,
            auditTargetId: payload.purchaseOrderId,
            label: poLabel,
            message:
              Number(result?.cascadedOrders) > 0
                ? `采购单 ${poLabel} 状态已更新为 ${payload.targetStatus}，并同步更新了 ${result.cascadedOrders} 个预订单采购状态`
                : `采购单 ${poLabel} 状态已更新为 ${payload.targetStatus}`,
            purchaseOrderStatusUpdated: {
              purchaseOrderId: payload.purchaseOrderId,
              targetStatus: payload.targetStatus,
              result,
            },
          };
        }
      );
    },

    async create_store_transfer(slots = {}, meta = {}) {
      if (!deps.storeInventoryService?.createTransfer) {
        throw new Error('Store inventory transfer dependency is unavailable');
      }
      const user = meta.user || null;
      const validated = assertZodValid(
        CreateStoreTransferSchema,
        pickDefined(slots, ['fromStoreId', 'toStoreId', 'variantId', 'quantity', 'note']),
        'create_store_transfer'
      );

      return runIdempotent('create_store_transfer', validated, meta, async () => {
        const orderScope = resolveActionScope(user, 'orders:manage');
        const guard = await validateStoreTransferSlots(validated, {
          storeRepo: deps.storeRepo || null,
          variantRepo: deps.variantRepo || null,
          storeInventoryService: deps.storeInventoryService,
          user,
        });
        let created;
        try {
          created = await deps.storeInventoryService.createTransfer(guard.payload, {
            actor: {
              id: user?.id || meta.userId || null,
              name: user?.name || user?.id || 'AI',
            },
            scope: orderScope,
          });
        } catch (err) {
          const status = Number(err?.statusCode ?? err?.status ?? 0);
          if (status === 409) {
            throw preWriteError(err);
          }
          throw err;
        }
        return {
          id: created.id,
          label: created.transferNo || created.id,
          message: `已发起调拨单 ${created.transferNo || created.id}（${guard.summary.fromStoreName} → ${guard.summary.toStoreName}，数量 ${guard.summary.quantity}）`,
          storeTransferCreated: { transfer: created },
        };
      });
    },

    async transition_store_transfer(slots = {}, meta = {}) {
      if (!deps.storeInventoryService?.transitionTransfer) {
        throw new Error('Store inventory transition dependency is unavailable');
      }
      const user = meta.user || null;
      const mappedAction = mapStoreTransferActionSlot(slots.action);
      const fingerprintPayload = assertZodValid(
        z.object({
          transferId: z.string().trim().min(1).max(120),
          action: z.enum(['approve', 'dispatch', 'receive', 'cancel']),
          cancelReason: z.string().trim().max(300).nullable().optional(),
        }),
        {
          transferId: String(slots.transferId || '').trim(),
          action: mappedAction,
          cancelReason: slots.cancelReason ? String(slots.cancelReason).trim() : null,
        },
        'transition_store_transfer'
      );

      return runIdempotent('transition_store_transfer', fingerprintPayload, meta, async () => {
        const guard = await validateStoreTransferTransitionSlots(slots, {
          storeInventoryService: deps.storeInventoryService,
          storeRepo: deps.storeRepo || null,
          variantRepo: deps.variantRepo || null,
          user,
        });
        const { payload, summary } = guard;
        const orderScope = resolveActionScope(user, 'orders:manage');
        const resolvedScope = resolveDataScope(user);
        const scope = resolvedScope && resolvedScope.mode !== 'none' ? resolvedScope : orderScope;
        let updated;
        try {
          updated = await deps.storeInventoryService.transitionTransfer(
            payload.transferId,
            payload.action,
            {
              actor: {
                id: user?.id || meta.userId || null,
                name: user?.name || user?.id || 'AI',
              },
              scope,
              cancelReason: payload.cancelReason,
            }
          );
        } catch (err) {
          const status = Number(err?.statusCode ?? err?.status ?? 0);
          if (
            status === 400 ||
            status === 403 ||
            status === 404 ||
            status === 409 ||
            status === 422
          ) {
            throw preWriteError(err);
          }
          throw err;
        }
        const transferNo = updated?.transferNo || summary.transferNo || payload.transferId;
        return {
          id: payload.transferId,
          auditTargetId: payload.transferId,
          label: transferNo,
          message: `调拨单 ${transferNo} 已${summary.actionLabel}`,
          storeTransferTransitioned: {
            transferId: payload.transferId,
            transferNo,
            action: payload.action,
            fromStatus: summary.currentStatus,
            toStatus: updated?.status || summary.targetStatus,
          },
        };
      });
    },
  };
}
