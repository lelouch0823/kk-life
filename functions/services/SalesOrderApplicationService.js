/**
 * 销售端订单应用服务 (SalesOrderApplicationService · ORD-04 / ORD-07 / ORD-08 / ORD-09 / ORD-10)
 * ============================================================================================
 *
 * 将重编排与 DTO 富化从 `routes/sales/orders.js` 下沉至应用服务层：
 * 1. 列表与详情富化（`enrichSalesOrderListItems` / `enrichSalesOrderDetail`，严格销售白名单，禁止暴露成本价）；
 * 2. 销售端建单（前置门店授权 + 非卖品校验 + 文件归属校验，再进入单批原子 D1 Batch，无缝嵌入 `runIdempotentCommand.prepareAtomicBatch`）；
 * 3. 销售端编辑（阻断多行单单行字段覆盖、`void`/`rejected` 重新打开为 `pending` 与字段修改单批原子提交、Outbox 携带 `variant_ids`）；
 * 4. 销售端作废（委托 `OrderStateTransitionService` 单批原子执行 CAS + 行取消 + 需求同步 + 终态分配释放 + 时间轴 + Outbox）；
 * 5. 销售端留言（单批原子 `archived_at IS NULL` 守卫 + 时间轴 + Outbox，消除归档 TOCTOU）。
 *
 * @module services/SalesOrderApplicationService
 */

import { generateId, generateOrderNo, now } from '../api/utils/id.js';
import { MSG } from '../_shared/utils.js';
import { BadRequestError, ConflictError, ForbiddenError } from '../lib/hono/errors.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import { chunkArray, executeAtomicBatch } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import { parseJsonObject } from '../api/utils/json.js';
import {
  buildOrderDemandSyncTransitionsByLines,
  collectAffectedVariantIds,
} from '../api/utils/order-demand-sync.js';
import { loadVariantReplenishmentMap } from '../lib/hono/routes/_shared/variant-replenishment.js';
import { OrderTimelineRepository } from '../repositories/OrderTimelineRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { DOMAIN_EVENT_CATALOG } from './DomainEventCatalog.js';
import { DemandService } from './DemandService.js';
import { OrderCreationService } from './OrderCreationService.js';
import { OrderCommandService } from './OrderCommandService.js';
import { OrderStateTransitionService } from './OrderStateTransitionService.js';
import {
  assertSingleBatchAtomicity,
  prepareCreateStatements,
} from '../repositories/order/mutations.js';
import { assertSalesScopedFileIds } from '../repositories/order/mutation-helpers.js';
import { buildBoundedPreorderVisualTriageBundle } from './preorder-triage/preorder-triage-events.js';

const SAFE_IN_CHUNK_SIZE = 80;

const SALES_EDITABLE_STATUSES = new Set(['pending', 'rejected', 'void']);
const MULTI_LINE_BLOCKED_SALES_FIELDS = Object.freeze([
  'name',
  'brand',
  'category',
  'series',
  'sku',
  'size',
  'color',
  'material',
  'quantity',
  'unitPrice',
]);

const SALES_FORBIDDEN_INTERNAL_ORDER_KEYS = new Set([
  'cost_price',
  'costPrice',
  'min_cost_price',
  'minCostPrice',
  'purchase_price',
  'purchasePrice',
  'suggested_purchase_price',
  'suggestedPurchasePrice',
  'supplier_name',
  'supplierName',
  'supplier_sku',
  'supplierSku',
]);

/**
 * 递归剥离订单快照（originalData / currentData）中可能混入的采购成本与供应商内部字段
 */
