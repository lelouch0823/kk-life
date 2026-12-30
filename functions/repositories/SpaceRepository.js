import { buildSetClause, inClause } from '../api/utils/sql.js';
import { generateId } from '../api/utils/id.js';
import { chunkArray, executeAtomicBatch, executeBatchChunks } from '../lib/db/batch.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import {
  SPACE_ACTIVE_VARIANT_PRIMARY_IMAGE_JOIN_SQL,
  SPACE_PRODUCT_PROJECTION_COLUMNS_SQL,
  SPACE_SAFE_FILE_COLUMNS_F,
  SPACE_VARIANT_IMAGE_PROJECTION_SQL,
} from './_shared/space-product-projection.js';

const MAX_SPACE_ANCESTOR_DEPTH = 32;

const DEFAULT_SPACE_LIST_LIMIT = 500;
const MAX_SPACE_LIST_LIMIT = 2000;
const DEFAULT_SPACE_FILES_LIMIT = 1000;
const MAX_SPACE_FILES_LIMIT = 2000;

function normalizeBoundedLimit(limit, defaultLimit, maxLimit) {
  const parsed = Number(limit);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultLimit;
  return Math.min(Math.floor(parsed), maxLimit);
}
/**
 * 共享空间仓库 (Space Repository)
 * ===================================
 *
 * 负责共享空间 (Spaces) 及其关联文件 (Space Files) 的数据库操作。
 * 遵循 SOTA 模式，集成真实的统计查询逻辑。
 */
