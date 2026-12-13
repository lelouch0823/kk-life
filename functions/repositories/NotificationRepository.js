/**
 * 通知仓库 (Notification Repository)
 * ===================================
 *
 * 封装所有与通知 (notifications) 表相关的数据库操作，支持管理端与销售端双向通知。
 *
 * SOTA 加固（OUT-02）：
 * 1. `countUnreadForAdmin` / `countUnreadForSalesperson` 独立于列表过滤条件 `unreadOnly`，
 *    无论 `unreadOnly` 为 true 或 false，列表接口均返回准确未读总数 `unreadCount`；
 * 2. 意外 D1 错误直接向上传播，严禁静默吞错返回 `0`；
 * 3. `_buildAdminStoreClause` 改用 `json_each(?)` 单参数绑定，彻底消除 80 门店静默截断。
 *
 * @module repositories/NotificationRepository
 */
import { generateId, now } from '../api/utils/id.js';
import { parseJsonObject } from '../api/utils/json.js';
import { executeBatchChunks } from '../lib/db/batch.js';
import { isMissingColumnError, isUniqueConstraintError } from '../lib/db/errors.js';

const ALLOWED_SCHEMA_COLUMNS = new Set([
  'receiver',
  'salesperson_id',
  'order_id',
  'source_consumer',
  'source_event_id',
  'dedupe_key',
]);

export class NotificationRepository {
  db;
  columnExistsCache = new Map();

  static clearSchemaColumnCache() {
    if (NotificationRepository._schemaColumnCache) {
      NotificationRepository._schemaColumnCache.clear();
    }
  }

  /**
   * 构造函数
   * @param db Cloudflare D1 数据库实例 (env.DB)
   */
  constructor(db) {
    this.db = db;
  }

  // ========================================
  // 创建通知 (CREATE)
  // ========================================

  async create({
    type,
    title,
    content = '',
    link = '',
    receiver,
    salespersonId = null,
    orderId = null,
    metadata = null,
  }) {
    const id = generateId();
    const timestamp = now();
    const metadataJson = metadata ? JSON.stringify(metadata) : null;
    try {
      await this.db
        .prepare(
          `
        INSERT INTO notifications
          (id, type, title, content, link, is_read, receiver, salesperson_id, order_id, metadata, created_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
        `
        )
        .bind(id, type, title, content, link, receiver, salespersonId, orderId, metadataJson, timestamp)
        .run();
    } catch (error) {
      if (!isMissingColumnError(error, ['receiver', 'salesperson_id', 'order_id'])) {
        throw error;
      }
      await this.db
        .prepare(
          `
        INSERT INTO notifications
          (id, type, title, content, link, is_read, metadata, created_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
        `
        )
        .bind(id, type, title, content, link, metadataJson, timestamp)
        .run();
    }
    return { id };
  }