export function sanitizeSalesOrderPayloadData(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSalesOrderPayloadData(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const sanitized = {};
  for (const [key, itemValue] of Object.entries(value)) {
    if (SALES_FORBIDDEN_INTERNAL_ORDER_KEYS.has(key)) {
      continue;
    }
    sanitized[key] = sanitizeSalesOrderPayloadData(itemValue);
  }
  return sanitized;
}

function parseOptionalNonNegativeInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function buildSpecSummaryFromObject(specs = {}, fallbackOptions = null, dimensionNameMap = null) {
  const parts = [];
  for (const key of ['color', 'size', 'material']) {
    const val = String(specs?.[key] || '').trim();
    if (val) parts.push(val);
  }
  if (parts.length > 0) return parts.join(' / ');
  if (fallbackOptions && typeof fallbackOptions === 'object') {
    const optParts = Object.entries(fallbackOptions)
      .map(([rawKey, rawVal]) => {
        const val = String(rawVal || '').trim();
        if (!val) return '';
        const dimName = dimensionNameMap?.get(rawKey);
        return dimName ? `${dimName}:${val}` : val;
      })
      .filter(Boolean);
    if (optParts.length > 0) return optParts.join(' / ');
  }
  return '';
}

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

/**
 * 为销售端订单列表附加多商品摘要与实时现货快照（严格销售白名单，禁止暴露成本字段）
 */
export async function enrichSalesOrderListItems(db, items = []) {
  if (!db || !Array.isArray(items) || items.length === 0) return items;
  const orderIds = [...new Set(items.map((item) => item?.id).filter(Boolean))];
  if (orderIds.length === 0) return items;

  try {
    const linesByOrder = new Map();
    const variantIds = new Set();

    for (const chunk of chunkArray(orderIds, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT id, order_id, product_id, variant_id, snapshot_name, snapshot_sku, snapshot_specs, ordered_qty
           FROM order_lines
           WHERE order_id IN (${placeholders})
           ORDER BY created_at ASC`
        )
        .bind(...chunk)
        .all();

      for (const row of results || []) {
        if (!row?.order_id) continue;
        if (!linesByOrder.has(row.order_id)) linesByOrder.set(row.order_id, []);
        linesByOrder.get(row.order_id).push(row);
        if (row.variant_id) variantIds.add(row.variant_id);
      }
    }

    if (linesByOrder.size === 0) return items;

    const variantIdList = [...variantIds];
    const variantStockMap = new Map();
    for (const chunk of chunkArray(variantIdList, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT pv.id,
                  CASE
                    WHEN ib.variant_id IS NOT NULL THEN COALESCE(
                      ib.available,
                      MAX(COALESCE(ib.on_hand, 0) - COALESCE(ib.reserved, 0), 0)
                    )
                    ELSE COALESCE(pv.stock_quantity, 0)
                  END AS available_quantity
           FROM product_variants pv
           LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
           WHERE pv.id IN (${placeholders})`
        )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        if (!row?.id) continue;
        variantStockMap.set(row.id, Math.max(0, Math.trunc(Number(row.available_quantity || 0))));
      }
    }

    const replenishmentMap = await loadVariantReplenishmentMap(db, variantIdList);

    return items.map((item) => {
      const orderLines = linesByOrder.get(item.id) || [];
      if (orderLines.length === 0) {
        return {
          ...item,
          lineCount: 1,
          totalQuantity: Number(item.quantity || 1),
          linePreviews: [],
        };
      }

      const totalQuantity = orderLines.reduce(
        (sum, row) => sum + Math.max(0, Number(row.ordered_qty || 0)),
        0
      );
      const linePreviews = orderLines.slice(0, 3).map((row) => {
        const specs = parseJsonObject(row.snapshot_specs, {});
        const stockSnapshot = parseOptionalNonNegativeInt(specs?.stockSnapshot);
        const currentAvailableStock =
          row.variant_id && variantStockMap.has(row.variant_id)
            ? variantStockMap.get(row.variant_id)
            : null;
        const replenishmentQuantity = row.variant_id
          ? Number(replenishmentMap.get(row.variant_id)?.replenishment_quantity || 0)
          : 0;
        return {
          id: row.id,
          name: row.snapshot_name || '',
          sku: row.snapshot_sku || '',
          spec: buildSpecSummaryFromObject(specs),
          quantity: Math.max(0, Number(row.ordered_qty || 0)),
          productId: row.product_id || null,
          variantId: row.variant_id || null,
          stockSnapshot,
          currentAvailableStock,
          replenishmentQuantity,
        };
      });

      const primaryPreview = linePreviews[0] || null;
      return {
        ...item,
        lineCount: orderLines.length,
        totalQuantity: totalQuantity || Number(item.quantity || 1),
        linePreviews,
        primaryStockSnapshot: primaryPreview?.stockSnapshot ?? null,
        primaryCurrentStock: primaryPreview?.currentAvailableStock ?? null,
      };
    });
  } catch (error) {
    console.error('[SalesOrderApplicationService] enrichSalesOrderListItems failed:', error);
    return items;
  }
}

/**
 * 为销售端订单详情附加每行的 SKU、规格快照、下单时现货快照、实时现货与在途补货（严格销售白名单）
 */
