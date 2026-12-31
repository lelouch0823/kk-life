/**
 * 订单命令编排服务 (OrderCommandService · ORD-02 / ORD-04 / ORD-07 / ORD-09 / ORD-10)
 * ===================================================================================
 *
 * 从 `routes/manage/orders/create.js` 与 `detail/mutations.js` 抽离重编排逻辑，
 * 将管理端建单与编辑订单收敛为单一原子 D1 Batch（可无缝嵌入 `runIdempotentCommand.prepareAtomicBatch`）：
 * 1. 管理端建单：`orders` + `order_lines` + `order_payloads` + `order_files` + `order_timeline`
 *    + 初始 `DemandService` 预留 + `order_created_by_admin` Outbox + 幂等 `finalizeStatement` 单批原子提交；
 *    彻底废除 `create.js` 150 行自定义幂等状态机与 `partialResult` 半成功恢复复杂度；
 * 2. 管理端编辑：`prepareUpdateCompositeStatements`（带 `expectedCurrentStatus`、聚合不变量守卫与金额覆款断言）
 *    + `DemandService` 净差额同步 + `order_timeline` + `order_updated_by_admin`（携带 `variant_ids`/`previous_variant_ids`，
 *    修复 ORD-09 全库变体快照失效风暴）+ 幂等 `finalizeStatement` 单批原子提交。
 *
 * @module services/OrderCommandService
 */

import { generateId, generateOrderNo, now } from '../api/utils/id.js';
import { MSG, ORDER_STATUSES } from '../_shared/utils.js';
import {
  canTransitionOrderStatus,
  normalizeOrderStatus,
} from '../../shared/utils/order-state-machine.js';
import { BadRequestError } from '../lib/hono/errors.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import {
  validateProductVariantBinding,
  validateProductVariantBindingsBatch,
} from '../api/utils/validation.js';
import { buildOrderBindingSnapshot } from '../api/utils/order-binding-snapshot.js';
import {
  buildOrderDemandSyncTransitionsByLines,
  collectAffectedVariantIds,
  normalizeLinesForNextStatus,
} from '../api/utils/order-demand-sync.js';
import { OrderTimelineRepository } from '../repositories/OrderTimelineRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { DOMAIN_EVENT_CATALOG } from './DomainEventCatalog.js';
import { DemandService } from './DemandService.js';
import {
  buildBoundedPreorderVisualTriageBundle,
  buildOrderUpdateVisualTriageStatements,
} from './preorder-triage/preorder-triage-events.js';
import { OrderCreationService } from './OrderCreationService.js';
import {
  assertSingleBatchAtomicity,
  mapUpdateCompositeBatchError,
  prepareCreateStatements,
  prepareUpdateCompositeStatements,
} from '../repositories/order/mutations.js';
import {
  normalizeUnitPrice,
} from '../repositories/order/mutation-helpers.js';
import { normalizeInventoryWriteError } from './_shared/inventory-write-statements.js';

function buildOutboxEventRecords(events = [], { timestamp, commandId, correlationId, uuidFn }) {
  const effectiveCommandId = commandId || uuidFn();
  const effectiveCorrelationId = correlationId || effectiveCommandId;
  return events.map((event, index) => ({
    id: uuidFn(),
    command_id: effectiveCommandId,
    sequence_in_command: index + 1,
    event_type: event.event_type,
    event_version: 1,
    aggregate_type: event.aggregate_type,
    aggregate_id: event.aggregate_id,
    correlation_id: effectiveCorrelationId,
    causation_id: effectiveCommandId,
    idempotency_key: `${effectiveCommandId}:${event.aggregate_id}:${event.event_type}:${index + 1}`,
    payload_json: JSON.stringify(event.payload || {}),
    occurred_at: timestamp,
  }));
}

async function detectOrderFileChanges(db, orderId, newFileIds) {
  if (!Array.isArray(newFileIds)) {
    return { hasChanges: false, oldFileIds: [], newFileIds: [] };
  }
  const { results: oldFiles = [] } = await db
    .prepare('SELECT file_id FROM order_files WHERE order_id = ? ORDER BY sort_order')
    .bind(orderId)
    .all();
  const oldFileIds = oldFiles.map((f) => f.file_id);
  const hasChanges = JSON.stringify(newFileIds) !== JSON.stringify(oldFileIds);
  return { hasChanges, oldFileIds, newFileIds };
}

