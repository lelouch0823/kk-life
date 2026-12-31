import { PurchaseOrderRepository } from '../repositories/PurchaseOrderRepository.js';
import { BadRequestError } from '../lib/hono/errors.js';
import { chunkArray } from '../lib/db/batch.js';
import { validateOrderQuantity } from './purchase-order-constraints.js';
import { D1_MAX_IN_CLAUSE_SIZE } from '../api/utils/constants.js';

function parseStrictPositiveInt(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function computeOrderLineRemainingQty(orderLine) {
  return (
    Number(orderLine.ordered_qty || 0) -
    Number(orderLine.cancelled_qty || 0) -
    Number(orderLine.shipped_qty || 0)
  );
}

function isBindingConflict(binding, item, resolvedOrderLineId) {
  const bindingLineId = String(binding?.order_line_id || '').trim();
  const targetLineId = String(resolvedOrderLineId || '').trim();

  if (bindingLineId && targetLineId) {
    return bindingLineId === targetLineId;
  }

  // 任一方无 order_line_id（历史整单绑定或未带 lineId）：若未返回变体维信息或同变体均视为冲突
  if (!binding?.variant_id || !item?.variant_id) {
    return true;
  }
  return binding.product_id === item.product_id && binding.variant_id === item.variant_id;
}

export function validatePurchaseOrderUnitCost(unitCost, { label = 'unit_cost' } = {}) {
  if (unitCost === undefined || unitCost === null || unitCost === '') return;

  const normalized = Number(unitCost);
  if (!Number.isFinite(normalized) || normalized < 0) {
    throw new BadRequestError(`${label} must be a non-negative number`);
  }
}

export async function validatePurchaseOrderVariantItems(db, items = []) {
  if (!items || items.length === 0) return;
  const variantIds = [...new Set(items.map((item) => item.variant_id).filter(Boolean))];
  if (variantIds.length !== items.length) {
    const hasMissing = items.some((item) => !item.variant_id);
    if (hasMissing) throw new BadRequestError('采购单明细必须包含 variant_id');
  }

  if (items.some((item) => !item.product_id || !item.variant_id)) {
    throw new BadRequestError('采购单明细必须包含 product_id 与 variant_id');
  }

  const variantMap = new Map();
  for (const variantIdChunk of chunkArray(variantIds, D1_MAX_IN_CLAUSE_SIZE)) {
    const placeholders = variantIdChunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `
      SELECT id, product_id, status,
             COALESCE(moq, 1) AS moq,
             COALESCE(pack_size, 1) AS pack_size,
             COALESCE(order_step, 1) AS order_step
      FROM product_variants
      WHERE id IN (${placeholders})
    `
      )
      .bind(...variantIdChunk)
      .all();
    for (const row of results || []) {
      variantMap.set(row.id, row);
    }
  }

  for (const item of items) {
    validatePurchaseOrderUnitCost(item.unit_cost);

    const variant = variantMap.get(item.variant_id);
    if (!variant) {
      throw new BadRequestError(`变体不存在: ${item.variant_id}`);
    }
    if (variant.product_id !== item.product_id) {
      throw new BadRequestError('variant_id 与 product_id 不匹配');
    }
    const variantIsActive = String(variant.status || '').toLowerCase() === 'active';
    const allowArchivedLinkedDemand = Boolean(item.pre_order_id);
    if (!variantIsActive && !allowArchivedLinkedDemand) {
      throw new BadRequestError('仅可采购 active 变体');
    }
    const result = validateOrderQuantity(item.quantity || 1, {
      moq: variant.moq,
      orderStep: variant.order_step,
      packSize: variant.pack_size,
    });
    if (!result.valid) {
      throw new BadRequestError(formatQuantityConstraintMessage(result));
    }
  }
}

