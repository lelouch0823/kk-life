import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';

/**
 * 相册仓库 (Album Repository)
 * ===================================
 */
import { buildSetClause, inClause } from '../api/utils/sql.js';

const DEFAULT_ALBUM_LIST_LIMIT = 500;
const MAX_ALBUM_LIST_LIMIT = 2000;
const DEFAULT_ALBUM_FILES_LIMIT = 1000;
const MAX_ALBUM_FILES_LIMIT = 2000;

function normalizeBoundedLimit(limit, defaultLimit, maxLimit) {
  const parsed = Number(limit);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultLimit;
  return Math.min(Math.floor(parsed), maxLimit);
}

export class AlbumRepository {
  /** 允许通过 update() 修改的列名白名单 */
  static ALLOWED_UPDATE_COLUMNS = new Set([
    'name',
    'description',
    'is_public',
    'share_token',
    'cover_file_id',
    'updated_at',
  ]);

  /**
   * 构造函数
   * @param {D1Database} db - Cloudflare D1 数据库实例
   * @param {Object} [deps] - 依赖注入
   * @param {Function} [deps.now] - 时间戳函数，默认 Date.now
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || Date.now;
  }

  /**
   * AI 只读相册检索：分页 + 可选名称关键字，关联统计仅计 is_deleted = 0 文件
   */
  async searchForAI({ search = '', page = 1, limit = 10 } = {}) {
    const safePage = Math.min(50, Math.max(1, Math.trunc(Number(page) || 1)));
    const safeLimit = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 10)));
    const offset = (safePage - 1) * safeLimit;
    const conditions = ['1=1'];
    const bindings = [];

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const escaped = trimmedSearch.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      conditions.push(
        `(a.name LIKE ? ESCAPE '\\' OR COALESCE(a.description, '') LIKE ? ESCAPE '\\')`
      );
      bindings.push(`%${escaped}%`, `%${escaped}%`);
    }

    const whereClause = ` WHERE ${conditions.join(' AND ')}`;
    const [countRow, { results = [] } = {}] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM albums a${whereClause}`)
        .bind(...bindings)
        .first(),
      this.db
        .prepare(
          `WITH paged_albums AS MATERIALIZED (
             SELECT a.id, a.name, a.description, a.is_public, a.created_at, a.updated_at
             FROM albums a
             ${whereClause}
             ORDER BY a.updated_at DESC, a.id DESC
             LIMIT ? OFFSET ?
           )
           SELECT pa.id, pa.name, pa.description, pa.is_public, pa.created_at, pa.updated_at,
                  (
                    SELECT COUNT(*)
                    FROM album_files af
                    INNER JOIN files f ON f.id = af.file_id AND f.is_deleted = 0
                    WHERE af.album_id = pa.id
                  ) AS file_count
           FROM paged_albums pa
           ORDER BY pa.updated_at DESC, pa.id DESC`
        )
        .bind(...bindings, safeLimit, offset)
        .all(),
    ]);

    return {
      items: (results || []).map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description || null,
        isPublic: Boolean(row.is_public),
        fileCount: Number(row.file_count || 0),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      total: Number(countRow?.total || 0),
      page: safePage,
      limit: safeLimit,
    };
  }

  /**
   * 获取相册列表（带 LIMIT 防护）
   */
  async findAll({ limit = DEFAULT_ALBUM_LIST_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_ALBUM_LIST_LIMIT, MAX_ALBUM_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
            SELECT a.*,
                COALESCE(af_agg.file_count, 0) as file_count,
                COALESCE(cf.storage_key, af_agg.cover_key) as cover_key
            FROM albums a
            LEFT JOIN files cf ON cf.id = a.cover_file_id
              AND cf.is_deleted = 0
            LEFT JOIN (
                SELECT af.album_id,
                    COUNT(*) as file_count,
                    MIN(f.storage_key) as cover_key
                FROM album_files af
                JOIN files f ON f.id = af.file_id
                  AND f.is_deleted = 0
                GROUP BY af.album_id
            ) af_agg ON af_agg.album_id = a.id
            ORDER BY a.updated_at DESC
            LIMIT ?
        `
      )
      .bind(safeLimit)
      .all();
    return results;
  }

  /**
   * 根据 ID 获取相册
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async findById(id) {
    const result = await this.db.prepare('SELECT * FROM albums WHERE id = ?').bind(id).first();
    return result || null;
  }

  /**
   * 获取相册文件列表（带 LIMIT 防护）
   */
  async getFiles(id, { limit = DEFAULT_ALBUM_FILES_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(
      limit,
      DEFAULT_ALBUM_FILES_LIMIT,
      MAX_ALBUM_FILES_LIMIT
    );
    const { results } = await this.db
      .prepare(
        `
            SELECT f.* FROM files f
            JOIN album_files af ON f.id = af.file_id
            WHERE af.album_id = ?
              AND f.is_deleted = 0
            ORDER BY af.sort_order ASC, f.created_at DESC
            LIMIT ?
        `
      )
      .bind(id, safeLimit)
      .all();
    return results;
  }

  /**
   * 创建相册
   * @param {Object} data
   * @returns {Promise<{ id: string }>}
   */
  async create(data) {
    await this.db
      .prepare(
        `
            INSERT INTO albums (id, name, description, is_public, share_token, cover_file_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .bind(
        data.id,
        data.name,
        data.description,
        data.isPublic ? 1 : 0,
        data.shareToken,
        data.coverFileId || null,
        data.createdAt || this.now(),
        data.updatedAt || this.now()
      )
      .run();

    return { id: data.id };
  }

  /**
   * 更新相册
   * @param {string} id
   * @param {Object} updates - 列名 -> 值的映射
   * @returns {Promise<boolean>} 是否实际更新
   */
  async update(id, updates) {
    if (!updates || Object.keys(updates).length === 0) return false;

    const filtered = {};
    for (const [key, value] of Object.entries(updates)) {
      if (AlbumRepository.ALLOWED_UPDATE_COLUMNS.has(key)) {
        filtered[key] = value;
      }
    }
    if (Object.keys(filtered).length === 0) return false;

    const updateData = { ...filtered };
    updateData.updated_at = this.now();
    const { clause, values } = buildSetClause(updateData);

    const result = await this.db
      .prepare(`UPDATE albums SET ${clause} WHERE id = ?`)
      .bind(...values, id)
      .run();

    return (result?.meta?.changes || 0) > 0;
  }

  /**
   * 删除相册 (事务，依据实际删除行数返回布尔值)
   * @param {string} id
   * @returns {Promise<boolean>} 是否实际删除
   */
  async delete(id) {
    const results = await this.db.batch([
      this.db.prepare('DELETE FROM album_files WHERE album_id = ?').bind(id),
      this.db.prepare('DELETE FROM albums WHERE id = ?').bind(id),
    ]);
    const deleteAlbumResult = Array.isArray(results) ? results[1] : null;
    return Number(deleteAlbumResult?.meta?.changes || 0) > 0;
  }

  /**
   * 添加文件到相册
   */
  async addFiles(albumId, fileIds) {
    const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    let baseSortOrder = 0;
    const maxOrderStmt = this.db
      .prepare(
        'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM album_files WHERE album_id = ?'
      )
      .bind(albumId);
    if (typeof maxOrderStmt?.first === 'function') {
      const maxRow = await maxOrderStmt.first();
      if (maxRow && maxRow.max_order !== undefined && maxRow.max_order !== null) {
        baseSortOrder = Number(maxRow.max_order) + 1;
      }
    }

    const statements = uniqueIds.map((fileId, index) =>
      this.db
        .prepare(
          `INSERT OR IGNORE INTO album_files (album_id, file_id, sort_order)
           SELECT ?, f.id, ?
           FROM files f
           WHERE f.id = ? AND f.is_deleted = 0`
        )
        .bind(albumId, baseSortOrder + index, fileId)
    );
    await executeBatchChunks(this.db, statements);
    await this.db
      .prepare('UPDATE albums SET updated_at = ? WHERE id = ?')
      .bind(this.now(), albumId)
      .run();
  }

  /**
   * 从相册移除文件（按 <= 90 参数分块）
   */
  async removeFiles(albumId, fileIds) {
    const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
    for (const fileIdChunk of chunkArray(uniqueIds, 90)) {
      await this.db
        .prepare(
          `DELETE FROM album_files WHERE album_id = ? AND file_id IN ${inClause(fileIdChunk)}`
        )
        .bind(albumId, ...fileIdChunk)
        .run();
    }
  }
}