export async function enrichSalesOrderDetail(db, order) {
  if (!order || typeof order !== 'object') return order;
  const baseOrder = {
    ...order,
    ...(order.originalData !== undefined
      ? { originalData: sanitizeSalesOrderPayloadData(order.originalData) }
      : {}),
    ...(order.currentData !== undefined
      ? { currentData: sanitizeSalesOrderPayloadData(order.currentData) }
      : {}),
  };
  if (!db || !Array.isArray(baseOrder.lines) || baseOrder.lines.length === 0) return baseOrder;

  try {
    const dbLineMap = new Map();
    const { results: rawDbLines } = await db
      .prepare(
        `SELECT id, snapshot_sku, snapshot_specs, snapshot_image
         FROM order_lines
         WHERE order_id = ?`
      )
      .bind(baseOrder.id)
      .all();
    for (const row of rawDbLines || []) {
      if (row?.id) dbLineMap.set(row.id, row);
    }

    const variantIds = [...new Set(baseOrder.lines.map((l) => l?.variantId).filter(Boolean))];
    const productIds = [...new Set(baseOrder.lines.map((l) => l?.productId).filter(Boolean))];
    const imageFileIds = new Set();

    const variantInfoMap = new Map();
    for (const chunk of chunkArray(variantIds, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT pv.id, pv.sku, pv.status, pv.options_values,
                  CASE
                    WHEN ib.variant_id IS NOT NULL THEN COALESCE(
                      ib.available,
                      MAX(COALESCE(ib.on_hand, 0) - COALESCE(ib.reserved, 0), 0)
                    )
                    ELSE COALESCE(pv.stock_quantity, 0)
                  END AS available_quantity
           FROM product_variants pv
           LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
           WHERE pv.id IN (${placeholders})`
        )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        if (!row?.id) continue;
        variantInfoMap.set(row.id, {
          sku: row.sku || '',
          status: row.status || null,
          options: parseJsonObject(row.options_values, {}),
          availableQuantity: Math.max(0, Math.trunc(Number(row.available_quantity || 0))),
        });
      }
    }

    const dimensionNameMap = new Map();
    for (const chunk of chunkArray(productIds, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(`SELECT id, name FROM product_dimensions WHERE product_id IN (${placeholders})`)
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        if (row?.id) dimensionNameMap.set(row.id, String(row.name || '').trim());
      }
    }

    const replenishmentMap = await loadVariantReplenishmentMap(db, variantIds);

    for (const line of baseOrder.lines) {
      const dbLine = dbLineMap.get(line.id);
      const imgId = dbLine?.snapshot_image || line.snapshotImage || null;
      if (imgId && !String(imgId).startsWith('/') && !String(imgId).startsWith('http')) {
        imageFileIds.add(imgId);
      }
    }

    const fileStorageKeyMap = new Map();
    for (const chunk of chunkArray([...imageFileIds], SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT id, storage_key FROM files
           WHERE id IN (${placeholders})
             AND is_deleted = 0`
        )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        if (row?.id && row?.storage_key) fileStorageKeyMap.set(row.id, row.storage_key);
      }
    }

    const payloadLines = Array.isArray(baseOrder.currentData?.lines)
      ? baseOrder.currentData.lines
      : [];

    const enrichedLines = baseOrder.lines.map((line, index) => {
      const dbLine = dbLineMap.get(line.id);
      const payloadLine = payloadLines[index] || {};
      const parsedSpecs = parseJsonObject(dbLine?.snapshot_specs, {});
      const liveVariant = line.variantId ? variantInfoMap.get(line.variantId) || null : null;
      const mergedSpecs = {
        brand: parsedSpecs.brand || payloadLine.brand || '',
        series: parsedSpecs.series || payloadLine.series || '',
        category: parsedSpecs.category || payloadLine.category || '',
        color: parsedSpecs.color || payloadLine.color || '',
        size: parsedSpecs.size || payloadLine.size || '',
        material: parsedSpecs.material || payloadLine.material || '',
        remark: parsedSpecs.remark || payloadLine.remark || '',
        deadline: parsedSpecs.deadline || payloadLine.deadline || '',
      };

      const stockSnapshot =
        parseOptionalNonNegativeInt(parsedSpecs.stockSnapshot) ??
        parseOptionalNonNegativeInt(payloadLine.stockSnapshot);

      const rawImg = dbLine?.snapshot_image || line.snapshotImage || null;
      let snapshotImageUrl = null;
      if (rawImg) {
        if (String(rawImg).startsWith('/') || String(rawImg).startsWith('http')) {
          snapshotImageUrl = String(rawImg);
        } else if (fileStorageKeyMap.has(rawImg)) {
          snapshotImageUrl = `/file/${fileStorageKeyMap.get(rawImg)}`;
        }
      }

      const sku = dbLine?.snapshot_sku || payloadLine.sku || liveVariant?.sku || '';
      const specSummary = buildSpecSummaryFromObject(
        mergedSpecs,
        liveVariant?.options,
        dimensionNameMap
      );
      const replenishmentQuantity = line.variantId
        ? Number(replenishmentMap.get(line.variantId)?.replenishment_quantity || 0)
        : 0;

      return {
        ...line,
        sku,
        brand: mergedSpecs.brand,
        specs: mergedSpecs,
        specSummary,
        stockSnapshot,
        currentAvailableStock: liveVariant ? liveVariant.availableQuantity : null,
        replenishmentQuantity,
        variantStatus: liveVariant ? liveVariant.status : null,
        snapshotImageUrl,
      };
    });

    return {
      ...baseOrder,
      lines: enrichedLines,
    };
  } catch (error) {
    console.error('[SalesOrderApplicationService] enrichSalesOrderDetail failed:', error);
    return baseOrder;
  }
}

