import { BadRequestError } from '../../lib/hono/errors.js';
import { D1_MAX_BATCH_SIZE } from '../../api/utils/constants.js';
import { chunkArray } from '../../lib/db/batch.js';
import {
  ORDER_RESERVATION_ACTIVE_STATUSES,
  normalizeOrderStatus,
} from '../../../shared/utils/order-state-machine.js';
import { DomainOutboxRepository } from '../../repositories/DomainOutboxRepository.js';
import { OrderLineAllocationRepository } from '../../repositories/OrderLineAllocationRepository.js';
import { toNonNegativeInt } from '../../api/utils/number.js';
import { InventoryService } from '../InventoryService.js';
import { ProductProjectionRefreshService } from '../ProductProjectionRefreshService.js';
import { VariantDemandProjectionRefreshService } from '../VariantDemandProjectionRefreshService.js';
import {
  buildEnsureBalanceRowFromVariantStatement,
  buildHardAllocationLowerBoundAssertionStatement,
  buildUnifiedFulfillmentShipStatements,
  buildUnifiedFulfillmentUnshipStatements,
} from '../_shared/inventory-write-statements.js';
import {
  parsePositiveLineCommandQuantity,
  queryActiveAllocationsQuantity,
  queryInventoryBalance,
  queryOrderLineReservation,
} from '../order-line-shared.js';

import {
  getRemainingLineQuantity,
  getAllocationRemaining,
  parseReturnReason,
  normalizeLedgerNote,
  buildBooleanAssertionStatement,
  buildGuardedLineProjectionStatement,
  buildPreviousWriteAssertionStatement,
  mapFulfillmentBatchError,
  runGuardedBatch,
} from './helpers.js';

import {
  queryOrderLine,
  assertVariantBacked,
  assertReservationActiveOrder,
  assertUnshipAllowed,
  assertReturnAllowed,
  assertCancelReturnAllowed,
  queryReturnedQuantity,
  queryOtherActiveAllocationsQuantity,
  queryOrderReturn,
} from './validators.js';

import {
  buildNextLineState,
  buildOrderTouchStatement,
  buildOrderDeliveryStatusRecomputeStatement,
  buildShipmentLedgerStatement,
  buildOutboxStatements,
  buildCommandResult,
} from './statement-builders.js';

const ALLOCATION_BATCH_COLLAPSE_THRESHOLD = 80;
const SAFE_ALLOCATION_ID_CHUNK_SIZE = 90;

const RESERVATION_ACTIVE_STATUS_SQL_LIST = "('confirmed', 'production', 'shipping', 'arrived')";

function buildBatchSafeAllocationReleaseStatements(
  db,
  allocationRepo,
  releasePlan,
  timestamp,
  reservedSlotCount
) {
  if (releasePlan.length === 0) return [];
  if (releasePlan.length + reservedSlotCount <= D1_MAX_BATCH_SIZE) {
    return releasePlan.map(({ allocation, releaseQty }) =>
      allocationRepo.buildReleaseStatement(allocation, releaseQty, {
        now: timestamp,
        updated_at: timestamp,
      })
    );
  }

  const fullReleaseIds = [];
  const partialStatements = [];
  for (const { allocation, releaseQty, releasable } of releasePlan) {
    if (releaseQty >= releasable) {
      fullReleaseIds.push(allocation.id);
    } else {
      partialStatements.push(
        allocationRepo.buildReleaseStatement(allocation, releaseQty, {
          now: timestamp,
          updated_at: timestamp,
        })
      );
    }
  }

  const statements = [];
  for (const idChunk of chunkArray(fullReleaseIds, SAFE_ALLOCATION_ID_CHUNK_SIZE)) {
    const placeholders = idChunk.map(() => '?').join(',');
    statements.push(
      db
        .prepare(
          `UPDATE order_line_allocations
           SET released_qty = COALESCE(allocated_qty, 0),
               released_at = ?,
               status = 'released',
               updated_at = ?
           WHERE status = 'active'
             AND id IN (${placeholders})`
        )
        .bind(timestamp, timestamp, ...idChunk)
    );
  }
  statements.push(...partialStatements);
  return statements;
}