export async function validatePurchaseOrderPreOrderBinding(
  db,
  items = [],
  { repo, currentPoId = null, allowSamePoExisting = false } = {}
) {
  if (!items || items.length === 0) return;
  const linkedItems = items.filter((item) => item.pre_order_id);
  if (linkedItems.length === 0) return;

  const seenExplicitOrderLineKeys = new Set();
  for (const item of linkedItems) {
    const orderId = String(item.pre_order_id || '').trim();
    const orderLineId = String(item.order_line_id || '').trim();
    if (!orderId || !orderLineId) continue;
    const dedupeKey = `${orderId}::${orderLineId}`;
    if (seenExplicitOrderLineKeys.has(dedupeKey)) {
      throw new BadRequestError('同一个 order_line_id 不能重复绑定到多条采购明细');
    }
    seenExplicitOrderLineKeys.add(dedupeKey);
  }

  const poRepo = repo || new PurchaseOrderRepository(db);
  const orderIds = [...new Set(linkedItems.map((item) => item.pre_order_id))];
  const orderMap = new Map();
  for (const orderIdChunk of chunkArray(orderIds, D1_MAX_IN_CLAUSE_SIZE)) {
    const placeholders = orderIdChunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `
      SELECT id, order_no, status, product_id, variant_id, quantity
      FROM orders
      WHERE id IN (${placeholders})
        AND archived_at IS NULL
    `
      )
      .bind(...orderIdChunk)
      .all();
    for (const row of results || []) {
      orderMap.set(row.id, row);
    }
  }

  const orderLineMap = new Map();
  const orderLineCandidatesByOrderAndVariant = new Map();
  for (const orderIdChunk of chunkArray(orderIds, D1_MAX_IN_CLAUSE_SIZE)) {
    const placeholders = orderIdChunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `
      SELECT
        ol.id,
        ol.order_id,
        o.order_no,
        o.status,
        ol.product_id,
        ol.variant_id,
        ol.ordered_qty,
        ol.cancelled_qty,
        ol.shipped_qty
      FROM order_lines ol
      JOIN orders o ON o.id = ol.order_id
      WHERE ol.order_id IN (${placeholders})
        AND o.archived_at IS NULL
    `
      )
      .bind(...orderIdChunk)
      .all();

    for (const row of results || []) {
      orderLineMap.set(`${row.order_id}::${row.id}`, row);
      const candidateKey = `${row.order_id}::${row.product_id || ''}::${row.variant_id || ''}`;
      const existing = orderLineCandidatesByOrderAndVariant.get(candidateKey) || [];
      existing.push(row);
      orderLineCandidatesByOrderAndVariant.set(candidateKey, existing);
    }
  }

  // 按 pre_order_id 聚合为数组而非单值 Map，避免多行订单下多条绑定互相覆盖
  const activeBindings = await poRepo.findActiveBindingsByPreOrderIds(orderIds);
  const bindingsByOrderId = new Map();
  for (const binding of activeBindings || []) {
    if (!binding?.pre_order_id) continue;
    const list = bindingsByOrderId.get(binding.pre_order_id) || [];
    list.push(binding);
    bindingsByOrderId.set(binding.pre_order_id, list);
  }

  // 同请求内按解析后的最终 (pre_order_id, order_line_id / variant) 去重，堵住省略 order_line_id 重复提交
  const seenResolvedTargetKeys = new Set();

  for (const item of linkedItems) {
    const order = orderMap.get(item.pre_order_id);
    if (!order) {
      throw new BadRequestError(`预订单不存在: ${item.pre_order_id}`);
    }
    if (order.status !== 'confirmed') {
      throw new BadRequestError('仅可关联 confirmed 状态的预订单');
    }
    const explicitOrderLineId = String(item.order_line_id || '').trim();
    const explicitLine = explicitOrderLineId
      ? orderLineMap.get(`${item.pre_order_id}::${explicitOrderLineId}`) || null
      : null;
    const matchedCandidates =
      orderLineCandidatesByOrderAndVariant.get(
        `${item.pre_order_id}::${item.product_id || ''}::${item.variant_id || ''}`
      ) || [];
    const matchedOrderLine =
      explicitLine || (matchedCandidates.length === 1 ? matchedCandidates[0] : null);

    if (explicitOrderLineId && !matchedOrderLine) {
      throw new BadRequestError('pre_order_id 与 order_line_id 不匹配');
    }
    if (!explicitOrderLineId && matchedCandidates.length > 1) {
      throw new BadRequestError('同一订单内存在多条相同商品/变体的订单行，请提供 order_line_id');
    }

    if (matchedOrderLine) {
      if (
        matchedOrderLine.product_id !== item.product_id ||
        matchedOrderLine.variant_id !== item.variant_id
      ) {
        throw new BadRequestError('pre_order_id 与商品/变体不匹配');
      }
    } else if (order.product_id !== item.product_id || order.variant_id !== item.variant_id) {
      throw new BadRequestError('pre_order_id 与商品/变体不匹配');
    }

    const resolvedOrderLineId = matchedOrderLine?.id || explicitOrderLineId || '';
    const resolvedDedupeKey = resolvedOrderLineId
      ? `${item.pre_order_id}::line::${resolvedOrderLineId}`
      : `${item.pre_order_id}::legacy::${item.product_id || ''}::${item.variant_id || ''}`;
    if (seenResolvedTargetKeys.has(resolvedDedupeKey)) {
      throw new BadRequestError('同一个 order_line_id 不能重复绑定到多条采购明细');
    }
    seenResolvedTargetKeys.add(resolvedDedupeKey);

    const rawRemaining = matchedOrderLine
      ? computeOrderLineRemainingQty(matchedOrderLine)
      : order.quantity == null
        ? 1
        : Number(order.quantity);
    if (!Number.isFinite(rawRemaining) || rawRemaining <= 0) {
      throw new BadRequestError('关联订单行已无可采购剩余数量');
    }

    const requestedQuantity = parseStrictPositiveInt(item.quantity);
    if (requestedQuantity === null || requestedQuantity !== rawRemaining) {
      throw new BadRequestError('pre_order_id 与订单数量不匹配');
    }

    const orderBindings = bindingsByOrderId.get(item.pre_order_id) || [];
    for (const binding of orderBindings) {
      if (!isBindingConflict(binding, item, resolvedOrderLineId)) continue;
      if (currentPoId && binding.po_id === currentPoId) {
        if (!allowSamePoExisting) {
          throw new BadRequestError('该预订单行已在当前采购单中，请勿重复添加');
        }
        continue;
      }
      throw new BadRequestError(
        `${order.order_no || item.pre_order_id} 已在采购单 ${binding.po_no || binding.po_id} 中`
      );
    }
  }
}