export class SpaceRepository {
  db;
  now;
  /** 允许通过 update() 修改的列名白名单 */
  static ALLOWED_UPDATE_COLUMNS = new Set([
    'name',
    'description',
    'is_public',
    'password',
    'share_token',
    'expires_at',
    'template',
    'template_data',
    'share_mode',
    'product_id',
    'variant_id',
    'cover_file_id',
    'sort_order',
    'parent_id',
    'updated_at',
  ]);
  /**
   * 构造函数
   * @param db Cloudflare D1 数据库实例
   * @param deps 依赖注入
   * @param deps.now 时间戳函数，默认 Date.now
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
  }
  _nonExpiredSpaceWhereClause(alias = 's') {
    return `(${alias}.expires_at IS NULL OR ${alias}.expires_at >= ?)`;
  }
  _salespersonSafeSpaceColumnsSQL(alias = 's') {
    return `
          ${alias}.id,
          ${alias}.parent_id,
          ${alias}.name,
          ${alias}.description,
          ${alias}.template,
          ${alias}.template_data,
          ${alias}.cover_file_id,
          ${alias}.share_token,
          ${alias}.is_public,
          ${alias}.expires_at,
          ${alias}.view_count,
          ${alias}.download_count,
          ${alias}.sort_order,
          ${alias}.share_mode,
          ${alias}.product_id,
          ${alias}.variant_id,
          ${alias}.created_at,
          ${alias}.updated_at,
          CASE WHEN ${alias}.password IS NOT NULL AND ${alias}.password != '' THEN 1 ELSE 0 END as has_password
        `;
  }
  _stripSensitiveSpaceFields(row) {
    if (!row || typeof row !== 'object') return row;
    if (!('password' in row)) return row;
    const { password, ...safeRow } = row;
    return {
      ...safeRow,
      has_password: safeRow.has_password !== undefined ? safeRow.has_password : password ? 1 : 0,
    };
  }
  _productProjectionSQL() {
    return SPACE_PRODUCT_PROJECTION_COLUMNS_SQL;
  }
  _variantImageProjectionSQL() {
    return SPACE_VARIANT_IMAGE_PROJECTION_SQL;
  }
  _spaceFileCountJoinSQL() {
    return `
        LEFT JOIN (
            -- R3（C-F5）：文件计数排除已软删文件——与公开端 /space/[token] 口径一致
            SELECT sf.space_id, COUNT(*) as file_count
            FROM space_files sf
            JOIN files f ON f.id = sf.file_id
                 AND f.is_deleted = 0
            GROUP BY sf.space_id
        ) sf_count ON sf_count.space_id = s.id
      `;
  }
  _spaceProductJoinsSQL() {
    return `
        -- R3（C-F5）：封面文件已软删时不取（display_image_id 为 NULL，前端回退占位图）
        LEFT JOIN files f ON s.cover_file_id = f.id
          AND f.is_deleted = 0
        LEFT JOIN products p ON s.product_id = p.id
        LEFT JOIN product_projection pp ON pp.product_id = p.id
        LEFT JOIN product_variants pv ON s.variant_id = pv.id AND pv.product_id = s.product_id
        ${SPACE_ACTIVE_VARIANT_PRIMARY_IMAGE_JOIN_SQL}
      `;
  }
  _ancestorChainAuthorizedSQL(alias = 's') {
    return `
          (${alias}.parent_id IS NULL OR EXISTS (SELECT 1 FROM spaces p0 WHERE p0.id = ${alias}.parent_id))
          AND NOT EXISTS (
            WITH RECURSIVE ancestor_spaces(id, parent_id, depth, expires_at, share_mode) AS (
              SELECT p.id, p.parent_id, 1, p.expires_at, p.share_mode
              FROM spaces p
              WHERE p.id = ${alias}.parent_id
              UNION ALL
              SELECT p.id, p.parent_id, a.depth + 1, p.expires_at, p.share_mode
              FROM spaces p
              JOIN ancestor_spaces a ON p.id = a.parent_id
              WHERE a.parent_id IS NOT NULL AND a.depth < ${MAX_SPACE_ANCESTOR_DEPTH}
            )
            SELECT 1
            FROM ancestor_spaces a
            WHERE (a.expires_at IS NOT NULL AND a.expires_at < ?)
               OR NOT (
                 a.share_mode = 'all'
                 OR (a.share_mode = 'selected' AND EXISTS (
                   SELECT 1 FROM space_salesperson_shares sss_anc
                   WHERE sss_anc.space_id = a.id AND sss_anc.salesperson_id = ?
                 ))
               )
          )
        `;
  }
  /**
   * 获取空间列表 (含封面和文件数，带 LIMIT 防护)
   * @returns 空间列表
   */
  async findAll({ limit = DEFAULT_SPACE_LIST_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_SPACE_LIST_LIMIT, MAX_SPACE_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
        SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
          COALESCE(sf_count.file_count, 0) as file_count,
          f.storage_key as cover_storage_key,
          ${this._productProjectionSQL()},
          ${this._variantImageProjectionSQL()}
        FROM spaces s
        ${this._spaceFileCountJoinSQL()}
        ${this._spaceProductJoinsSQL()}
        WHERE s.parent_id IS NULL
        ORDER BY s.updated_at DESC
        LIMIT ?
      `
      )
      .bind(safeLimit)
      .all();
    return results;
  }

  /**
   * AI 只读空间检索：SQL 层绝不 SELECT password 明文，仅计算 has_password 布尔标记
   */
  async searchForAI({ search = '', page = 1, limit = 10 } = {}) {
    const safePage = Math.min(50, Math.max(1, Math.trunc(Number(page) || 1)));
    const safeLimit = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 10)));
    const offset = (safePage - 1) * safeLimit;
    const conditions = ['s.parent_id IS NULL'];
    const bindings = [];

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      conditions.push(
        `(s.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR COALESCE(s.description, '') LIKE ? ${LIKE_ESCAPE_CLAUSE})`
      );
      const pattern = buildContainsPattern(trimmedSearch);
      bindings.push(pattern, pattern);
    }

    const whereClause = ` WHERE ${conditions.join(' AND ')}`;
    const [countRow, { results = [] } = {}] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM spaces s${whereClause}`)
        .bind(...bindings)
        .first(),
      this.db
        .prepare(
          `SELECT s.id, s.parent_id, s.name, s.description, s.is_public, s.expires_at,
                            s.view_count, s.download_count, s.share_mode, s.product_id, s.variant_id,
                            s.created_at, s.updated_at,
                            CASE WHEN s.password IS NOT NULL AND s.password != '' THEN 1 ELSE 0 END AS has_password
                     FROM spaces s${whereClause}
                     ORDER BY s.updated_at DESC, s.id DESC
                     LIMIT ? OFFSET ?`
        )
        .bind(...bindings, safeLimit, offset)
        .all(),
    ]);

    return {
      items: (results || []).map((row) => ({
        id: row.id,
        parentId: row.parent_id || null,
        name: row.name,
        description: row.description || null,
        isPublic: Boolean(row.is_public),
        hasPassword: Boolean(row.has_password),
        expiresAt: row.expires_at || null,
        viewCount: Number(row.view_count || 0),
        downloadCount: Number(row.download_count || 0),
        shareMode: row.share_mode || null,
        productId: row.product_id || null,
        variantId: row.variant_id || null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      total: Number(countRow?.total || 0),
      page: safePage,
      limit: safeLimit,
    };
  }
  /**
   * 根据 Product ID 获取相关空间列表
   * @param productId 商品 ID
   * @returns 空间列表
   */
  async findByProductId(productId, { limit = 200 } = {}) {
    const now = this.now();
    const safeLimit = normalizeBoundedLimit(limit, 200, MAX_SPACE_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
        SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
          COALESCE(sf_count.file_count, 0) as file_count,
          f.storage_key as cover_storage_key,
          ${this._productProjectionSQL()},
          ${this._variantImageProjectionSQL()}
        FROM spaces s
        ${this._spaceFileCountJoinSQL()}
        ${this._spaceProductJoinsSQL()}
        WHERE s.product_id = ?
          AND s.parent_id IS NULL
          AND ${this._nonExpiredSpaceWhereClause('s')}
        ORDER BY s.updated_at DESC
        LIMIT ?
      `
      )
      .bind(productId, now, safeLimit)
      .all();
    return results;
  }
  /**
   * 根据 ID 获取空间详情（补齐封面文件 LEFT JOIN 以正确返回 cover_storage_key）
   * @param id 空间 ID
   * @returns 空间详情，不存在时返回 null
   */
  async findById(id) {
    return await this.db
      .prepare(
        `
            SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
              f.storage_key as cover_storage_key,
              ${this._variantImageProjectionSQL()},
              ${this._productProjectionSQL()}
            FROM spaces s
            ${this._spaceProductJoinsSQL()}
            WHERE s.id = ?
        `
      )
      .bind(id)
      .first();
  }
  /**
   * 获取空间及其文件列表
   * @param id 空间 ID
   * @returns 空间及其文件，不存在时返回 null
   */
  async getWithFiles(id, { limit = DEFAULT_SPACE_FILES_LIMIT } = {}) {
    const space = await this.findById(id);
    if (!space) return null;
    const safeLimit = normalizeBoundedLimit(
      limit,
      DEFAULT_SPACE_FILES_LIMIT,
      MAX_SPACE_FILES_LIMIT
    );
    const { results: files } = await this.db
      .prepare(
        `
        SELECT ${SPACE_SAFE_FILE_COLUMNS_F} FROM files f
        JOIN space_files sf ON f.id = sf.file_id
        WHERE sf.space_id = ?
          AND f.is_deleted = 0
        ORDER BY sf.sort_order ASC, f.created_at DESC
        LIMIT ?
      `
      )
      .bind(id, safeLimit)
      .all();
    return { space, files };
  }
  /**
   * 获取空间统计信息 (View count, stats, and trend)
   * @param id 空间 ID
   * @param days 趋势天数
   * @param startTimestamp 统计起始时间戳 (UTC)
   * @returns 统计信息
   */
  async getStats(id, days, startTimestamp) {
    const space = await this.db
      .prepare('SELECT view_count, download_count FROM spaces WHERE id = ?')
      .bind(id)
      .first();
    if (!space) return null;
    const fileStats = await this.db
      .prepare(
        `SELECT
        COUNT(*) as file_count,
        COALESCE(SUM(f.size), 0) as total_size
      FROM files f
      JOIN space_files sf ON f.id = sf.file_id
      WHERE sf.space_id = ?
        AND f.is_deleted = 0`
      )
      .bind(id)
      .first();
    // 从 space_access_logs 表聚合真实访问数据 (使用 SOTA +8 hours 修正)
    const { results: trendData } = await this.db
      .prepare(
        `SELECT DATE(accessed_at / 1000, 'unixepoch', '+8 hours') as date, COUNT(*) as count
       FROM space_access_logs
       WHERE space_id = ? AND accessed_at >= ?
       GROUP BY date
       ORDER BY date ASC`
      )
      .bind(id, startTimestamp)
      .all();
    return {
      viewCount: space.view_count || 0,
      downloadCount: space.download_count || 0,
      fileCount: fileStats?.file_count || 0,
      totalSize: fileStats?.total_size || 0,
      trendData,
    };
  }
  /**
   * 创建空间（完整持久化 cover_file_id）
   * @param data 空间数据
   * @returns 创建结果
   */
  async create(data) {
    await this.db
      .prepare(
        `
        INSERT INTO spaces (id, name, description, is_public, password, share_token, expires_at, template, template_data, cover_file_id, share_mode, product_id, variant_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .bind(
        data.id,
        data.name,
        data.description,
        data.isPublic ? 1 : 0,
        data.password,
        data.shareToken,
        data.expiresAt,
        data.template,
        data.templateData,
        data.coverFileId || null,
        data.shareMode || 'none',
        data.productId || null,
        data.variantId || null,
        data.createdAt,
        data.updatedAt
      )
      .run();
    return { id: data.id };
  }
  /**
   * 更新空间
   * @param id 空间 ID
   * @param updates 列名 -> 值的映射
   * @returns 是否实际更新
   */
  async update(id, updates) {
    if (!updates || Object.keys(updates).length === 0) return false;
    // H05: 过滤非法列名，仅允许白名单中的列
    const filtered = {};
    for (const [key, value] of Object.entries(updates)) {
      if (SpaceRepository.ALLOWED_UPDATE_COLUMNS.has(key)) {
        filtered[key] = value;
      }
    }
    if (Object.keys(filtered).length === 0) return false;
    const updateData = { ...filtered };
    updateData.updated_at = this.now();
    const { clause, values } = buildSetClause(updateData);
    const result = await this.db
      .prepare(`UPDATE spaces SET ${clause} WHERE id = ?`)
      .bind(...values, id)
      .run();
    return (result?.meta?.changes || 0) > 0;
  }
  /**
   * 删除空间 (Transaction，按实际删除行数返回布尔值)
   * @param id 空间 ID
   * @returns 是否实际删除
   */
  async delete(id) {
    const results = await this.db.batch([
      this.db.prepare('DELETE FROM space_files WHERE space_id = ?').bind(id),
      this.db.prepare('DELETE FROM spaces WHERE id = ?').bind(id),
    ]);
    const deleteSpaceResult = Array.isArray(results) ? results[1] : null;
    return Number(deleteSpaceResult?.meta?.changes || 0) > 0;
  }
  /**
   * 添加文件到空间（显式生成主键 id + INSERT OR IGNORE + 基于 MAX(sort_order)+1 追加排序 + 校验文件活跃）
   * @param spaceId 空间 ID
   * @param fileIds 文件 ID 列表
   */
  async addFiles(spaceId, fileIds) {
    const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    // 仅允许关联仍存在且未软删的活跃文件（INSERT ... SELECT ... WHERE is_deleted = 0 在单句内完成活跃校验）
    let baseSortOrder = 0;
    const maxOrderStmt = this.db
      .prepare(
        'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM space_files WHERE space_id = ?'
      )
      .bind(spaceId);
    if (typeof maxOrderStmt?.first === 'function') {
      const maxRow = await maxOrderStmt.first();
      if (maxRow && maxRow.max_order !== undefined && maxRow.max_order !== null) {
        baseSortOrder = Number(maxRow.max_order) + 1;
      }
    }

    const timestamp = this.now();
    const statements = uniqueIds.map((fileId, index) =>
      this.db
        .prepare(
          `INSERT OR IGNORE INTO space_files (id, space_id, file_id, sort_order, added_at)
                 SELECT ?, ?, f.id, ?, ?
                 FROM files f
                 WHERE f.id = ? AND f.is_deleted = 0`
        )
        .bind(generateId(), spaceId, baseSortOrder + index, timestamp, fileId)
    );
    await executeBatchChunks(this.db, statements);
    // Update space updated_at
    await this.db
      .prepare('UPDATE spaces SET updated_at = ? WHERE id = ?')
      .bind(this.now(), spaceId)
      .run();
  }
  /**
   * 从空间移除文件（按 <= 90 参数分块遵守 D1 参数上限）
   * @param spaceId 空间 ID
   * @param fileIds 文件 ID 列表
   */
  async removeFiles(spaceId, fileIds) {
    const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
    for (const fileIdChunk of chunkArray(uniqueIds, 90)) {
      await this.db
        .prepare(
          `DELETE FROM space_files WHERE space_id = ? AND file_id IN ${inClause(fileIdChunk)}`
        )
        .bind(spaceId, ...fileIdChunk)
        .run();
    }
  }
  /**
   * 更新文件排序（单 batch 2 语句原子重排：使用 json_each(?) 避免 100 文件 +1 UPDATE 突破 D1 100 语句非原子分块）
   * @param spaceId 空间 ID
   * @param fileIds 排序后的文件 ID 列表
   */
  async reorderFiles(spaceId, fileIds) {
    const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    const orderedJson = JSON.stringify(uniqueIds);
    const reorderStmt = this.db
      .prepare(
        `UPDATE space_files
                 SET sort_order = (
                   SELECT CAST(je.key AS INTEGER)
                   FROM json_each(?) je
                   WHERE je.value = space_files.file_id
                   LIMIT 1
                 )
                 WHERE space_id = ?
                   AND file_id IN (SELECT value FROM json_each(?))`
      )
      .bind(orderedJson, spaceId, orderedJson);

    const touchSpaceStmt = this.db
      .prepare('UPDATE spaces SET updated_at = ? WHERE id = ?')
      .bind(this.now(), spaceId);

    await executeAtomicBatch(this.db, [reorderStmt, touchSpaceStmt]);
  }
  /**
   * 获取子空间列表
   * @param parentId 父空间 ID
   * @returns 子空间列表
   */
  async findSubspaces(parentId, { limit = DEFAULT_SPACE_LIST_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_SPACE_LIST_LIMIT, MAX_SPACE_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
        SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
            COALESCE(sf_count.file_count, 0) as file_count,
            f.storage_key as cover_storage_key,
            ${this._productProjectionSQL()},
            ${this._variantImageProjectionSQL()}
        FROM spaces s
        ${this._spaceFileCountJoinSQL()}
        ${this._spaceProductJoinsSQL()}
        WHERE s.parent_id = ?
        ORDER BY s.sort_order ASC, s.updated_at DESC
        LIMIT ?
      `
      )
      .bind(parentId, safeLimit)
      .all();
    return results;
  }
  /**
   * 获取销售员可见的子空间列表
   * @param parentId 父空间 ID
   * @param salespersonId 销售员 ID
   * @returns 子空间列表
   */
  async findSubspacesForSalesperson(
    parentId,
    salespersonId,
    { limit = DEFAULT_SPACE_LIST_LIMIT } = {}
  ) {
    const now = this.now();
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_SPACE_LIST_LIMIT, MAX_SPACE_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
        SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
            COALESCE(sf_count.file_count, 0) as file_count,
            f.storage_key as cover_storage_key,
            ${this._productProjectionSQL()},
            ${this._variantImageProjectionSQL()}
        FROM spaces s
        ${this._spaceFileCountJoinSQL()}
        ${this._spaceProductJoinsSQL()}
        WHERE s.parent_id = ?
          AND ${this._nonExpiredSpaceWhereClause('s')}
          AND (
            s.share_mode = 'all'
            OR (s.share_mode = 'selected' AND EXISTS (
                SELECT 1 FROM space_salesperson_shares sss
                WHERE sss.space_id = s.id AND sss.salesperson_id = ?
            ))
          )
          AND ${this._ancestorChainAuthorizedSQL('s')}
        ORDER BY s.sort_order ASC, s.updated_at DESC
        LIMIT ?
      `
      )
      .bind(parentId, now, salespersonId, now, salespersonId, safeLimit)
      .all();
    return (results || []).map((row) => this._stripSensitiveSpaceFields(row));
  }
  /**
   * 创建子空间（完整持久化 cover_file_id）
   * @param data 子空间数据
   * @returns 创建结果
   */
  async createSubspace(data) {
    await this.db
      .prepare(
        `
        INSERT INTO spaces (id, parent_id, name, description, is_public, password, share_token, expires_at, template, template_data, cover_file_id, share_mode, product_id, variant_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .bind(
        data.id,
        data.parentId,
        data.name,
        data.description,
        data.isPublic ? 1 : 0,
        data.password,
        data.shareToken,
        data.expiresAt,
        data.template,
        data.templateData,
        data.coverFileId || null,
        data.shareMode || 'none',
        data.productId || null,
        data.variantId || null,
        data.createdAt,
        data.updatedAt
      )
      .run();
    return { id: data.id };
  }
  /**
   * 获取空间分享的销售员列表
   * @param id 空间 ID
   * @returns 销售员列表
   */
  async getSharedSalespersons(id, { limit = DEFAULT_SPACE_LIST_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_SPACE_LIST_LIMIT, MAX_SPACE_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
        SELECT sp.id, sp.name, sp.store
        FROM space_salesperson_shares sss
        JOIN salespersons sp ON sss.salesperson_id = sp.id
        WHERE sss.space_id = ?
        ORDER BY sp.name ASC
        LIMIT ?
      `
      )
      .bind(id, safeLimit)
      .all();
    return results || [];
  }
  /**
   * 更新空间分享的销售员列表（去重；<=99 项单次原子 batch；>99 项改用安全增量 diff，绝不跨块清空历史分享）
   * @param id 空间 ID
   * @param salespersonIds 销售员 ID 列表
   */
  async updateSharedSalespersons(id, salespersonIds = []) {
    const uniqueIds = [...new Set((salespersonIds || []).filter(Boolean))];
    const nowMs = this.now();

    if (uniqueIds.length <= 99) {
      const batch = [
        this.db.prepare('DELETE FROM space_salesperson_shares WHERE space_id = ?').bind(id),
      ];
      if (uniqueIds.length > 0) {
        const insertStmt = this.db.prepare(
          'INSERT OR IGNORE INTO space_salesperson_shares (space_id, salesperson_id, shared_at) VALUES (?, ?, ?)'
        );
        uniqueIds.forEach((spId) => {
          batch.push(insertStmt.bind(id, spId, nowMs));
        });
      }
      // <= 100 语句严格落在单次原子 D1 batch 中
      await this.db.batch(batch);
      return;
    }

    // > 99 项采用增量 diff：先 INSERT OR IGNORE 新增项，再按 90 分块删除已移除项，
    // 避免先全量 DELETE 后中途失败导致原有分享权限被清空
    const existingResult = await this.db
      .prepare('SELECT salesperson_id FROM space_salesperson_shares WHERE space_id = ?')
      .bind(id)
      .all();
    const existingSet = new Set(
      (existingResult?.results || []).map((row) => row.salesperson_id).filter(Boolean)
    );
    const targetSet = new Set(uniqueIds);

    const toAdd = uniqueIds.filter((spId) => !existingSet.has(spId));
    const toRemove = [...existingSet].filter((spId) => !targetSet.has(spId));

    if (toAdd.length > 0) {
      const insertStmt = this.db.prepare(
        'INSERT OR IGNORE INTO space_salesperson_shares (space_id, salesperson_id, shared_at) VALUES (?, ?, ?)'
      );
      const insertBatch = toAdd.map((spId) => insertStmt.bind(id, spId, nowMs));
      await executeBatchChunks(this.db, insertBatch);
    }

    for (const removeChunk of chunkArray(toRemove, 90)) {
      await this.db
        .prepare(
          `DELETE FROM space_salesperson_shares WHERE space_id = ? AND salesperson_id IN ${inClause(removeChunk)}`
        )
        .bind(id, ...removeChunk)
        .run();
    }
  }
  /**
   * 获取销售员可见的共享空间列表
   * @param salespersonId 销售员 ID
   * @returns 空间列表
   */
  async findAllForSalesperson(salespersonId, { limit = DEFAULT_SPACE_LIST_LIMIT } = {}) {
    const now = this.now();
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_SPACE_LIST_LIMIT, MAX_SPACE_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
            SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
                COALESCE(sf_count.file_count, 0) as file_count,
                f.storage_key as cover_storage_key,
                ${this._productProjectionSQL()},
                ${this._variantImageProjectionSQL()}
            FROM spaces s
            ${this._spaceFileCountJoinSQL()}
            ${this._spaceProductJoinsSQL()}
            WHERE s.parent_id IS NULL
              AND ${this._nonExpiredSpaceWhereClause('s')}
              AND (
               s.share_mode = 'all'
               OR (s.share_mode = 'selected' AND EXISTS (
                   SELECT 1 FROM space_salesperson_shares sss
                   WHERE sss.space_id = s.id AND sss.salesperson_id = ?
               ))
              )
            ORDER BY s.updated_at DESC
            LIMIT ?
        `
      )
      .bind(now, salespersonId, safeLimit)
      .all();
    return (results || []).map((row) => this._stripSensitiveSpaceFields(row));
  }
  /**
   * 获取销售员可见的空间详情（递归校验全部祖先链有效期与销售员分享可见性 + 安全文件列投影）
   * @param spaceId 空间 ID
   * @param salespersonId 销售员 ID
   * @returns 空间详情（含安全列投影文件），不存在或无权限时返回 null
   */
  async findByIdForSalesperson(spaceId, salespersonId, { limit = DEFAULT_SPACE_FILES_LIMIT } = {}) {
    const now = this.now();
    const safeLimit = normalizeBoundedLimit(
      limit,
      DEFAULT_SPACE_FILES_LIMIT,
      MAX_SPACE_FILES_LIMIT
    );
    const space = await this.db
      .prepare(
        `
            SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
                f.storage_key as cover_storage_key,
                ${this._productProjectionSQL()},
                ${this._variantImageProjectionSQL()}
            FROM spaces s
            ${this._spaceProductJoinsSQL()}
            WHERE s.id = ?
              AND ${this._nonExpiredSpaceWhereClause('s')}
              AND (s.share_mode = 'all'
                   OR (s.share_mode = 'selected' AND EXISTS (
                       SELECT 1 FROM space_salesperson_shares sss
                       WHERE sss.space_id = s.id AND sss.salesperson_id = ?
                   )))
              AND ${this._ancestorChainAuthorizedSQL('s')}
        `
      )
      .bind(spaceId, now, salespersonId, now, salespersonId)
      .first();
    if (!space) return null;
    // R3（C-F5）+ CAT-02：排除已软删文件且使用安全列投影（杜绝 SELECT f.* 泄露 content_hash/created_by）
    const { results: files } = await this.db
      .prepare(
        `
            SELECT ${SPACE_SAFE_FILE_COLUMNS_F}, sf.section FROM files f
            JOIN space_files sf ON f.id = sf.file_id
            WHERE sf.space_id = ? AND f.is_deleted = 0
            ORDER BY sf.section, sf.sort_order ASC, f.created_at DESC
            LIMIT ?
        `
      )
      .bind(spaceId, safeLimit)
      .all();
    return { ...this._stripSensitiveSpaceFields(space), files };
  }
}
