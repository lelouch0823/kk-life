/**
 * 订单创建/修改业务逻辑服务
 * 封装订单行规范化、商品/变体绑定验证、快照构建、需求同步、文件归档等流程
 * @module services/OrderCreationService
 */

import {
  validateProductVariantBinding,
  validateProductVariantBindingsBatch,
} from '../api/utils/validation.js';
import { buildOrderBindingSnapshot } from '../api/utils/order-binding-snapshot.js';
import { syncOrderDemandTransitions } from '../api/utils/order-demand-sync.js';
import {
  canTransitionOrderStatus,
  normalizeOrderStatus,
} from '../api/utils/order-state-machine.js';
import { generateId, generateOrderNo, MSG, ORDER_STATUSES } from '../_shared/utils.js';
import { BadRequestError } from '../lib/hono/errors.js';
import { OrderRepository } from '../repositories/OrderRepository.js';
import {
  normalizeOptionalStockSnapshot,
  normalizeUnitPrice,
} from '../repositories/order/mutation-helpers.js';
import {
  buildOrderDemandSyncTransitionsByLines,
} from '../api/utils/order-demand-sync.js';
import { chunkArray } from '../lib/db/batch.js';
import { parseJsonArray } from '../api/utils/json.js';
import { DemandService } from './DemandService.js';
import { DomainOutboxPublisher } from './DomainOutboxPublisher.js';
import { assertSellableProducts } from './SalesCatalogPolicy.js';

function resolveVariantAvailableQuantity(variant) {
  if (!variant || typeof variant !== 'object') return null;
  const raw =
    variant.available_quantity ??
    variant.available ??
    variant.stock_quantity ??
    variant.stockQuantity;
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : null;
}

/** 销售端绑定快照覆盖的字段 */
const SALES_BOUND_SNAPSHOT_FIELDS = Object.freeze([
  'name',
  'brand',
  'category',
  'series',
  'sku',
  'size',
  'color',
  'material',
]);

/** 销售端允许修改的字段 */
const SALES_EDITABLE_FIELDS = Object.freeze([
  'name',
  'brand',
  'category',
  'series',
  'sku',
  'size',
  'color',
  'material',
  'remark',
  'deadline',
  'quantity',
  // R2（F2）：手工单单价快照（仅未绑定商品的单可改，业务层强制）
  'unitPrice',
]);

function attachPartialResult(error, partialResult) {
  if (!error || typeof error !== 'object') {
    return Object.assign(new Error(String(error || 'Order create failed')), { partialResult });
  }
  if (!error.partialResult) {
    error.partialResult = partialResult;
  }
  return error;
}

export class OrderCreationService {
  /**
   * @param {Object} db - D1 数据库实例
   * @param {Object} [deps={}] - 依赖注入
   * @param {DemandService} [deps.demandService]
   * @param {DomainOutboxPublisher} [deps.outboxPublisher]
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.demandService = deps.demandService || new DemandService(db);
    this.outboxPublisher = deps.outboxPublisher || new DomainOutboxPublisher(db);
  }

  /**
   * F6：解析绑定商品/变体的主图文件 ID（仅未删除文件）。
   *
   * 解析链与商品目录展示口径一致：variant_images(is_primary) →
   * variant_images(sort_order) → product_variants.image_id →
   * products.images[0]。订单创建时 fileIds 为空且绑定了变体/商品，
   * 用此回填 mainImageId，避免订单缩略图缺失。
   * @returns {Promise<string|null>}
   */
  async resolveBoundMainImageFileId({ variantId = null, productId = null } = {}) {
    if (!variantId && !productId) return null;
    try {
      const row = await this.db
        .prepare(
          `SELECT COALESCE(
             (SELECT vi.image_id FROM variant_images vi
              WHERE vi.variant_id = ? AND vi.is_primary = 1
              ORDER BY vi.sort_order ASC, vi.created_at ASC LIMIT 1),
             (SELECT vi.image_id FROM variant_images vi
              WHERE vi.variant_id = ?
              ORDER BY vi.sort_order ASC, vi.created_at ASC LIMIT 1),
             (SELECT pv.image_id FROM product_variants pv WHERE pv.id = ?),
             (SELECT CASE
                       WHEN p.images IS NOT NULL AND json_valid(p.images)
                            AND json_array_length(p.images) > 0
                       THEN json_extract(p.images, '$[0]')
                    END
             FROM products p WHERE p.id = ?)
           ) AS candidate_file_id`
        )
        .bind(variantId, variantId, variantId, productId)
        .first();
      const candidate = row?.candidate_file_id;
      if (!candidate) return null;
      const fileRow = await this.db
        .prepare('SELECT id FROM files WHERE id = ? AND (is_deleted IS NULL OR is_deleted = 0)')
        .bind(candidate)
        .first();
      return fileRow?.id || null;
    } catch (error) {
      // 尽力而为的回填：解析失败不阻断建单（主图缺失可接受，
      // 建单主流程失败不可接受）
      console.warn(
        `[OrderCreationService] main image resolution failed (variant=${variantId}, product=${productId}):`,
        error?.message || error
      );
      return null;
    }
  }

