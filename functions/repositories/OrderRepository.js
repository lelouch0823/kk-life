/**
 * 订单仓库 (Order Repository) - Facade
 * =====================================
 *
 * 该类作为订单数据操作的统一入口，委托给子模块处理具体逻辑。
 * 遵循 Repository Pattern + Facade Pattern。
 *
 * @module repositories/OrderRepository
 */

import { OrderTimelineRepository } from './OrderTimelineRepository.js';
import { chunkArray } from '../lib/db/batch.js';
import { expandOrderStatusFilter } from '../api/utils/constants.js';
import { BadRequestError } from '../lib/hono/errors.js';
import * as queries from './order/queries.js';
import * as mutations from './order/mutations.js';

const SAFE_IN_CHUNK_SIZE = 90;

const DEFAULT_ADMIN_EXPORT_LIMIT = 5000;
const MAX_ADMIN_EXPORT_LIMIT = 10000;
const MAX_ADMIN_EXPORT_IDS = 1000;

export class OrderRepository {
  /**
   * 构造函数
   * @param {D1Database} db - Cloudflare D1 数据库实例 (env.DB)
   * @param {Object} [deps={}] - 依赖注入
   * @param {Function} [deps.InventoryServiceFactory] - 工厂函数，接收 db 返回 InventoryService 实例
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.timelineRepo = new OrderTimelineRepository(db);
    this._InventoryServiceFactory = deps.InventoryServiceFactory || null;
    // 懒加载 inventoryService，仅在需要时通过工厂函数创建
    this._inventoryService = null;
  }

  /**
   * 获取 InventoryService 实例（懒加载）
   * @returns {Object|null}
   */
  get inventoryService() {
    if (!this._inventoryService && this._InventoryServiceFactory) {
      this._inventoryService = this._InventoryServiceFactory(this.db);
    }
    return this._inventoryService;
  }

  // ========================================
  // 查询方法 (READ Operations)
  // ========================================

  /** @see queries.findById */
  async findById(id) {
    return queries.findById(this.db, id);
  }

  /** @see queries.findActiveById */
  async findActiveById(id) {
    return queries.findActiveById(this.db, id);
  }

  /**
   * 根据 ID 查询订单编号
   * @param {string} id 订单 ID
   * @returns {Promise<{order_no: string}|null>}
   */
  async findOrderNoById(id) {
    const result = await this.db
      .prepare('SELECT order_no FROM orders WHERE id = ?')
      .bind(id)
      .first();
    return result || null;
  }

  /**
   * 批量查询订单核心字段
   * @param {string[]} ids 订单 ID 列表
   * @returns {Promise<Array>}
   */
  async findByIds(ids) {
    if (!ids || !Array.isArray(ids) || ids.length === 0) return [];
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) return [];
    const results = [];
    for (const idChunk of chunkArray(uniqueIds, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = idChunk.map(() => '?').join(',');
      const stmt = this.db.prepare(
        `SELECT id, order_no, salesperson_id, status FROM orders WHERE id IN (${placeholders})`
      );
      const result = await stmt.bind(...idChunk).all();
      results.push(...(result.results || []));
    }
    return results;
  }

  /**
   * 获取订单关联的文件 ID 列表
   * @param {string} orderId 订单 ID
   * @returns {Promise<string[]>}
   */
  async getFileIds(orderId) {
    const result = await this.db
      .prepare('SELECT file_id FROM order_files WHERE order_id = ? ORDER BY sort_order')
      .bind(orderId)
      .all();
    return (result.results || []).map((row) => row.file_id);
  }

  /** @see queries.findByIdAndSalesperson */
  async findByIdAndSalesperson(id, salespersonId) {
    return queries.findByIdAndSalesperson(this.db, id, salespersonId);
  }

  /** @see queries.listBySalesperson */
  async listBySalesperson(salespersonId, options) {
    return queries.listBySalesperson(this.db, salespersonId, options);
  }

  /** @see queries.findStalePending */
  async findStalePending(thresholdTimestamp, options) {
    return queries.findStalePending(this.db, thresholdTimestamp, options);
  }

  /** @see queries.findApproachingDeadline */
  async findApproachingDeadline(startDate, endDate, options) {
    return queries.findApproachingDeadline(this.db, startDate, endDate, options);
  }

  /** @see queries.listForAdmin */
  async listForAdmin(options) {
    return queries.listForAdmin(this.db, options);
  }

