import { generateId } from '../api/utils/id.js';
import { BadRequestError } from '../lib/hono/errors.js';
import {
  ORDER_RESERVATION_ACTIVE_STATUSES,
  normalizeOrderStatus,
} from '../../shared/utils/order-state-machine.js';
import { VariantDemandProjectionRepository } from '../repositories/VariantDemandProjectionRepository.js';
import { ProductProjectionRefreshService } from './ProductProjectionRefreshService.js';
import {
  buildBalanceDeltaUpsertStatement,
  buildBalanceReservedClampedReleaseStatement,
  buildBalanceReservedNetDeltaStatement,
  normalizeInventoryWriteError,
} from './_shared/inventory-write-statements.js';
import { queryOrderLineCandidates, resolveOrderLineId } from './order-line-shared.js';

const DEMAND_RELEASE_STATUSES = new Set(['void', 'rejected', 'cancelled']);
const SHIPMENT_PREP_STATUSES = new Set(['shipping', 'fulfilled', 'delivered']);
const SHIPMENT_CONSUME_STATUSES = new Set(['fulfilled', 'delivered']);

export class DemandService {
  constructor(db, deps = {}) {
    this.db = db;
    this.projectionRepo = new VariantDemandProjectionRepository(db);
    this.productProjectionRefreshService =
      deps.productProjectionRefreshService || new ProductProjectionRefreshService(db);
  }

  async queryOrderLineCandidates(payload = {}, includeScopedFilters = true) {
    return queryOrderLineCandidates(this.db, payload, includeScopedFilters);
  }

  async resolveOrderLineId(payload = {}) {
    return resolveOrderLineId(this.db, payload);
  }

