/**
 * 4 项高频受控写动作的领域守卫与预览摘要构建（提案阶段与提交阶段共用同一真源）
 * - 所有校验失败抛出带 isPreWrite = true 的 AppError（400/403/409），确保不触碰业务表且会话干净终结
 * - 强制 resolveActionScope(user, requiredPermission) 动作级门店隔离与成本/敏感字段保护
 */
import { BadRequestError, ConflictError, ForbiddenError } from '../lib/hono/errors.js';
import { resolveActionScope } from '../lib/hono/_shared/data-scope.js';
import {
  ORDER_RESERVATION_ACTIVE_STATUSES,
  ORDER_CANONICAL_STATUSES,
  canTransitionOrderStatus,
  normalizeOrderStatus,
} from '../api/utils/order-state-machine.js';
import { COMMUNICATION_TYPES, CreateCommunicationSchema } from '../lib/hono/schemas/customer.js';
import { PURCHASE_ORDER_TARGET_STATUSES } from '../lib/hono/schemas/purchase-order.js';
import { CreateStoreTransferSchema } from '../lib/hono/schemas/store.js';
import { buildVariantDisplayName } from '../lib/utils/variant-meta.js';
import { z } from 'zod';

export const PURCHASE_ORDER_VALID_TRANSITIONS = Object.freeze({
  draft: ['ordered', 'cancelled'],
  ordered: ['shipping', 'cancelled'],
  shipping: ['arrived'],
  arrived: ['completed'],
});

export function preWriteError(err) {
  if (err && typeof err === 'object') {
    err.isPreWrite = true;
  }
  return err;
}

function assertZodPreWrite(schema, payload, label) {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error?.issues?.[0];
    const prefix = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    throw preWriteError(
      new BadRequestError(`${label} 参数无效 (${prefix}${issue?.message || '校验失败'})`)
    );
  }
  return parsed.data;
}

export function buildOrderReservationImpact(fromStatus, targetStatus) {
  const fromActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(fromStatus);
  const toActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(targetStatus);
  if (!fromActive && toActive) {
    return '建立库存预留：流转后将为订单有效明细占用可用库存预留（库存不足将整体回滚）';
  }
  if (fromActive && !toActive) {
    return '释放库存预留：流转后将释放本单未履约部分的库存预留并同步订单行状态';
  }
  if (fromActive && toActive) {
    return '预留继续占用：可用库存预留保持不变，仅推进订单履约状态';
  }
  return '不改变库存预留：前后状态均不占用库存预留';
}

/**
 * 客户归属门店校验（与 getCustomerDetail / customers 路由守卫口径一致）
 */
export async function assertCustomerInOrderActionScope(customerId, { customer, orderRepo, user }) {
  const actionScope = resolveActionScope(user, 'orders:manage');
  if (actionScope.mode === 'none') {
    throw preWriteError(new ForbiddenError('当前账号没有客户操作权限'));
  }
  if (actionScope.mode === 'global') return { actionScope, storeIds: null };

  const scopedStoreIds = actionScope.storeIds || [];
  const actorIdentifiers = [
    ...new Set([user?.id, user?.name].map((v) => String(v || '').trim()).filter(Boolean)),
  ];
  const createdBy = String(customer?.created_by || '').trim();
  const matchedByCreator = Boolean(createdBy && actorIdentifiers.includes(createdBy));
  if (!matchedByCreator) {
    const scopedOrders = orderRepo?.listForAdmin
      ? await orderRepo.listForAdmin({
          customerId,
          storeIds: scopedStoreIds,
          limit: 1,
          page: 1,
        })
      : null;
    if (!Array.isArray(scopedOrders?.items) || scopedOrders.items.length === 0) {
      throw preWriteError(new ForbiddenError('无权操作其他门店的客户数据'));
    }
  }
  return { actionScope, storeIds: scopedStoreIds };
}

