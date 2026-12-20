import { buildSetClause } from '../api/utils/sql.js';
import { hasChanges } from '../api/utils/result.js';
import { ConflictError } from '../lib/hono/errors.js';
import { buildBooleanAssertionStatement } from '../lib/db/assertions.js';
import { executeAtomicBatch } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
// Read-model shaping is delegated to ./purchase-order-read-model.js.
// Snapshot normalization is delegated to ./purchase-order-snapshot.js.
// Snapshot hydration is delegated to ./purchase-order-item-snapshots.js.
import { hydratePurchaseItemSnapshots } from './purchase-order-item-snapshots.js';
import {
  findActiveBindingsByPreOrderIds,
  getLastPurchasePricesByVariant,
  getLinkedOrderIds,
} from './purchase-order-links.js';
import {
  generatePurchaseOrderNo,
  isPurchaseOrderNoConflictError,
} from './purchase-order-numbering.js';
import {
  findPurchaseOrderDetail,
  getPurchaseOrderDashboardOverview,
  getPurchaseOrderItemsForAllocation,
  getPurchaseOrderStats,
  listActivePurchaseOrders,
  listPurchaseOrders,
} from './purchase-order-queries.js';
import {
  addPurchaseOrderItems,
  buildInsertPurchaseOrderItemStatement,
  removePurchaseOrderItem,
  updatePurchaseOrderItem,
} from './purchase-order-item-mutations.js';

/**
 * 采购单仓储 (Purchase Order Repository)
 * ========================================
 *
 * 负责采购单的 CRUD 操作、明细管理、编号生成及成本查询。
 * 遵循项目 Repository 模式，只做数据访问，不做业务逻辑。
 *
 * @module repositories/PurchaseOrderRepository
 */

export class PurchaseOrderRepository {
  constructor(db) {
    this.db = db;
  }

  // ─── 编号生成 ───────────────────────────────────────────

  /**
   * 生成采购单号 PO-YYYYMMDD-NNN
   */
  async generatePoNo(_options = undefined) {
    return generatePurchaseOrderNo(this.db);
  }

  // ─── 主表 CRUD ─────────────────────────────────────────

  /**
   * 轻量存在性检查（仅查询主键 id，避免加载明细与收货聚合）
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async existsById(id) {
    const row = await this.db
      .prepare('SELECT id FROM purchase_orders WHERE id = ?')
      .bind(id)
      .first();
    return Boolean(row?.id);
  }

  /**
   * 创建采购单
   * @param {Object} data - { remark, currency, allocation_method, estimated_shipping_cost, estimated_tariff_cost }
   * @returns {Promise<Object>} 创建的采购单
   */
  async create(data) {
    const id = crypto.randomUUID();
    const now = Date.now();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const poNo = await this.generatePoNo();

      try {
        await this.db
          .prepare(
            `
          INSERT INTO purchase_orders (id, po_no, status, estimated_shipping_cost, estimated_tariff_cost, currency, allocation_method, remark, created_at, updated_at)
          VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)
        `
          )
          .bind(
            id,
            poNo,
            data.estimated_shipping_cost || 0,
            data.estimated_tariff_cost || 0,
            data.currency || 'CNY',
            data.allocation_method || 'by_quantity',
            data.remark || null,
            now,
            now
          )
          .run();

        return { id, po_no: poNo, status: 'draft', created_at: now };
      } catch (error) {
        if (!isPurchaseOrderNoConflictError(error) || attempt === 4) {
          throw error;
        }
      }
    }

