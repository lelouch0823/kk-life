/**
 * 文件仓库 (File Repository)
 * ===================================
 *
 * 负责文件记录 (Files) 的数据库基础操作。
 */
import { inClause, buildSetClause } from '../api/utils/sql.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
import { resolveFolderPathsByIds } from '../lib/db/trash-paths-cte.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';

/** 允许更新的列名白名单（仅保留 files 真实安全列，排除破坏 CAS 的 storage_key/content_hash 与幻影列） */
const ALLOWED_UPDATE_COLUMNS = new Set([
  'name',
  'original_name',
  'folder_id',
  'size',
  'mime_type',
  'original_hash',
  'is_public',
  'status',
]);

const MAX_RECURSION_DEPTH = 32;
const DEFAULT_TRASH_LIMIT = 500;
const MAX_TRASH_LIMIT = 2000;
const MAX_RECURSIVE_FILE_IDS = 500;

export class FileRepository {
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
   * 获取文件夹下的文件列表
   * @param {string} folderId
   * @returns {Promise<Array>}
   */
  async findByFolder(folderId) {
    const { results } = await this.db
      .prepare(
        'SELECT id, folder_id, name, original_name, mime_type, size, storage_key, content_hash, status, created_at FROM files WHERE folder_id = ? AND is_deleted = 0 ORDER BY created_at DESC'
      )
      .bind(folderId)
      .all();
    return results;
  }

  /**
   * 递归收集文件夹（含全部子文件夹）内的文件 ID（F1：空间"按文件夹添加"）。
   *
   * 与 FolderRepository.getAllFilesRecursive 同构的递归 CTE，但返回
   * 文件 ID 而非存储键。folderIds 分块查询以遵守 D1 绑定参数上限，
   * 单次收集上限 500 个文件防御异常目录树。
   * @param {string[]} folderIds
   * @returns {Promise<string[]>}
   */
  async findIdsByFoldersRecursive(folderIds) {
    const ids = [];
    const seen = new Set();
    for (const folderChunk of chunkArray(folderIds || [], 20)) {
      const remaining = MAX_RECURSIVE_FILE_IDS - ids.length;
      if (remaining <= 0) break;
      const placeholders = folderChunk.map(() => '?').join(',');
      const { results } = await this.db
        .prepare(
          `WITH RECURSIVE descendant_folders(id, depth) AS (
             SELECT id, 1 FROM folders WHERE id IN (${placeholders}) AND is_deleted = 0
             UNION ALL
             SELECT f.id, df.depth + 1 FROM folders f
             JOIN descendant_folders df ON f.parent_id = df.id
             WHERE f.is_deleted = 0 AND df.depth < ${MAX_RECURSION_DEPTH}
           )
           SELECT f.id FROM files f
           WHERE f.folder_id IN (SELECT id FROM descendant_folders)
             AND f.is_deleted = 0
           LIMIT ?`
        )
        .bind(...folderChunk, remaining)
        .all();
      for (const row of results || []) {
        if (!row?.id || seen.has(row.id)) continue;
        seen.add(row.id);
        ids.push(row.id);
        if (ids.length >= MAX_RECURSIVE_FILE_IDS) break;
      }
      if (ids.length >= MAX_RECURSIVE_FILE_IDS) break;
    }
    return ids;
  }