  /**
   * 批量解析多行绑定商品/变体的主图文件 ID（遵循 D1 IN <= 90 分块上限）
   * @param {Array<{variantId?: string|null, productId?: string|null}>} lines
   * @returns {Promise<Array<string|null>>} 与入参等长的主图 fileId 数组
   */
  async resolveBoundMainImageFileIds(lines = []) {
    if (!Array.isArray(lines) || lines.length === 0) return [];
    if (lines.length === 1) {
      const [single] = lines;
      return [
        await this.resolveBoundMainImageFileId({
          variantId: single?.variantId || null,
          productId: single?.productId || null,
        }),
      ];
    }

    const variantIds = [...new Set(lines.map((l) => l?.variantId).filter(Boolean))];
    const productIds = [...new Set(lines.map((l) => l?.productId).filter(Boolean))];
    if (variantIds.length === 0 && productIds.length === 0) {
      return lines.map(() => null);
    }

    try {
      const variantPrimaryImageMap = new Map();
      const variantFallbackImageMap = new Map();
      const productFirstImageMap = new Map();

      for (const chunk of chunkArray(variantIds, 80)) {
        const placeholders = chunk.map(() => '?').join(', ');
        const [viRes, pvRes] = await Promise.all([
          this.db
            .prepare(
              `SELECT variant_id, image_id
               FROM variant_images
               WHERE variant_id IN (${placeholders})
               ORDER BY is_primary DESC, sort_order ASC, created_at ASC`
            )
            .bind(...chunk)
            .all(),
          this.db
            .prepare(
              `SELECT id, image_id
               FROM product_variants
               WHERE id IN (${placeholders}) AND image_id IS NOT NULL`
            )
            .bind(...chunk)
            .all(),
        ]);
        for (const row of viRes?.results || []) {
          if (row?.variant_id && row?.image_id && !variantPrimaryImageMap.has(row.variant_id)) {
            variantPrimaryImageMap.set(row.variant_id, row.image_id);
          }
        }
        for (const row of pvRes?.results || []) {
          if (row?.id && row?.image_id) {
            variantFallbackImageMap.set(row.id, row.image_id);
          }
        }
      }

      for (const chunk of chunkArray(productIds, 80)) {
        const placeholders = chunk.map(() => '?').join(', ');
        const { results: prodRows } = await this.db
          .prepare(`SELECT id, images FROM products WHERE id IN (${placeholders})`)
          .bind(...chunk)
          .all();
        for (const row of prodRows || []) {
          const images = parseJsonArray(row?.images, []);
          if (row?.id && images.length > 0 && images[0]) {
            productFirstImageMap.set(row.id, images[0]);
          }
        }
      }

      const candidates = lines.map((line) => {
        const vId = line?.variantId || null;
        const pId = line?.productId || null;
        return (
          (vId && variantPrimaryImageMap.get(vId)) ||
          (vId && variantFallbackImageMap.get(vId)) ||
          (pId && productFirstImageMap.get(pId)) ||
          null
        );
      });

      const uniqueCandidates = [...new Set(candidates.filter(Boolean))];
      if (uniqueCandidates.length === 0) return candidates.map(() => null);

      const validFileIds = new Set();
      for (const chunk of chunkArray(uniqueCandidates, 80)) {
        const placeholders = chunk.map(() => '?').join(', ');
        const { results: fileRows } = await this.db
          .prepare(
            `SELECT id FROM files
             WHERE id IN (${placeholders})
               AND (is_deleted IS NULL OR is_deleted = 0)`
          )
          .bind(...chunk)
          .all();
        for (const row of fileRows || []) {
          if (row?.id) validFileIds.add(row.id);
        }
      }

      return candidates.map((candidate) => (candidate && validFileIds.has(candidate) ? candidate : null));
    } catch (error) {
      console.warn(
        '[OrderCreationService] batch main image resolution failed:',
        error?.message || error
      );
      return lines.map(() => null);
    }
  }