function serializeTimelineFieldValue(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function areFieldValuesEqual(left, right) {
  if (left === right) return true;
  if (left == null || right == null) return false;
  if (typeof left === 'object' || typeof right === 'object') {
    return serializeTimelineFieldValue(left) === serializeTimelineFieldValue(right);
  }
  return false;
}

function detectFieldChanges(baselineData = {}, updates = {}, allowedFields = []) {
  const newData = { ...baselineData };
  const fieldChanges = [];
  let hasChanges = false;

  for (const field of allowedFields) {
    if (updates[field] !== undefined && !areFieldValuesEqual(updates[field], baselineData[field])) {
      fieldChanges.push({
        fieldName: field,
        oldValue: serializeTimelineFieldValue(baselineData[field]),
        newValue: serializeTimelineFieldValue(updates[field]),
      });
      newData[field] = updates[field];
      hasChanges = true;
    }
  }

  return { newData, hasChanges, fieldChanges };
}

export class OrderCommandService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || now;
    this.uuid = deps.uuid || generateId;
    this.timelineRepo = deps.timelineRepo || new OrderTimelineRepository(db);
    this.demandService = deps.demandService || new DemandService(db);
    this.creationService =
      deps.creationService || new OrderCreationService(db, { demandService: this.demandService });
    this.domainOutboxRepo =
      deps.domainOutboxRepo ||
      new DomainOutboxRepository(db, {
        now: this.now,
        uuid: this.uuid,
      });
  }

  /**
   * 预校验管理端建单入参、商品/变体绑定与单价规则（在进入幂等预留前执行，避免纯参数错误污染幂等键）。
   */
  async validateManagedOrderCreateInput(body = {}) {
    const rawLines = Array.isArray(body.lines) ? body.lines.filter(Boolean) : [];
    if ((!body.productName && rawLines.length === 0) || !body.salespersonId) {
      throw new BadRequestError('Product Name and Salesperson are required');
    }

    if (body.status && !ORDER_STATUSES.includes(body.status)) {
      throw new BadRequestError(MSG.ORDER.INVALID_STATUS);
    }
    if (body.status) {
      const normalizedStatus = normalizeOrderStatus(body.status);
      if (normalizedStatus !== 'pending' && !canTransitionOrderStatus('pending', normalizedStatus)) {
        throw new BadRequestError(MSG.ORDER.INVALID_STATUS);
      }
    }

    const normalizedLines = rawLines.map((line) => {
      const unitPrice = normalizeUnitPrice(line.unitPrice);
      if ((line.variantId ?? null) && unitPrice !== null) {
        throw new BadRequestError('绑定变体的行价格以变体售价为准，请勿提交 unitPrice');
      }
      return {
        name: String(line.name || line.productName || '').trim(),
        brand: String(line.brand || '').trim(),
        category: String(line.category || '').trim(),
        series: String(line.series || '').trim(),
        sku: String(line.sku || '').trim(),
        size: String(line.size || '').trim(),
        color: String(line.color || '').trim(),
        material: String(line.material || '').trim(),
        remark: String(line.remark || '').trim(),
        deadline: String(line.deadline || '').trim(),
        quantity: Math.max(1, Math.trunc(Number(line.quantity || 1))),
        productId: line.productId || null,
        variantId: line.variantId ?? null,
        unitPrice,
      };
    });

    if (normalizedLines.length === 0) {
      const topUnitPrice = normalizeUnitPrice(body.unitPrice);
      if ((body.variantId ?? null) && topUnitPrice !== null) {
        throw new BadRequestError('绑定变体的行价格以变体售价为准，请勿提交 unitPrice');
      }
    }

    const batchBindings = await validateProductVariantBindingsBatch(
      this.db,
      [
        ...normalizedLines.map((line) => ({
          productId: line.productId || null,
          variantId: line.variantId ?? null,
        })),
        {
          productId: normalizedLines[0]?.productId || body.productId || null,
          variantId: normalizedLines[0]?.variantId ?? body.variantId ?? null,
        },
      ],
      { checkActive: true }
    );
    const lineBindings = batchBindings.slice(0, normalizedLines.length);
    const primaryBinding = batchBindings[batchBindings.length - 1];

    const hydratedLines = normalizedLines.map((line, index) => {
      const binding = lineBindings[index];
      const boundSnapshot = buildOrderBindingSnapshot({
        product: binding.product,
        variant: binding.variant,
        fallback: line,
      });
      return {
        ...line,
        name: boundSnapshot.name,
        brand: boundSnapshot.brand,
        category: boundSnapshot.category,
        series: boundSnapshot.series,
        sku: boundSnapshot.sku,
        size: boundSnapshot.size,
        color: boundSnapshot.color,
        material: boundSnapshot.material,
        productId: binding.normalizedProductId,
        variantId: binding.normalizedVariantId,
      };
    });

    const primaryLine = hydratedLines[0] || null;
    const boundSnapshot = buildOrderBindingSnapshot({
      product: primaryBinding.product,
      variant: primaryBinding.variant,
      fallback: primaryLine || {
        name: body.productName,
        brand: body.brand,
        category: body.category,
        series: body.series,
        sku: body.sku,
        size: body.size,
        color: body.color,
        material: body.material,
      },
    });
    const totalQuantity =
      hydratedLines.length > 0
        ? hydratedLines.reduce((sum, line) => sum + line.quantity, 0)
        : Math.max(1, Math.trunc(Number(body.quantity || 1)));

    // ORD-10：传统单行（省略 lines，仅传 productId/variantId）与单行 lines 同样回填主图
    const boundSingleLine =
      hydratedLines.length <= 1 &&
      Boolean(primaryBinding?.normalizedVariantId || primaryLine?.productId || body.productId);
    const resolvedMainImageId = boundSingleLine
      ? await this.creationService.resolveBoundMainImageFileId({
          variantId: primaryBinding?.normalizedVariantId ?? null,
          productId: primaryLine?.productId || body.productId || null,
        })
      : null;

    return {
      hydratedLines,
      primaryLine,
      primaryBinding,
      boundSnapshot,
      totalQuantity,
      nextStatus: normalizeOrderStatus(body.status || 'pending') || 'pending',
      resolvedMainImageId,
    };
  }

  /**
   * 准备管理端建单的单一原子批处理语句（含 orders + order_lines + payload + files + timeline + demand + outbox）。
   */
  async prepareManagedOrderCreateBatch(
    body,
    user = {},
    {
      validated = null,
      storeId = null,
      commandId = null,
      correlationId = null,
      extraStatementSlots = 2,
    } = {}
  ) {
    const preparedInput = validated || (await this.validateManagedOrderCreateInput(body));
    const {
      hydratedLines,
      primaryLine,
      primaryBinding,
      boundSnapshot,
      totalQuantity,
      nextStatus,
      resolvedMainImageId,
    } = preparedInput;

    const orderId = this.uuid();
    const orderNo = generateOrderNo();
    const timestamp = this.now();
    const fileIds = Array.isArray(body.fileIds) ? body.fileIds.filter(Boolean) : [];
    const effectiveStoreId = storeId || body.storeId || null;

    const createPrepared = await prepareCreateStatements(this.db, this.timelineRepo, {
      id: orderId,
      orderNo,
      salespersonId: body.salespersonId,
      customerId: body.customerId || null,
      ...(effectiveStoreId ? { storeId: effectiveStoreId } : {}),
      data: {
        name: boundSnapshot.name,
        brand: boundSnapshot.brand,
        category: boundSnapshot.category,
        series: boundSnapshot.series,
        sku: boundSnapshot.sku,
        size: boundSnapshot.size,
        color: boundSnapshot.color,
        material: boundSnapshot.material,
        remark: body.remark || '',
        deadline: body.deadline || '',
        ...(hydratedLines.length === 0 && body.unitPrice !== undefined
          ? { unitPrice: normalizeUnitPrice(body.unitPrice) }
          : {}),
      },
      quantity: totalQuantity,
      status: nextStatus,
      productId: hydratedLines.length > 1 ? null : primaryLine?.productId || body.productId || null,
      variantId: hydratedLines.length > 1 ? null : (primaryBinding?.normalizedVariantId ?? null),
      lines: hydratedLines,
      mainImageId: fileIds[0] || resolvedMainImageId || null,
      fileIds,
      timestamp,
      timeline: {
        actionType: 'created',
        actorType: 'admin',
        actorId: user?.id || 'admin',
        actorName: user?.name || 'Admin',
        comment: 'Admin created order',
      },
    });

    const demandTransitions = buildOrderDemandSyncTransitionsByLines({
      orderId,
      previousStatus: null,
      nextStatus: createPrepared.normalizedStatus,
      previousLines: [],
      nextLines: createPrepared.normalizedLines,
      previousFallback: {},
      nextFallback: {
        productId:
          createPrepared.normalizedLines.length === 1
            ? createPrepared.primaryLine?.productId || null
            : null,
        variantId:
          createPrepared.normalizedLines.length === 1
            ? createPrepared.primaryLine?.variantId || null
            : null,
        quantity: createPrepared.normalizedQuantity,
      },
    });
    const { statements: demandStatements, affectedVariantIds: demandVariantIds } =
      this.demandService.buildSyncStatements(demandTransitions, { timestamp });
    const boundVariantIds = collectAffectedVariantIds({
      nextLines: createPrepared.normalizedLines,
      nextVariantId:
        createPrepared.normalizedLines.length === 1
          ? createPrepared.primaryLine?.variantId || null
          : null,
    });
    const affectedVariantIds = [...new Set([...boundVariantIds, ...demandVariantIds])];

    const outboxRecords = buildOutboxEventRecords(
      [
        {
          event_type: 'order_created_by_admin',
          aggregate_type: 'order',
          aggregate_id: orderId,
          payload: {
            order_id: orderId,
            order_no: orderNo,
            salesperson_id: body.salespersonId,
            actor_name: user?.name || 'Admin',
            variant_ids: affectedVariantIds,
          },
        },
      ],
      { timestamp, commandId, correlationId, uuidFn: this.uuid }
    );
    const outboxStatements = this.domainOutboxRepo.buildInsertStatements(
      outboxRecords,
      (event) => DOMAIN_EVENT_CATALOG?.[event.event_type]?.consumers || []
    );

    const baseStatements = [
      ...createPrepared.statements,
      ...demandStatements,
      ...outboxStatements,
    ];
    // 阶段二：管理端代客录入的无标实拍图预订单同样在单批内触发视觉归并
    const triageBundle = buildBoundedPreorderVisualTriageBundle(this.db, {
      orderId,
      orderNo,
      storeId: effectiveStoreId,
      normalizedLines: createPrepared.normalizedLines,
      mainImageId: fileIds[0] || resolvedMainImageId || null,
      fileIds,
      timestamp,
      commandId,
      correlationId,
      triggerSource: 'admin_create',
      maxStatementBudget: Math.max(0, D1_MAX_BATCH_SIZE - (baseStatements.length + extraStatementSlots)),
      uuidFn: this.uuid,
    });
    const statements = [...baseStatements, ...triageBundle.statements];
    assertSingleBatchAtomicity(statements.length + extraStatementSlots, '订单创建');

    return {
      statements,
      responseBody: {
        success: true,
        data: {
          id: orderId,
          orderNo,
          salespersonId: body.salespersonId,
        },
      },
      orderId,
      orderNo,
      salespersonId: body.salespersonId,
      fileIds,
      affectedVariantIds,
      timestamp,
    };
  }

  /**
   * 准备管理端订单更新（PATCH /:id）的单一原子批处理语句。
   */
  async prepareManagedOrderUpdateBatch({
    order,
    finalUpdates,
    normalizedLines = null,
    fileIds = undefined,
    payloadProductId = undefined,
    normalizedVariantId = undefined,
    hasUnitPricePayload = false,
    unitPrice = undefined,
    allowedFields = [],
    actor = { type: 'admin', id: 'admin', name: 'Admin' },
    reason = 'Admin Update',
    salespersonId = null,
    salespersonIdUpdate = undefined,
    enforceSalesFileScope = false,
    forceStatusTransition = false,
    expectedUpdatedAt = undefined,
    commandId = null,
    correlationId = null,
    extraStatementSlots = 2,
  }) {
    const orderId = order.id;
    const timestamp = this.now();
    const currentStatus = normalizeOrderStatus(order.status) || order.status;
    const baselineData = { ...(order.currentData || {}), status: currentStatus };

    const {
      newData,
      hasChanges: dataChanged,
      fieldChanges,
    } = detectFieldChanges(baselineData, finalUpdates || {}, allowedFields);

    const fileChange = await detectOrderFileChanges(this.db, orderId, fileIds);
    const filesChanged = fileChange.hasChanges;

    const productIdChanged =
      payloadProductId !== undefined && payloadProductId !== order.productId;
    const variantIdChanged =
      normalizedVariantId !== undefined && normalizedVariantId !== order.variantId;
    const salespersonIdChanged =
      salespersonIdUpdate !== undefined && salespersonIdUpdate !== order.salespersonId;
    const requestedNextStatus =
      finalUpdates?.status !== undefined
        ? normalizeOrderStatus(finalUpdates.status) || finalUpdates.status
        : undefined;
    const statusChanged =
      requestedNextStatus !== undefined && requestedNextStatus !== currentStatus;

    const explicitLinesProvided = Array.isArray(finalUpdates?.lines);
    const hasMutations =
      dataChanged ||
      explicitLinesProvided ||
      filesChanged ||
      productIdChanged ||
      variantIdChanged ||
      salespersonIdChanged ||
      statusChanged;

    if (!hasMutations) {
      return {
        hasMutations: false,
        statements: [],
        filesChanged: false,
        newFileIds: [],
        affectedVariantIds: [],
        nextStatus: currentStatus,
      };
    }

    const compositePrepared = await prepareUpdateCompositeStatements(this.db, {
      id: orderId,
      actorType: actor.type === 'admin' ? 'admin' : 'sales',
      newData: explicitLinesProvided ? { ...newData, lines: finalUpdates.lines } : newData,
      explicitLineMutation: finalUpdates?.lines !== undefined,
      productId: payloadProductId,
      variantId: normalizedVariantId,
      unitPrice: hasUnitPricePayload ? unitPrice : undefined,
      salespersonId: salespersonIdUpdate,
      scopeSalespersonId: salespersonId,
      enforceSalesFileScope: Boolean(enforceSalesFileScope),
      status: statusChanged ? requestedNextStatus : undefined,
      expectedCurrentStatus: currentStatus,
      fileIds: filesChanged ? fileChange.newFileIds : undefined,
      forceStatusTransition: Boolean(forceStatusTransition),
      expectedUpdatedAt,
      timestamp,
    });

    const nextStatus = statusChanged ? requestedNextStatus : currentStatus;
    // 带状态流转的编辑必须使用仓储同批校验的明细；空数组表示旧订单确实无行。
    const previousLines = compositePrepared.demandLines ?? (Array.isArray(order.lines) ? order.lines : []);
    const previousVariantId = statusChanged ? compositePrepared.currentOrder.variant_id : order.variantId;
    const previousQuantity = statusChanged ? compositePrepared.currentOrder.quantity : order.quantity;
    const nextVariantId =
      normalizedVariantId !== undefined ? normalizedVariantId : previousVariantId;
    const nextQuantity =
      compositePrepared.effectiveQuantity !== undefined
        ? compositePrepared.effectiveQuantity
        : previousQuantity;

    const rawNextLinesForDemand = compositePrepared.hasExplicitLines
      ? compositePrepared.normalizedLines
      : previousLines.length > 1
        ? previousLines
        : previousLines.length === 1
          ? [
              {
                ...previousLines[0],
                productId:
                  payloadProductId !== undefined ? payloadProductId : previousLines[0].productId,
                product_id:
                  payloadProductId !== undefined ? payloadProductId : previousLines[0].product_id,
                variantId:
                  normalizedVariantId !== undefined
                    ? normalizedVariantId
                    : previousLines[0].variantId,
                variant_id:
                  normalizedVariantId !== undefined
                    ? normalizedVariantId
                    : previousLines[0].variant_id,
                ...(compositePrepared.effectiveQuantity !== undefined
                  ? {
                      quantity: compositePrepared.effectiveQuantity,
                      orderedQuantity: compositePrepared.effectiveQuantity,
                      ordered_qty: compositePrepared.effectiveQuantity,
                    }
                  : {}),
              },
            ]
          : [];
    const nextLinesForDemand = normalizeLinesForNextStatus(rawNextLinesForDemand, nextStatus);

    const existingReservations =
      typeof this.demandService.queryOrderLineReservationsByOrderIds === 'function'
        ? (await this.demandService.queryOrderLineReservationsByOrderIds([orderId])).get(orderId) || []
        : [];
    let demandStatements = [];
    if (typeof this.demandService.buildOrderLineReservationSyncStatements === 'function') {
      const builtDemand = this.demandService.buildOrderLineReservationSyncStatements({
        orderId,
        previousStatus: currentStatus,
        nextStatus,
        previousLines,
        nextLines: nextLinesForDemand,
        existingReservations,
        previousFallback: {
          productId: order.productId,
          variantId: previousVariantId,
          quantity: previousQuantity,
        },
        nextFallback: {
          productId: payloadProductId !== undefined ? payloadProductId : order.productId,
          variantId: nextVariantId,
          quantity: nextQuantity,
        },
        linesRewritten: Boolean(compositePrepared.hasExplicitLines),
        timestamp,
      });
      demandStatements = builtDemand.statements;
    } else {
      const demandTransitions = buildOrderDemandSyncTransitionsByLines({
        orderId,
        previousStatus: currentStatus,
        nextStatus,
        previousLines,
        nextLines: nextLinesForDemand,
        previousFallback: {
          productId: order.productId,
          variantId: previousVariantId,
          quantity: previousQuantity,
        },
        nextFallback: {
          productId: payloadProductId !== undefined ? payloadProductId : order.productId,
          variantId: nextVariantId,
          quantity: nextQuantity,
        },
      });
      demandStatements = this.demandService.buildSyncStatements(demandTransitions, { timestamp })
        .statements;
    }

    const previousVariantIds = collectAffectedVariantIds({
      previousLines,
      previousVariantId,
    });
    const nextVariantIds = collectAffectedVariantIds({
      nextLines: nextLinesForDemand,
      nextVariantId,
    });
    const affectedVariantIds = [...new Set([...previousVariantIds, ...nextVariantIds])];

    const timelineStatements = [];
    for (const change of fieldChanges) {
      const stmt = this.timelineRepo.createInsertStatement(orderId, {
        actionType: 'field_updated',
        actorType: actor.type,
        actorId: actor.id,
        actorName: actor.name,
        fieldName: change.fieldName,
        oldValue: change.oldValue,
        newValue: change.newValue,
        reason: reason || '',
      });
      if (stmt) timelineStatements.push(stmt);
    }
    if (filesChanged) {
      const stmt = this.timelineRepo.createInsertStatement(orderId, {
        actionType: 'field_updated',
        fieldName: 'files',
        actorType: actor.type,
        actorId: actor.id,
        actorName: actor.name,
        oldValue: `${fileChange.oldFileIds.length} ${MSG.ORDER.IMAGES}`,
        newValue: `${fileChange.newFileIds.length} ${MSG.ORDER.IMAGES}`,
        reason: reason || '',
      });
      if (stmt) timelineStatements.push(stmt);
    }

    const outboxRecords = buildOutboxEventRecords(
      [
        {
          event_type: actor.type === 'admin' ? 'order_updated_by_admin' : 'order_updated_by_sales',
          aggregate_type: 'order',
          aggregate_id: orderId,
          payload: {
            order_id: orderId,
            order_no: order.orderNo,
            salesperson_id: salespersonId || null,
            actor_name: actor.name || '',
            change_count: Object.keys(finalUpdates || {}).length + (filesChanged ? 1 : 0),
            variant_ids: affectedVariantIds,
            previous_variant_ids: previousVariantIds,
            next_variant_ids: nextVariantIds,
          },
        },
      ],
      { timestamp, commandId, correlationId, uuidFn: this.uuid }
    );
    const outboxStatements = this.domainOutboxRepo.buildInsertStatements(
      outboxRecords,
      (event) => DOMAIN_EVENT_CATALOG?.[event.event_type]?.consumers || []
    );

    const baseStatements = [
      ...compositePrepared.statements,
      ...demandStatements,
      ...timelineStatements,
      ...outboxStatements,
    ];

    // 非显式明细编辑（改 variantId、附件 fileIds 等）同样同步视觉预审，清理已绑规格陈旧卡或为新换图重建检索
    const nextHeaderImageId = filesChanged
      ? fileChange.newFileIds?.[0] || null
      : order.mainImageId || order.main_image_id || null;
    const sourceLinesForTriage = compositePrepared.hasExplicitLines
      ? compositePrepared.normalizedLines
      : statusChanged
        ? nextLinesForDemand
        : rawNextLinesForDemand;
    const normalizedLinesForTriage = sourceLinesForTriage.map((line) => {
      let lineImage = null;
      if (compositePrepared.hasExplicitLines) {
        // 与 mutations.js prepareUpdateCompositeStatements 严格对齐：
        // 仅当 fileIds 实际变更（传入数组）时以 fileIds[0] 作为兜底；
        // fileIds === undefined（未变更）且行未带 mainImageId 时，落库 snapshot_image 为 NULL
        lineImage = filesChanged
          ? line.mainImageId || line.imageId || nextHeaderImageId || null
          : line.mainImageId || line.imageId || null;
      } else if (filesChanged && previousLines.length <= 1) {
        // 单兼容行在 syncCompatibilityOrderLineSnapshot 中会被同步为 fileIds[0]（清空附件则为 null）
        lineImage = nextHeaderImageId;
      } else {
        lineImage =
          line.mainImageId ||
          line.main_image_id ||
          line.snapshotImage ||
          line.snapshot_image ||
          nextHeaderImageId ||
          null;
      }
      const lineVariantId = line.variantId ?? line.variant_id ?? null;
      const lineDisplayStatus = line.displayStatus ?? line.display_status ?? null;
      const lineCancelledQty = line.cancelledQuantity ?? line.cancelled_qty ?? 0;
      return {
        id: line.id,
        variantId: lineVariantId,
        variant_id: lineVariantId,
        mainImageId: lineImage || null,
        imageId: lineImage || null,
        displayStatus: lineDisplayStatus,
        display_status: lineDisplayStatus,
        cancelledQuantity: lineCancelledQty,
        cancelled_qty: lineCancelledQty,
      };
    });

    const triageHeaderImageId =
      compositePrepared.hasExplicitLines && !filesChanged ? null : nextHeaderImageId;

    const triageSync = await buildOrderUpdateVisualTriageStatements(this.db, {
      orderId,
      orderNo: order.orderNo || order.order_no || '',
      storeId: order.storeId || order.store_id || null,
      normalizedLines: normalizedLinesForTriage,
      headerImageId: triageHeaderImageId,
      nowMs: timestamp,
      maxStatementBudget: Math.max(0, D1_MAX_BATCH_SIZE - baseStatements.length),
      extraStatementSlots,
      commandId,
      correlationId,
      uuidFn: this.uuid,
    });

    const statements = [
      ...compositePrepared.statements,
      ...demandStatements,
      ...triageSync.statements,
      ...timelineStatements,
      ...outboxStatements,
      ...triageSync.outboxStatements,
    ];
    assertSingleBatchAtomicity(statements.length + extraStatementSlots, '订单更新');

    return {
      hasMutations: true,
      statements,
      filesChanged,
      newFileIds: fileChange.newFileIds,
      affectedVariantIds,
      nextStatus,
      compositeMeta: {
        id: orderId,
        hasExplicitLines: compositePrepared.hasExplicitLines,
        effectiveVariantId: compositePrepared.effectiveVariantId,
        effectiveQuantity: compositePrepared.effectiveQuantity,
        mayReduceOrderAmount: compositePrepared.mayReduceOrderAmount,
        expectedUpdatedAt,
      },
      newData,
      normalizedLines,
    };
  }

  async mapUpdateBatchError(error, compositeMeta = {}) {
    const normalized = normalizeInventoryWriteError(error, '库存预留越限，操作已回滚');
    if (normalized !== error) {
      throw normalized;
    }
    await mapUpdateCompositeBatchError(this.db, error, compositeMeta);
  }
}

export async function validateAdminSingleBinding(db, productId, variantId) {
  return validateProductVariantBinding(db, productId, variantId, { checkActive: true });
}
