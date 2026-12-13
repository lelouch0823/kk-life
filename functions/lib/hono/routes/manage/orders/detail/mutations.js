import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { UpdateAdminOrderSchema, UpdateOrderStatusSchema } from '../../../../schemas/order.js';
import { OrderRepository } from '../../../../../../repositories/OrderRepository.js';
import { OrderCreationService } from '../../../../../../services/OrderCreationService.js';
import { OrderCommandService, validateAdminSingleBinding } from '../../../../../../services/OrderCommandService.js';
import { OrderStateTransitionService } from '../../../../../../services/OrderStateTransitionService.js';
import { MSG, ORDER_STATUSES } from '../../../../../../_shared/utils.js';
import { normalizeOrderStatus } from '../../../../../../../shared/utils/order-state-machine.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../../../errors.js';
import { requireEntity } from '../../../../_shared/route-helpers.js';
import { isInsufficientStockError, isInvalidStatusTransitionError } from '../error-helpers.js';
import { buildOrderBindingSnapshot } from '../../../../../../api/utils/order-binding-snapshot.js';
import { scheduleAuditEvent } from '../../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../../_shared/audit-route-contract.js';
import {
  buildRequestFingerprint,
  runIdempotentCommand,
} from '../../../_shared/command-idempotency.js';
import {
  assertOrderInRequestScope,
  assertSalespersonInRequestScope,
} from '../authz-helpers.js';
import {
  ADMIN_EDITABLE_FIELDS,
  STRUCTURAL_EDITABLE_STATUSES,
  QUANTITY_EDITABLE_STATUSES,
  ORDER_BOUND_SNAPSHOT_FIELDS,
  getAdminActor,
  assertOrderIsActiveForMutation,
  assertStatusTransitionAllowed,
  scheduleOutboxProcessing,
  hydrateEditableLines,
} from './helpers.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'orders',
    action: 'order.update',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'PATCH',
    path: '/:id/status',
    domain: 'orders',
    action: 'order.status.change',
    severity: 'high',
    targetType: 'order',
  },
]);

/**
 * PATCH /:id - 修改订单（ORD-02 / ORD-03 / ORD-04 / ORD-07 / ORD-09）
 * 兼容前端 `{ updates: {...}, reason, fileIds, productId, variantId, expectedUpdatedAt }` 与顶层直传两种外壳。
 */