  /**
   * 规范化订单行数据
   * @param {Array} lines - 原始订单行数组
   * @returns {Array} 规范化后的订单行
   */
  normalizeOrderLines(lines) {
    if (!Array.isArray(lines)) return [];
    return lines.filter(Boolean).map((line) => {
      const unitPrice = normalizeUnitPrice(line.unitPrice);
      // R2（F2）：绑定变体的行价格以变体售价为准，携带 unitPrice 直接 400
      if ((line.variantId ?? null) && unitPrice !== null) {
        throw new BadRequestError('绑定变体的行价格以变体售价为准，请勿提交 unitPrice');
      }
      const stockSnapshot = normalizeOptionalStockSnapshot(line.stockSnapshot);
      return {
        name: String(line.name || '').trim(),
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
        ...(stockSnapshot !== null ? { stockSnapshot } : {}),
      };
    });
  }

  /**
   * 验证商品/变体绑定并构建快照
   * @param {string|null} productId
   * @param {string|null} variantId
   * @param {Object} fallback - 快照回退字段
   * @param {Object} [options={}] - 验证选项
   * @returns {Promise<{binding: Object, snapshot: Object, normalizedVariantId: string|null}>}
   */
  async validateAndBuildSnapshot(productId, variantId, fallback, options = {}) {
    const bindingOptions = {
      checkActive: true,
      variantSelectPolicy: 'in_stock_only',
      ...options,
    };

    const binding = await validateProductVariantBinding(
      this.db,
      productId,
      variantId,
      bindingOptions
    );
    const snapshot = buildOrderBindingSnapshot({
      product: binding.product,
      variant: binding.variant,
      fallback,
    });

    return {
      binding,
      snapshot,
      normalizedVariantId: binding.normalizedVariantId ?? null,
    };
  }

  /**
   * 同步需求变更（创建订单时）
   * @param {string} orderId
   * @param {string|null} toStatus
   * @param {number} quantity
   * @param {string|null} variantId
   */
  async syncDemand(orderId, toStatus, quantity, variantId) {
    await this.demandService.syncOrderTransition({
      orderId,
      fromStatus: null,
      toStatus,
      quantity,
      variantId,
    });
  }

  /**
   * 同步需求变更（修改订单时）
   * @param {Object} params
   * @param {string} params.orderId
   * @param {string} params.previousStatus
   * @param {string} params.nextStatus
   * @param {number} params.previousQuantity
   * @param {number} params.nextQuantity
   * @param {string|null} params.previousVariantId
   * @param {string|null} params.nextVariantId
   */
  async syncDemandTransitions(params) {
    await syncOrderDemandTransitions(this.demandService, params);
  }