  /**
   * 创建文件记录
   * @param {Object} data
   * @returns {Promise<{ id: string }>}
   */
  async create(data) {
    const timestamp = this.now();
    await this.db
      .prepare(
        `INSERT INTO files (
                id, folder_id, name, original_name, storage_key,
                size, mime_type, content_hash, original_hash, is_public, created_by,
                created_at, updated_at, is_deleted
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .bind(
        data.id,
        data.folderId || 'root',
        data.name || 'unnamed',
        data.originalName || data.name || 'unnamed',
        data.storageKey,
        data.size || 0,
        data.mimeType || 'application/octet-stream',
        data.contentHash || null,
        data.originalHash || null,
        data.isPublic ? 1 : 0,
        data.createdBy || null,
        data.createdAt || timestamp,
        data.updatedAt || timestamp
      )
      .run();

    return { id: data.id };
  }

  /**
   * 批量创建文件记录 (SOTA: 使用 D1 batch)
   * @param {Array<Object>} items
   * @returns {Promise<void>}
   */
  async createBatch(items) {
    if (!items.length) return;

    const timestamp = this.now();
    const stmts = items.map((data) =>
      this.db
        .prepare(
          `INSERT INTO files (
                    id, folder_id, name, original_name, storage_key,
                    size, mime_type, content_hash, original_hash, is_public, created_by,
                    created_at, updated_at, is_deleted
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
        )
        .bind(
          data.id,
          data.folderId || 'root',
          data.name || 'unnamed',
          data.originalName || data.name || 'unnamed',
          data.storageKey,
          data.size || 0,
          data.mimeType || 'application/octet-stream',
          data.contentHash || null,
          data.originalHash || null,
          data.isPublic ? 1 : 0,
          data.createdBy || null,
          data.createdAt || timestamp,
          data.updatedAt || timestamp
        )
    );

    await executeBatchChunks(this.db, stmts);
  }

  /**
   * 根据 ID 获取文件记录（含回收站）
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async findById(id) {
    const result = await this.db.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
    return result || null;
  }

  /**
   * 根据 ID 获取活跃文件记录（过滤 is_deleted = 0）
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async findActiveById(id) {
    const result = await this.db
      .prepare('SELECT * FROM files WHERE id = ? AND is_deleted = 0')
      .bind(id)
      .first();
    return result || null;
  }

  /**
   * 根据原始哈希查询文件 (用于跨设备秒传) - 仅查询活跃文件
   */
  async findByOriginalHash(hash) {
    return await this.db
      .prepare(
        'SELECT id, name, storage_key, mime_type, size FROM files WHERE original_hash = ? AND is_deleted = 0 LIMIT 1'
      )
      .bind(hash)
      .first();
  }