export async function validateCustomerCommunicationSlots(slots = {}, deps = {}) {
  const { customerRepo, orderRepo, user } = deps;
  if (!customerRepo) throw preWriteError(new BadRequestError('客户数据服务不可用'));

  const validated = assertZodPreWrite(
    z
      .object({
        customerId: z.string().trim().min(1).max(120),
        type: z.enum(COMMUNICATION_TYPES).default('note'),
        content: z.string().trim().min(1).max(2000),
        storeId: z.string().trim().max(120).optional().nullable(),
      })
      .passthrough(),
    {
      customerId: String(slots.customerId || '').trim(),
      ...(slots.type ? { type: String(slots.type).trim() } : {}),
      content: typeof slots.content === 'string' ? slots.content.trim() : '',
      ...(slots.storeId ? { storeId: String(slots.storeId).trim() } : {}),
    },
    'add_customer_communication'
  );
  assertZodPreWrite(
    CreateCommunicationSchema,
    { type: validated.type, content: validated.content },
    '沟通记录'
  );

  const customer = await customerRepo.findById(validated.customerId);
  if (!customer) throw preWriteError(new BadRequestError('客户不存在，请确认客户ID'));

  const { storeIds } = await assertCustomerInOrderActionScope(validated.customerId, {
    customer,
    orderRepo,
    user,
  });

  let commStoreId = null;
  if (storeIds) {
    const requestedStoreId = validated.storeId ? String(validated.storeId).trim() : '';
    if (requestedStoreId && !storeIds.includes(requestedStoreId)) {
      throw preWriteError(new ForbiddenError('指定的归属门店不在当前账号授权范围内'));
    }
    const primaryStoreId = String(user?.primaryStoreId || user?.primary_store_id || '').trim();
    commStoreId =
      requestedStoreId ||
      (primaryStoreId && storeIds.includes(primaryStoreId) ? primaryStoreId : storeIds[0]) ||
      null;
  }

  return {
    payload: {
      customerId: validated.customerId,
      type: validated.type,
      content: validated.content,
      storeId: commStoreId,
    },
    summary: {
      customerId: validated.customerId,
      customerName: customer.name || '',
      type: validated.type,
      content: validated.content,
      ...(commStoreId ? { storeId: commStoreId } : {}),
    },
  };
}

export async function validateOrderTransitionSlots(slots = {}, deps = {}) {
  const { orderRepo, user } = deps;
  if (!orderRepo) throw preWriteError(new BadRequestError('订单数据服务不可用'));

  const validated = assertZodPreWrite(
    z.object({
      orderId: z.string().trim().min(1).max(120),
      targetStatus: z.string().trim().min(1).max(40),
      note: z.string().trim().max(500).optional(),
    }),
    {
      orderId: String(slots.orderId || slots.orderNo || '').trim(),
      targetStatus: String(slots.targetStatus || slots.status || '').trim(),
      ...(slots.note ? { note: String(slots.note).trim() } : {}),
    },
    'transition_order_status'
  );

  const targetStatus = normalizeOrderStatus(validated.targetStatus);
  if (targetStatus === 'void') {
    throw preWriteError(
      new BadRequestError('AI 不支持将订单流转为作废（void）终态，请前往订单详情页人工处理')
    );
  }
  if (!ORDER_CANONICAL_STATUSES.includes(targetStatus)) {
    throw preWriteError(new BadRequestError(`不支持的订单目标状态: ${validated.targetStatus}`));
  }

  const order =
    typeof orderRepo.findActiveById === 'function'
      ? await orderRepo.findActiveById(validated.orderId)
      : await orderRepo.findById(validated.orderId);
  if (!order || order.archived_at || order.archivedAt) {
    throw preWriteError(new BadRequestError('订单不存在或已归档'));
  }

  const actionScope = resolveActionScope(user, 'orders:manage');
  if (actionScope.mode === 'none') {
    throw preWriteError(new ForbiddenError('当前账号没有订单状态管理权限'));
  }
  if (actionScope.mode === 'stores') {
    const orderStoreId = order.storeId || order.store_id || null;
    if (!orderStoreId || !(actionScope.storeIds || []).includes(orderStoreId)) {
      throw preWriteError(new ForbiddenError('无权变更其他门店的订单状态'));
    }
  }

  const currentStatus = normalizeOrderStatus(order.status) || order.status;
  if (currentStatus === 'void') {
    throw preWriteError(new BadRequestError('已作废订单不支持通过 AI 恢复状态'));
  }
  if (targetStatus === currentStatus) {
    throw preWriteError(new BadRequestError('目标状态与当前状态一致，无需变更'));
  }
  if (!canTransitionOrderStatus(currentStatus, targetStatus)) {
    throw preWriteError(
      new BadRequestError(`非法订单状态流转: ${currentStatus} -> ${targetStatus}`)
    );
  }

  const inventoryImpact = buildOrderReservationImpact(currentStatus, targetStatus);
  return {
    order,
    currentStatus,
    targetStatus,
    note: validated.note || '',
    payload: {
      orderId: order.id,
      targetStatus,
      note: validated.note || '',
    },
    summary: {
      orderId: order.id,
      orderNo: order.orderNo || order.order_no || order.id,
      currentStatus,
      targetStatus,
      statusFlow: `${currentStatus} → ${targetStatus}`,
      inventoryImpact,
      ...(validated.note ? { note: validated.note } : {}),
    },
  };
}