  /**
   * 将文件归档到订单目录
   *
   * C-R6（C-F4）：只搬移仍在上传暂存区（root/无目录）的文件。管理端建单
   * 可能通过 check-hash 复用系统里已存在的文件（商品主图、其他订单的
   * 附件）——旧实现无条件 MOVE 会把原目录的文件"搬走"，此后在文件管理器
   * 删除该行会让所有引用它的订单/商品同时 404。已有归属目录的文件保留
   * 原位，订单经 order_files 关联仍可引用；返回 skipped 供调用方日志留痕。
   * @param {Object} env - 环境对象
   * @param {Array<string>} fileIds
   * @param {string} orderNo
   * @returns {Promise<{success: boolean, count: number, movedCount: number, skippedFileIds?: string[], error?: string}>}
   */
  async archiveFiles(env, fileIds, orderNo) {
    const ids = [...new Set((Array.isArray(fileIds) ? fileIds : []).filter(Boolean))];
    if (ids.length === 0) return { success: true, count: 0, movedCount: 0 };

    try {
      const { ensureOrderFolder, moveFilesToFolder } = await import('../api/utils/folder-utils.js');

      // 分拣：按 90 分块（防 D1 100 绑定参数上限）并过滤软删除文件；
      // 暂存区（root/NULL）的文件可搬移；已有归属目录的不动。
      const fileRows = [];
      for (const idChunk of chunkArray(ids, 90)) {
        const placeholders = idChunk.map(() => '?').join(',');
        const { results = [] } = await env.DB.prepare(
          `SELECT id, folder_id FROM files
           WHERE id IN (${placeholders})
             AND (is_deleted IS NULL OR is_deleted = 0)`
        )
          .bind(...idChunk)
          .all();
        fileRows.push(...results);
      }
      const movableIds = [];
      const skippedFileIds = [];
      for (const row of fileRows) {
        if (!row.folder_id || row.folder_id === 'root') {
          movableIds.push(row.id);
        } else {
          skippedFileIds.push(row.id);
        }
      }
      if (skippedFileIds.length > 0) {
        console.warn(
          `[OrderCreation] archiveFiles skipped ${skippedFileIds.length} file(s) with existing folder ownership ` +
            '(reused via check-hash or already filed); order keeps referencing them in place'
        );
      }
      if (movableIds.length === 0) {
        return { success: true, count: ids.length, movedCount: 0, skippedFileIds };
      }

      const folderId = await ensureOrderFolder(env, orderNo);
      await moveFilesToFolder(env, movableIds, folderId);
      return { success: true, count: ids.length, movedCount: movableIds.length, skippedFileIds };
    } catch (error) {
      console.error('Order file archiving error:', error);
      return { success: false, count: 0, movedCount: 0, error: String(error?.message || error) };
    }
  }

  /**
   * 发布领域事件到 Outbox
   * @param {Array} events
   * @returns {Promise<Array>}
   */
  async publishEvents(events) {
    return this.outboxPublisher.publish(events);
  }