  getTransitionEffect({ fromStatus = null, toStatus }) {
    const rawTo = String(toStatus || '')
      .trim()
      .toLowerCase();
    if (!rawTo) {
      throw new BadRequestError('toStatus is required');
    }
    const normalizedTo = normalizeOrderStatus(rawTo) || rawTo;
    const rawFrom = String(fromStatus || '')
      .trim()
      .toLowerCase();
    const normalizedFrom = rawFrom ? normalizeOrderStatus(rawFrom) || rawFrom : null;

    const fromActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedFrom);
    const toActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedTo);
    const entersReservation = !fromActive && toActive;
    const consumesReservation =
      fromActive && (SHIPMENT_CONSUME_STATUSES.has(rawTo) || normalizedTo === 'fulfilled');
    // 凡离开预留活跃态（含强退 pending、void、rejected、cancelled 等非消费态）均须释放预留，
    // 防止管理员强制回退 pending 后再确认双重预留或归档泄漏死预留。
    const releasesReservation = fromActive && !toActive && !consumesReservation;

    return {
      createsDemand: !fromActive && toActive,
      releasesDemand:
        fromActive &&
        (DEMAND_RELEASE_STATUSES.has(rawTo) ||
          DEMAND_RELEASE_STATUSES.has(normalizedTo) ||
          (!toActive && !consumesReservation)),
      stockDeductionPending: SHIPMENT_PREP_STATUSES.has(rawTo) || normalizedTo === 'fulfilled',
      entersReservation,
      releasesReservation,
      consumesReservation,
    };
  }

  /**
   * ORD-02：构建单条净差额预留变更语句组（inventory_balances + inventory_ledger + inventory_events），
   * 供 OrderStateTransitionService / OrderCommandService 直接并入单一原子 D1 batch。
   * 严禁把“改量”拆成伪造 void 释放再重新 hold 的两批写入。
   *
   * @param {{
   *   orderId?: string|null,
   *   orderLineId?: string|null,
   *   variantId: string,
   *   reservedDelta: number,
   *   fromStatus?: string|null,
   *   toStatus?: string|null,
   *   reason?: string|null,
   *   timestamp?: number
   * }} payload
   * @returns {D1PreparedStatement[]}
   */
  buildNetReservationDeltaStatements(payload = {}) {
    if (typeof this.db?.prepare !== 'function' || !payload?.variantId) {
      return [];
    }
    const reservedDelta = Math.trunc(Number(payload.reservedDelta) || 0);
    if (!Number.isFinite(reservedDelta) || reservedDelta === 0) {
      return [];
    }

    const timestamp = Number(payload.timestamp) || Date.now();
    const sourceId = payload.orderId || payload.variantId;
    const eventType = reservedDelta > 0 ? 'reservation_hold' : 'reservation_release';
    const metadataObj = {
      fromStatus: payload.fromStatus || null,
      toStatus: payload.toStatus || null,
      ...(payload.reason ? { reason: payload.reason } : {}),
    };
    const reservationMetadata = JSON.stringify(metadataObj);

    return [
      buildBalanceReservedNetDeltaStatement(this.db, {
        variantId: payload.variantId,
        reservedDelta,
        timestamp,
      }),
      this.db
        .prepare(
          `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          generateId(),
          payload.variantId,
          eventType,
          reservedDelta,
          'order',
          sourceId,
          timestamp,
          reservationMetadata,
          timestamp
        ),
      this.db
        .prepare(
          `INSERT INTO inventory_events (
            id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta,
            source_type, source_id, metadata, occurred_at, created_at
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          generateId(),
          payload.variantId,
          payload.orderLineId || null,
          eventType,
          reservedDelta,
          'order',
          sourceId,
          reservationMetadata,
          timestamp,
          timestamp
        ),
    ];
  }

  /**
   * 批量构建多个订单/行需求净差额同步语句，用于单 batch 原子提交。
   *
   * @param {Array<Object>} transitions
   * @param {{ timestamp?: number }} [options]
   * @returns {{ statements: D1PreparedStatement[], affectedVariantIds: string[] }}
   */
  buildSyncStatements(transitions = [], { timestamp = Date.now() } = {}) {
    const statements = [];
    const affectedVariantIds = new Set();

    for (const transition of Array.isArray(transitions) ? transitions : []) {
      if (!transition?.variantId) continue;

      let reservedDelta;
      if (transition.reservedDelta !== undefined && transition.reservedDelta !== null) {
        reservedDelta = Math.trunc(Number(transition.reservedDelta) || 0);
      } else {
        const effect = this.getTransitionEffect(transition);
        const quantity = Math.max(0, Math.trunc(Number(transition.quantity) || 0));
        reservedDelta = 0;
        if (effect.entersReservation) reservedDelta += quantity;
        if (effect.releasesReservation || effect.consumesReservation) reservedDelta -= quantity;
      }

      if (reservedDelta === 0) continue;

      affectedVariantIds.add(transition.variantId);
      statements.push(
        ...this.buildNetReservationDeltaStatements({
          orderId: transition.orderId || null,
          orderLineId: transition.orderLineId || null,
          variantId: transition.variantId,
          reservedDelta,
          fromStatus: transition.fromStatus || null,
          toStatus: transition.toStatus || null,
          reason: transition.reason || null,
          timestamp,
        })
      );
    }

    return {
      statements,
      affectedVariantIds: [...affectedVariantIds],
    };
  }

  /**
   * 事务提交后统一刷新受影响变体的商品投影与需求投影。
   */
  async refreshProjectionsByVariantIds(variantIds = []) {
    const uniqueIds = [...new Set((Array.isArray(variantIds) ? variantIds : []).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    await this.productProjectionRefreshService.refreshByVariantIds(uniqueIds);
    for (const variantId of uniqueIds) {
      await this.projectionRepo.refreshByVariantId(variantId);
    }
  }

  async syncOrderTransition(payload = {}) {
    const effect = this.getTransitionEffect(payload);
    const hasExplicitDelta =
      payload?.reservedDelta !== undefined &&
      payload?.reservedDelta !== null &&
      Number.isFinite(Number(payload.reservedDelta));
    const quantity = Math.max(0, Number(payload?.quantity) || 0);

    let reservationDelta = 0;
    if (hasExplicitDelta) {
      reservationDelta = Math.trunc(Number(payload.reservedDelta));
    } else {
      if (effect.entersReservation) reservationDelta += quantity;
      if (effect.releasesReservation || effect.consumesReservation) reservationDelta -= quantity;
    }

    const result = {
      ...effect,
      reservationDelta,
      shipmentDelta: effect.consumesReservation ? -quantity : 0,
    };

    if (typeof this.db?.prepare === 'function' && payload?.variantId && reservationDelta !== 0) {
      const timestamp = Date.now();
      const orderLineId = await this.resolveOrderLineId(payload);
      const sourceId = payload.orderId || payload.variantId;
      const reservationMetadata = JSON.stringify({
        fromStatus: payload.fromStatus || null,
        toStatus: payload.toStatus || null,
        ...(payload.reason ? { reason: payload.reason } : {}),
      });
      const eventType = reservationDelta > 0 ? 'reservation_hold' : 'reservation_release';

      try {
        const isRelease = reservationDelta < 0;
        const readReservedBefore = this.db
          .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
          .bind(payload.variantId);
        const balanceStatement = hasExplicitDelta
          ? buildBalanceReservedNetDeltaStatement(this.db, {
              variantId: payload.variantId,
              reservedDelta: reservationDelta,
              timestamp,
            })
          : isRelease
            ? buildBalanceReservedClampedReleaseStatement(this.db, {
                variantId: payload.variantId,
                reservedDelta: reservationDelta,
                timestamp,
              })
            : buildBalanceDeltaUpsertStatement(this.db, {
                variantId: payload.variantId,
                onHandDelta: 0,
                reservedDelta: reservationDelta,
                timestamp,
              });
        const readReservedAfter = this.db
          .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
          .bind(payload.variantId);

        const batchResults = await this.db.batch([
          ...(isRelease ? [readReservedBefore] : []),
          balanceStatement,
          this.db
            .prepare(
              `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              generateId(),
              payload.variantId,
              eventType,
              reservationDelta,
              'order',
              sourceId,
              timestamp,
              reservationMetadata,
              timestamp
            ),
          this.db
            .prepare(
              `INSERT INTO inventory_events (
            id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta,
            source_type, source_id, metadata, occurred_at, created_at
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              generateId(),
              payload.variantId,
              orderLineId,
              eventType,
              reservationDelta,
              'order',
              sourceId,
              reservationMetadata,
              timestamp,
              timestamp
            ),
          ...(isRelease ? [readReservedAfter] : []),
        ]);

        if (isRelease) {
          const reservedBefore = Number(batchResults?.[0]?.results?.[0]?.reserved ?? 0);
          const reservedAfter = Number(
            batchResults?.[batchResults.length - 1]?.results?.[0]?.reserved ?? 0
          );
          const actualDelta = reservedAfter - reservedBefore;
          if (actualDelta !== reservationDelta) {
            console.warn(
              `[DemandService] reservation release clamped: variant=${payload.variantId} ` +
                `order=${sourceId} requested=${reservationDelta} actual=${actualDelta} ` +
                `(pool ${reservedBefore} -> ${reservedAfter}); ` +
                `reservation ledger drift detected — needs reconciliation`
            );
          }
        }
      } catch (error) {
        throw normalizeInventoryWriteError(error, '库存预留越限，操作已回滚');
      }
      await this.productProjectionRefreshService.refreshByVariantIds([payload.variantId]);
    }

    const fromStatus = normalizeOrderStatus(payload?.fromStatus) || '';
    const toStatus = normalizeOrderStatus(payload?.toStatus) || '';
    const projectionNeedsRefresh =
      Boolean(payload?.variantId) &&
      (reservationDelta !== 0 ||
        (fromStatus !== toStatus &&
          (ORDER_RESERVATION_ACTIVE_STATUSES.has(fromStatus) ||
            ORDER_RESERVATION_ACTIVE_STATUSES.has(toStatus) ||
            effect.createsDemand ||
            effect.releasesDemand)));
    if (projectionNeedsRefresh) {
      await this.projectionRepo.refreshByVariantId(payload.variantId);
    }

    return result;
  }

  async getDemandSummaryByVariant() {
    const rows = await this.projectionRepo.listAll();
    return rows.map((row) => ({
      variant_id: row.variant_id,
      total_demand: Number(row.total_demand || 0),
      order_count: Number(row.order_count || 0),
      order_ids: Array.isArray(row.order_ids) ? row.order_ids : [],
    }));
  }
}