export async function validatePurchaseOrderTransitionSlots(slots = {}, deps = {}) {
  const { purchaseOrderRepo } = deps;
  if (!purchaseOrderRepo) throw preWriteError(new BadRequestError('采购单数据服务不可用'));

  const validated = assertZodPreWrite(
    z.object({
      purchaseOrderId: z.string().trim().min(1).max(120),
      targetStatus: z.enum(PURCHASE_ORDER_TARGET_STATUSES),
    }),
    {
      purchaseOrderId: String(slots.purchaseOrderId || slots.poId || '').trim(),
      targetStatus: String(slots.targetStatus || slots.status || '').trim(),
    },
    'transition_purchase_order_status'
  );

  const po = await purchaseOrderRepo.findById(validated.purchaseOrderId);
  if (!po) throw preWriteError(new BadRequestError('采购单不存在'));

  const allowed = PURCHASE_ORDER_VALID_TRANSITIONS[po.status] || [];
  if (!allowed.includes(validated.targetStatus)) {
    throw preWriteError(
      new BadRequestError(
        `无法从 "${po.status}" 转换到 "${validated.targetStatus}"。允许的目标状态: ${allowed.join(', ') || '无'}`
      )
    );
  }

  return {
    po,
    payload: {
      purchaseOrderId: validated.purchaseOrderId,
      targetStatus: validated.targetStatus,
    },
    summary: {
      purchaseOrderId: validated.purchaseOrderId,
      poNo: po.po_no || po.poNo || po.id,
      currentStatus: po.status,
      targetStatus: validated.targetStatus,
      statusFlow: `${po.status} → ${validated.targetStatus}`,
    },
  };
}