  /**
   * 准备创建订单的完整数据
   * @param {Object} salesperson - 销售人员信息
   * @param {Object} data - 原始请求数据
   * @returns {Promise<{normalizedLines: Array, primaryLine: Object|null, bindingSnapshot: Object, totalQuantity: number, effectiveVariantId: string|null}>}
   */
  async prepareCreateOrder(salesperson, data) {
    const normalizedLines = this.normalizeOrderLines(data.lines);
    if (normalizedLines.length === 0) {
      const fallbackUnitPrice = normalizeUnitPrice(data.unitPrice);
      // R2（F2）：销售端手工单携带单价时，绑定变体的单以变体售价为准
      if ((data.variantId ?? null) && fallbackUnitPrice !== null) {
        throw new BadRequestError('绑定变体的行价格以变体售价为准，请勿提交 unitPrice');
      }
      const fallbackStockSnapshot = normalizeOptionalStockSnapshot(data.stockSnapshot);
      normalizedLines.push({
        name: String(data.name || '').trim(),
        brand: String(data.brand || '').trim(),
        category: String(data.category || '').trim(),
        series: String(data.series || '').trim(),
        sku: String(data.sku || '').trim(),
        size: String(data.size || '').trim(),
        color: String(data.color || '').trim(),
        material: String(data.material || '').trim(),
        remark: String(data.remark || '').trim(),
        deadline: String(data.deadline || '').trim(),
        quantity: Math.max(1, Math.trunc(Number(data.quantity || 1))),
        productId: data.productId || null,
        variantId: data.variantId ?? null,
        unitPrice: fallbackUnitPrice,
        ...(fallbackStockSnapshot !== null ? { stockSnapshot: fallbackStockSnapshot } : {}),
      });
    }

    let hydratedLines = [];
    let bindingSnapshot;
    let effectiveVariantId = null;
    const productRowsById = new Map();

    if (normalizedLines.length === 1) {
      const singleLine = normalizedLines[0];
      // 销售预订单允许选择在售无货规格（allow_out_of_stock），保留 checkActive 拒绝已归档规格
      const { binding, snapshot, normalizedVariantId } = await this.validateAndBuildSnapshot(
        singleLine.productId || data.productId || null,
        singleLine.variantId ?? data.variantId ?? null,
        singleLine,
        { variantSelectPolicy: 'allow_out_of_stock' }
      );
      if (binding?.product?.id) {
        productRowsById.set(binding.product.id, binding.product);
      }
      const authoritativeStockSnapshot =
        resolveVariantAvailableQuantity(binding?.variant) ??
        normalizeOptionalStockSnapshot(singleLine.stockSnapshot);

      hydratedLines = [
        {
          ...singleLine,
          name: snapshot.name,
          brand: snapshot.brand,
          category: snapshot.category,
          series: snapshot.series,
          sku: snapshot.sku,
          size: snapshot.size,
          color: snapshot.color,
          material: snapshot.material,
          productId: binding?.normalizedProductId ?? singleLine.productId ?? null,
          variantId: normalizedVariantId,
          ...(authoritativeStockSnapshot !== null
            ? { stockSnapshot: authoritativeStockSnapshot }
            : {}),
        },
      ];
      bindingSnapshot = snapshot;
      effectiveVariantId = normalizedVariantId;
    } else {
      // 多商品预订袋合单：批量校验全部行（允许无货在售规格），2 条 IN 查询避免 N+1
      const lineBindings = await validateProductVariantBindingsBatch(
        this.db,
        normalizedLines.map((line) => ({
          productId: line.productId || null,
          variantId: line.variantId ?? null,
        })),
        { checkActive: true, variantSelectPolicy: 'allow_out_of_stock' }
      );

      hydratedLines = normalizedLines.map((line, index) => {
        const binding = lineBindings[index];
        if (binding?.product?.id) {
          productRowsById.set(binding.product.id, binding.product);
        }
        const snapshot = buildOrderBindingSnapshot({
          product: binding?.product,
          variant: binding?.variant,
          fallback: line,
        });
        const authoritativeStockSnapshot =
          resolveVariantAvailableQuantity(binding?.variant) ??
          normalizeOptionalStockSnapshot(line.stockSnapshot);
        return {
          ...line,
          name: snapshot.name,
          brand: snapshot.brand,
          category: snapshot.category,
          series: snapshot.series,
          sku: snapshot.sku,
          size: snapshot.size,
          color: snapshot.color,
          material: snapshot.material,
          deadline: line.deadline || String(data.deadline || '').trim(),
          productId: binding?.normalizedProductId ?? line.productId ?? null,
          variantId: binding?.normalizedVariantId ?? line.variantId ?? null,
          ...(authoritativeStockSnapshot !== null
            ? { stockSnapshot: authoritativeStockSnapshot }
            : {}),
        };
      });

      const primary = hydratedLines[0];
      bindingSnapshot = {
        name: primary.name,
        brand: primary.brand,
        category: primary.category,
        series: primary.series,
        sku: primary.sku,
        size: primary.size,
        color: primary.color,
        material: primary.material,
      };
      effectiveVariantId = null;
    }

    // ORD-08：销售端严禁对非卖品/VM 及其任意后代子分类商品建单
    const boundProductIds = [
      ...new Set(hydratedLines.map((line) => line.productId).filter(Boolean)),
    ];
    await assertSellableProducts(this.db, boundProductIds, { productRowsById });

    const primaryLine = hydratedLines[0] || null;
    const totalQuantity = hydratedLines.reduce((sum, line) => sum + line.quantity, 0);

    return {
      normalizedLines: hydratedLines,
      primaryLine,
      bindingSnapshot,
      totalQuantity,
      effectiveVariantId,
    };
  }

  /**
   * 准备修改订单的更新数据
   * 包含绑定快照字段过滤、商品/变体绑定验证、快照构建
   * @param {Object} order - 当前订单
   * @param {Object} body - 请求体
   * @returns {Promise<{finalUpdates: Object, normalizedVariantId: string|undefined, reason: string, fileIds: Array|undefined, productId: string|undefined, variantId: string|undefined}>}
   */
  async prepareUpdateOrder(order, body) {
    const { updates: updatesFromBody, reason, fileIds, productId, variantId } = body;
    const updatesObj = updatesFromBody || body;
    const {
      reason: _unusedReason,
      fileIds: _unusedFileIds,
      updates: _unusedUpdates,
      productId: _unusedProductId,
      variantId: _unusedVariantId,
      ...updates
    } = updatesObj;

    if (!reason || !reason.trim()) {
      const { MSG } = await import('../api/utils/messages.js');
      const { BadRequestError } = await import('../lib/hono/errors.js');
      throw new BadRequestError(MSG.ORDER.REASON_REQUIRED);
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'lines')) {
      const { BadRequestError } = await import('../lib/hono/errors.js');
      throw new BadRequestError('销售端暂不支持多商品明细');
    }