/**
 * 校验已有采购单明细的数量更新（单源收口路由 helpers 中的重复校验逻辑）。
 */
export async function validatePurchaseOrderItemQuantityUpdate(db, item, nextQuantity) {
  if (!item?.variant_id || nextQuantity === undefined || nextQuantity === null) return;

  const requestedQuantity = parseStrictPositiveInt(nextQuantity);
  if (requestedQuantity === null) {
    throw new BadRequestError('采购数量必须为正整数');
  }

  if (item?.pre_order_id) {
    const { results } = await db
      .prepare(
        `
        SELECT id, status, product_id, variant_id, quantity
        FROM orders
        WHERE id = ?
          AND archived_at IS NULL
      `
      )
      .bind(item.pre_order_id)
      .all();
    const linkedOrder = (results || [])[0] || null;

    if (linkedOrder?.status === 'confirmed') {
      let matchedOrderLine = null;
      if (item?.order_line_id) {
        const { results: lineResults } = await db
          .prepare(
            `
            SELECT id, order_id, product_id, variant_id, ordered_qty, cancelled_qty, shipped_qty
            FROM order_lines
            WHERE order_id = ? AND id = ?
          `
          )
          .bind(item.pre_order_id, item.order_line_id)
          .all();
        matchedOrderLine = (lineResults || [])[0] || null;
        if (!matchedOrderLine) {
          throw new BadRequestError('pre_order_id 与 order_line_id 不匹配');
        }
        if (
          matchedOrderLine.product_id !== item.product_id ||
          matchedOrderLine.variant_id !== item.variant_id
        ) {
          throw new BadRequestError('pre_order_id 与商品/变体不匹配');
        }
      } else {
        const { results: lineResults } = await db
          .prepare(
            `
            SELECT id, order_id, product_id, variant_id, ordered_qty, cancelled_qty, shipped_qty
            FROM order_lines
            WHERE order_id = ? AND product_id = ? AND variant_id = ?
          `
          )
          .bind(item.pre_order_id, item.product_id, item.variant_id)
          .all();
        if ((lineResults || []).length === 1) {
          matchedOrderLine = lineResults[0];
        }
      }

      const rawExpected = matchedOrderLine
        ? computeOrderLineRemainingQty(matchedOrderLine)
        : linkedOrder.product_id === item.product_id && linkedOrder.variant_id === item.variant_id
          ? Number(linkedOrder.quantity || 0)
          : null;

      if (rawExpected !== null) {
        if (!Number.isFinite(rawExpected) || rawExpected <= 0) {
          throw new BadRequestError('关联订单行已无可采购剩余数量');
        }
        if (requestedQuantity !== rawExpected) {
          throw new BadRequestError('pre_order_id 与订单数量不匹配');
        }
      }
    }
  }

  const { results } = await db
    .prepare(
      `
    SELECT id,
           COALESCE(moq, 1) AS moq,
           COALESCE(pack_size, 1) AS pack_size,
           COALESCE(order_step, 1) AS order_step
    FROM product_variants
    WHERE id = ?
  `
    )
    .bind(item.variant_id)
    .all();
  const variant = (results || [])[0];
  if (!variant) return;

  const result = validateOrderQuantity(requestedQuantity, {
    moq: variant.moq,
    orderStep: variant.order_step,
    packSize: variant.pack_size,
  });
  if (!result.valid) {
    throw new BadRequestError(formatQuantityConstraintMessage(result));
  }
}

function formatQuantityConstraintMessage(result) {
  return result.suggestedQuantity != null
    ? `${result.reason}（建议数量: ${result.suggestedQuantity}）`
    : `${result.reason}（MOQ、步长与箱规组合无整数解，请联系采购调整商品规格约束）`;
}