  /**
   * 管理员导出订单数据
   * @param {{ status?: string, ids?: string[] }} options
   * @returns {Promise<Array>}
   */
  async exportForAdmin(options = {}) {
    if (Array.isArray(options.storeIds) && options.storeIds.length === 0) {
      return [];
    }
    const baseConditions = ['o.archived_at IS NULL'];
    const baseParams = [];

    if (Array.isArray(options.storeIds)) {
      const scopedStores = [...new Set(options.storeIds.filter(Boolean))];
      if (scopedStores.length === 0) return [];
      baseConditions.push('o.store_id IN (SELECT value FROM json_each(?))');
      baseParams.push(JSON.stringify(scopedStores));
    }

    if (options.status) {
      const statusValues = expandOrderStatusFilter(options.status);
      if (statusValues.length === 1) {
        baseConditions.push('o.status = ?');
        baseParams.push(statusValues[0]);
      } else if (statusValues.length > 1) {
        baseConditions.push(`o.status IN (${statusValues.map(() => '?').join(', ')})`);
        baseParams.push(...statusValues);
      }
    }

    if (options.ids && options.ids.length > 0) {
      const uniqueIds = [...new Set(options.ids.filter(Boolean))];
      if (uniqueIds.length === 0) return [];
      if (uniqueIds.length > MAX_ADMIN_EXPORT_IDS) {
        throw new BadRequestError(`单次按勾选导出最多支持 ${MAX_ADMIN_EXPORT_IDS} 条订单`);
      }
      // 严守 D1 单条 SQL 最多 100 个绑定参数硬上限：扣除 baseParams 后动态确定 idChunk 大小（<=90 且总绑定 <=95）
      const maxChunkSize = Math.max(1, Math.min(SAFE_IN_CHUNK_SIZE, 95 - baseParams.length));
      const rows = [];
      for (const idChunk of chunkArray(uniqueIds, maxChunkSize)) {
        const placeholders = idChunk.map(() => '?').join(',');
        const whereClause = [...baseConditions, `o.id IN (${placeholders})`].join(' AND ');
        const sql = `
          SELECT o.id, o.order_no, o.status, o.created_at, o.updated_at,
                 s.name as salesperson_name
          FROM orders o
          LEFT JOIN salespersons s ON s.id = o.salesperson_id
          WHERE ${whereClause}
          ORDER BY o.created_at DESC
        `;
        const result = await this.db
          .prepare(sql)
          .bind(...baseParams, ...idChunk)
          .all();
        rows.push(...(result.results || []));
      }
      return rows.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
    }

    const safeLimit = Math.min(
      Math.max(1, Math.trunc(Number(options.limit) || DEFAULT_ADMIN_EXPORT_LIMIT)),
      MAX_ADMIN_EXPORT_LIMIT
    );
    const whereClause = baseConditions.join(' AND ');
    const sql = `
      SELECT o.id, o.order_no, o.status, o.created_at, o.updated_at,
             s.name as salesperson_name
      FROM orders o
      LEFT JOIN salespersons s ON s.id = o.salesperson_id
      WHERE ${whereClause}
      ORDER BY o.created_at DESC
      LIMIT ?
    `;
    const result = await this.db
      .prepare(sql)
      .bind(...baseParams, safeLimit)
      .all();
    return result.results || [];
  }

  /** @see queries.getFiles */
  async getFiles(orderId) {
    return queries.getFiles(this.db, orderId);
  }

  // ========================================
  // 变更方法 (WRITE Operations)
  // ========================================

  /** @see mutations.create */
  async create(data) {
    return mutations.create(this.db, this.timelineRepo, data);
  }

  /** @see mutations.updateComposite */
  async updateComposite(payload) {
    return mutations.updateComposite(this.db, {
      ...payload,
      inventoryService: payload?.inventoryService || this.inventoryService,
    });
  }

  /** @see mutations.updateStatus */
  async updateStatus(id, newStatus, actorType, options) {
    return mutations.updateStatus(this.db, id, newStatus, actorType, {
      ...(options || {}),
      inventoryService: options?.inventoryService || this.inventoryService,
    });
  }

  /** @see mutations.updateFiles */
  async updateFiles(orderId, fileIds) {
    return mutations.updateFiles(this.db, orderId, fileIds);
  }

  /** @see mutations.batchUpdateStatus */
  async batchUpdateStatus(ids, newStatus, timeline, options) {
    return mutations.batchUpdateStatus(this.db, this.timelineRepo, ids, newStatus, timeline, {
      ...(options || {}),
      inventoryService: options?.inventoryService || this.inventoryService,
    });
  }