  async createFromDomainEvent({
    type,
    title,
    content = '',
    link = '',
    receiver,
    salespersonId = null,
    orderId = null,
    metadata = null,
    sourceConsumer,
    sourceEventId,
    dedupeKey,
  }) {
    try {
      const existing = await this.findBySourceDedupe({
        sourceConsumer,
        dedupeKey,
        receiver,
        salespersonId,
      });
      if (existing) {
        return { id: existing.id, created: false };
      }
      const id = generateId();
      const timestamp = now();
      const metadataJson = metadata ? JSON.stringify(metadata) : null;
      await this.db
        .prepare(
          `
        INSERT INTO notifications
          (
            id,
            type,
            title,
            content,
            link,
            is_read,
            receiver,
            salesperson_id,
            order_id,
            metadata,
            source_consumer,
            source_event_id,
            dedupe_key,
            created_at
          )
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        )
        .bind(
          id,
          type,
          title,
          content,
          link,
          receiver,
          salespersonId,
          orderId,
          metadataJson,
          sourceConsumer,
          sourceEventId,
          dedupeKey,
          timestamp
        )
        .run();
      return { id, created: true };
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const existing = await this.findBySourceDedupe({
          sourceConsumer,
          dedupeKey,
          receiver,
          salespersonId,
        });
        if (existing) {
          return { id: existing.id, created: false };
        }
      }
      if (!isMissingColumnError(error, ['source_consumer', 'source_event_id', 'dedupe_key'])) {
        throw error;
      }
      const legacyResult = await this.create({
        type,
        title,
        content,
        link,
        receiver,
        salespersonId,
        orderId,
        metadata,
      });
      return {
        id: legacyResult.id,
        created: true,
      };
    }
  }

  async createBatch(notifications) {
    if (!notifications || notifications.length === 0) return;
    const timestamp = now();
    const records = notifications.map((n) => ({
      id: generateId(),
      type: n.type || 'order',
      title: n.title,
      content: n.content || '',
      link: n.link || '',
      receiver: n.receiver,
      salespersonId: n.salespersonId || null,
      orderId: n.orderId || null,
      metadataJson: n.metadata ? JSON.stringify(n.metadata) : null,
    }));
    try {
      const statements = records.map((n) =>
        this.db
          .prepare(
            `
          INSERT INTO notifications
            (id, type, title, content, link, is_read, receiver, salesperson_id, order_id, metadata, created_at)
          VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
          `
          )
          .bind(
            n.id,
            n.type,
            n.title,
            n.content,
            n.link,
            n.receiver,
            n.salespersonId,
            n.orderId,
            n.metadataJson,
            timestamp
          )
      );
      await executeBatchChunks(this.db, statements);
    } catch (error) {
      if (!isMissingColumnError(error, ['receiver', 'salesperson_id', 'order_id'])) {
        throw error;
      }
      const legacyStatements = records.map((n) =>
        this.db
          .prepare(
            `
          INSERT INTO notifications
            (id, type, title, content, link, is_read, metadata, created_at)
          VALUES (?, ?, ?, ?, ?, 0, ?, ?)
          `
          )
          .bind(n.id, n.type, n.title, n.content, n.link, n.metadataJson, timestamp)
      );
      await executeBatchChunks(this.db, legacyStatements);
    }
  }

  // ========================================
  // 查询通知 (READ)
  // ========================================

  async _resolveSelectColumns() {
    const hasReceiver = await this._checkColumnExists('receiver');
    let hasOrderId = false;
    try {
      hasOrderId = await this._checkColumnExists('order_id');
    } catch (error) {
      if (!isMissingColumnError(error, ['order_id'])) {
        console.warn('[NotificationRepository] _resolveSelectColumns order_id check failed:', error?.message);
        throw error;
      }
    }
    const columns = ['id', 'type', 'title', 'content', 'is_read', 'metadata', 'link', 'created_at'];
    if (hasReceiver) {
      columns.push('receiver');
    }
    if (hasOrderId) {
      columns.push('order_id');
    }
    return {
      selectColumns: columns.join(', '),
      hasReceiver,
      hasOrderId,
    };
  }

  /**
   * 构造门店数据作用域条件：使用 `json_each(?)` 单参数绑定，支持任意数量门店且严格遵守 D1 100 参数上限。
   */
  _buildAdminStoreClause(storeIds = null) {
    if (!Array.isArray(storeIds)) {
      return { empty: false, clause: '', bindings: [] };
    }
    const scoped = [...new Set(storeIds.filter(Boolean))];
    if (scoped.length === 0) {
      return { empty: true, clause: ' AND 1=0', bindings: [] };
    }
    return {
      empty: false,
      clause:
        ' AND EXISTS (SELECT 1 FROM orders o WHERE o.id = notifications.order_id AND o.archived_at IS NULL AND o.store_id IN (SELECT value FROM json_each(?)))',
      bindings: [JSON.stringify(scoped)],
    };
  }

  /**
   * 统计管理端真实未读通知数（始终统计全部未读，不受列表 unreadOnly 过滤影响；D1 异常直接抛出）。
   */
  async countUnreadForAdmin({ storeIds = null } = {}) {
    const storeFilter = this._buildAdminStoreClause(storeIds);
    if (storeFilter.empty) return 0;

    const hasReceiver = await this._checkColumnExists('receiver');
    const sql = hasReceiver
      ? `SELECT COUNT(*) as count FROM notifications WHERE receiver = 'admin' AND is_read = 0${storeFilter.clause}`
      : `SELECT COUNT(*) as count FROM notifications WHERE is_read = 0${storeFilter.clause}`;
    const stmt = this.db.prepare(sql);
    const result =
      storeFilter.bindings.length > 0
        ? await stmt.bind(...storeFilter.bindings).first()
        : await stmt.first();
    return Number(result?.count || 0);
  }

  /**
   * 统计销售员真实未读通知数（始终统计全部未读，D1 异常直接抛出）。
   */
  async countUnreadForSalesperson(salespersonId) {
    const [hasReceiver, hasSalespersonId] = await Promise.all([
      this._checkColumnExists('receiver'),
      this._checkColumnExists('salesperson_id'),
    ]);
    if (!hasReceiver || !hasSalespersonId) {
      return 0;
    }

    const result = await this.db
      .prepare(
        `SELECT COUNT(*) as count
         FROM notifications
         WHERE receiver = 'sales' AND salesperson_id = ? AND is_read = 0`
      )
      .bind(salespersonId)
      .first();
    return Number(result?.count || 0);
  }

  /**
   * 获取管理端通知列表（始终返回真实未读数量 unreadCount）
   */
  async listForAdmin({ unreadOnly = false, limit = 20, storeIds = null } = {}) {
    const storeFilter = this._buildAdminStoreClause(storeIds);
    if (storeFilter.empty) {
      return { list: [], unreadCount: 0 };
    }
    const { selectColumns, hasReceiver } = await this._resolveSelectColumns();
    const conditions = [];
    const params = [];
    if (hasReceiver) {
      conditions.push(`receiver = 'admin'`);
    }
    if (unreadOnly) {
      conditions.push(`is_read = 0`);
    }
    let sql = `SELECT ${selectColumns} FROM notifications`;
    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(' AND ')}${storeFilter.clause}`;
    } else if (storeFilter.clause) {
      sql += ` WHERE 1=1${storeFilter.clause}`;
    }
    params.push(...storeFilter.bindings);
    sql += ` ORDER BY is_read ASC, created_at DESC, id DESC LIMIT ?`;
    params.push(limit);

    const [{ results }, unreadCount] = await Promise.all([
      this.db.prepare(sql).bind(...params).all(),
      this.countUnreadForAdmin({ storeIds }),
    ]);

    return {
      list: (results || []).map(this._mapNotification),
      unreadCount,
    };
  }

  async pollForAdmin({ lastId = null, limit = 5, storeIds = null } = {}) {
    const storeFilter = this._buildAdminStoreClause(storeIds);
    if (storeFilter.empty) {
      return { unreadCount: 0, latestId: null, newNotifications: [] };
    }
    const [{ selectColumns, hasReceiver }, unreadCount, latestId] = await Promise.all([
      this._resolveSelectColumns(),
      this.countUnreadForAdmin({ storeIds }),
      this._getLatestNotificationId(storeIds),
    ]);
    if (lastId && latestId && lastId === latestId) {
      return { unreadCount, latestId, newNotifications: [] };
    }
    const baseWhere = hasReceiver
      ? ` WHERE receiver = 'admin'${storeFilter.clause}`
      : storeFilter.clause
        ? ` WHERE 1=1${storeFilter.clause}`
        : '';
    const queryLatestAdminNotifications = async () => {
      const { results } = await this.db
        .prepare(
          `SELECT ${selectColumns} FROM notifications${baseWhere} ORDER BY created_at DESC, id DESC LIMIT ?`
        )
        .bind(...storeFilter.bindings, limit)
        .all();
      return (results || []).map(this._mapNotification);
    };
    let newNotifications = [];
    if (lastId) {
      try {
        const cursorSql = hasReceiver
          ? `SELECT created_at, id FROM notifications WHERE id = ? AND receiver = 'admin'${storeFilter.clause} LIMIT 1`
          : `SELECT created_at, id FROM notifications WHERE id = ?${storeFilter.clause} LIMIT 1`;
        const cursorRow = await this.db
          .prepare(cursorSql)
          .bind(lastId, ...storeFilter.bindings)
          .first();
        if (!cursorRow) {
          newNotifications = await queryLatestAdminNotifications();
        } else {
          const conditions = [];
          const params = [];
          if (hasReceiver) {
            conditions.push(`receiver = 'admin'`);
          }
          conditions.push(`(created_at > ? OR (created_at = ? AND id > ?))`);
          params.push(cursorRow.created_at, cursorRow.created_at, cursorRow.id);
          const newSql = `SELECT ${selectColumns} FROM notifications WHERE ${conditions.join(' AND ')}${storeFilter.clause} ORDER BY created_at DESC, id DESC LIMIT ?`;
          params.push(...storeFilter.bindings, limit);
          const { results } = await this.db.prepare(newSql).bind(...params).all();
          newNotifications = (results || []).map(this._mapNotification);
        }
      } catch (error) {
        console.warn('[NotificationRepository] pollForAdmin query failed:', error?.message);
        newNotifications = await queryLatestAdminNotifications();
      }
    } else {
      newNotifications = await queryLatestAdminNotifications();
    }
    return { unreadCount, latestId, newNotifications };
  }

  async _getLatestNotificationId(storeIds = null) {
    const storeFilter = this._buildAdminStoreClause(storeIds);
    if (storeFilter.empty) return null;
    let sql = `SELECT id FROM notifications`;
    let hasWhere = false;
    try {
      const hasReceiver = await this._checkColumnExists('receiver');
      if (hasReceiver) {
        sql += ` WHERE receiver = 'admin'`;
        hasWhere = true;
      }
    } catch (error) {
      if (!isMissingColumnError(error, ['receiver'])) {
        console.warn('[NotificationRepository] _getLatestNotificationId check failed:', error?.message);
        throw error;
      }
    }
    if (storeFilter.clause) {
      sql += hasWhere ? storeFilter.clause : ` WHERE 1=1${storeFilter.clause}`;
    }
    sql += ` ORDER BY created_at DESC, id DESC LIMIT 1`;
    const stmt = this.db.prepare(sql);
    const latestRow =
      storeFilter.bindings.length > 0
        ? await stmt.bind(...storeFilter.bindings).first()
        : await stmt.first();
    return latestRow?.id || null;
  }

  async _checkColumnExists(columnName) {
    if (!ALLOWED_SCHEMA_COLUMNS.has(columnName)) {
      throw new Error(`Unsupported notifications column check: ${columnName}`);
    }
    if (!NotificationRepository._schemaColumnCache) {
      NotificationRepository._schemaColumnCache = new Map();
    }
    if (NotificationRepository._schemaColumnCache.has(columnName)) {
      return NotificationRepository._schemaColumnCache.get(columnName);
    }
    if (this.columnExistsCache.has(columnName)) {
      const cached = this.columnExistsCache.get(columnName);
      NotificationRepository._schemaColumnCache.set(columnName, cached);
      return cached;
    }
    try {
      await this.db.prepare(`SELECT ${columnName} FROM notifications LIMIT 1`).first();
      this.columnExistsCache.set(columnName, true);
      NotificationRepository._schemaColumnCache.set(columnName, true);
      return true;
    } catch (error) {
      if (isMissingColumnError(error, [columnName])) {
        this.columnExistsCache.set(columnName, false);
        NotificationRepository._schemaColumnCache.set(columnName, false);
        return false;
      }
      console.warn('[NotificationRepository] _checkColumnExists unexpected error:', error?.message);
      throw error;
    }
  }

  /**
   * 获取销售端通知列表（始终返回真实未读数量 unreadCount）
   */
  async listForSalesperson(salespersonId, { unreadOnly = false, limit = 20 } = {}) {
    const [{ selectColumns, hasReceiver }, hasSalespersonId] = await Promise.all([
      this._resolveSelectColumns(),
      this._checkColumnExists('salesperson_id'),
    ]);
    if (!hasReceiver || !hasSalespersonId) {
      return { list: [], unreadCount: 0 };
    }
    let sql = `SELECT ${selectColumns} FROM notifications WHERE receiver = 'sales' AND salesperson_id = ?`;
    const params = [salespersonId];
    if (unreadOnly) {
      sql += ` AND is_read = 0`;
    }
    sql += ` ORDER BY is_read ASC, created_at DESC, id DESC LIMIT ?`;
    params.push(limit);
    const [{ results }, unreadCount] = await Promise.all([
      this.db.prepare(sql).bind(...params).all(),
      this.countUnreadForSalesperson(salespersonId),
    ]);
    return {
      list: (results || []).map(this._mapNotification),
      unreadCount,
    };
  }

  // ========================================
  // 标记已读 (UPDATE)
  // ========================================

  async markAsReadForAdmin(id, { storeIds = null } = {}) {
    const storeFilter = this._buildAdminStoreClause(storeIds);
    if (storeFilter.empty) return;
    try {
      await this.db
        .prepare(
          `UPDATE notifications SET is_read = 1 WHERE id = ? AND receiver = 'admin'${storeFilter.clause}`
        )
        .bind(id, ...storeFilter.bindings)
        .run();
    } catch (error) {
      if (!isMissingColumnError(error, ['receiver'])) {
        throw error;
      }
      await this.db
        .prepare(`UPDATE notifications SET is_read = 1 WHERE id = ?${storeFilter.clause}`)
        .bind(id, ...storeFilter.bindings)
        .run();
    }
  }

  async markAsReadForSalesperson(id, salespersonId) {
    try {
      await this.db
        .prepare(
          `UPDATE notifications SET is_read = 1 WHERE id = ? AND receiver = 'sales' AND salesperson_id = ?`
        )
        .bind(id, salespersonId)
        .run();
    } catch (error) {
      if (!isMissingColumnError(error, ['receiver', 'salesperson_id'])) {
        throw error;
      }
    }
  }

  async markAllAsReadForAdmin({ storeIds = null } = {}) {
    const storeFilter = this._buildAdminStoreClause(storeIds);
    if (storeFilter.empty) return;
    try {
      const stmt = this.db.prepare(
        `UPDATE notifications SET is_read = 1 WHERE receiver = 'admin' AND is_read = 0${storeFilter.clause}`
      );
      if (storeFilter.bindings.length > 0) {
        await stmt.bind(...storeFilter.bindings).run();
      } else {
        await stmt.run();
      }
    } catch (error) {
      if (!isMissingColumnError(error, ['receiver'])) {
        throw error;
      }
      const stmt = this.db.prepare(
        `UPDATE notifications SET is_read = 1 WHERE is_read = 0${storeFilter.clause}`
      );
      if (storeFilter.bindings.length > 0) {
        await stmt.bind(...storeFilter.bindings).run();
      } else {
        await stmt.run();
      }
    }
  }

  async markAllAsReadForSalesperson(salespersonId) {
    try {
      await this.db
        .prepare(
          `UPDATE notifications SET is_read = 1 WHERE receiver = 'sales' AND salesperson_id = ? AND is_read = 0`
        )
        .bind(salespersonId)
        .run();
    } catch (error) {
      if (!isMissingColumnError(error, ['receiver', 'salesperson_id'])) {
        throw error;
      }
    }
  }

  async findBySourceDedupe({ sourceConsumer, dedupeKey, receiver, salespersonId = null }) {
    return this.db
      .prepare(
        `
        SELECT *
        FROM notifications
        WHERE source_consumer = ?
          AND dedupe_key = ?
          AND receiver = ?
          AND COALESCE(salesperson_id, '') = ?
        ORDER BY created_at DESC
        LIMIT 1
        `
      )
      .bind(sourceConsumer, dedupeKey, receiver, salespersonId || '')
      .first();
  }

  _mapNotification(n) {
    return {
      id: n.id,
      type: n.type,
      title: n.title,
      content: n.content,
      link: n.link,
      is_read: n.is_read,
      receiver: n.receiver || 'admin',
      orderId: n.order_id,
      metadata: parseJsonObject(n.metadata, null),
      created_at: n.created_at,
    };
  }
}