    const hasProductIdPayload = productId !== undefined;
    const hasVariantIdPayload = variantId !== undefined;
    const hasBindingMutation = hasProductIdPayload || hasVariantIdPayload;
    const effectiveProductId = hasProductIdPayload ? productId : order.productId;
    const hasExistingBinding = Boolean(order.productId && order.variantId);
    let normalizedVariantId = hasVariantIdPayload ? variantId || null : undefined;
    const finalUpdates = { ...updates };

    // 已绑定且未修改绑定时，删除快照覆盖字段
    if (hasExistingBinding && !hasBindingMutation) {
      for (const field of SALES_BOUND_SNAPSHOT_FIELDS) {
        delete finalUpdates[field];
      }
    }

    // 修改绑定时，重新验证并构建快照（销售端预订单同样允许重绑至无货在售规格，同时校验非卖品策略）
    if (hasBindingMutation) {
      const { binding, snapshot, normalizedVariantId: nvid } = await this.validateAndBuildSnapshot(
        effectiveProductId,
        normalizedVariantId,
        finalUpdates,
        { variantSelectPolicy: 'allow_out_of_stock' }
      );
      if (binding?.normalizedProductId) {
        const productRowsById = new Map();
        if (binding.product?.id) {
          productRowsById.set(binding.product.id, binding.product);
        }
        await assertSellableProducts(this.db, [binding.normalizedProductId], { productRowsById });
      }
      normalizedVariantId = nvid;
      for (const field of SALES_BOUND_SNAPSHOT_FIELDS) {
        finalUpdates[field] = snapshot[field];
      }
    }