  /** @see mutations.markAsRead */
  async markAsRead(id, actorType) {
    return mutations.markAsRead(this.db, id, actorType);
  }

  /** @see mutations.setUnread */
  async setUnread(id, actorType) {
    return mutations.setUnread(this.db, id, actorType);
  }

  /** @see mutations.archive */
  async archive(id, archivedBy = null) {
    return mutations.archive(this.db, id, archivedBy);
  }

  /** @see mutations.restore */
  async restore(id) {
    return mutations.restore(this.db, id);
  }

  /**
   * 标记订单为已交付
   * @param {string} id 订单 ID
   * @param {{ timestamp: number, deliveredBy?: string, note?: string }} options
   */
  async markDelivered(id, { timestamp, deliveredBy = null, note = '' } = {}) {
    // P2-11：下沉状态、交付态与全量发货条件至 SQL WHERE，防并发退货/撤销发货/作废被穿透覆盖为 delivered
    const sql = `
      UPDATE orders
      SET delivery_status = 'delivered',
          delivered_at = ?,
          delivered_by = ?,
          delivery_note = ?,
          updated_at = ?
      WHERE id = ?
        AND archived_at IS NULL
        AND status IN ('fulfilled', 'delivered')
        AND COALESCE(delivery_status, '') NOT IN ('delivered', 'returned', 'partially_returned')
        AND NOT EXISTS (
          SELECT 1 FROM order_lines ol
          WHERE ol.order_id = orders.id
            AND COALESCE(ol.shipped_qty, 0) < MAX(COALESCE(ol.ordered_qty, 0) - COALESCE(ol.cancelled_qty, 0), 0)
        )
    `;
    const stmt = this.db.prepare(sql).bind(timestamp, deliveredBy, note, timestamp, id);
    const result = await stmt.run();
    return {
      params: [timestamp, deliveredBy, note, timestamp, id],
      changes: result?.meta?.changes || 0,
    };
  }

  /**
   * 查询订单及其发货聚合信息（用于交付确认校验）
   * @param {string} orderId
   * @returns {Promise<Object|null>}
   */
  async findWithDeliveryInfo(orderId) {
    const row = await this.db
      .prepare(
        `SELECT
            o.id,
            o.order_no,
            o.status,
            o.fulfillment_status,
            o.delivery_status,
            o.delivered_at,
            o.delivered_by,
            o.delivery_note,
            COALESCE(SUM(ol.ordered_qty), 0) AS ordered_qty,
            COALESCE(SUM(ol.shipped_qty), 0) AS shipped_qty,
            COALESCE(SUM(ol.cancelled_qty), 0) AS cancelled_qty
         FROM orders o
         LEFT JOIN order_lines ol ON ol.order_id = o.id
         WHERE o.id = ?
           AND o.archived_at IS NULL
         GROUP BY
            o.id,
            o.order_no,
            o.status,
            o.fulfillment_status,
            o.delivery_status,
            o.delivered_at,
            o.delivered_by,
            o.delivery_note
         LIMIT 1`
      )
      .bind(orderId)
      .first();
    return row || null;
  }

  /** @see mutations.deleteWithRelations */
  async deleteOrderCascading(id) {
    return mutations.deleteWithRelations(this.db, id);
  }

  /**
   * 聚合订单行的履约进度（reserved/shipped/received/cancelled）。
   * 供终态守卫使用：归档前不允许存在预留（B-H2），
   * 彻底删除前不允许存在已发货/已预留的履约事实（B-M1）。
   * @param {string} orderId
   * @returns {Promise<{reserved_qty: number, shipped_qty: number, received_qty: number, cancelled_qty: number}>}
   */
  async getLineProgressTotals(orderId) {
    const row = await this.db
      .prepare(
        `SELECT
            COALESCE(SUM(reserved_qty), 0) AS reserved_qty,
            COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
            COALESCE(SUM(received_qty), 0) AS received_qty,
            COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
         FROM order_lines
         WHERE order_id = ?`
      )
      .bind(orderId)
      .first();
    return {
      reserved_qty: Number(row?.reserved_qty) || 0,
      shipped_qty: Number(row?.shipped_qty) || 0,
      received_qty: Number(row?.received_qty) || 0,
      cancelled_qty: Number(row?.cancelled_qty) || 0,
    };
  }
}