app.patch('/:id', zValidator('json', UpdateAdminOrderSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const actor = getAdminActor(user);
  const id = c.req.param('id');
  const body = c.req.valid('json');

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findById(id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);

  const nextSalespersonId = body?.updates?.salespersonId ?? body?.salespersonId;
  if (nextSalespersonId && nextSalespersonId !== order.salespersonId) {
    await assertSalespersonInRequestScope(c, nextSalespersonId);
  }

  const expectedUpdatedAt = body?.expectedUpdatedAt;
  if (expectedUpdatedAt != null && Number(order.updatedAt || 0) !== Number(expectedUpdatedAt)) {
    throw new ConflictError('订单已被其他用户修改，请刷新后重试（乐观并发冲突）');
  }

  const {
    updates: updatesFromBody,
    reason,
    fileIds,
    productId,
    variantId,
    unitPrice: topLevelUnitPrice,
  } = body;
  const forceStatusTransition = Boolean(body?.force);
  const updatesObj = updatesFromBody || body;
  const {
    reason: _unusedReason,
    fileIds: _unusedFileIds,
    updates: _unusedUpdates,
    productId: _unusedProductId,
    variantId: _unusedVariantId,
    unitPrice: nestedUnitPrice,
    expectedUpdatedAt: _unusedExpectedUpdatedAt,
    force: _unusedForce,
    ...updates
  } = updatesObj;

  // ORD-04：统一归一顶层 body.unitPrice 与嵌套 body.updates.unitPrice，彻底封堵嵌套绕过！
  const effectiveUnitPrice =
    topLevelUnitPrice !== undefined
      ? topLevelUnitPrice
      : nestedUnitPrice !== undefined
        ? nestedUnitPrice
        : undefined;

  let finalUpdates = { ...updates };
  const rawLines = Array.isArray(updates.lines) ? updates.lines.filter(Boolean) : null;
  let normalizedLines = null;
  let payloadProductId = productId;
  let payloadVariantId = variantId;

  if (rawLines) {
    if (rawLines.length === 0) {
      throw new BadRequestError('lines must include at least one item');
    }
    normalizedLines = await hydrateEditableLines(env.DB, rawLines);
    const primaryLine = normalizedLines[0];
    const totalQuantity = normalizedLines.reduce((sum, line) => sum + line.quantity, 0);
    finalUpdates = {
      ...finalUpdates,
      name: primaryLine.name,
      brand: primaryLine.brand,
      category: primaryLine.category,
      series: primaryLine.series,
      sku: primaryLine.sku,
      size: primaryLine.size,
      color: primaryLine.color,
      material: primaryLine.material,
      remark: primaryLine.remark || finalUpdates.remark || '',
      deadline: primaryLine.deadline || finalUpdates.deadline || '',
      quantity: totalQuantity,
      lines: normalizedLines,
    };

    if (normalizedLines.length === 1) {
      if (payloadProductId === undefined) payloadProductId = primaryLine.productId ?? null;
      if (payloadVariantId === undefined) payloadVariantId = primaryLine.variantId ?? null;
    } else if (normalizedLines.length > 1) {
      if (payloadProductId === undefined) payloadProductId = null;
      if (payloadVariantId === undefined) payloadVariantId = null;
    }
  }

  const normalizedCurrentStatus = normalizeOrderStatus(order.status) || '';
  const hasProductIdPayload = payloadProductId !== undefined;
  const hasVariantIdPayload = payloadVariantId !== undefined;
  const hasBindingMutation = hasProductIdPayload || hasVariantIdPayload;
  const hasQuantityMutation = updates.quantity !== undefined;
  const hasUnitPricePayload = effectiveUnitPrice !== undefined;
  const hasLineMutation = Boolean(normalizedLines);
  const isMultiLineOrder = Array.isArray(order.lines) && order.lines.length > 1;
  if (
    isMultiLineOrder &&
    !hasLineMutation &&
    (hasQuantityMutation || body?.quantity !== undefined || hasUnitPricePayload || hasBindingMutation)
  ) {
    throw new BadRequestError(
      '多商品订单请通过 lines 明细修改商品、数量或单价，禁止直接修改单行兼容字段'
    );
  }
  const effectiveProductId = hasProductIdPayload ? payloadProductId : order.productId;
  const hasExistingBinding = Boolean(order.productId && order.variantId);
  let normalizedVariantId = hasVariantIdPayload ? payloadVariantId || null : undefined;

  if (hasBindingMutation && !STRUCTURAL_EDITABLE_STATUSES.has(normalizedCurrentStatus)) {
    throw new BadRequestError(
      'product binding can only be changed while order is pending, rejected, or void'
    );
  }
  if (hasLineMutation && !STRUCTURAL_EDITABLE_STATUSES.has(normalizedCurrentStatus)) {
    throw new BadRequestError(
      'order lines can only be changed while order is pending, rejected, or void'
    );
  }
  if (hasUnitPricePayload && !STRUCTURAL_EDITABLE_STATUSES.has(normalizedCurrentStatus)) {
    throw new BadRequestError(
      'unit price can only be changed while order is pending, rejected, or void'
    );
  }
  const targetHasVariant = hasVariantIdPayload ? Boolean(normalizedVariantId) : hasExistingBinding;
  if (hasUnitPricePayload && effectiveUnitPrice !== null && targetHasVariant) {
    throw new BadRequestError('绑定变体的行价格以变体售价为准，请勿提交 unitPrice');
  }
  if (hasQuantityMutation && !QUANTITY_EDITABLE_STATUSES.has(normalizedCurrentStatus)) {
    throw new BadRequestError(
      'quantity can only be changed while order is pending, confirmed, rejected, or void'
    );
  }

  if (hasExistingBinding && !hasBindingMutation) {
    for (const field of ORDER_BOUND_SNAPSHOT_FIELDS) {
      delete finalUpdates[field];
    }
  }

  if (hasBindingMutation) {
    const validatedBinding = await validateAdminSingleBinding(
      env.DB,
      effectiveProductId,
      normalizedVariantId
    );
    normalizedVariantId = validatedBinding.normalizedVariantId;
    const boundSnapshot = buildOrderBindingSnapshot({
      product: validatedBinding.product,
      variant: validatedBinding.variant,
      fallback: finalUpdates,
    });
    finalUpdates.name = boundSnapshot.name;
    finalUpdates.brand = boundSnapshot.brand;
    finalUpdates.category = boundSnapshot.category;
    finalUpdates.series = boundSnapshot.series;
    finalUpdates.sku = boundSnapshot.sku;
    finalUpdates.size = boundSnapshot.size;
    finalUpdates.color = boundSnapshot.color;
    finalUpdates.material = boundSnapshot.material;
  }

  const requestedStatus = finalUpdates?.status;
  await assertStatusTransitionAllowed({
    c,
    user,
    fromStatus: order.status,
    toStatus: requestedStatus,
    forceStatusTransition,
    reason,
  });

  if (hasUnitPricePayload) {
    finalUpdates.unitPrice = effectiveUnitPrice;
  }

  const commandService = new OrderCommandService(env.DB);
  let preparedBatch = null;

  return runIdempotentCommand(c, {
    commandType: 'order_update',
    requestFingerprint: buildRequestFingerprint({
      orderId: id,
      updates: finalUpdates,
      salespersonId: nextSalespersonId,
      fileIds,
      productId: payloadProductId,
      variantId: normalizedVariantId,
      unitPrice: hasUnitPricePayload ? effectiveUnitPrice : undefined,
      reason: reason || 'Admin Update',
      force: forceStatusTransition,
      expectedUpdatedAt,
    }),
    mismatchMessage: '同一个幂等键不能提交不同的订单编辑请求',
    inFlightMessage: '当前幂等键对应的订单编辑仍在处理中',
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async ({ reservation }) => {
      const commandId = reservation.record?.command_id || null;
      preparedBatch = await commandService.prepareManagedOrderUpdateBatch({
        order,
        finalUpdates,
        normalizedLines,
        fileIds,
        payloadProductId,
        normalizedVariantId,
        hasUnitPricePayload,
        unitPrice: hasUnitPricePayload ? effectiveUnitPrice : undefined,
        allowedFields: ADMIN_EDITABLE_FIELDS,
        actor: { type: 'admin', id: actor.id, name: actor.name },
        reason: reason || 'Admin Update',
        salespersonId: nextSalespersonId ?? order.salespersonId,
        salespersonIdUpdate: nextSalespersonId,
        forceStatusTransition,
        expectedUpdatedAt,
        commandId,
        correlationId: commandId,
        extraStatementSlots: 2,
      });

      const projectedData = {
        ...order,
        status: preparedBatch.nextStatus,
        currentData: preparedBatch.newData ?? order.currentData,
        ...(payloadProductId !== undefined ? { productId: payloadProductId } : {}),
        ...(normalizedVariantId !== undefined ? { variantId: normalizedVariantId } : {}),
        ...(preparedBatch.compositeMeta?.effectiveQuantity !== undefined
          ? { quantity: preparedBatch.compositeMeta.effectiveQuantity }
          : {}),
        ...(nextSalespersonId !== undefined ? { salespersonId: nextSalespersonId } : {}),
      };

      return {
        statements: preparedBatch.statements,
        responseBody: {
          success: true,
          message: MSG.ORDER.UPDATE_SUCCESS,
          data: projectedData,
        },
      };
    },
    mapDomainError: async (error) => {
      await commandService.mapUpdateBatchError(error, preparedBatch?.compositeMeta || {
        id,
        hasExplicitLines: Boolean(normalizedLines),
        effectiveVariantId: normalizedVariantId,
        effectiveQuantity: finalUpdates?.quantity,
        expectedUpdatedAt,
      });
    },
    onSuccess: async () => {
      if (preparedBatch?.affectedVariantIds?.length) {
        await commandService.demandService.refreshProjectionsByVariantIds(
          preparedBatch.affectedVariantIds
        );
      }
      if (preparedBatch?.filesChanged && preparedBatch.newFileIds?.length) {
        try {
          const creationService = new OrderCreationService(env.DB);
          await creationService.archiveFiles(env, preparedBatch.newFileIds, order.orderNo || id);
        } catch (archiveError) {
          console.error('Order file archiving error (admin update):', archiveError);
        }
      }
      if (preparedBatch?.hasMutations) {
        scheduleOutboxProcessing(c, `order-update:${id}`);
      }
      scheduleAuditEvent(c, {
        domain: 'orders',
        action: 'order.update',
        result: 'success',
        severity: forceStatusTransition ? 'high' : 'normal',
        targetType: 'order',
        targetId: id,
        target_label: order.orderNo,
        summary: `${actor.name} updated order ${order.orderNo}`,
        changes_json: {
          before: { status: order.status },
          after: { status: preparedBatch?.nextStatus ?? order.status },
        },
        metadata: { reason: reason || 'Admin Update', force: forceStatusTransition },
      });
    },
  });
});

