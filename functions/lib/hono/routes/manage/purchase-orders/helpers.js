/**
 * 采购单路由 - 辅助函数
 * =======================
 *
 * 幂等键、fingerprint 构建、校验辅助、outbox 发布与异步调度等工具函数。
 *
 * @module routes/manage/purchase-orders/helpers
 */

import { DomainOutboxPublisher } from '../../../../../services/DomainOutboxPublisher.js';
import { buildPurchaseOrderShell } from '../../../../../repositories/purchase-order-snapshot.js';
import { NotFoundError, BadRequestError } from '../../../errors.js';
import { requireEntity } from '../../../_shared/route-helpers.js';
import { runOutboxPoller } from '../../../../../api/cron/outbox.js';
import { safeWaitUntil } from '../../../../../lib/async/wait-until.js';
import { getIdempotencyKey as _getIdempotencyKey } from '../../_shared/outbox-helpers.js';
import { getCommandScopeKey } from '../../_shared/command-idempotency.js';
import { isDuplicateOutboxIdempotencyError } from '../products/idempotency-helpers.js';

export const PURCHASE_ORDER_CREATE_COMMAND_TYPE = 'purchase_order_create';
export const PURCHASE_ORDER_CREATE_FROM_ORDERS_COMMAND_TYPE =
  'purchase_order_create_from_orders';

export function scheduleOutboxPoller(c, workerId, label = 'purchase-order:outbox') {
  safeWaitUntil(
    c,
    () =>
      runOutboxPoller({
        env: c.env,
        requestUrl: c.req.url,
        workerId,
      }),
    label
  );
}

export async function publishPurchaseOrderCacheEvent(
  c,
  { eventType, poId, payload = {}, commandId, correlationId }
) {
  const publisher = new DomainOutboxPublisher(c.env.DB);
  try {
    await publisher.publish(
      [
        {
          event_type: eventType,
          aggregate_type: 'purchase_order',
          aggregate_id: poId,
          payload: {
            purchase_order_id: poId,
            ...payload,
          },
        },
      ],
      {
        commandId,
        correlationId,
      }
    );
  } catch (error) {
    if (!isDuplicateOutboxIdempotencyError(error)) {
      throw error;
    }
  }

  scheduleOutboxPoller(c, `${eventType}:${poId}`, `purchase-order:${eventType}`);
}

export async function requireDraftPurchaseOrder(repo, poId, actionLabel) {
  const po = await requireEntity(repo.findById(poId), () => new NotFoundError('采购单不存在'));
  if (po.status !== 'draft') throw new BadRequestError(`仅草稿状态允许${actionLabel}`);
  return po;
}

export async function requireCompletedPurchaseOrder(repo, poId, actionLabel) {
  const po = await requireEntity(repo.findById(poId), () => new NotFoundError('采购单不存在'));
  if (po.status !== 'completed') throw new BadRequestError(`仅已结算采购单允许${actionLabel}`);
  return po;
}

/** 重新导出规范版本，保持 purchase-orders 模块对外接口不变 */
export const getIdempotencyKey = _getIdempotencyKey;

export function buildCreatedPurchaseOrderShell(po = {}, items = []) {
  return buildPurchaseOrderShell(po, items);
}

function normalizeScalarFingerprintValue(value) {
  if (value == null || value === '') return null;
  return String(value);
}

function normalizeNumericFingerprintValue(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function normalizePurchaseOrderCreateItems(items = []) {
  return [...(Array.isArray(items) ? items : [])]
    .map((item = {}) => ({
      product_id: normalizeScalarFingerprintValue(item.product_id),
      variant_id: normalizeScalarFingerprintValue(item.variant_id),
      pre_order_id: normalizeScalarFingerprintValue(item.pre_order_id),
      order_line_id: normalizeScalarFingerprintValue(item.order_line_id),
      quantity: normalizeNumericFingerprintValue(item.quantity),
      unit_cost: normalizeNumericFingerprintValue(item.unit_cost),
    }))
    .sort((left, right) => {
      const keys = ['product_id', 'variant_id', 'pre_order_id', 'order_line_id'];
      for (const key of keys) {
        const compare = String(left[key] || '').localeCompare(String(right[key] || ''));
        if (compare !== 0) return compare;
      }

      const quantityCompare = Number(left.quantity || 0) - Number(right.quantity || 0);
      if (quantityCompare !== 0) return quantityCompare;
      return Number(left.unit_cost || 0) - Number(right.unit_cost || 0);
    });
}

export function buildPurchaseOrderCreateRequestFingerprint(body = {}) {
  return JSON.stringify({
    remark: normalizeScalarFingerprintValue(body.remark),
    currency: normalizeScalarFingerprintValue(body.currency),
    allocation_method: normalizeScalarFingerprintValue(body.allocation_method),
    estimated_shipping_cost: normalizeNumericFingerprintValue(body.estimated_shipping_cost),
    estimated_tariff_cost: normalizeNumericFingerprintValue(body.estimated_tariff_cost),
    items: normalizePurchaseOrderCreateItems(body.items),
  });
}

export function buildPurchaseOrderCreateFromOrdersRequestFingerprint(orderIds = [], body = {}) {
  return JSON.stringify({
    order_ids: [...new Set((Array.isArray(orderIds) ? orderIds : []).filter(Boolean))].sort(),
    remark: normalizeScalarFingerprintValue(body.remark),
    allocation_method: normalizeScalarFingerprintValue(body.allocation_method),
    estimated_shipping_cost: normalizeNumericFingerprintValue(body.estimated_shipping_cost),
    estimated_tariff_cost: normalizeNumericFingerprintValue(body.estimated_tariff_cost),
  });
}

export const getCreateCommandScopeKey = (c, suffix) => getCommandScopeKey(c, suffix);
