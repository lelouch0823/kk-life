import { BadRequestError, ConflictError, NotFoundError } from '../lib/hono/errors.js';
import { OrderRepository } from '../repositories/OrderRepository.js';
import {
  deriveFulfillmentStatus,
  normalizeOrderStatus,
} from '../../shared/utils/order-state-machine.js';
import { toNonNegativeInt } from '../api/utils/number.js';

function normalizeDeliveryStatus(status) {
  const normalized = String(status || '')
    .trim()
    .toLowerCase();
  if (
    ['not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned'].includes(
      normalized
    )
  ) {
    return normalized;
  }
  return '';
}

function normalizeFulfillmentStatus(status) {
  const normalized = String(status || '')
    .trim()
    .toLowerCase();
  if (['unfulfilled', 'partially_fulfilled', 'fulfilled'].includes(normalized)) {
    return normalized;
  }
  return '';
}

export class OrderDeliveryService {
  constructor(db, deps = {}) {
    this.db = db;
    this.orderRepo = deps.orderRepo || new OrderRepository(db);
    this.now = deps.now || (() => Date.now());
  }

  async confirmDelivery(orderId, payload = {}, options = {}) {
    const order = await this.requireOrder(orderId);
    this.assertConfirmable(order);

    const timestamp = this.now();
    const note = String(payload?.note || '').trim();
    const actorName = options.actorName || null;

    const result = await this.orderRepo.markDelivered(orderId, {
      timestamp,
      deliveredBy: actorName,
      note,
    });
    if ((result?.changes || 0) !== 1) {
      // ORD-06：回查最新订单行以精确区分归档（400）与并发状态变更/未发完（409），避免误导前端
      const latestOrder =
        typeof this.db?.prepare === 'function'
          ? await this.db
              .prepare(
                'SELECT id, status, delivery_status, delivered_at, archived_at FROM orders WHERE id = ? LIMIT 1'
              )
              .bind(orderId)
              .first()
          : null;
      if (latestOrder?.archived_at != null) {
        throw new BadRequestError('订单已归档，请先恢复后再修改');
      }
      throw new ConflictError('订单交付状态已变更或存在未发货商品，请刷新后重试');
    }

    return {
      orderId,
      deliveryStatus: 'delivered',
      deliveredAt: timestamp,
      deliveredBy: actorName,
      deliveryNote: note,
    };
  }

  async requireOrder(orderId) {
    const row = await this.orderRepo.findWithDeliveryInfo(orderId);

    if (!row) {
      throw new NotFoundError('order not found');
    }

    return row;
  }

  assertConfirmable(order) {
    const orderStatus = normalizeOrderStatus(order?.status);
    const deliveryStatus = normalizeDeliveryStatus(order?.delivery_status);
    const explicitFulfillmentStatus = normalizeFulfillmentStatus(order?.fulfillment_status);
    const derivedFulfillmentStatus = deriveFulfillmentStatus({
      orderedQty: order?.ordered_qty,
      shippedQty: order?.shipped_qty,
      cancelledQty: order?.cancelled_qty,
    });
    const remaining = Math.max(
      toNonNegativeInt(order?.ordered_qty) - toNonNegativeInt(order?.cancelled_qty),
      0
    );
    const shipped = toNonNegativeInt(order?.shipped_qty);

    if (deliveryStatus === 'returned') {
      throw new BadRequestError('cannot confirm delivery on a returned order');
    }
    if (deliveryStatus === 'delivered' || toNonNegativeInt(order?.delivered_at) > 0) {
      throw new BadRequestError('delivery is already confirmed');
    }
    if (orderStatus !== 'fulfilled') {
      throw new BadRequestError(
        'delivery confirmation requires a fulfilled order with all shippable quantity shipped'
      );
    }
    if (explicitFulfillmentStatus !== 'fulfilled' && derivedFulfillmentStatus !== 'fulfilled') {
      throw new BadRequestError(
        'delivery confirmation requires a fulfilled order with all shippable quantity shipped'
      );
    }
    if (remaining <= 0 || shipped < remaining) {
      throw new BadRequestError(
        'delivery confirmation requires a fulfilled order with all shippable quantity shipped'
      );
    }
  }
}