/**
 * PATCH /:id/status - 更新订单状态（ORD-02 / ORD-07：单 batch 原子状态机 + 幂等）
 */
app.patch('/:id/status', zValidator('json', UpdateOrderStatusSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const actor = getAdminActor(user);
  const id = c.req.param('id');
  const { status, note, force } = c.req.valid('json');
  const normalizedTargetStatus = normalizeOrderStatus(status) || status;

  if (!ORDER_STATUSES.includes(status) && !ORDER_STATUSES.includes(normalizedTargetStatus)) {
    throw new BadRequestError(MSG.ORDER.INVALID_STATUS);
  }

  const repo = new OrderRepository(env.DB);
  const order = await requireEntity(
    repo.findById(id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);

  const oldStatus = normalizeOrderStatus(order.status) || order.status;
  const forceStatusTransition = Boolean(force);
  await assertStatusTransitionAllowed({
    c,
    user,
    fromStatus: oldStatus,
    toStatus: normalizedTargetStatus,
    forceStatusTransition,
    reason: note,
  });

  const transitionService = new OrderStateTransitionService(env.DB);
  let preparedBatch = null;

  return runIdempotentCommand(c, {
    commandType: 'order_status_change',
    requestFingerprint: buildRequestFingerprint({
      orderId: id,
      status: normalizedTargetStatus,
      note: note || '',
      force: forceStatusTransition,
    }),
    mismatchMessage: '同一个幂等键不能提交不同的订单状态变更请求',
    inFlightMessage: '当前幂等键对应的状态变更仍在处理中',
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async ({ reservation }) => {
      const commandId = reservation.record?.command_id || null;
      try {
        preparedBatch = await transitionService.prepareSingleTransition({
          order,
          targetStatus: normalizedTargetStatus,
          actor,
          actorType: 'admin',
          note: note || '',
          forceStatusTransition,
          expectedCurrentStatus: oldStatus,
          commandId,
          correlationId: commandId,
          extraStatementSlots: 2,
        });
      } catch (error) {
        if (isInsufficientStockError(error)) {
          throw new BadRequestError('Insufficient stock: cannot mark order as delivered');
        }
        if (isInvalidStatusTransitionError(error)) {
          throw new BadRequestError(`Invalid status transition: ${oldStatus} -> ${status}`);
        }
        throw error;
      }

      return {
        statements: preparedBatch.statements,
        responseBody: {
          success: true,
          message: MSG.ORDER.UPDATE_SUCCESS,
        },
      };
    },
    mapDomainError: (error) => {
      if (isInsufficientStockError(error)) {
        throw new BadRequestError('Insufficient stock: cannot mark order as delivered');
      }
      if (isInvalidStatusTransitionError(error)) {
        throw new BadRequestError(`Invalid status transition: ${oldStatus} -> ${status}`);
      }
      throw transitionService.mapTransitionBatchError(error, 'order status was modified concurrently');
    },
    onSuccess: async () => {
      if (preparedBatch?.transitioned) {
        if (preparedBatch.affectedVariantIds?.length) {
          await transitionService.demandService.refreshProjectionsByVariantIds(
            preparedBatch.affectedVariantIds
          );
        }
        scheduleOutboxProcessing(c, `order-status:${id}:${normalizedTargetStatus}`);
      }

      scheduleAuditEvent(c, {
        domain: 'orders',
        action: forceStatusTransition ? 'order.status.force_change' : 'order.status.change',
        result: 'success',
        severity: forceStatusTransition ? 'high' : 'normal',
        targetType: 'order',
        targetId: id,
        target_label: order.orderNo,
        summary: `${actor.name} changed order ${order.orderNo} status to ${normalizedTargetStatus}`,
        changes_json: { before: { status: oldStatus }, after: { status: normalizedTargetStatus } },
        metadata: {
          force: forceStatusTransition,
          note: note || '',
          transitioned: Boolean(preparedBatch?.transitioned),
        },
      });
    },
  });
});

export default app;