export class SalesOrderApplicationService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || now;
    this.uuid = deps.uuid || generateId;
    this.timelineRepo = deps.timelineRepo || new OrderTimelineRepository(db);
    this.demandService = deps.demandService || new DemandService(db);
    this.creationService =
      deps.creationService || new OrderCreationService(db, { demandService: this.demandService });
    this.commandService =
      deps.commandService ||
      new OrderCommandService(db, {
        now: this.now,
        uuid: this.uuid,
        timelineRepo: this.timelineRepo,
        demandService: this.demandService,
        creationService: this.creationService,
      });
    this.transitionService =
      deps.transitionService ||
      new OrderStateTransitionService(db, {
        now: this.now,
        uuid: this.uuid,
        timelineRepo: this.timelineRepo,
        demandService: this.demandService,
      });
    this.domainOutboxRepo =
      deps.domainOutboxRepo ||
      new DomainOutboxRepository(db, {
        now: this.now,
        uuid: this.uuid,
      });
  }

  /**
   * 销售端建单前置校验（在幂等键写入前完成，避免无效输入、越权门店或非卖品污染 Idempotency-Key）。
   */
  async validateAndPrepareCreate(salesperson, data, { dataScope = null } = {}) {
    const hasAuthoritativeStoreScope = Array.isArray(salesperson.salesStoreIds);
    const allowedStoreIds = hasAuthoritativeStoreScope
      ? [...new Set(salesperson.salesStoreIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : salesperson.storeId
        ? [String(salesperson.storeId).trim()]
        : [];
    const isUnifiedAccount = Boolean(salesperson.isUnifiedUser || salesperson.isUnified);
    const isGlobalSalesWriter = Boolean(
      salesperson.isGlobalSales || dataScope?.isGlobalWrite
    );
    const requestedStoreId = data.storeId ? String(data.storeId).trim() : '';

    // ORD-08：统一认证且非全局写权限的销售账号若未绑定任何可用门店（含被撤销全部门店授权，
    // 此时 salesStoreIds === [] 绝不回退历史 storeId），fail-closed 拒绝写入孤儿单或越权向旧门店下单
    if (isUnifiedAccount && !isGlobalSalesWriter && allowedStoreIds.length === 0) {
      throw new ForbiddenError('当前销售账号未绑定可用门店，无权创建订单');
    }

    const fallbackStoreId =
      hasAuthoritativeStoreScope && !isGlobalSalesWriter
        ? salesperson.storeId && allowedStoreIds.includes(salesperson.storeId)
          ? salesperson.storeId
          : allowedStoreIds[0] || null
        : salesperson.storeId || allowedStoreIds[0] || null;

    const resolvedOrderStoreId = requestedStoreId || fallbackStoreId;
    if (
      resolvedOrderStoreId &&
      !isGlobalSalesWriter &&
      !allowedStoreIds.includes(resolvedOrderStoreId)
    ) {
      throw new ForbiddenError('无权代表未授权门店创建订单');
    }

    if (resolvedOrderStoreId && this.db && typeof this.db.prepare === 'function') {
      try {
        const targetStore = await this.db
          .prepare('SELECT id, is_active FROM stores WHERE id = ? LIMIT 1')
          .bind(resolvedOrderStoreId)
          .first();
        if (!targetStore || !targetStore.is_active) {
          throw new BadRequestError('指定的归属门店不存在或已停用');
        }
      } catch (err) {
        if (err instanceof BadRequestError) throw err;
        if (!/no such (table|column)/i.test(String(err?.message || ''))) {
          throw err;
        }
      }
    }

    const { normalizedLines, bindingSnapshot, totalQuantity, effectiveVariantId } =
      await this.creationService.prepareCreateOrder(salesperson, data);
    const primaryLine = normalizedLines[0] || null;

    const resolvedLineImageIds =
      typeof this.creationService.resolveBoundMainImageFileIds === 'function'
        ? await this.creationService.resolveBoundMainImageFileIds(normalizedLines)
        : normalizedLines.length === 1 &&
            typeof this.creationService.resolveBoundMainImageFileId === 'function'
          ? [
              await this.creationService.resolveBoundMainImageFileId({
                variantId: effectiveVariantId,
                productId: primaryLine?.productId || data.productId || null,
              }),
            ]
          : normalizedLines.map(() => null);

    const linesWithImages = normalizedLines.map((line, index) => ({
      ...line,
      mainImageId: resolvedLineImageIds[index] || null,
    }));
    const fileIds = Array.isArray(data.fileIds) ? data.fileIds.filter(Boolean) : [];
    const resolvedHeaderImageId = fileIds[0] || resolvedLineImageIds.find(Boolean) || null;

    if (fileIds.length > 0) {
      try {
        await assertSalesScopedFileIds(this.db, fileIds, salesperson.id);
      } catch (error) {
        if (String(error?.message || '').includes('Invalid sales file scope')) {
          throw new ForbiddenError('包含无权关联的订单附件，请重新上传');
        }
        throw error;
      }
    }

    const isSingleLine = linesWithImages.length === 1;
    const headerData = {
      name: bindingSnapshot.name,
      size: bindingSnapshot.size,
      color: bindingSnapshot.color,
      material: bindingSnapshot.material,
      remark: data.remark,
      deadline: data.deadline,
      brand: bindingSnapshot.brand,
      category: bindingSnapshot.category,
      series: bindingSnapshot.series,
      sku: bindingSnapshot.sku,
      ...(isSingleLine &&
      primaryLine?.stockSnapshot !== null &&
      primaryLine?.stockSnapshot !== undefined
        ? { stockSnapshot: primaryLine.stockSnapshot }
        : {}),
    };

    return {
      resolvedOrderStoreId,
      isSingleLine,
      primaryLine,
      linesWithImages,
      headerData,
      resolvedHeaderImageId,
      fileIds,
      totalQuantity,
      effectiveVariantId,
      lineCount: linesWithImages.length,
    };
  }

  /**
   * 准备销售端建单的单一原子 D1 Batch（含 orders + order_lines + payloads + files + timeline + demand + outbox）。
   */
  async prepareCreateBatch({
    salesperson,
    data,
    prepared,
    commandId = null,
    correlationId = null,
    extraStatementSlots = 2,
  }) {
    const orderId = this.uuid();
    const orderNo = generateOrderNo();
    const timestamp = this.now();

    const createPrepared = await prepareCreateStatements(this.db, this.timelineRepo, {
      id: orderId,
      orderNo,
      salespersonId: salesperson.id,
      storeId: prepared.resolvedOrderStoreId,
      // 已在 validateAndPrepareCreate 前置校验过文件归属，避免批内重复查询
      enforceSalesFileScope: false,
      data: prepared.headerData,
      quantity: prepared.totalQuantity,
      mainImageId: prepared.resolvedHeaderImageId,
      fileIds: prepared.fileIds,
      productId: prepared.isSingleLine
        ? prepared.primaryLine?.productId || data.productId || null
        : null,
      variantId: prepared.isSingleLine ? prepared.effectiveVariantId : null,
      lines: prepared.linesWithImages,
      timestamp,
      timeline: {
        actionType: 'created',
        actorType: 'salesperson',
        actorId: salesperson.id,
        actorName: salesperson.name,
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
        productId: prepared.isSingleLine
          ? prepared.primaryLine?.productId || data.productId || null
          : null,
        variantId: prepared.isSingleLine ? prepared.effectiveVariantId : null,
        quantity: createPrepared.normalizedQuantity,
      },
    });
    const { statements: demandStatements } = this.demandService.buildSyncStatements(
      demandTransitions,
      { timestamp }
    );
    const affectedVariantIds = collectAffectedVariantIds({
      nextLines: createPrepared.normalizedLines,
      nextVariantId: prepared.isSingleLine ? prepared.effectiveVariantId : null,
    });

    const outboxRecords = buildOutboxEventRecords(
      [
        {
          event_type: 'order_created_by_sales',
          aggregate_type: 'order',
          aggregate_id: orderId,
          payload: {
            order_id: orderId,
            order_no: orderNo,
            salesperson_id: salesperson.id,
            actor_name: salesperson.name,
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
    // 阶段二：无标（未绑定 variantId）且含实拍图的预订单，在建单同一原子批次内落待审结果与视觉归并 Outbox 事件。
    // 预算内裁剪附加语句数，绝不因异步预审附加写挤爆 D1 单批 100 条上限。
    const triageBundle = buildBoundedPreorderVisualTriageBundle(this.db, {
      orderId,
      orderNo,
      storeId: prepared.resolvedOrderStoreId,
      normalizedLines: createPrepared.normalizedLines,
      mainImageId: prepared.resolvedHeaderImageId,
      fileIds: prepared.fileIds,
      timestamp,
      commandId,
      correlationId,
      triggerSource: 'sales_create',
      maxStatementBudget: Math.max(0, 100 - (baseStatements.length + extraStatementSlots)),
      uuidFn: this.uuid,
    });
    const statements = [...baseStatements, ...triageBundle.statements];
    assertSingleBatchAtomicity(statements.length + extraStatementSlots, '销售订单创建');

    return {
      statements,
      responseBody: {
        success: true,
        data: { id: orderId, orderNo },
      },
      orderId,
      orderNo,
      affectedVariantIds,
    };
  }

  /**
   * 销售端修改订单（ORD-02 / ORD-04 / ORD-08 / ORD-09）：
   * - 阻断多商品订单的单行商品/数量/单价覆盖；
   * - `rejected`/`void` 编辑重开为 `pending` 与字段修改、行重激活、时间轴、Outbox 单批原子提交。
   */
  async updateSalesOrder({ order, salesperson, body, commandId = null, correlationId = null }) {
    if (!SALES_EDITABLE_STATUSES.has(order.status)) {
      throw new ForbiddenError(MSG.ORDER.ONLY_PENDING_CAN_EDIT);
    }

    // ORD-04：多行订单严禁在销售端通过单行兼容字段覆写商品/数量/单价
    const isMultiLineOrder = Array.isArray(order.lines) && order.lines.length > 1;
    if (isMultiLineOrder) {
      const updatesObj = body?.updates || body || {};
      const touchesSingleLineField =
        body?.productId !== undefined ||
        body?.variantId !== undefined ||
        MULTI_LINE_BLOCKED_SALES_FIELDS.some(
          (field) => Object.prototype.hasOwnProperty.call(updatesObj, field) && updatesObj[field] !== undefined
        );
      if (touchesSingleLineField) {
        throw new BadRequestError(
          '多商品订单暂不支持在销售端修改单行商品、数量或单价，请联系管理员调整'
        );
      }
    }

    const { finalUpdates, normalizedVariantId, reason, fileIds, productId } =
      await this.creationService.prepareUpdateOrder(order, body);

    const hasUnitPricePayload =
      finalUpdates && Object.prototype.hasOwnProperty.call(finalUpdates, 'unitPrice');
    const unitPrice = hasUnitPricePayload ? finalUpdates.unitPrice : undefined;

    const reopeningToPending = ['rejected', 'void'].includes(order.status);
    const mergedUpdates = reopeningToPending
      ? { ...finalUpdates, status: 'pending' }
      : { ...finalUpdates };

    if (Array.isArray(fileIds) && fileIds.length > 0) {
      try {
        await assertSalesScopedFileIds(this.db, fileIds, salesperson.id, { orderId: order.id });
      } catch (error) {
        if (String(error?.message || '').includes('Invalid sales file scope')) {
          throw new ForbiddenError('包含无权关联的订单附件，请重新上传');
        }
        throw error;
      }
    }

    const allowedFields = [
      ...this.creationService.getSalesEditableFields(),
      ...(reopeningToPending ? ['status'] : []),
    ];

    const prepared = await this.commandService.prepareManagedOrderUpdateBatch({
      order,
      finalUpdates: mergedUpdates,
      fileIds,
      payloadProductId: productId,
      normalizedVariantId,
      hasUnitPricePayload,
      unitPrice,
      allowedFields,
      actor: { type: 'salesperson', id: salesperson.id, name: salesperson.name },
      reason,
      salespersonId: salesperson.id,
      enforceSalesFileScope: false, // 已在上方校验
      forceStatusTransition: false,
      expectedUpdatedAt:
        body?.expectedUpdatedAt !== undefined && body?.expectedUpdatedAt !== null
          ? body.expectedUpdatedAt
          : undefined,
      commandId,
      correlationId,
      extraStatementSlots: 0,
    });

    if (prepared.hasMutations && prepared.statements.length > 0) {
      try {
        await executeAtomicBatch(this.db, prepared.statements);
      } catch (error) {
        await this.commandService.mapUpdateBatchError(error, prepared.compositeMeta);
      }
      try {
        await this.demandService.refreshProjectionsByVariantIds(prepared.affectedVariantIds);
      } catch (projErr) {
        console.error(
          '[SalesOrderApplicationService] refreshProjectionsByVariantIds failed after commit:',
          projErr?.message || projErr
        );
      }
    }

    return {
      hasMutations: prepared.hasMutations,
      reason,
      productId: productId || null,
      variantId: normalizedVariantId ?? order.variantId,
      affectedVariantIds: prepared.affectedVariantIds,
    };
  }

  /**
   * 销售端作废订单（单批原子状态机转换）。
   */
  async voidSalesOrder({ order, salesperson, commandId = null, correlationId = null }) {
    if (order.status !== 'pending') {
      throw new ForbiddenError(MSG.ORDER.ONLY_PENDING_CAN_VOID);
    }

    return this.transitionService.transitionOrderStatus({
      order,
      targetStatus: 'void',
      actor: { type: 'salesperson', id: salesperson.id, name: salesperson.name },
      actorType: 'sales',
      eventType: 'order_status_changed_by_sales',
      note: 'Salesperson voided the order',
      expectedCurrentStatus: 'pending',
      commandId,
      correlationId,
    });
  }

  /**
   * 销售端添加订单留言（单批原子归档守卫 + 时间轴 + Outbox，消除归档 TOCTOU）。
   */
  async addSalesOrderComment({ order, salesperson, comment, commandId = null, correlationId = null }) {
    const trimmed = String(comment || '').trim();
    if (!trimmed) {
      throw new BadRequestError('内容必填');
    }
    const timestamp = this.now();
    const timelineStmt = this.timelineRepo.createInsertStatement(order.id, {
      actionType: 'comment',
      actorType: 'salesperson',
      actorId: salesperson.id,
      actorName: salesperson.name,
      comment: trimmed,
    });
    const outboxRecords = buildOutboxEventRecords(
      [
        {
          event_type: 'order_comment_created_by_sales',
          aggregate_type: 'order',
          aggregate_id: order.id,
          payload: {
            order_id: order.id,
            order_no: order.orderNo,
            salesperson_id: salesperson.id,
            actor_name: salesperson.name,
            comment: trimmed,
          },
        },
      ],
      { timestamp, commandId, correlationId, uuidFn: this.uuid }
    );
    const outboxStatements = this.domainOutboxRepo.buildInsertStatements(
      outboxRecords,
      (event) => DOMAIN_EVENT_CATALOG?.[event.event_type]?.consumers || []
    );

    try {
      await executeAtomicBatch(this.db, [
        this.db
          .prepare(
            `UPDATE orders
             SET unread_by_admin = 1, updated_at = ?
             WHERE id = ? AND salesperson_id = ? AND archived_at IS NULL`
          )
          .bind(timestamp, order.id, salesperson.id),
        buildPreviousWriteAssertionStatement(this.db),
        ...(timelineStmt ? [timelineStmt] : []),
        ...outboxStatements,
      ]);
    } catch (error) {
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('订单已归档或权限已变更，无法添加留言');
      }
      throw error;
    }

    return { comment: trimmed };
  }
}
