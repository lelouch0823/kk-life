/**
 * 文件夹仓库 (Folder Repository)
 * ===================================
 *
 * 涉及文件夹的 CRUD、层级统计及物理存储清理关联逻辑。
 */
import { inClause, buildSetClause } from '../api/utils/sql.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { FOLDER_PATHS_CTE } from '../lib/db/trash-paths-cte.js';
import { encodeSharePasswordForStorage } from '../api/utils/id.js';

/** 允许通过 update() 方法更新的列名白名单 (H04) */
const ALLOWED_UPDATE_COLUMNS = new Set([
  'name',
  'description',
  'parent_id',
  'share_token',
  'is_public',
  'password',
  'share_expires_at',
]);

/** 文件夹安全列投影（不含 password，仅派生 has_password 布尔标志） */
const FOLDER_SAFE_COLUMNS = `
  id, parent_id, name, description, share_token, is_public, share_expires_at,
  created_by, is_system, is_deleted, deleted_at, created_at, updated_at,
  CASE WHEN password IS NOT NULL AND password != '' THEN 1 ELSE 0 END AS has_password
`;

const FOLDER_SAFE_COLUMNS_F = `
  f.id, f.parent_id, f.name, f.description, f.share_token, f.is_public, f.share_expires_at,
  f.created_by, f.is_system, f.is_deleted, f.deleted_at, f.created_at, f.updated_at,
  CASE WHEN f.password IS NOT NULL AND f.password != '' THEN 1 ELSE 0 END AS has_password
`;

const MAX_RECURSION_DEPTH = 32;
const DEFAULT_FOLDER_LIST_LIMIT = 500;
const MAX_FOLDER_LIST_LIMIT = 2000;
const DEFAULT_MINIMAL_LIST_LIMIT = 2000;
const MAX_MINIMAL_LIST_LIMIT = 5000;

function normalizeBoundedLimit(limit, defaultLimit, maxLimit) {
  const parsed = Number(limit);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultLimit;
  return Math.min(Math.floor(parsed), maxLimit);
}

/** 子文件夹计数 JOIN 子查询 */
const SUBFOLDER_COUNT_JOIN = `LEFT JOIN (
    SELECT parent_id, COUNT(*) as subfolder_count
    FROM folders
    WHERE is_deleted = 0
    GROUP BY parent_id
) sub ON sub.parent_id = f.id`;

/** 文件计数 JOIN 子查询 */
const FILE_COUNT_JOIN = `LEFT JOIN (
    SELECT folder_id, COUNT(*) as file_count
    FROM files
    WHERE is_deleted = 0
    GROUP BY folder_id
) fc ON fc.folder_id = f.id`;