export async function validateStoreTransferSlots(slots = {}, deps = {}) {
  const { storeRepo, variantRepo, storeInventoryService, user } = deps;
  if (!storeRepo || !storeInventoryService) {
    throw preWriteError(new BadRequestError('门店调拨数据服务不可用'));
  }

  const parsedQty = Number(slots.quantity);
  const validated = assertZodPreWrite(
    CreateStoreTransferSchema,
    {
      fromStoreId: String(slots.fromStoreId || '').trim(),
      toStoreId: String(slots.toStoreId || '').trim(),
      variantId: String(slots.variantId || '').trim(),
      quantity: parsedQty,
      ...(slots.note !== undefined && slots.note !== null
        ? { note: String(slots.note).trim() || null }
        : {}),
    },
    'create_store_transfer'
  );

  const actionScope = resolveActionScope(user, 'orders:manage');
  if (actionScope.mode === 'none') {
    throw preWriteError(new ForbiddenError('当前账号没有发起门店调拨的权限'));
  }
  const scopedStoreIds = actionScope.mode === 'stores' ? actionScope.storeIds || [] : null;
  if (scopedStoreIds && scopedStoreIds.length === 0) {
    throw preWriteError(new ForbiddenError('当前账号未绑定可操作门店'));
  }
  // 与 StoreInventoryService.prepareCreateTransferBatch 门店守卫保持一致：
  // 门店作用域下调入或调出至少一方必须在管辖门店内，绝不许纯跨他店对敲
  if (
    scopedStoreIds &&
    !scopedStoreIds.includes(validated.fromStoreId) &&
    !scopedStoreIds.includes(validated.toStoreId)
  ) {
    throw preWriteError(new ForbiddenError('无权发起与所辖门店无关的调拨单'));
  }

  const [fromStore, toStore, variant] = await Promise.all([
    storeRepo.findById(validated.fromStoreId),
    storeRepo.findById(validated.toStoreId),
    variantRepo?.findById ? variantRepo.findById(validated.variantId) : Promise.resolve(null),
  ]);
  if (!fromStore || !fromStore.isActive)
    throw preWriteError(new BadRequestError('调出门店不存在或已停用'));
  if (!toStore || !toStore.isActive)
    throw preWriteError(new BadRequestError('调入门店不存在或已停用'));
  if (!fromStore.hasLocalInventory)
    throw preWriteError(new BadRequestError('调出门店未启用独立现货库存'));
  if (!toStore.hasLocalInventory)
    throw preWriteError(new BadRequestError('调入门店未启用独立现货库存'));
  if (!variant) throw preWriteError(new BadRequestError('商品变体不存在'));

  // 校验库存充足（绝不泄露非管辖他店的精确库存数字，亦不提供二分探测侧信道）
  const fromInOwnScope = !scopedStoreIds || scopedStoreIds.includes(validated.fromStoreId);
  if (fromInOwnScope) {
    if (typeof storeInventoryService.getLocalStockBalance === 'function') {
      const available = await storeInventoryService.getLocalStockBalance(
        validated.fromStoreId,
        validated.variantId
      );
      if (available < validated.quantity) {
        throw preWriteError(
          new BadRequestError(
            `调出门店现货库存不足（当前现货 ${available}，需调出 ${validated.quantity}）`
          )
        );
      }
    }
  } else {
    // 非管辖调出仓：仅当跨店可见性策略明确授予「精确库存可见」时才允许按可见 onHand 预检；
    // off / availability_only 下完全不读取、不判定对方余额（与 HTTP prepareCreateTransferBatch 一致，
    // 由调出方在审批/发货环节核验真实库存），彻底消除按提案成败二分探测他店库存的侧信道。
    let visibleExactOnHand = null;
    if (typeof storeInventoryService.resolveVisibleStoreInventory === 'function') {
      try {
        const visibilityMap = await storeInventoryService.resolveVisibleStoreInventory(
          [validated.variantId],
          {
            scope: actionScope,
            viewerStoreIds: scopedStoreIds || [],
            activeStoreId:
              scopedStoreIds?.find(Boolean) ||
              user?.primaryStoreId ||
              user?.primary_store_id ||
              null,
            strictActiveStore: false,
          }
        );
        const variantVisibility = visibilityMap?.[validated.variantId];
        if (variantVisibility?.visibilityMode === 'exact_quantity') {
          const peerEntry = Array.isArray(variantVisibility.peerStores)
            ? variantVisibility.peerStores.find((item) => item?.storeId === validated.fromStoreId)
            : null;
          if (peerEntry && typeof peerEntry.onHand === 'number') {
            visibleExactOnHand = peerEntry.onHand;
          }
        }
      } catch {
        visibleExactOnHand = null;
      }
    }
    if (visibleExactOnHand !== null && visibleExactOnHand < validated.quantity) {
      throw preWriteError(
        new BadRequestError('调出仓当前可见现货库存不足，请联系调出方确认库存后再发起调拨')
      );
    }
  }

  const variantLabel = buildVariantDisplayName(variant.options_values || {});
  return {
    payload: {
      fromStoreId: validated.fromStoreId,
      toStoreId: validated.toStoreId,
      variantId: validated.variantId,
      quantity: validated.quantity,
      note: validated.note ?? null,
    },
    summary: {
      fromStoreId: validated.fromStoreId,
      fromStoreName: fromStore.name || fromStore.code || validated.fromStoreId,
      toStoreId: validated.toStoreId,
      toStoreName: toStore.name || toStore.code || validated.toStoreId,
      variantId: validated.variantId,
      variantSku: variant.sku || '',
      variantLabel,
      quantity: validated.quantity,
      ...(validated.note ? { note: validated.note } : {}),
    },
  };
}

export function mapConflictPreWrite(message) {
  return preWriteError(new ConflictError(message));
}