  /**
   * 获取文件列表（含分页）
   * @param {Object} filter
   * @param {Object} pagination
   */
  async findAll(filter = {}, { page = 1, limit = 50 } = {}) {
    const {
      page: safePage,
      limit: safeLimit,
      offset,
    } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 50, maxLimit: 100 });
    const bindings = [];
    const where = ['is_deleted = 0']; // Default filter: non-deleted

    if (filter.folderId) {
      where.push('folder_id = ?');
      bindings.push(filter.folderId);
    } else if (filter.rootOnly) {
      where.push("(folder_id = 'root' OR folder_id IS NULL)");
    }

    const whereClause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';

    // 独立构建 count SQL，避免 replace 方式的脆弱性
    const countSql = `SELECT COUNT(*) as total FROM files${whereClause}`;
    const countResult = await this.db
      .prepare(countSql)
      .bind(...bindings)
      .first();
    const total = countResult?.total || 0;

    const sql = `SELECT id, folder_id, name, original_name, mime_type, size, storage_key, content_hash, status, created_at FROM files${whereClause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`;
    const listBindings = [...bindings, safeLimit, offset];
    const { results } = await this.db
      .prepare(sql)
      .bind(...listBindings)
      .all();

    return {
      items: results,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit),
    };
  }

  /**
   * AI 只读文件检索：窄列投影、强制 is_deleted = 0、支持名称关键字与分页
   */
  async searchForAI({ search = '', folderId = '', page = 1, limit = 10 } = {}) {
    const safePage = Math.min(50, Math.max(1, Math.trunc(Number(page) || 1)));
    const safeLimit = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 10)));
    const offset = (safePage - 1) * safeLimit;
    const where = ['is_deleted = 0'];
    const bindings = [];

    const normalizedFolderId = String(folderId || '').trim();
    if (normalizedFolderId) {
      where.push('folder_id = ?');
      bindings.push(normalizedFolderId);
    }

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      where.push(
        `(name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR original_name LIKE ? ${LIKE_ESCAPE_CLAUSE})`
      );
      const pattern = buildContainsPattern(trimmedSearch);
      bindings.push(pattern, pattern);
    }

    const whereClause = ` WHERE ${where.join(' AND ')}`;
    const [countRow, { results = [] } = {}] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM files${whereClause}`)
        .bind(...bindings)
        .first(),
      this.db
        .prepare(
          `SELECT id, folder_id, name, original_name, mime_type, size, is_public, status, created_at, updated_at
           FROM files${whereClause}
           ORDER BY created_at DESC, id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, safeLimit, offset)
        .all(),
    ]);

    return {
      items: (results || []).map((row) => ({
        id: row.id,
        folderId: row.folder_id || null,
        name: row.name,
        originalName: row.original_name || null,
        mimeType: row.mime_type || null,
        size: Number(row.size || 0),
        isPublic: Boolean(row.is_public),
        status: row.status || null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      total: Number(countRow?.total || 0),
      page: safePage,
      limit: safeLimit,
    };
  }

  /**
   * 更新文件信息
   * @param {string} id
   * @param {Object} updates
   * @returns {Promise<boolean>} 是否实际更新
   */
  async update(id, updates) {
    // 过滤只允许更新的列名（防止 SQL 注入）
    const safeKeys = Object.keys(updates).filter((k) => ALLOWED_UPDATE_COLUMNS.has(k));
    if (safeKeys.length === 0) return false;

    const updateData = Object.fromEntries(safeKeys.map((key) => [key, updates[key]]));
    updateData.updated_at = this.now();
    const { clause, values } = buildSetClause(updateData);

    const result = await this.db
      .prepare(`UPDATE files SET ${clause} WHERE id = ? AND is_deleted = 0`)
      .bind(...values, id)
      .run();

    return (result?.meta?.changes || 0) > 0;
  }

  /**
   * 批量移动活跃文件（按 <= 90 参数分块，仅移动未删除文件）
   * @param {Array<string>} ids
   * @param {string} targetFolderId
   */
  async moveBatch(ids, targetFolderId) {
    const timestamp = this.now();
    for (const idChunk of chunkArray(ids, 90)) {
      await this.db
        .prepare(
          `UPDATE files SET folder_id = ?, updated_at = ? WHERE id IN ${inClause(idChunk)} AND is_deleted = 0`
        )
        .bind(targetFolderId, timestamp, ...idChunk)
        .run();
    }
  }

  /**
   * 根据 ID 删除文件记录 (物理删除)
   * @param {string} id
   * @returns {Promise<boolean>} 是否实际删除
   */
  async delete(id) {
    const result = await this.db.prepare('DELETE FROM files WHERE id = ?').bind(id).run();
    return (result?.meta?.changes || 0) > 0;
  }

  /**
   * 批量删除文件记录 (物理删除)
   * @param {Array<string>} ids
   */
  async deleteBatch(ids) {
    if (!ids.length) return;
    for (const idChunk of chunkArray(ids, 90)) {
      await this.db
        .prepare(`DELETE FROM files WHERE id IN ${inClause(idChunk)}`)
        .bind(...idChunk)
        .run();
    }
  }

  /**
   * 原子认领并物理删除单个回收站文件（仅限 is_deleted = 1），返回实删行凭证
   * @param {string} id
   * @returns {Promise<{ id: string, content_hash: string|null, storage_key: string }|null>}
   */
  async deleteTrashedReturning(id) {
    if (!id) return null;
    const { results } = await this.db
      .prepare(
        'DELETE FROM files WHERE id = ? AND is_deleted = 1 RETURNING id, content_hash, storage_key'
      )
      .bind(id)
      .all();
    return results?.[0] || null;
  }

  /**
   * 按安全分块（<= 90 参数）原子认领并物理删除回收站文件（仅限 is_deleted = 1），
   * 仅返回本请求实际删除的行作为 CAS 认领凭证，避免并发双扣共享 blob 或误删刚还原文件。
   * @param {Array<string>} ids
   * @returns {Promise<Array<{ id: string, content_hash: string|null, storage_key: string }>>}
   */
  async deleteTrashedBatchReturning(ids) {
    const uniqueIds = [...new Set((ids || []).filter(Boolean))];
    if (!uniqueIds.length) return [];

    const deletedRows = [];
    for (const idChunk of chunkArray(uniqueIds, 90)) {
      const { results } = await this.db
        .prepare(
          `DELETE FROM files WHERE id IN ${inClause(idChunk)} AND is_deleted = 1 RETURNING id, content_hash, storage_key`
        )
        .bind(...idChunk)
        .all();
      if (Array.isArray(results) && results.length > 0) {
        deletedRows.push(...results);
      }
    }
    return deletedRows;
  }

  // --- 回收站相关 ---

  /**
   * 软删除 (移入回收站，仅作用于未删除文件防止覆盖原 deleted_at)
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async softDelete(id) {
    const timestamp = this.now();
    const result = await this.db
      .prepare(
        'UPDATE files SET is_deleted = 1, deleted_at = ?, updated_at = ? WHERE id = ? AND is_deleted = 0'
      )
      .bind(timestamp, timestamp, id)
      .run();
    return Number(result?.meta?.changes || 0) > 0;
  }

  /**
   * 批量软删除（按 <= 90 参数分块，仅作用于未删除文件）
   * @param {Array<string>} ids
   */
  async softDeleteBatch(ids) {
    if (!ids.length) return;
    const timestamp = this.now();
    for (const idChunk of chunkArray(ids, 90)) {
      await this.db
        .prepare(
          `UPDATE files SET is_deleted = 1, deleted_at = ?, updated_at = ? WHERE id IN ${inClause(idChunk)} AND is_deleted = 0`
        )
        .bind(timestamp, timestamp, ...idChunk)
        .run();
    }
  }

  /**
   * 还原文件（仅作用于 is_deleted = 1 的回收站文件）
   * @param {Array<string>} ids
   */
  async restoreBatch(ids) {
    if (!ids.length) return;
    const timestamp = this.now();
    for (const idChunk of chunkArray(ids, 90)) {
      await this.db
        .prepare(
          `UPDATE files SET is_deleted = 0, deleted_at = NULL, updated_at = ? WHERE id IN ${inClause(idChunk)} AND is_deleted = 1`
        )
        .bind(timestamp, ...idChunk)
        .run();
    }
  }

  /**
   * 解析根目录还原时的不重名文件名
   * @private
   */
  async _resolveUniqueRestoredFileName(folderId, baseName, excludeId) {
    const trimmed = String(baseName || '未命名文件').trim() || '未命名文件';
    const hasConflict = await this.checkNameConflict(folderId, trimmed, excludeId);
    if (!hasConflict) return trimmed;

    const dotIndex = trimmed.lastIndexOf('.');
    const hasExt = dotIndex > 0 && dotIndex < trimmed.length - 1;
    const stem = hasExt ? trimmed.slice(0, dotIndex) : trimmed;
    const ext = hasExt ? trimmed.slice(dotIndex) : '';

    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const suffix = attempt === 1 ? ' (已还原)' : ` (已还原 ${attempt})`;
      const candidate = `${stem}${suffix}${ext}`;
      const conflict = await this.checkNameConflict(folderId, candidate, excludeId);
      if (!conflict) return candidate;
    }
    return `${stem} (${Date.now()})${ext}`;
  }

  /**
   * 批量原子还原回收站文件并返回真实还原的行（按 <= 90 参数分块，带 AND is_deleted = 1 + RETURNING）。
   * 严格维护 Active-Under-Active 不变量（CAT-01）：
   * 若待还原文件的原目录 `folder_id` 仍处于回收站或已永久删除，自动安全重挂至 `'root'` 并消除重名冲突，
   * 避免后续清空回收站时触发 `ON DELETE CASCADE` 级联销毁已还原活跃文件。
   *
   * @param {Array<string>} ids
   * @returns {Promise<Array<{ id: string, folder_id: string|null, name?: string, reparented?: boolean, original_folder_id?: string|null }>>}
   */
  async restoreBatchReturning(ids) {
    const uniqueIds = [...new Set((ids || []).filter(Boolean))];
    if (!uniqueIds.length) return [];

    const trashedFiles = [];
    for (const idChunk of chunkArray(uniqueIds, 90)) {
      const { results } = await this.db
        .prepare(
          `SELECT id, folder_id, name
           FROM files
           WHERE id IN ${inClause(idChunk)} AND is_deleted = 1`
        )
        .bind(...idChunk)
        .all();
      if (Array.isArray(results) && results.length > 0) {
        trashedFiles.push(...results);
      }
    }

    if (!trashedFiles.length) return [];

    // 查询所有非根原目录的活跃状态
    const nonRootFolderIds = [
      ...new Set(trashedFiles.map((f) => f.folder_id).filter((fid) => fid && fid !== 'root')),
    ];
    const activeFolderIds = new Set();
    for (const folderChunk of chunkArray(nonRootFolderIds, 90)) {
      const { results } = await this.db
        .prepare(`SELECT id FROM folders WHERE id IN ${inClause(folderChunk)} AND is_deleted = 0`)
        .bind(...folderChunk)
        .all();
      for (const row of results || []) {
        if (row?.id) activeFolderIds.add(row.id);
      }
    }

    const inPlaceIds = [];
    const reparentTargets = [];
    for (const file of trashedFiles) {
      const needsReparent =
        Boolean(file.folder_id) &&
        file.folder_id !== 'root' &&
        !activeFolderIds.has(file.folder_id);
      if (needsReparent) {
        reparentTargets.push(file);
      } else {
        inPlaceIds.push(file.id);
      }
    }

    const timestamp = this.now();
    const restoredRows = [];

    for (const idChunk of chunkArray(inPlaceIds, 90)) {
      const { results } = await this.db
        .prepare(
          `UPDATE files
           SET is_deleted = 0, deleted_at = NULL, updated_at = ?
           WHERE id IN ${inClause(idChunk)} AND is_deleted = 1
           RETURNING id, folder_id, name`
        )
        .bind(timestamp, ...idChunk)
        .all();
      if (Array.isArray(results) && results.length > 0) {
        restoredRows.push(...results.map((row) => ({ ...row, reparented: false })));
      }
    }

    for (const file of reparentTargets) {
      const safeName = await this._resolveUniqueRestoredFileName('root', file.name, file.id);
      const { results } = await this.db
        .prepare(
          `UPDATE files
           SET is_deleted = 0, deleted_at = NULL, folder_id = 'root', name = ?, updated_at = ?
           WHERE id = ? AND is_deleted = 1
           RETURNING id, folder_id, name`
        )
        .bind(safeName, timestamp, file.id)
        .all();
      if (Array.isArray(results) && results.length > 0) {
        restoredRows.push({
          ...results[0],
          reparented: true,
          original_folder_id: file.folder_id,
        });
      }
    }

    return restoredRows;
  }

  /**
   * 获取回收站文件
   */
  async findTrash(options = {}) {
    return this.findTrashWithPaths(options);
  }

  /**
   * 获取回收站文件 (带路径，带硬 LIMIT 防护)
   */
  async findTrashWithPaths({ limit = DEFAULT_TRASH_LIMIT } = {}) {
    const parsedLimit = Number(limit);
    const safeLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(Math.floor(parsedLimit), MAX_TRASH_LIMIT)
        : DEFAULT_TRASH_LIMIT;
    const { results = [] } = await this.db
      .prepare(
        `SELECT *
         FROM files
         WHERE is_deleted = 1
         ORDER BY deleted_at DESC
         LIMIT ?`
      )
      .bind(safeLimit)
      .all();
    const rows = results || [];
    if (rows.length === 0) return [];
    const pathMap = await resolveFolderPathsByIds(
      this.db,
      rows.map((row) => row.folder_id)
    );
    return rows.map((row) => ({
      ...row,
      original_path:
        !row.folder_id || row.folder_id === 'root' ? '/' : pathMap.get(row.folder_id) || '/',
    }));
  }

  /**
   * 在指定文件夹中查找同名文件 (仅查找 active)
   * @param {string} folderId
   * @param {string} name
   * @returns {Promise<Object|null>}
   */
  async findByNameInFolder(folderId, name) {
    let sql =
      'SELECT id, folder_id, name, storage_key, mime_type, size, content_hash, original_hash, status, created_at FROM files WHERE name = ? AND is_deleted = 0';
    const bindings = [name];

    if (folderId && folderId !== 'root') {
      sql += ' AND folder_id = ?';
      bindings.push(folderId);
    } else {
      sql += " AND (folder_id = 'root' OR folder_id IS NULL)";
    }

    return await this.db
      .prepare(sql)
      .bind(...bindings)
      .first();
  }

  /**
   * 在指定文件夹中检查同名文件（支持排除自己）
   * @param {string} folderId
   * @param {string} name
   * @param {string} [excludeId]
   * @returns {Promise<boolean>}
   */
  async checkNameConflict(folderId, name, excludeId = null) {
    let sql = 'SELECT 1 as exist FROM files WHERE name = ? AND is_deleted = 0';
    const bindings = [name];

    if (folderId && folderId !== 'root') {
      sql += ' AND folder_id = ?';
      bindings.push(folderId);
    } else {
      sql += " AND (folder_id = 'root' OR folder_id IS NULL)";
    }

    if (excludeId) {
      sql += ' AND id != ?';
      bindings.push(excludeId);
    }

    sql += ' LIMIT 1';
    const result = await this.db
      .prepare(sql)
      .bind(...bindings)
      .first();
    return !!result;
  }

  /**
   * 批量查询当前移动的多个文件名字，在目标文件夹中是否有重名（支持排除正在移动的自身 ids）
   * @param {string} folderId
   * @param {Array<string>} names
   * @param {Array<string>} [excludeIds]
   * @returns {Promise<Array<string>>} - 返回有冲突的文件名数组
   */
  async findConflictingNames(folderId, names, excludeIds = []) {
    if (!names || names.length === 0) return [];

    const excludeSet = new Set((excludeIds || []).filter(Boolean));
    const matches = [];
    const seen = new Set();
    for (const nameChunk of chunkArray(names, 90)) {
      const chunkBindings = [...nameChunk];
      let chunkSql = `SELECT id, name FROM files WHERE name IN ${inClause(nameChunk)} AND is_deleted = 0`;

      if (folderId && folderId !== 'root') {
        chunkSql += ' AND folder_id = ?';
        chunkBindings.push(folderId);
      } else {
        chunkSql += " AND (folder_id = 'root' OR folder_id IS NULL)";
      }

      const { results } = await this.db
        .prepare(chunkSql)
        .bind(...chunkBindings)
        .all();
      for (const row of results || []) {
        if (row?.id && excludeSet.has(row.id)) continue;
        if (row?.name && !seen.has(row.name)) {
          seen.add(row.name);
          matches.push(row.name);
        }
      }
    }
    return matches;
  }

  /**
   * 获取指定 ID 集合的文件记录（含回收站，按 <= 90 参数分块）
   * @param {Array<string>} ids
   * @returns {Promise<Array<Object>>}
   */
  async findByIds(ids) {
    if (!ids || ids.length === 0) return [];
    const rows = [];
    for (const idChunk of chunkArray(ids, 90)) {
      const { results } = await this.db
        .prepare(`SELECT * FROM files WHERE id IN ${inClause(idChunk)}`)
        .bind(...idChunk)
        .all();
      rows.push(...(results || []));
    }
    return rows;
  }

  /**
   * 获取指定 ID 集合的活跃文件记录（过滤 is_deleted = 0，按 <= 90 参数分块）
   * @param {Array<string>} ids
   * @returns {Promise<Array<Object>>}
   */
  async findActiveByIds(ids) {
    if (!ids || ids.length === 0) return [];
    const rows = [];
    for (const idChunk of chunkArray(ids, 90)) {
      const { results } = await this.db
        .prepare(`SELECT * FROM files WHERE id IN ${inClause(idChunk)} AND is_deleted = 0`)
        .bind(...idChunk)
        .all();
      rows.push(...(results || []));
    }
    return rows;
  }
}