    return {
      finalUpdates,
      normalizedVariantId,
      reason: reason.trim(),
      fileIds,
      productId,
      variantId,
    };
  }

  /** 返回销售端允许修改的字段列表 */
  getSalesEditableFields() {
    return SALES_EDITABLE_FIELDS;
  }

  /** 返回绑定快照覆盖字段列表 */
  getBoundSnapshotFields() {
    return SALES_BOUND_SNAPSHOT_FIELDS;
  }

  /**
   * 管理端创建订单（核心业务逻辑）
   * 不包含缓存失效和领域事件发布（由调用方负责）
   * @param {Object} body - 请求体
   * @param {Object} user - 当前用户
   * @returns {Promise<{id: string, orderNo: string, salespersonId: string}>}
   */
  async createManagedOrder(body, user = {}) {
    const rawLines = Array.isArray(body.lines) ? body.lines.filter(Boolean) : [];
    if ((!body.productName && rawLines.length === 0) || !body.salespersonId) {
      throw new BadRequestError('Product Name and Salesperson are required');
    }

    const orderRepo = new OrderRepository(this.db);
    const orderId = generateId();
    const orderNo = generateOrderNo();
    const normalizedLines = rawLines.map((line) => {
      const unitPrice = normalizeUnitPrice(line.unitPrice);
      // R2（F2）：绑定变体的行价格以变体售价为准，携带 unitPrice 直接 400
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
    // P-M1：批量校验全部行绑定（2 条 IN 查询替代逐行 2N+2 次往返）
    const batchBindings = await validateProductVariantBindingsBatch(
      this.db,
      [
        ...normalizedLines.map((line) => ({
          productId: line.productId || null,
          variantId: line.variantId ?? null,
        })),
        // 主行绑定（primaryLine 或 body 级）也在同一批内完成
        {
          productId:
            normalizedLines[0]?.productId || body.productId || null,
          variantId:
            normalizedLines[0]?.variantId ?? body.variantId ?? null,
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
    const binding = primaryBinding;
    const boundSnapshot = buildOrderBindingSnapshot({
      product: binding.product,
      variant: binding.variant,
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
        : body.quantity || 1;

    if (body.status && !ORDER_STATUSES.includes(body.status)) {
      throw new BadRequestError(MSG.ORDER.INVALID_STATUS);
    }
    if (body.status) {
      const normalizedStatus = normalizeOrderStatus(body.status);
      if (normalizedStatus !== 'pending' && !canTransitionOrderStatus('pending', normalizedStatus)) {
        throw new BadRequestError(MSG.ORDER.INVALID_STATUS);
      }
    }

    const nextStatus = body.status || 'pending';

    // F6 & ORD-10：绑定商品但未上传图片时回填商品/变体主图——
    // 无论通过 lines 还是传统单行（仅传 productId/variantId、省略 lines）建单，
    // 均回填 mainImageId，避免列表/详情缩略图缺失。
    const boundSingleLine =
      hydratedLines.length <= 1 &&
      Boolean(primaryBinding?.normalizedVariantId || primaryLine?.productId || body.productId);
    const resolvedMainImageId = boundSingleLine
      ? await this.resolveBoundMainImageFileId({
          variantId: primaryBinding?.normalizedVariantId ?? null,
          productId: primaryLine?.productId || body.productId || null,
        })
      : null;

    const createdOrder = await orderRepo.create({
      id: orderId,
      orderNo,
      salespersonId: body.salespersonId,
      customerId: body.customerId || null,
      ...(body.storeId ? { storeId: body.storeId } : {}),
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
      },
      quantity: totalQuantity,
      status: nextStatus,
      productId: hydratedLines.length > 1 ? null : primaryLine?.productId || body.productId || null,
      variantId: hydratedLines.length > 1 ? null : primaryBinding?.normalizedVariantId ?? null,
      lines: hydratedLines,
      mainImageId: body.fileIds?.[0] || resolvedMainImageId || null,
      fileIds: body.fileIds || [],
      timeline: {
        actionType: 'created',
        actorType: 'admin',
        actorId: user?.id || 'admin',
        actorName: user?.name || 'Admin',
        comment: 'Admin created order',
      },
    });
    const persistedOrderId = createdOrder?.id || orderId;
    const persistedOrderNo = createdOrder?.orderNo || orderNo;
    const demandSyncedVariants = [];
    const demandSyncedKeys = [];
    const partialResult = {
      id: persistedOrderId,
      orderNo: persistedOrderNo,
      salespersonId: body.salespersonId,
      fileIds: Array.isArray(body.fileIds) ? body.fileIds.filter(Boolean) : [],
      demandSyncedVariants,
      demandSyncedKeys,
      orderStatus: nextStatus,
    };

    // 同步需求变更（R4/F4 & P1-7：循环前即初始化进度数组与 orderStatus，逐 transition
    // 写入已完成项，确保中途抛错时 partialResult 始终携带准确进度，同变体多行 resume 不漏补放）
    try {
      const persistedOrderDetail =
        typeof orderRepo.findById === 'function' ? await orderRepo.findById(persistedOrderId) : null;
      const persistedLines = Array.isArray(persistedOrderDetail?.lines)
        ? persistedOrderDetail.lines
        : [];
      const demandLines = persistedLines.length > 0 ? persistedLines : hydratedLines;
      const demandPrimaryLine = demandLines[0] || primaryLine;

      const transitions = buildOrderDemandSyncTransitionsByLines({
        orderId: persistedOrderId,
        previousStatus: null,
        nextStatus,
        previousLines: [],
        nextLines: demandLines,
        previousFallback: {},
        nextFallback: {
          productId:
            demandLines.length === 1 ? demandPrimaryLine?.productId || body.productId || null : null,
          variantId:
            demandLines.length === 1 ? (demandPrimaryLine?.variantId ?? primaryBinding?.normalizedVariantId ?? null) : null,
          quantity: totalQuantity,
        },
      });
      for (let index = 0; index < transitions.length; index += 1) {
        const transition = transitions[index];
        await this.demandService.syncOrderTransition(transition);
        const syncKey = transition.orderLineId
          ? `line:${transition.orderLineId}`
          : `idx:${index}:${transition.variantId || ''}:${transition.quantity || 0}`;
        demandSyncedKeys.push(syncKey);
        if (transition.variantId) demandSyncedVariants.push(transition.variantId);
      }
    } catch (error) {
      console.error('Order demand sync failed (managed create):', error);
      throw attachPartialResult(error, partialResult);
    }

    return partialResult;
  }
}