export class OrderLineFulfillmentService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
    this.uuid = deps.uuid || (() => crypto.randomUUID());
    this.allocationRepo = deps.allocationRepo || new OrderLineAllocationRepository(db);
    this.inventoryService = deps.inventoryService || new InventoryService(db);
    this.productProjectionRefreshService =
      deps.productProjectionRefreshService || new ProductProjectionRefreshService(db);
    this.variantDemandProjectionRefreshService =
      deps.variantDemandProjectionRefreshService || new VariantDemandProjectionRefreshService(db);
    this.domainOutboxRepo =
      deps.domainOutboxRepo ||
      new DomainOutboxRepository(db, {
        now: this.now,
        uuid: this.uuid,
      });
  }

  async refreshDemandProjection(variantId) {
    if (!variantId) return;
    await this.variantDemandProjectionRefreshService.refreshByVariantIds([variantId]);
  }

  /**
   * 行级命令直接改动库存（ship/unship/return/return_cancel），与 InventoryService.applyMutation
   * 一样必须刷新商品投影，否则商品侧库存展示字段滞后。
   */
  async refreshInventoryProjections(variantId) {
    if (!variantId) return;
    await this.refreshDemandProjection(variantId);
    await this.productProjectionRefreshService.refreshByVariantIds([variantId]);
  }

  mapBatchError(error, conflictMessage) {
    return mapFulfillmentBatchError(error, conflictMessage);
  }

  /**
   * 订单进入终态（fulfilled / void / rejected）时释放全部行级预留。
   *
   * 以活跃 allocation 为准（而非 reserved_qty > 0），避免终态兼容语句已清零
   * reserved_qty 但 allocation 仍滞留 active。
   */
  async releaseAllLineReservations(orderId, options = {}) {
    const allocations = await this.allocationRepo.listActiveByOrder(orderId);
    if (!allocations || allocations.length === 0) return [];

    const lineIds = [...new Set(allocations.map((allocation) => allocation.order_line_id))];
    const results = [];
    for (const lineId of lineIds) {
      try {
        const result = await this.releaseLineAllocationsForTerminal(orderId, lineId, options);
        results.push({ order_line_id: lineId, released: true, result });
      } catch (error) {
        console.error(
          `releaseAllLineReservations: failed to release line ${lineId} of order ${orderId}:`,
          error
        );
        results.push({
          order_line_id: lineId,
          released: false,
          error: String(error?.message || error),
        });
      }
    }
    return results;
  }

  /**
   * 终态清算单行：释放该行全部活跃 allocation，并把 reserved_qty 归零。
   * @private
   */
  async releaseLineAllocationsForTerminal(orderId, lineId, options = {}) {
    const line = await this.requireOrderLine(orderId, lineId);
    const activeAllocations = await this.allocationRepo.listActiveByOrderLine(lineId);
    const totalRemaining = activeAllocations.reduce(
      (sum, allocation) => sum + getAllocationRemaining(allocation),
      0
    );
    if (totalRemaining <= 0) {
      return { quantity: 0, allocationsReleased: 0 };
    }

    const timestamp = this.now();
    const currentReserved = toNonNegativeInt(line.reserved_qty);
    const quantityToRelease = Math.min(currentReserved, totalRemaining);
    const nextLineState = buildNextLineState(line, {
      reserved_qty: Math.max(currentReserved - quantityToRelease, 0),
    });

    const releaseStatements =
      activeAllocations.length > ALLOCATION_BATCH_COLLAPSE_THRESHOLD &&
      typeof this.allocationRepo.buildReleaseAllByOrderLineStatement === 'function'
        ? [
            this.allocationRepo.buildReleaseAllByOrderLineStatement(lineId, {
              now: timestamp,
              updated_at: timestamp,
            }),
          ]
        : activeAllocations.map((allocation) =>
            this.allocationRepo.buildReleaseStatement(
              allocation,
              getAllocationRemaining(allocation),
              {
                now: timestamp,
                updated_at: timestamp,
              }
            )
          );

    const statements = [
      buildGuardedLineProjectionStatement(this.db, line, nextLineState, timestamp, {
        allowTerminalOrder: true,
      }),
      buildPreviousWriteAssertionStatement(this.db),
      ...releaseStatements,
      buildOrderTouchStatement(this.db, orderId, timestamp),
      ...buildOutboxStatements(this.domainOutboxRepo, this.uuid, {
        order: line,
        orderId,
        lineId,
        action: 'release',
        quantity: totalRemaining,
        nextLineState,
        timestamp,
        actorName: options.actorName || null,
      }),
    ];

    await runGuardedBatch(this.db, statements, 'order line was modified concurrently');
    return { quantity: totalRemaining, allocationsReleased: activeAllocations.length };
  }

  async requireOrderLine(orderId, lineId) {
    return queryOrderLine(this.db, orderId, lineId);
  }

  /**
   * 准备行级预留的原子语句批（供直接调用与路由层 runIdempotentCommand 单 batch 原子提交复用）。
   */
  async prepareReserveLine(orderId, lineId, payload = {}, options = {}) {
    const line = await this.requireOrderLine(orderId, lineId);
    const quantity = parsePositiveLineCommandQuantity(payload);
    assertVariantBacked(line);
    assertReservationActiveOrder(line, 'reserve');

    const remaining = getRemainingLineQuantity(line);
    const currentReserved = toNonNegativeInt(line.reserved_qty);
    const reservable = Math.max(remaining - currentReserved, 0);
    if (quantity > reservable) {
      throw new BadRequestError(
        `reserve quantity exceeds remaining reservable quantity: ${reservable}`
      );
    }

    const inventory = await queryInventoryBalance(this.db, line.variant_id);
    // P1-3：硬分配上限严格以真实物理在手库存 on_hand 为准（缺 inventory_balances 行时已回退
    // product_variants.stock_quantity 并在下方 batch 内幂等初始化账本），彻底消除超实物锁货死锁。
    const reserveCapacity = toNonNegativeInt(inventory.on_hand);
    if (quantity > reserveCapacity) {
      throw new BadRequestError(`reserve quantity exceeds available stock: ${reserveCapacity}`);
    }

    const timestamp = this.now();
    const nextLineState = buildNextLineState(line, {
      reserved_qty: currentReserved + quantity,
    });

    const statements = [
      buildGuardedLineProjectionStatement(this.db, line, nextLineState, timestamp, {
        excludeTerminalStatuses: true,
      }),
      buildPreviousWriteAssertionStatement(this.db),
      buildBooleanAssertionStatement(
        this.db,
        `EXISTS (SELECT 1 FROM orders WHERE id = ? AND archived_at IS NULL AND status IN ${RESERVATION_ACTIVE_STATUS_SQL_LIST})`,
        [orderId]
      ),
      // 若 inventory_balances 尚缺该变体行，先于硬分配容量校验前幂等按 product_variants.stock_quantity 初始化
      buildEnsureBalanceRowFromVariantStatement(this.db, line.variant_id, timestamp),
      // P1-3 容量仲裁严格以真实物理在手库存 on_hand 为上限：
      // 该变体全部活跃 allocation 之和 + 本次锁定量 <= COALESCE(ib.on_hand, pv.stock_quantity, 0)
      this.db
        .prepare(
          `INSERT INTO order_line_allocations (
            id, order_line_id, variant_id, inventory_event_id,
            allocated_qty, released_qty, status,
            allocated_at, released_at, created_at, updated_at
          )
          SELECT ?, ?, ?, NULL, ?, 0, 'active', ?, NULL, ?, ?
          WHERE (
            SELECT COALESCE(SUM(a.allocated_qty - a.released_qty), 0)
            FROM order_line_allocations a
            WHERE a.variant_id = ? AND a.status = 'active'
          ) + ? <= COALESCE(
            (
              SELECT MAX(0, COALESCE(ib.on_hand, 0))
              FROM inventory_balances ib
              WHERE ib.variant_id = ?
            ),
            (
              SELECT MAX(0, COALESCE(pv.stock_quantity, 0))
              FROM product_variants pv
              WHERE pv.id = ?
            ),
            0
          )`
        )
        .bind(
          this.uuid(),
          lineId,
          line.variant_id,
          quantity,
          timestamp,
          timestamp,
          timestamp,
          line.variant_id,
          quantity,
          line.variant_id,
          line.variant_id
        ),
      buildPreviousWriteAssertionStatement(this.db),
      buildOrderTouchStatement(this.db, orderId, timestamp),
      ...buildOutboxStatements(this.domainOutboxRepo, this.uuid, {
        order: line,
        orderId,
        lineId,
        action: 'reserve',
        quantity,
        nextLineState,
        timestamp,
        actorName: options.actorName || null,
      }),
    ];

    return {
      statements,
      conflictMessage: '订单行已被并发修改，或可用库存不足以完成预留（可能已被其他订单行预留）',
      variantId: line.variant_id,
      refreshProjections: false,
      result: buildCommandResult({
        orderId,
        lineId,
        action: 'reserve',
        quantity,
        nextLineState,
        inventory,
      }),
    };
  }

  async reserveLine(orderId, lineId, payload = {}, options = {}) {
    const prepared = await this.prepareReserveLine(orderId, lineId, payload, options);
    await runGuardedBatch(this.db, prepared.statements, prepared.conflictMessage);
    return prepared.result;
  }

  async prepareReleaseLine(orderId, lineId, payload = {}, options = {}) {
    const line = await this.requireOrderLine(orderId, lineId);
    const quantity = parsePositiveLineCommandQuantity(payload);
    assertVariantBacked(line);

    const currentReserved = toNonNegativeInt(line.reserved_qty);
    if (quantity > currentReserved) {
      throw new BadRequestError(`release quantity exceeds reserved quantity: ${currentReserved}`);
    }

    const activeAllocations = await this.allocationRepo.listActiveByOrderLine(lineId);
    const totalAllocated = activeAllocations.reduce(
      (sum, allocation) => sum + getAllocationRemaining(allocation),
      0
    );
    if (quantity > totalAllocated) {
      throw new BadRequestError(
        `release quantity exceeds active allocation quantity: ${totalAllocated}`
      );
    }

    const timestamp = this.now();
    const nextLineState = buildNextLineState(line, {
      reserved_qty: Math.max(currentReserved - quantity, 0),
    });
    const releasePlan = [];
    let remainingToRelease = quantity;

    for (const allocation of activeAllocations) {
      if (remainingToRelease <= 0) break;
      const releasable = getAllocationRemaining(allocation);
      if (releasable <= 0) continue;

      const releaseQty = Math.min(releasable, remainingToRelease);
      releasePlan.push({ allocation, releaseQty, releasable });
      remainingToRelease -= releaseQty;
    }

    const outboxStatements = buildOutboxStatements(this.domainOutboxRepo, this.uuid, {
      order: line,
      orderId,
      lineId,
      action: 'release',
      quantity,
      nextLineState,
      timestamp,
      actorName: options.actorName || null,
    });
    const extraSlots = toNonNegativeInt(options.extraStatementSlots);
    const releaseStatements = buildBatchSafeAllocationReleaseStatements(
      this.db,
      this.allocationRepo,
      releasePlan,
      timestamp,
      3 + outboxStatements.length + extraSlots
    );

    const statements = [
      buildGuardedLineProjectionStatement(this.db, line, nextLineState, timestamp),
      buildPreviousWriteAssertionStatement(this.db),
      ...releaseStatements,
      buildOrderTouchStatement(this.db, orderId, timestamp),
      ...outboxStatements,
    ];

    const inventory = await queryInventoryBalance(this.db, line.variant_id);
    return {
      statements,
      conflictMessage: 'order line was modified concurrently',
      variantId: line.variant_id,
      refreshProjections: false,
      result: buildCommandResult({
        orderId,
        lineId,
        action: 'release',
        quantity,
        nextLineState,
        inventory,
      }),
    };
  }

  async releaseLine(orderId, lineId, payload = {}, options = {}) {
    const prepared = await this.prepareReleaseLine(orderId, lineId, payload, options);
    await runGuardedBatch(this.db, prepared.statements, prepared.conflictMessage);
    const inventory = await queryInventoryBalance(this.db, prepared.variantId);
    return {
      ...prepared.result,
      inventory,
    };
  }

  async prepareShipLine(orderId, lineId, payload = {}, options = {}) {
    const line = await this.requireOrderLine(orderId, lineId);
    const quantity = parsePositiveLineCommandQuantity(payload);
    assertVariantBacked(line);
    assertReservationActiveOrder(line, 'ship');

    const remaining = getRemainingLineQuantity(line);
    if (quantity > remaining) {
      throw new BadRequestError(`ship quantity exceeds remaining quantity: ${remaining}`);
    }

    const inventory = await queryInventoryBalance(this.db, line.variant_id);
    if (quantity > inventory.on_hand) {
      throw new BadRequestError(`ship quantity exceeds on-hand stock: ${inventory.on_hand}`);
    }

    const otherActiveAllocations = await queryOtherActiveAllocationsQuantity(
      this.db,
      line.variant_id,
      lineId
    );
    const shippableAgainstHardAllocations = Math.max(
      toNonNegativeInt(inventory.on_hand) - otherActiveAllocations,
      0
    );
    if (quantity > shippableAgainstHardAllocations) {
      throw new BadRequestError(
        `ship quantity exceeds available stock: ${shippableAgainstHardAllocations}`
      );
    }

    const currentReserved = toNonNegativeInt(line.reserved_qty);
    const reservedConsumed = Math.min(currentReserved, quantity);
    // P0-1 B1 订单行粒度预留台账：
    // consumeReservedQty 严格以本行在 order_line_reservations 中实际持有的 held_qty 为上限
    // （绝不读取全局 inventory.reserved 误吞他单预留），并通过统一库存事件引擎同 batch 成对写入
    // order_shipment(-quantity) 与 reservation_release(-consumeReservedQty)。
    const lineReservation = await queryOrderLineReservation(this.db, lineId);
    const lineHeldQty = toNonNegativeInt(lineReservation?.held_qty);
    const consumeReservedQty = Math.min(quantity, lineHeldQty);

    const timestamp = this.now();
    const nextLineState = buildNextLineState(line, {
      reserved_qty: Math.max(currentReserved - reservedConsumed, 0),
      shipped_qty: toNonNegativeInt(line.shipped_qty) + quantity,
    });
    const allocationReleasePlan = [];

    if (reservedConsumed > 0) {
      const activeAllocations = await this.allocationRepo.listActiveByOrderLine(lineId);
      let remainingToRelease = reservedConsumed;
      let releasedTotal = 0;
      for (const allocation of activeAllocations) {
        if (remainingToRelease <= 0) break;
        const releasable = getAllocationRemaining(allocation);
        if (releasable <= 0) continue;

        const releaseQty = Math.min(releasable, remainingToRelease);
        allocationReleasePlan.push({ allocation, releaseQty, releasable });
        remainingToRelease -= releaseQty;
        releasedTotal += releaseQty;
      }
      if (remainingToRelease > 0) {
        console.warn(
          `[OrderLineFulfillment] reservation drift on ship: line=${lineId} ` +
            `reservedConsumed=${reservedConsumed} allocationsReleased=${releasedTotal} ` +
            `unreleased=${remainingToRelease}; reserved_qty vs active allocations drifted — needs reconciliation`
        );
      }
    }

    const unifiedShipStatements = buildUnifiedFulfillmentShipStatements(this.db, {
      orderId,
      orderLineId: lineId,
      variantId: line.variant_id,
      shipQty: quantity,
      consumeReservedQty,
      expectedLineHeldQty: lineReservation ? lineHeldQty : null,
      expectedLineResVersion: lineReservation ? lineReservation.version : null,
      metadata: {
        actorName: options.actorName || null,
      },
      timestamp,
      uuidFn: this.uuid,
    });

    const outboxStatements = buildOutboxStatements(this.domainOutboxRepo, this.uuid, {
      order: line,
      orderId,
      lineId,
      action: 'ship',
      quantity,
      nextLineState,
      timestamp,
      actorName: options.actorName || null,
    });
    const extraSlots = toNonNegativeInt(options.extraStatementSlots);
    const fixedStatementsCount =
      2 +
      1 +
      1 +
      1 +
      unifiedShipStatements.length +
      1 +
      outboxStatements.length +
      extraSlots;

    const sideEffectStatements = [
      buildBooleanAssertionStatement(
        this.db,
        `EXISTS (SELECT 1 FROM orders WHERE id = ? AND archived_at IS NULL AND status IN ${RESERVATION_ACTIVE_STATUS_SQL_LIST})`,
        [orderId]
      ),
      ...buildBatchSafeAllocationReleaseStatements(
        this.db,
        this.allocationRepo,
        allocationReleasePlan,
        timestamp,
        fixedStatementsCount
      ),
      // 原子防盗发其他行硬分配：当前物理在手库存扣除他行活跃 allocation 后必须 >= 本次发货量
      buildHardAllocationLowerBoundAssertionStatement(this.db, {
        variantId: line.variant_id,
        deductQty: quantity,
        excludeOrderLineId: lineId,
        afterBalanceUpdated: false,
      }),
      buildShipmentLedgerStatement(this.db, this.uuid, {
        orderId,
        lineId,
        variantId: line.variant_id,
        actionType: 'shipped',
        quantity,
        actorName: options.actorName || null,
        note: normalizeLedgerNote(payload?.note),
        timestamp,
      }),
      ...unifiedShipStatements,
      buildOrderTouchStatement(this.db, orderId, timestamp),
      ...outboxStatements,
    ];

    const nextOnHand = Math.max(toNonNegativeInt(inventory.on_hand) - quantity, 0);
    const nextReserved = Math.max(toNonNegativeInt(inventory.reserved) - consumeReservedQty, 0);
    const nextInventory = {
      variant_id: line.variant_id,
      on_hand: nextOnHand,
      reserved: nextReserved,
      available: Math.max(nextOnHand - nextReserved, 0),
    };

    return {
      statements: [
        buildGuardedLineProjectionStatement(this.db, line, nextLineState, timestamp, {
          excludeTerminalStatuses: true,
        }),
        buildPreviousWriteAssertionStatement(this.db),
        ...sideEffectStatements,
      ],
      conflictMessage: 'order line was modified concurrently or stock became insufficient',
      variantId: line.variant_id,
      refreshProjections: true,
      result: buildCommandResult({
        orderId,
        lineId,
        action: 'ship',
        quantity,
        nextLineState,
        inventory: nextInventory,
      }),
    };
  }

  async shipLine(orderId, lineId, payload = {}, options = {}) {
    const prepared = await this.prepareShipLine(orderId, lineId, payload, options);
    await runGuardedBatch(this.db, prepared.statements, prepared.conflictMessage);
    await this.refreshInventoryProjections(prepared.variantId);
    return prepared.result;
  }

  async prepareUnshipLine(orderId, lineId, payload = {}, options = {}) {
    const line = await this.requireOrderLine(orderId, lineId);
    const quantity = parsePositiveLineCommandQuantity(payload);
    assertVariantBacked(line);
    assertUnshipAllowed(line);

    const currentShipped = toNonNegativeInt(line.shipped_qty);
    if (quantity > currentShipped) {
      throw new BadRequestError(`unship quantity exceeds shipped quantity: ${currentShipped}`);
    }
    const returnedQty = await queryReturnedQuantity(this.db, lineId);
    const unshippableQty = Math.max(currentShipped - returnedQty, 0);
    if (quantity > unshippableQty) {
      throw new BadRequestError(
        `unship quantity exceeds unreturned shipped quantity: ${unshippableQty}`
      );
    }

    const inventory = await queryInventoryBalance(this.db, line.variant_id);
    const timestamp = this.now();
    const nextLineState = buildNextLineState(line, {
      shipped_qty: Math.max(currentShipped - quantity, 0),
    });

    // P0-1 / ORD-01：对处于预留活跃态的订单撤销发货时，经由 B1 统一库存引擎同步恢复 on_hand、
    // 本行 order_line_reservations.held_qty、inventory_balances.reserved，并成对写入
    // order_unshipment(+quantity) 与 reservation_hold(+restoreReservedQty) 事件。
    const restoreReservedQty = ORDER_RESERVATION_ACTIVE_STATUSES.has(
      normalizeOrderStatus(line.order_status)
    )
      ? quantity
      : 0;
    const lineReservation =
      restoreReservedQty > 0 ? await queryOrderLineReservation(this.db, lineId) : null;

    const unifiedUnshipStatements = buildUnifiedFulfillmentUnshipStatements(this.db, {
      orderId,
      orderLineId: lineId,
      variantId: line.variant_id,
      unshipQty: quantity,
      restoreReservedQty,
      expectedLineHeldQty: lineReservation ? lineReservation.held_qty : null,
      expectedLineResVersion: lineReservation ? lineReservation.version : null,
      metadata: {
        actorName: options.actorName || null,
      },
      timestamp,
      uuidFn: this.uuid,
    });

    // ORD-01：批内强校验订单状态仍与预读时是否属于预留活跃态一致，
    // 防止并发 confirmed -> pending 泄漏幽灵 reserved，或 pending -> confirmed 漏补预留；
    // 同步断言撤销发货后 shipped_qty 仍覆盖全部未取消退货数量。
    const orderStatusGuardStatement =
      restoreReservedQty > 0
        ? buildBooleanAssertionStatement(
            this.db,
            `EXISTS (
               SELECT 1
               FROM orders
               WHERE id = ?
                 AND archived_at IS NULL
                 AND status IN ${RESERVATION_ACTIVE_STATUS_SQL_LIST}
                 AND LOWER(COALESCE(delivery_status, 'not_shipped')) NOT IN ('delivered', 'partially_returned', 'returned')
             )`,
            [orderId]
          )
        : buildBooleanAssertionStatement(
            this.db,
            `EXISTS (
               SELECT 1
               FROM orders
               WHERE id = ?
                 AND archived_at IS NULL
                 AND status NOT IN ${RESERVATION_ACTIVE_STATUS_SQL_LIST}
                 AND status NOT IN ('void', 'rejected', 'fulfilled', 'delivered')
                 AND LOWER(COALESCE(delivery_status, 'not_shipped')) NOT IN ('delivered', 'partially_returned', 'returned')
             )`,
            [orderId]
          );
    const unreturnedShippedGuardStatement = buildBooleanAssertionStatement(
      this.db,
      `COALESCE((
         SELECT SUM(quantity)
         FROM order_returns
         WHERE order_line_id = ?
           AND status != 'cancelled'
       ), 0) <= ?`,
      [lineId, nextLineState.shipped_qty]
    );

    const statements = [
      orderStatusGuardStatement,
      unreturnedShippedGuardStatement,
      buildGuardedLineProjectionStatement(this.db, line, nextLineState, timestamp, {
        guardUnship: true,
      }),
      buildPreviousWriteAssertionStatement(this.db),
      buildShipmentLedgerStatement(this.db, this.uuid, {
        orderId,
        lineId,
        variantId: line.variant_id,
        actionType: 'unshipped',
        quantity,
        actorName: options.actorName || null,
        note: normalizeLedgerNote(payload?.note),
        timestamp,
      }),
      ...unifiedUnshipStatements,
      buildOrderTouchStatement(this.db, orderId, timestamp),
      ...buildOutboxStatements(this.domainOutboxRepo, this.uuid, {
        order: line,
        orderId,
        lineId,
        action: 'unship',
        quantity,
        nextLineState,
        timestamp,
        actorName: options.actorName || null,
      }),
    ];

    const nextOnHand = toNonNegativeInt(inventory.on_hand) + quantity;
    const nextReserved = toNonNegativeInt(inventory.reserved) + restoreReservedQty;
    const nextInventory = {
      variant_id: line.variant_id,
      on_hand: nextOnHand,
      reserved: nextReserved,
      available: Math.max(nextOnHand - nextReserved, 0),
    };

    return {
      statements,
      conflictMessage: 'order line was modified concurrently',
      variantId: line.variant_id,
      refreshProjections: true,
      result: buildCommandResult({
        orderId,
        lineId,
        action: 'unship',
        quantity,
        nextLineState,
        inventory: nextInventory,
      }),
    };
  }

  async unshipLine(orderId, lineId, payload = {}, options = {}) {
    const prepared = await this.prepareUnshipLine(orderId, lineId, payload, options);
    await runGuardedBatch(this.db, prepared.statements, prepared.conflictMessage);
    await this.refreshInventoryProjections(prepared.variantId);
    return prepared.result;
  }

  async prepareReturnLine(orderId, lineId, payload = {}, options = {}) {
    const line = await this.requireOrderLine(orderId, lineId);
    const quantity = parsePositiveLineCommandQuantity(payload);
    const reason = parseReturnReason(payload?.reason);
    assertVariantBacked(line);
    assertReturnAllowed(line);

    const returnedQty = await queryReturnedQuantity(this.db, lineId);
    const currentShipped = toNonNegativeInt(line.shipped_qty);
    const returnableQty = Math.max(currentShipped - returnedQty, 0);
    if (quantity > returnableQty) {
      throw new BadRequestError(
        `return quantity exceeds shipped returnable quantity: ${returnableQty}`
      );
    }

    const inventory = await queryInventoryBalance(this.db, line.variant_id);
    const timestamp = this.now();
    const nextReturnedQty = returnedQty + quantity;
    const nextLineState = buildNextLineState(line);
    const returnId = this.uuid();

    const restock = await this.inventoryService.buildMutationStatements({
      type: 'order_return_restock',
      variantId: line.variant_id,
      quantityDelta: quantity,
      orderId,
      orderLineId: lineId,
      referenceType: 'order',
      referenceId: orderId,
      metadata: {
        action: 'return',
        actorId: options.actorId || null,
        actorName: options.actorName || null,
        orderReturnId: returnId,
      },
    });

    const statements = [
      this.db
        .prepare(
          `INSERT INTO order_returns (
             id, order_id, order_line_id, variant_id, quantity, status, reason, note, created_by, created_at, updated_at
           )
           SELECT ?, ?, ?, ?, ?, 'restocked', ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1
             FROM orders o
             WHERE o.id = ?
               AND o.archived_at IS NULL
               AND (
                 o.status = 'fulfilled'
                 OR o.delivery_status IN ('delivered', 'partially_returned', 'returned')
               )
           )
           AND (
             SELECT COALESCE(SUM(quantity), 0)
             FROM order_returns
             WHERE order_line_id = ? AND status != 'cancelled'
           ) + ? <= COALESCE(
             (SELECT shipped_qty FROM order_lines WHERE id = ? AND order_id = ?),
             0
           )`
        )
        .bind(
          returnId,
          orderId,
          lineId,
          line.variant_id,
          quantity,
          reason,
          payload?.note || '',
          options.actorName || null,
          timestamp,
          timestamp,
          orderId,
          lineId,
          quantity,
          lineId,
          orderId
        ),
      buildPreviousWriteAssertionStatement(this.db),
      buildOrderDeliveryStatusRecomputeStatement(this.db, orderId, timestamp),
      buildPreviousWriteAssertionStatement(this.db),
      ...(restock?.statements || []),
      ...buildOutboxStatements(this.domainOutboxRepo, this.uuid, {
        order: line,
        orderId,
        lineId,
        action: 'return',
        quantity,
        nextLineState,
        returnedQtyAfter: nextReturnedQty,
        timestamp,
        actorName: options.actorName || null,
      }),
    ];

    const nextOnHand = toNonNegativeInt(inventory.on_hand) + quantity;
    const nextReserved = toNonNegativeInt(inventory.reserved);
    const nextInventory = {
      variant_id: line.variant_id,
      on_hand: nextOnHand,
      reserved: nextReserved,
      available: Math.max(nextOnHand - nextReserved, 0),
    };

    return {
      statements,
      conflictMessage: 'order was modified concurrently',
      variantId: line.variant_id,
      refreshProjections: true,
      result: buildCommandResult({
        orderId,
        lineId,
        action: 'return',
        quantity,
        nextLineState,
        returnedQtyAfter: nextReturnedQty,
        inventory: nextInventory,
      }),
    };
  }

  async returnLine(orderId, lineId, payload = {}, options = {}) {
    const prepared = await this.prepareReturnLine(orderId, lineId, payload, options);
    await runGuardedBatch(this.db, prepared.statements, prepared.conflictMessage);
    await this.refreshInventoryProjections(prepared.variantId);
    return prepared.result;
  }

  /**
   * 冲正退货（ORD-06）：将已入账的 restocked 退货整单作废——
   * 禁止作废/驳回订单冲正退货；冲正后依据 delivered_at 精确恢复 delivery_status，不伪造已签收。
   */
  async prepareCancelReturn(orderId, lineId, returnId, options = {}) {
    const line = await this.requireOrderLine(orderId, lineId);
    assertVariantBacked(line);
    assertCancelReturnAllowed(line);

    const returnRecord = await queryOrderReturn(this.db, orderId, lineId, returnId);
    if (!returnRecord) {
      throw new BadRequestError(`退货记录不存在: ${returnId}`);
    }
    if (returnRecord.status !== 'restocked') {
      throw new BadRequestError(`仅 restocked 状态的退货可冲正，当前状态: ${returnRecord.status}`);
    }
    const quantity = toNonNegativeInt(returnRecord.quantity);
    if (quantity <= 0) {
      throw new BadRequestError('退货记录数量无效，无法冲正');
    }

    const inventory = await queryInventoryBalance(this.db, line.variant_id);
    if (quantity > toNonNegativeInt(inventory.on_hand)) {
      throw new BadRequestError(
        `当前库存不足以冲正退货（需扣回 ${quantity} 件，现有 ${inventory.on_hand} 件）`
      );
    }
    const activeAllocations = await queryActiveAllocationsQuantity(this.db, line.variant_id);
    if (toNonNegativeInt(inventory.on_hand) - quantity < activeAllocations) {
      throw new BadRequestError(
        `当前可扣减库存不足以冲正退货（现有 ${inventory.on_hand} 件，其中 ${activeAllocations} 件已被活跃订单硬分配锁定，需扣回 ${quantity} 件）`
      );
    }

    const timestamp = this.now();
    const nextReturnedQty = Math.max(
      (await queryReturnedQuantity(this.db, lineId)) - quantity,
      0
    );
    const nextLineState = buildNextLineState(line);

    const reversal = await this.inventoryService.buildMutationStatements({
      type: 'inventory_adjusted_reversal',
      variantId: line.variant_id,
      quantityDelta: -quantity,
      orderId,
      orderLineId: lineId,
      referenceType: 'order_return',
      referenceId: returnId,
      metadata: {
        action: 'return_cancel',
        actorId: options.actorId || null,
        actorName: options.actorName || null,
        orderReturnId: returnId,
      },
    });
    const reversalStatements = Array.isArray(reversal?.statements) ? reversal.statements : [];
    const hasAllocationLowerBoundGuard = reversalStatements.some((stmt) =>
      String(stmt?.sql || stmt?._sql || '').includes('order_line_allocations')
    );

    const statements = [
      this.db
        .prepare(
          `UPDATE order_returns
           SET status = 'cancelled', updated_at = ?
           WHERE id = ?
             AND order_id = ?
             AND order_line_id = ?
             AND status = 'restocked'
             AND EXISTS (
               SELECT 1 FROM orders o
               WHERE o.id = order_returns.order_id
                 AND o.archived_at IS NULL
                 AND o.status NOT IN ('void', 'rejected')
             )`
        )
        .bind(timestamp, returnId, orderId, lineId),
      buildPreviousWriteAssertionStatement(this.db),
      buildOrderDeliveryStatusRecomputeStatement(this.db, orderId, timestamp),
      buildPreviousWriteAssertionStatement(this.db),
      ...reversalStatements,
      ...(hasAllocationLowerBoundGuard
        ? []
        : [
            buildHardAllocationLowerBoundAssertionStatement(this.db, {
              variantId: line.variant_id,
              afterBalanceUpdated: true,
            }),
          ]),
      ...buildOutboxStatements(this.domainOutboxRepo, this.uuid, {
        order: line,
        orderId,
        lineId,
        action: 'return_cancel',
        quantity,
        nextLineState,
        returnedQtyAfter: nextReturnedQty,
        timestamp,
        actorName: options.actorName || null,
      }),
    ];

    const nextOnHand = Math.max(toNonNegativeInt(inventory.on_hand) - quantity, 0);
    const nextReserved = toNonNegativeInt(inventory.reserved);
    const nextInventory = {
      variant_id: line.variant_id,
      on_hand: nextOnHand,
      reserved: nextReserved,
      available: Math.max(nextOnHand - nextReserved, 0),
    };

    return {
      statements,
      conflictMessage: 'order was modified concurrently or stock fell below active allocations',
      variantId: line.variant_id,
      refreshProjections: true,
      result: buildCommandResult({
        orderId,
        lineId,
        action: 'return_cancel',
        quantity,
        nextLineState,
        returnedQtyAfter: nextReturnedQty,
        inventory: nextInventory,
      }),
    };
  }

  async cancelReturn(orderId, lineId, returnId, options = {}) {
    const prepared = await this.prepareCancelReturn(orderId, lineId, returnId, options);
    await runGuardedBatch(this.db, prepared.statements, prepared.conflictMessage);
    await this.refreshInventoryProjections(prepared.variantId);
    return prepared.result;
  }
}