    throw new Error('failed to create purchase order');
  }

  /**
   * P1-6：单 batch 原子创建采购单头 + 明细 + 批内断言关联预订单仍为 confirmed 且未归档。
   * 单批 <= 98 明细时零草稿残留；超 98 明细时回退分块写入并带批内订单状态守卫。
   */
  async createWithItemsAtomic(data = {}, items = [], { requiredConfirmedOrderIds = [] } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      return this.create(data);
    }

    const uniqueConfirmedIds = [...new Set((requiredConfirmedOrderIds || []).filter(Boolean))];
    const hydratedItems = await hydratePurchaseItemSnapshots({ db: this.db, items });
    for (const item of hydratedItems) {
      if (!item.product_id) throw new Error('product_id is required');
      if (!item.variant_id) throw new Error('variant_id is required');
    }

    const now = Date.now();
    // 1 条头 INSERT + N 条明细 INSERT + 1 条整批联合断言 <= 100
    if (hydratedItems.length <= 98 && typeof this.db?.batch === 'function') {
      const poId = crypto.randomUUID();
      const itemIds = hydratedItems.map(() => crypto.randomUUID());

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const poNo = await this.generatePoNo();
        const headerStatement = this.db
          .prepare(
            `
              INSERT INTO purchase_orders (id, po_no, status, estimated_shipping_cost, estimated_tariff_cost, currency, allocation_method, remark, created_at, updated_at)
              VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)
            `
          )
          .bind(
            poId,
            poNo,
            data.estimated_shipping_cost || 0,
            data.estimated_tariff_cost || 0,
            data.currency || 'CNY',
            data.allocation_method || 'by_quantity',
            data.remark || null,
            now,
            now
          );

        const itemStatements = hydratedItems.map((item, idx) =>
          buildInsertPurchaseOrderItemStatement(this.db, {
            id: itemIds[idx],
            poId,
            item,
            now,
            requireConfirmedPreOrder: uniqueConfirmedIds.length > 0,
          })
        );

        const assertionParts = [
          `(SELECT COUNT(*) FROM purchase_order_items WHERE po_id = ? AND id IN (SELECT value FROM json_each(?))) = ?`,
        ];
        const assertionParams = [poId, JSON.stringify(itemIds), itemIds.length];
        if (uniqueConfirmedIds.length > 0) {
          assertionParts.push(
            `(SELECT COUNT(*) FROM orders WHERE id IN (SELECT value FROM json_each(?)) AND status = 'confirmed' AND archived_at IS NULL) = ?`
          );
          assertionParams.push(JSON.stringify(uniqueConfirmedIds), uniqueConfirmedIds.length);
        }

        const assertionStatement = buildBooleanAssertionStatement(
          this.db,
          assertionParts.join(' AND '),
          assertionParams
        );

        try {
          await executeAtomicBatch(this.db, [
            headerStatement,
            ...itemStatements,
            assertionStatement,
          ]);
          return { id: poId, po_no: poNo, status: 'draft', created_at: now };
        } catch (error) {
          if (isPurchaseOrderNoConflictError(error) && attempt < 4) {
            continue;
          }
          if (isPreviousWriteAssertionError(error)) {
            throw new ConflictError(
              '关联预订单状态已变化、已归档或已绑定其他采购单，请刷新后重试'
            );
          }
          throw error;
        }
      }
      throw new Error('failed to create purchase order');
    }

    // 超 98 明细回退：先建草稿头 + 分块加明细（透传 requireConfirmedPreOrder 守卫）+ 失败原子清理草稿明细与草稿头
    const po = await this.create(data);
    try {
      await this.addItems(po.id, hydratedItems, {
        requireConfirmedPreOrder: uniqueConfirmedIds.length > 0,
      });
      if (uniqueConfirmedIds.length > 0 && typeof this.db?.batch === 'function') {
        await executeAtomicBatch(this.db, [
          buildBooleanAssertionStatement(
            this.db,
            `(SELECT COUNT(*) FROM orders WHERE id IN (SELECT value FROM json_each(?)) AND status = 'confirmed' AND archived_at IS NULL) = ?`,
            [JSON.stringify(uniqueConfirmedIds), uniqueConfirmedIds.length]
          ),
        ]);
      }
      return po;
    } catch (error) {
      try {
        await this.deleteDraftWithItems(po.id);
      } catch (cleanupError) {
        console.error('Purchase-order draft cleanup failed:', cleanupError);
      }
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('关联预订单状态已变化或已归档，请刷新后重试');
      }
      throw error;
    }
  }

  /**
   * 仅限草稿状态（status = 'draft'）：同 batch 原子清理新建失败的半成品采购单明细与草稿头，
   * 防止超 98 明细回退失败后残留半成品草稿锁死预订单绑定校验。
   */
  async deleteDraftWithItems(id) {
    if (!id) return false;
    const deleteItemsStatement = this.db
      .prepare(
        `DELETE FROM purchase_order_items
         WHERE po_id = ?
           AND EXISTS (
             SELECT 1
             FROM purchase_orders
             WHERE id = ?
               AND status = 'draft'
           )`
      )
      .bind(id, id);
    const deleteHeaderStatement = this.db
      .prepare(
        `DELETE FROM purchase_orders
         WHERE id = ?
           AND status = 'draft'`
      )
      .bind(id);

    if (typeof this.db?.batch === 'function') {
      const results = await executeAtomicBatch(this.db, [
        deleteItemsStatement,
        deleteHeaderStatement,
      ]);
      return hasChanges(results?.[1]);
    }
    await deleteItemsStatement.run();
    const result = await deleteHeaderStatement.run();
    return hasChanges(result);
  }

  async deleteIfEmptyDraft(id) {
    const result = await this.db
      .prepare(
        `
      DELETE FROM purchase_orders
      WHERE id = ?
        AND status = 'draft'
        AND NOT EXISTS (
          SELECT 1
          FROM purchase_order_items
          WHERE po_id = ?
        )
    `
      )
      .bind(id, id)
      .run();

    return hasChanges(result);
  }

  /**
   * 根据 ID 查找采购单 (含明细)
   */
  async findById(id, _options = undefined) {
    return findPurchaseOrderDetail({ db: this.db, id });
  }

  /**
   * 列表查询 (带分页和状态筛选)
   */
  async list(filters = {}, _options = undefined) {
    return listPurchaseOrders({ db: this.db, filters });
  }

  /**
   * 构建采购单基本字段更新语句（支持拼入 Service 层单批原子事务）。
   */
  buildUpdateStatement(id, updates, options = {}) {
    const allowedFields = [
      'remark',
      'currency',
      'allocation_method',
      'estimated_shipping_cost',
      'estimated_tariff_cost',
      'actual_shipping_cost',
      'actual_tariff_cost',
    ];

    const updateData = {};
    for (const [key, value] of Object.entries(updates || {})) {
      if (allowedFields.includes(key)) {
        updateData[key] = value;
      }
    }

    if (Object.keys(updateData).length === 0) return null;

    const expectedUpdatedAt =
      options?.expectedUpdatedAt ?? updates?.expectedUpdatedAt ?? null;

    updateData.updated_at = options?.timestamp ?? Date.now();
    const { clause, values } = buildSetClause(updateData);

    const whereClauses = ['id = ?'];
    const whereParams = [id];
    if (expectedUpdatedAt != null) {
      whereClauses.push('updated_at = ?');
      whereParams.push(Number(expectedUpdatedAt));
    }

    return this.db
      .prepare(`UPDATE purchase_orders SET ${clause} WHERE ${whereClauses.join(' AND ')}`)
      .bind(...values, ...whereParams);
  }

  /**
   * 更新采购单基本信息（支持将 expectedUpdatedAt 乐观锁下沉至 SQL WHERE）
   */
  async update(id, updates, options = {}) {
    const statement = this.buildUpdateStatement(id, updates, options);
    if (!statement) return false;
    const result = await statement.run();
    return hasChanges(result);
  }

  /**
   * 更新采购单状态
   */
  async updateStatus(id, newStatus) {
    const extra = newStatus === 'completed' ? ', completed_at = ?' : '';
    const params =
      newStatus === 'completed'
        ? [newStatus, Date.now(), Date.now(), id]
        : [newStatus, Date.now(), id];

    const result = await this.db
      .prepare(`UPDATE purchase_orders SET status = ?, updated_at = ?${extra} WHERE id = ?`)
      .bind(...params)
      .run();

    return hasChanges(result);
  }

  /**
   * 构建 CAS 方式更新采购单状态的语句（供单批原子事务复用）。
   */
  buildUpdateStatusIfCurrentStatement(id, currentStatus, nextStatus, { timestamp = Date.now() } = {}) {
    const extra =
      nextStatus === 'completed'
        ? ', completed_at = ?'
        : currentStatus === 'completed'
          ? ', completed_at = NULL'
          : '';
    const params =
      nextStatus === 'completed'
        ? [nextStatus, timestamp, timestamp, id, currentStatus]
        : [nextStatus, timestamp, id, currentStatus];

    const guardClauses = [];
    if (nextStatus === 'cancelled') {
      guardClauses.push(
        'AND NOT EXISTS (SELECT 1 FROM purchase_order_items poi WHERE poi.po_id = purchase_orders.id AND COALESCE(poi.received_qty, 0) > 0)'
      );
    } else if (nextStatus === 'arrived' && currentStatus !== 'completed') {
      guardClauses.push(
        'AND NOT EXISTS (SELECT 1 FROM purchase_order_items poi WHERE poi.po_id = purchase_orders.id AND MAX(COALESCE(poi.quantity, 0) - COALESCE(poi.received_qty, 0) - COALESCE(poi.cancelled_qty, 0), 0) > 0)'
      );
    }

    const guardSql = guardClauses.length > 0 ? ` ${guardClauses.join(' ')}` : '';
    return this.db
      .prepare(
        `UPDATE purchase_orders SET status = ?, updated_at = ?${extra} WHERE id = ? AND status = ?${guardSql}`
      )
      .bind(...params);
  }

  /**
   * CAS 方式更新采购单状态
   * 仅当当前状态及业务不变量（cancelled 无已收货 / arrived 无待收）同时满足时更新成功，
   * 消除并发收货/冲销与状态流转之间的 check-then-act 竞态。
   */
  async updateStatusIfCurrent(id, currentStatus, nextStatus, options = {}) {
    const result = await this.buildUpdateStatusIfCurrentStatement(
      id,
      currentStatus,
      nextStatus,
      options
    ).run();
    return hasChanges(result);
  }

  // ─── 明细操作 ──────────────────────────────────────────

  /**
   * 批量添加明细
   * @param {string} poId
   * @param {Array<{product_id, pre_order_id, quantity, unit_cost}>} items
   * @param {{ requireConfirmedPreOrder?: boolean }} [options]
   */
  async addItems(poId, items, options = undefined) {
    return addPurchaseOrderItems({
      db: this.db,
      poId,
      items,
      requireConfirmedPreOrder: Boolean(options?.requireConfirmedPreOrder),
    });
  }

  /**
   * 删除单条明细
   */
  async removeItem(poIdOrItemId, itemIdMaybe, _options = undefined) {
    return removePurchaseOrderItem({ db: this.db, poIdOrItemId, itemIdMaybe });
  }

  /**
   * 获取单条采购单明细
   * @param {string} poId
   * @param {string} itemId
   * @returns {Promise<Object|null>}
   */
  async findItemById(poId, itemId) {
    return this.db
      .prepare(
        `SELECT id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, unit_cost
         FROM purchase_order_items
         WHERE id = ? AND po_id = ?`
      )
      .bind(itemId, poId)
      .first();
  }

  /**
   * 更新单条明细项（数量/单价）
   * @param {string} itemId - 明细 ID
   * @param {Object} updates - { quantity?, unit_cost? }
   * @returns {Promise<boolean>} 是否更新成功
   */
  async updateItem(poIdOrItemId, itemIdOrUpdates, updatesMaybe, _options = undefined) {
    return updatePurchaseOrderItem({
      db: this.db,
      poIdOrItemId,
      itemIdOrUpdates,
      updatesMaybe,
    });
  }

  /**
   * 获取采购单的所有关联预订单 ID
   */
  async getLinkedOrderIds(poId) {
    return getLinkedOrderIds({ db: this.db, poId });
  }

  async findActiveBindingsByPreOrderIds(preOrderIds = []) {
    return findActiveBindingsByPreOrderIds({ db: this.db, preOrderIds });
  }

  /**
   * 获取采购单明细 (含商品信息，用于成本分摊计算)
   */
  async getItemsForAllocation(poId) {
    return getPurchaseOrderItemsForAllocation({ db: this.db, poId });
  }

  /**
   * 获取每个变体最近一次已完成且实际有收货的采购单成交单价
   * @param {string[]} variantIds
   * @returns {Promise<Record<string, number>>}
   */
  async getLastPurchasePricesByVariant(variantIds = []) {
    return getLastPurchasePricesByVariant({ db: this.db, variantIds });
  }

  // ─── 统计查询 ──────────────────────────────────────────

  /**
   * 获取采购统计概览
   */
  async getStats(_options = undefined) {
    return getPurchaseOrderStats({ db: this.db });
  }

  /**
   * 获取进行中的活跃采购单摘要（供仪表盘指挥台消费，不含敏感单价）
   */
  async listActive(limit = 5) {
    return listActivePurchaseOrders({ db: this.db, limit });
  }

  /**
   * 仪表盘采购统计与活跃采购单单 SQL 合并查询
   */
  async getDashboardOverview({ activeLimit = 5 } = {}) {
    return getPurchaseOrderDashboardOverview({ db: this.db, activeLimit });
  }

  // ─── 内部工具 ──────────────────────────────────────────
}