export class FolderRepository {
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
   * 获取所有文件夹（极简列表，用于选择器）- 仅 active
   */
  async findAllMinimal({ limit = DEFAULT_MINIMAL_LIST_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(
      limit,
      DEFAULT_MINIMAL_LIST_LIMIT,
      MAX_MINIMAL_LIST_LIMIT
    );
    const { results } = await this.db
      .prepare(
        'SELECT id, parent_id, name FROM folders WHERE is_deleted = 0 ORDER BY name ASC LIMIT ?'
      )
      .bind(safeLimit)
      .all();
    return results;
  }

  /**
   * 获取顶层文件夹列表（含子文件夹和文件计数）- 仅 active
   */
  async findTopLevel({ limit = DEFAULT_FOLDER_LIST_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_FOLDER_LIST_LIMIT, MAX_FOLDER_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
            SELECT ${FOLDER_SAFE_COLUMNS_F},
                COALESCE(sub.subfolder_count, 0) as subfolder_count,
                COALESCE(fc.file_count, 0) as file_count
            FROM folders f
            ${SUBFOLDER_COUNT_JOIN}
            ${FILE_COUNT_JOIN}
            WHERE (f.parent_id IS NULL OR f.parent_id = 'root')
              AND f.is_deleted = 0
            ORDER BY f.created_at DESC
            LIMIT ?
        `
      )
      .bind(safeLimit)
      .all();
    return results;
  }

  /**
   * 获取子文件夹列表 - 仅 active
   */
  async findByParent(parentId, { limit = DEFAULT_FOLDER_LIST_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_FOLDER_LIST_LIMIT, MAX_FOLDER_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
            SELECT ${FOLDER_SAFE_COLUMNS_F},
                COALESCE(sub.subfolder_count, 0) as subfolder_count,
                COALESCE(fc.file_count, 0) as file_count
            FROM folders f
            ${SUBFOLDER_COUNT_JOIN}
            ${FILE_COUNT_JOIN}
            WHERE f.parent_id = ?
              AND f.is_deleted = 0
            ORDER BY f.created_at DESC
            LIMIT ?
        `
      )
      .bind(parentId, safeLimit)
      .all();
    return results;
  }

  /**
   * 根据 ID 获取文件夹（安全列投影，不含 password）
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async findById(id) {
    const result = await this.db
      .prepare(`SELECT ${FOLDER_SAFE_COLUMNS} FROM folders WHERE id = ?`)
      .bind(id)
      .first();
    return result || null;
  }

  /**
   * 根据 ID 获取活跃文件夹（安全列投影且过滤 is_deleted = 0）
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async findActiveById(id) {
    const result = await this.db
      .prepare(`SELECT ${FOLDER_SAFE_COLUMNS} FROM folders WHERE id = ? AND is_deleted = 0`)
      .bind(id)
      .first();
    return result || null;
  }

  /**
   * 批量按 ID 获取文件夹（安全列投影，按 90 分块遵守 D1 参数上限，默认过滤软删除目录）
   * @param {string[]} ids
   * @param {{ includeDeleted?: boolean }} [options]
   * @returns {Promise<Array<Object>>}
   */
  async findByIds(ids, { includeDeleted = false } = {}) {
    const uniqueIds = [...new Set((ids || []).filter(Boolean))];
    if (!uniqueIds.length) return [];
    const deletedFilter = includeDeleted ? '' : ' AND COALESCE(is_deleted, 0) = 0';
    const rows = [];
    for (const idChunk of chunkArray(uniqueIds, 90)) {
      const { results } = await this.db
        .prepare(
          `SELECT ${FOLDER_SAFE_COLUMNS} FROM folders WHERE id IN ${inClause(idChunk)}${deletedFilter}`
        )
        .bind(...idChunk)
        .all();
      rows.push(...(results || []));
    }
    return rows;
  }

  /**
   * 根据 ID 获取文件夹（含 password 哈希，仅供密码校验专用路径，默认过滤软删除目录）
   * @param {string} id
   * @param {{ includeDeleted?: boolean }} [options]
   * @returns {Promise<Object|null>}
   */
  async findByIdWithPassword(id, { includeDeleted = false } = {}) {
    const deletedFilter = includeDeleted ? '' : ' AND COALESCE(is_deleted, 0) = 0';
    const result = await this.db
      .prepare(`SELECT ${FOLDER_SAFE_COLUMNS}, password FROM folders WHERE id = ?${deletedFilter}`)
      .bind(id)
      .first();
    return result || null;
  }

  /**
   * 递归获取面包屑导航 (SOTA: 使用 WITH RECURSIVE 一次查询，带深度上限防成环)
   */
  async getBreadcrumbs(folderId) {
    if (!folderId || folderId === 'root') return [];

    const { results } = await this.db
      .prepare(
        `
            WITH RECURSIVE ancestors AS (
                SELECT id, name, parent_id, 1 as depth, is_deleted
                FROM folders
                WHERE id = ?
                
                UNION ALL
                
                SELECT f.id, f.name, f.parent_id, a.depth + 1, f.is_deleted
                FROM folders f
                JOIN ancestors a ON f.id = a.parent_id
                WHERE a.parent_id IS NOT NULL AND a.parent_id != 'root' AND a.depth < ${MAX_RECURSION_DEPTH}
            )
            SELECT id, name FROM ancestors WHERE is_deleted = 0 ORDER BY depth DESC
        `
      )
      .bind(folderId)
      .all();

    return results.map((f) => ({ id: f.id, name: f.name }));
  }

  /**
   * 创建文件夹
   * @param {Object} data
   * @returns {Promise<{ id: string }>}
   */
  async create(data) {
    await this.db
      .prepare(
        `INSERT INTO folders (id, parent_id, name, description, share_token, is_public, password, created_at, updated_at, is_deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .bind(
        data.id,
        data.parentId || null,
        data.name,
        data.description || '',
        data.shareToken || null,
        data.isPublic ? 1 : 0,
        data.password || null,
        data.createdAt || this.now(),
        data.updatedAt || this.now()
      )
      .run();

    return { id: data.id };
  }

  /**
   * 更新文件夹
   * @param {string} id
   * @param {Object} updates - 列名 -> 值的映射
   * @returns {Promise<boolean>} 是否实际更新
   */
  async update(id, updates) {
    if (!updates || Object.keys(updates).length === 0) return false;

    // H04: 过滤只允许更新的列名（防止恶意列名注入）
    const safeKeys = Object.keys(updates).filter((k) => ALLOWED_UPDATE_COLUMNS.has(k));
    if (safeKeys.length === 0) return false;

    const updateData = Object.fromEntries(safeKeys.map((key) => [key, updates[key]]));
    updateData.updated_at = this.now();
    const { clause, values } = buildSetClause(updateData);

    const result = await this.db
      .prepare(`UPDATE folders SET ${clause} WHERE id = ? AND is_deleted = 0`)
      .bind(...values, id)
      .run();

    return (result?.meta?.changes || 0) > 0;
  }

  // --- 回收站相关 ---

  /**
   * 软删除（原子级联标记目标目录及整棵未删除子树目录与文件，同时间戳便于精准级联还原）
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async softDelete(id) {
    if (!id) return false;
    const timestamp = this.now();

    const softDeleteFilesStmt = this.db
      .prepare(
        `WITH RECURSIVE descendant_folders(id, depth) AS (
           SELECT id, 1 FROM folders WHERE id = ? AND is_deleted = 0
           UNION ALL
           SELECT f.id, df.depth + 1
           FROM folders f
           JOIN descendant_folders df ON f.parent_id = df.id
           WHERE f.is_deleted = 0 AND df.depth < ${MAX_RECURSION_DEPTH}
         )
         UPDATE files
         SET is_deleted = 1, deleted_at = ?, updated_at = ?
         WHERE folder_id IN (SELECT id FROM descendant_folders)
           AND (is_deleted IS NULL OR is_deleted = 0)`
      )
      .bind(id, timestamp, timestamp);

    const softDeleteFoldersStmt = this.db
      .prepare(
        `WITH RECURSIVE descendant_folders(id, depth) AS (
           SELECT id, 1 FROM folders WHERE id = ? AND is_deleted = 0
           UNION ALL
           SELECT f.id, df.depth + 1
           FROM folders f
           JOIN descendant_folders df ON f.parent_id = df.id
           WHERE f.is_deleted = 0 AND df.depth < ${MAX_RECURSION_DEPTH}
         )
         UPDATE folders
         SET is_deleted = 1, deleted_at = ?, updated_at = ?
         WHERE id IN (SELECT id FROM descendant_folders)
           AND is_deleted = 0`
      )
      .bind(id, timestamp, timestamp);

    if (typeof this.db.batch === 'function') {
      const [, folderResult] = await this.db.batch([softDeleteFilesStmt, softDeleteFoldersStmt]);
      return Number(folderResult?.meta?.changes || 0) > 0;
    }

    await softDeleteFilesStmt.run();
    const folderResult = await softDeleteFoldersStmt.run();
    return Number(folderResult?.meta?.changes || 0) > 0;
  }

  /**
   * 还原单个回收站目录（仅当 is_deleted = 1 时生效；同步还原与父目录同时间戳级联软删的后代目录与文件，
   * 不误还原更早单独删除的子项）
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async restore(id) {
    if (!id) return false;
    const restored = await this.restoreBatchReturning([id]);
    return restored.length > 0;
  }

  /**
   * 批量还原回收站文件夹（按 is_deleted = 1 判定并用 RETURNING 返回实际还原的根文件夹行），
   * 同步级联还原同批次 deleted_at 的子树目录与文件。
   * @param {string[]} ids
   * @returns {Promise<Array<{ id: string, parent_id: string|null, name: string }>>}
   */
  async restoreBatchReturning(ids) {
    const uniqueIds = [...new Set((ids || []).filter(Boolean))];
    if (!uniqueIds.length) return [];

    const trashedFolders = [];
    for (const idChunk of chunkArray(uniqueIds, 90)) {
      const { results } = await this.db
        .prepare(
          `SELECT id, parent_id, name, deleted_at
           FROM folders
           WHERE id IN ${inClause(idChunk)} AND is_deleted = 1`
        )
        .bind(...idChunk)
        .all();
      if (Array.isArray(results) && results.length > 0) {
        trashedFolders.push(...results);
      }
    }

    if (!trashedFolders.length) return [];

    const timestamp = this.now();
    const restoredRoots = [];

    for (const folder of trashedFolders) {
      const hasDeletedAt = folder.deleted_at !== null && folder.deleted_at !== undefined;
      const restoreRootStmt = this.db
        .prepare(
          `UPDATE folders
           SET is_deleted = 0, deleted_at = NULL, updated_at = ?
           WHERE id = ? AND is_deleted = 1
           RETURNING id, parent_id, name`
        )
        .bind(timestamp, folder.id);

      if (!hasDeletedAt) {
        const result = await restoreRootStmt.all();
        const rows = Array.isArray(result?.results) ? result.results : [];
        if (rows.length > 0) {
          restoredRoots.push(rows[0]);
        }
        continue;
      }

      const restoreDescendantFoldersStmt = this.db
        .prepare(
          `WITH RECURSIVE descendant_folders(id, depth) AS (
             SELECT id, 1 FROM folders WHERE id = ?
             UNION ALL
             SELECT f.id, df.depth + 1
             FROM folders f
             JOIN descendant_folders df ON f.parent_id = df.id
             WHERE df.depth < ${MAX_RECURSION_DEPTH}
           )
           UPDATE folders
           SET is_deleted = 0, deleted_at = NULL, updated_at = ?
           WHERE id IN (SELECT id FROM descendant_folders)
             AND id != ?
             AND is_deleted = 1
             AND deleted_at = ?`
        )
        .bind(folder.id, timestamp, folder.id, folder.deleted_at);

      const restoreDescendantFilesStmt = this.db
        .prepare(
          `WITH RECURSIVE descendant_folders(id, depth) AS (
             SELECT id, 1 FROM folders WHERE id = ?
             UNION ALL
             SELECT f.id, df.depth + 1
             FROM folders f
             JOIN descendant_folders df ON f.parent_id = df.id
             WHERE df.depth < ${MAX_RECURSION_DEPTH}
           )
           UPDATE files
           SET is_deleted = 0, deleted_at = NULL, updated_at = ?
           WHERE folder_id IN (SELECT id FROM descendant_folders)
             AND is_deleted = 1
             AND deleted_at = ?`
        )
        .bind(folder.id, timestamp, folder.deleted_at);

      if (typeof this.db.batch === 'function') {
        const [rootRes] = await this.db.batch([
          restoreRootStmt,
          restoreDescendantFoldersStmt,
          restoreDescendantFilesStmt,
        ]);
        const rows = Array.isArray(rootRes?.results) ? rootRes.results : [];
        if (rows.length > 0) {
          restoredRoots.push(rows[0]);
        }
      } else {
        const rootRes = await restoreRootStmt.all();
        const rows = Array.isArray(rootRes?.results) ? rootRes.results : [];
        if (rows.length > 0) {
          await restoreDescendantFoldersStmt.run();
          await restoreDescendantFilesStmt.run();
          restoredRoots.push(rows[0]);
        }
      }
    }

    return restoredRoots;
  }

  /**
   * 获取回收站文件夹
   */
  async findTrash(options = {}) {
    return this.findTrashWithPaths(options);
  }

  /**
   * 获取回收站文件夹 (带路径，安全列投影不含 password)
   */
  async findTrashWithPaths({ limit = DEFAULT_FOLDER_LIST_LIMIT } = {}) {
    const safeLimit = normalizeBoundedLimit(limit, DEFAULT_FOLDER_LIST_LIMIT, MAX_FOLDER_LIST_LIMIT);
    const { results } = await this.db
      .prepare(
        `
            ${FOLDER_PATHS_CTE}
            SELECT ${FOLDER_SAFE_COLUMNS_F},
                CASE
                    WHEN f.parent_id = 'root' OR f.parent_id IS NULL THEN '/'
                    ELSE COALESCE('/' || fp.path, '/')
                END as original_path
            FROM folders f
            LEFT JOIN folder_paths fp ON f.parent_id = fp.id
            WHERE f.is_deleted = 1
            ORDER BY f.deleted_at DESC
            LIMIT ?
        `
      )
      .bind(safeLimit)
      .all();
    return results;
  }

  /**
   * 递归获取目录（含全部子目录）下的文件行：id + content_hash + storage_key。
   *
   * 彻底删除必须按"文件行粒度"清账（审查 C-F1）：CAS 架构下 storage_key 即
   * content_hash，多个目录的文件可共享同一 R2 对象（blobs.ref_count 计数）。
   * 裸删 storage_key 会连带销毁其他目录仍在引用的共享对象；必须逐行走
   * decrementRefCount 认领式删除（引用归零才删 R2）。无 content_hash 的
   * fallback key 才允许直接删除（独占对象）。
   */
  async getAllFilesRecursive(folderId) {
    const { results } = await this.db
      .prepare(
        `
            WITH RECURSIVE descendant_folders(id, depth) AS (
                SELECT id, 1 FROM folders WHERE id = ?

                UNION ALL

                SELECT f.id, df.depth + 1
                FROM folders f
                JOIN descendant_folders df ON f.parent_id = df.id
                WHERE df.depth < ${MAX_RECURSION_DEPTH}
            )
            SELECT id, content_hash, storage_key
            FROM files
            WHERE folder_id IN (SELECT id FROM descendant_folders)
        `
      )
      .bind(folderId)
      .all();

    return results;
  }

  /**
   * 递归删除文件夹及其内容 (SOTA: 使用 WITH RECURSIVE + batch 一次删除)
   * @deprecated 请改用单 batch 原子认领的 `deleteTrashedRecursiveReturning`
   * 注意：此方法仅处理数据库，R2 清理需另行处理
   */
  async deleteRecursive(folderId) {
    // 获取所有后代文件夹 ID（带深度上限防环）
    const { results: descendantIds } = await this.db
      .prepare(
        `
            WITH RECURSIVE descendant_folders(id, depth) AS (
                SELECT id, 1 FROM folders WHERE id = ?
                UNION ALL
                SELECT f.id, df.depth + 1
                FROM folders f
                JOIN descendant_folders df ON f.parent_id = df.id
                WHERE df.depth < ${MAX_RECURSION_DEPTH}
            )
            SELECT id FROM descendant_folders
        `
      )
      .bind(folderId)
      .all();

    const ids = [...new Set(descendantIds.map((r) => r.id))];
    if (ids.length === 0) return;

    // 先删文件再删文件夹（引用顺序），按 <= 90 参数分块
    const statements = [];
    for (const idChunk of chunkArray(ids, 90)) {
      statements.push(
        this.db
          .prepare(`DELETE FROM files WHERE folder_id IN ${inClause(idChunk)}`)
          .bind(...idChunk)
      );
    }
    for (const idChunk of chunkArray(ids, 90)) {
      statements.push(
        this.db.prepare(`DELETE FROM folders WHERE id IN ${inClause(idChunk)}`).bind(...idChunk)
      );
    }

    await executeBatchChunks(this.db, statements);
  }

  /**
   * 原子认领并递归物理删除回收站文件夹及其子树文件（仅当根文件夹处于 is_deleted = 1 时生效）。
   *
   * 在单次 D1 batch 事务内先以递归 CTE 原子删除子树 files 并 RETURNING 实删行，
   * 再删除子树 folders：
   * - 若根文件夹已被并发还原（is_deleted = 0）或已被另一并发请求删除，两条语句均命中 0 行；
   * - 仅将本请求实际删除的文件行返回给上层，作为扣减 blobs.ref_count / 删除 R2 / 清理镜像的唯一认领凭证；
   * - 仅绑定 1 个参数，不受 D1 100 绑定参数上限约束，且在 DELETE FROM folders 触发外键级联前先认领全部文件行。
   *
   * @param {string} folderId
   * @returns {Promise<{ deletedFolder: boolean, deletedFiles: Array<{ id: string, content_hash: string|null, storage_key: string }> }>}
   */
  async deleteTrashedRecursiveReturning(folderId) {
    if (!folderId) {
      return { deletedFolder: false, deletedFiles: [] };
    }

    const deleteFilesStmt = this.db
      .prepare(
        `WITH RECURSIVE descendant_folders(id, depth) AS (
           SELECT id, 1 FROM folders WHERE id = ? AND is_deleted = 1
           UNION
           SELECT f.id, df.depth + 1 FROM folders f
           JOIN descendant_folders df ON f.parent_id = df.id
           WHERE df.depth < ${MAX_RECURSION_DEPTH}
         )
         DELETE FROM files
         WHERE folder_id IN (SELECT id FROM descendant_folders)
         RETURNING id, content_hash, storage_key`
      )
      .bind(folderId);

    const deleteFoldersStmt = this.db
      .prepare(
        `WITH RECURSIVE descendant_folders(id, depth) AS (
           SELECT id, 1 FROM folders WHERE id = ? AND is_deleted = 1
           UNION
           SELECT f.id, df.depth + 1 FROM folders f
           JOIN descendant_folders df ON f.parent_id = df.id
           WHERE df.depth < ${MAX_RECURSION_DEPTH}
         )
         DELETE FROM folders
         WHERE id IN (SELECT id FROM descendant_folders)
         RETURNING id`
      )
      .bind(folderId);

    const [filesResult, foldersResult] = await this.db.batch([deleteFilesStmt, deleteFoldersStmt]);
    const deletedFiles = Array.isArray(filesResult?.results) ? filesResult.results : [];
    const deletedFolder =
      (Array.isArray(foldersResult?.results) && foldersResult.results.length > 0) ||
      Number(foldersResult?.meta?.changes || 0) > 0;

    return { deletedFolder, deletedFiles };
  }

  /**
   * 获取所有已分享的文件夹 (含分页，安全列投影不含 password)
   */
  async findShared({ page = 1, limit = 20 } = {}) {
    const {
      page: safePage,
      limit: safeLimit,
      offset,
    } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 20, maxLimit: 100 });

    const totalResult = await this.db
      .prepare(
        'SELECT COUNT(*) as total FROM folders WHERE share_token IS NOT NULL AND (is_deleted = 0 OR is_deleted IS NULL)'
      )
      .first();
    const total = totalResult?.total || 0;

    const { results } = await this.db
      .prepare(
        `SELECT ${FOLDER_SAFE_COLUMNS} FROM folders WHERE share_token IS NOT NULL AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY updated_at DESC LIMIT ? OFFSET ?`
      )
      .bind(safeLimit, offset)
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
   * 分页查询文件夹列表（含统计，使用 JOIN 消除 N+1 问题，安全列投影不含 password）
   * @param {{ parentId?: string|null, search?: string, page?: number, limit?: number }} options
   * @returns {Promise<{ items: Object[], total: number, page: number, limit: number, totalPages: number }>}
   */
  async list({ parentId, search, page = 1, limit = 20 } = {}) {
    const {
      page: safePage,
      limit: safeLimit,
      offset,
    } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 20, maxLimit: 100 });
    const conditions = ['f.is_deleted = 0'];
    const bindings = [];

    if (parentId === null || parentId === 'null') {
      conditions.push('f.parent_id IS NULL');
    } else if (parentId) {
      conditions.push('f.parent_id = ?');
      bindings.push(parentId);
    }

    if (search) {
      conditions.push(`f.name LIKE ? ${LIKE_ESCAPE_CLAUSE}`);
      bindings.push(buildContainsPattern(search));
    }

    const where = conditions.join(' AND ');

    // 总数查询
    const countResult = await this.db
      .prepare(`SELECT COUNT(*) as total FROM folders f WHERE ${where}`)
      .bind(...bindings)
      .first();
    const total = countResult?.total || 0;

    // 分页 + 统计查询（使用 LEFT JOIN 一次性获取 fileCount/subfolderCount）
    const { results } = await this.db
      .prepare(
        `
            SELECT ${FOLDER_SAFE_COLUMNS_F},
                COALESCE(sub.subfolder_count, 0) as subfolderCount,
                COALESCE(fc.file_count, 0) as fileCount
            FROM folders f
            ${SUBFOLDER_COUNT_JOIN}
            ${FILE_COUNT_JOIN}
            WHERE ${where}
            ORDER BY f.name ASC
            LIMIT ? OFFSET ?
        `
      )
      .bind(...bindings, safeLimit, offset)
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
   * 获取活跃文件夹详情（含子文件夹和文件列表，强制过滤 is_deleted = 0 且不含 password）
   * @param {string} id
   * @returns {Promise<{ folder: Object, files: Object[], subfolders: Object[] } | null>}
   */
  async findDetail(id) {
    const folder = await this.findActiveById(id);
    if (!folder) return null;

    const [filesResult, subfoldersResult] = await Promise.all([
      this.db
        .prepare(
          'SELECT * FROM files WHERE folder_id = ? AND (is_deleted IS NULL OR is_deleted = 0) ORDER BY created_at DESC LIMIT ?'
        )
        .bind(id, DEFAULT_FOLDER_LIST_LIMIT)
        .all(),
      this.db
        .prepare(
          `SELECT ${FOLDER_SAFE_COLUMNS} FROM folders WHERE parent_id = ? AND is_deleted = 0 ORDER BY name ASC LIMIT ?`
        )
        .bind(id, DEFAULT_FOLDER_LIST_LIMIT)
        .all(),
    ]);

    return {
      folder,
      files: filesResult.results,
      subfolders: subfoldersResult.results,
    };
  }

  /**
   * 更新文件夹分享设置（仅对未删除文件夹生效，且返回安全列 has_password 而不回显 password）
   * @param {string} id
   * @param {{ isPublic: boolean, password?: string, expiresAt?: string|null }} settings
   * @returns {Promise<Object|null>} 更新后的分享信息
   */
  async updateShareSettings(id, { isPublic, password, expiresAt }, pepper) {
    const expiresAtTs = expiresAt ? new Date(expiresAt).getTime() : null;
    const timestamp = this.now();

    // C-R7（C-F8）：password === undefined 时不动密码列——API 调用方只想改
    // 过期时间却把加密分享静默清空的旧语义是越权面扩大；显式 null 才清空
    const setClauses = ['is_public = ?', 'share_expires_at = ?', 'updated_at = ?'];
    const values = [isPublic ? 1 : 0, expiresAtTs, timestamp];
    if (password !== undefined) {
      setClauses.splice(1, 0, 'password = ?');
      values.splice(1, 0, await encodeSharePasswordForStorage(password, pepper));
    }
    values.push(id);

    const updateResult = await this.db
      .prepare(`UPDATE folders SET ${setClauses.join(', ')} WHERE id = ? AND is_deleted = 0`)
      .bind(...values)
      .run();

    if (Number(updateResult?.meta?.changes || 0) === 0) {
      return null;
    }

    return this.db
      .prepare(
        `SELECT share_token, is_public,
                CASE WHEN password IS NOT NULL AND password != '' THEN 1 ELSE 0 END AS has_password,
                share_expires_at
         FROM folders
         WHERE id = ? AND is_deleted = 0`
      )
      .bind(id)
      .first();
  }

  /**
   * 检查 targetId 是否为 folderId 的后代（或者就是 folderId 本身）
   * 用于防止将文件夹移动到自身或其子文件夹中造成死循环
   * @param {string} folderId 当前移动的文件夹ID
   * @param {string|null} targetId 目标父文件夹ID
   * @returns {Promise<boolean>}
   */
  async isDescendantOrSelf(folderId, targetId) {
    if (!targetId) return false; // 移动到根目录总是允许的
    if (folderId === targetId) return true;

    const { results } = await this.db
      .prepare(
        `
            WITH RECURSIVE descendant_folders(id, depth) AS (
                SELECT id, 1 FROM folders WHERE id = ?
                UNION ALL
                SELECT f.id, df.depth + 1
                FROM folders f
                JOIN descendant_folders df ON f.parent_id = df.id
                WHERE df.depth < ${MAX_RECURSION_DEPTH}
            )
            SELECT 1 as found FROM descendant_folders WHERE id = ? LIMIT 1
        `
      )
      .bind(folderId, targetId)
      .all();

    return results.length > 0;
  }

  /**
   * 检查文件夹是否可删除（无子文件夹且无文件）
   * @param {string} id
   * @returns {Promise<{ canDelete: boolean, subfolderCount: number, fileCount: number }>}
   */
  async canDelete(id) {
    const [subfoldersResult, filesResult] = await Promise.all([
      this.db
        .prepare('SELECT COUNT(*) as count FROM folders WHERE parent_id = ? AND is_deleted = 0')
        .bind(id)
        .first(),
      this.db
        .prepare(
          'SELECT COUNT(*) as count FROM files WHERE folder_id = ? AND (is_deleted IS NULL OR is_deleted = 0)'
        )
        .bind(id)
        .first(),
    ]);
    const subfolderCount = subfoldersResult?.count || 0;
    const fileCount = filesResult?.count || 0;
    return { canDelete: subfolderCount === 0 && fileCount === 0, subfolderCount, fileCount };
  }

  /**
   * 在父目录下检查是否存在同名文件夹
   * @param {string} parentId
   * @param {string} name
   * @param {string} [excludeId] - 排除自身（用于重命名检查）
   * @returns {Promise<boolean>}
   */
  async checkNameConflict(parentId, name, excludeId = null) {
    let sql = 'SELECT 1 as exist FROM folders WHERE name = ? AND is_deleted = 0';
    const bindings = [name];

    if (parentId && parentId !== 'root') {
      sql += ' AND parent_id = ?';
      bindings.push(parentId);
    } else {
      sql += " AND (parent_id IS NULL OR parent_id = 'root')";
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
}
