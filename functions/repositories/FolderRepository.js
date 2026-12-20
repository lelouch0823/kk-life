/**
 * 文件夹仓库 (Folder Repository)
 * ===================================
 *
 * 涉及文件夹的 CRUD、层级统计及物理存储清理关联逻辑。
 */
import { inClause, buildSetClause } from '../api/utils/sql.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { chunkArray, executeAtomicBatch, executeBatchChunks } from '../lib/db/batch.js';
import {
  buildBooleanAssertionStatement,
  buildPreviousWriteAssertionStatement,
} from '../lib/db/assertions.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import { ConflictError } from '../lib/hono/errors.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import {
  buildFolderDescendantsCte,
  FOLDER_DESCENDANTS_CTE,
  resolveFolderPathsByIds,
} from '../lib/db/trash-paths-cte.js';
import { encodeSharePasswordForStorage } from '../api/utils/id.js';
import { chinaDateExpr } from '../lib/db/date-sql.js';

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
                (SELECT COUNT(*) FROM folders sub_f WHERE sub_f.parent_id = f.id AND sub_f.is_deleted = 0) as subfolder_count,
                (SELECT COUNT(*) FROM files cf WHERE cf.folder_id = f.id AND cf.is_deleted = 0) as file_count
            FROM folders f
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
                (SELECT COUNT(*) FROM folders sub_f WHERE sub_f.parent_id = f.id AND sub_f.is_deleted = 0) as subfolder_count,
                (SELECT COUNT(*) FROM files cf WHERE cf.folder_id = f.id AND cf.is_deleted = 0) as file_count
            FROM folders f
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
    const deletedFilter = includeDeleted ? '' : ' AND is_deleted = 0';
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
    const deletedFilter = includeDeleted ? '' : ' AND is_deleted = 0';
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
   * 创建文件夹（若指定非根 parentId，在支持 batch 的 D1 上以单批 SQL 原子校验父目录仍处于 is_deleted = 0）
   * @param {Object} data
   * @returns {Promise<{ id: string }>}
   */
  async create(data) {
    const parentId = data.parentId || null;
    const createdAt = data.createdAt || this.now();
    const updatedAt = data.updatedAt || this.now();
    const description = data.description || '';
    const shareToken = data.shareToken || null;
    const isPublic = data.isPublic ? 1 : 0;
    const password = data.password || null;

    if (parentId && parentId !== 'root' && typeof this.db.batch === 'function') {
      const insertStmt = this.db
        .prepare(
          `INSERT INTO folders (id, parent_id, name, description, share_token, is_public, password, created_at, updated_at, is_deleted)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0
           WHERE EXISTS (SELECT 1 FROM folders WHERE id = ? AND is_deleted = 0)`
        )
        .bind(
          data.id,
          parentId,
          data.name,
          description,
          shareToken,
          isPublic,
          password,
          createdAt,
          updatedAt,
          parentId
        );

      try {
        await executeAtomicBatch(this.db, [
          insertStmt,
          buildPreviousWriteAssertionStatement(this.db),
        ]);
      } catch (err) {
        if (isPreviousWriteAssertionError(err)) {
          throw new ConflictError('目标父目录不存在或已移入回收站，请刷新后重试');
        }
        throw err;
      }

      return { id: data.id };
    }

    await this.db
      .prepare(
        `INSERT INTO folders (id, parent_id, name, description, share_token, is_public, password, created_at, updated_at, is_deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .bind(
        data.id,
        parentId,
        data.name,
        description,
        shareToken,
        isPublic,
        password,
        createdAt,
        updatedAt
      )
      .run();

    return { id: data.id };
  }

  /**
   * 更新文件夹（移动至非根父目录时在支持 batch 的 D1 上原子守卫父目录活跃且不成环）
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

    const nextParentId =
      Object.prototype.hasOwnProperty.call(updateData, 'parent_id') ? updateData.parent_id : undefined;

    if (nextParentId && nextParentId !== 'root' && typeof this.db.batch === 'function') {
      const updateStmt = this.db
        .prepare(
          `UPDATE folders
           SET ${clause}
           WHERE id = ?
             AND is_deleted = 0
             AND EXISTS (SELECT 1 FROM folders WHERE id = ? AND is_deleted = 0)`
        )
        .bind(...values, id, nextParentId);

      // 防止并发移动形成父子环路：从新 parent_id 向上追溯不得回到自身 id
      const noCycleAssertStmt = buildBooleanAssertionStatement(
        this.db,
        `NOT EXISTS (
           WITH RECURSIVE ancestor_chain(node_id, depth) AS (
             SELECT parent_id, 1 FROM folders WHERE id = ?
             UNION ALL
             SELECT f.parent_id, ac.depth + 1
             FROM folders f
             JOIN ancestor_chain ac ON f.id = ac.node_id
             WHERE ac.node_id IS NOT NULL AND ac.depth < ${MAX_RECURSION_DEPTH}
           )
           SELECT 1 FROM ancestor_chain WHERE node_id = ?
         )`,
        [id, id]
      );

      try {
        await executeAtomicBatch(this.db, [
          updateStmt,
          buildPreviousWriteAssertionStatement(this.db),
          noCycleAssertStmt,
        ]);
        return true;
      } catch (err) {
        if (isPreviousWriteAssertionError(err)) {
          throw new ConflictError('目录移动冲突：目标父目录已删除或形成循环嵌套，请刷新后重试');
        }
        throw err;
      }
    }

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

    const activeDescendantsCte = buildFolderDescendantsCte({
      anchorWhere: 'id = ? AND is_deleted = 0',
      childWhere: 'f.is_deleted = 0',
    });

    const softDeleteFilesStmt = this.db
      .prepare(
        `${activeDescendantsCte}
         UPDATE files
         SET is_deleted = 1, deleted_at = ?, updated_at = ?
         WHERE folder_id IN (SELECT id FROM descendant_folders)
           AND is_deleted = 0`
      )
      .bind(id, timestamp, timestamp);

    const softDeleteFoldersStmt = this.db
      .prepare(
        `${activeDescendantsCte}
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
   * 解析不重名的还原目录名（避免重挂根目录时触发重名唯一索引冲突）
   * @private
   */
  async _resolveUniqueRestoredName(parentId, baseName, excludeId) {
    const trimmed = String(baseName || '未命名文件夹').trim() || '未命名文件夹';
    const hasConflict = await this.checkNameConflict(parentId, trimmed, excludeId);
    if (!hasConflict) return trimmed;

    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const candidate =
        attempt === 1 ? `${trimmed} (已还原)` : `${trimmed} (已还原 ${attempt})`;
      const conflict = await this.checkNameConflict(parentId, candidate, excludeId);
      if (!conflict) return candidate;
    }
    return `${trimmed} (${Date.now()})`;
  }

  /**
   * 批量还原回收站文件夹（按 is_deleted = 1 判定并用 RETURNING 返回实际还原的根文件夹行），
   * 严格维护 Active-Under-Active 不变量：
   * - 按父先于子拓扑序还原，确保同批还原父子目录时保持原层级；
   * - 若父目录仍处于回收站或不存在，自动重挂至安全根目录（parent_id = NULL）并在重名时消歧，
   *   绝不产出“活跃子目录挂在已删父目录下”的级联误杀隐患；
   * - 同步级联还原同批次 deleted_at 的子树目录与文件。
   * @param {string[]} ids
   * @returns {Promise<Array<{ id: string, parent_id: string|null, name: string, reparented?: boolean, original_parent_id?: string|null }>>}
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

    // 拓扑排序：先还原父目录，再还原其子目录
    const byId = new Map(trashedFolders.map((f) => [f.id, f]));
    const depthMemo = new Map();
    const getBatchDepth = (folderId, seen = new Set()) => {
      if (depthMemo.has(folderId)) return depthMemo.get(folderId);
      const item = byId.get(folderId);
      if (!item || !item.parent_id || !byId.has(item.parent_id) || seen.has(folderId)) {
        depthMemo.set(folderId, 0);
        return 0;
      }
      seen.add(folderId);
      const depth = 1 + getBatchDepth(item.parent_id, seen);
      depthMemo.set(folderId, depth);
      return depth;
    };
    trashedFolders.sort((a, b) => getBatchDepth(a.id) - getBatchDepth(b.id));

    const timestamp = this.now();
    const restoredRoots = [];

    for (const folder of trashedFolders) {
      let targetParentId = folder.parent_id ?? null;
      let targetName = folder.name;
      let reparented = false;
      const originalParentId = folder.parent_id ?? null;

      if (targetParentId && targetParentId !== 'root') {
        const activeParent = await this.findActiveById(targetParentId);
        if (!activeParent) {
          // 父目录仍在回收站或已永久删除：安全重挂至根目录，维护 Active-Under-Active 不变量
          targetParentId = null;
          reparented = true;
          targetName = await this._resolveUniqueRestoredName(null, folder.name, folder.id);
        }
      }

      const hasDeletedAt = folder.deleted_at !== null && folder.deleted_at !== undefined;
      const restoreRootStmt = reparented
        ? this.db
            .prepare(
              `UPDATE folders
               SET is_deleted = 0, deleted_at = NULL, parent_id = ?, name = ?, updated_at = ?
               WHERE id = ? AND is_deleted = 1
               RETURNING id, parent_id, name`
            )
            .bind(targetParentId, targetName, timestamp, folder.id)
        : this.db
            .prepare(
              `UPDATE folders
               SET is_deleted = 0, deleted_at = NULL, updated_at = ?
               WHERE id = ? AND is_deleted = 1
               RETURNING id, parent_id, name`
            )
            .bind(timestamp, folder.id);

      const annotateRow = (row) =>
        reparented
          ? { ...row, reparented: true, original_parent_id: originalParentId }
          : { ...row, reparented: false };

      if (!hasDeletedAt) {
        const result = await restoreRootStmt.all();
        const rows = Array.isArray(result?.results) ? result.results : [];
        if (rows.length > 0) {
          restoredRoots.push(annotateRow(rows[0]));
        }
        continue;
      }

      const restoreDescendantFoldersStmt = this.db
        .prepare(
          `${FOLDER_DESCENDANTS_CTE}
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
          `${FOLDER_DESCENDANTS_CTE}
           UPDATE files
           SET is_deleted = 0, deleted_at = NULL, updated_at = ?
           WHERE folder_id IN (SELECT id FROM descendant_folders)
             AND is_deleted = 1
             AND deleted_at = ?`
        )
        .bind(folder.id, timestamp, folder.deleted_at);

      if (typeof this.db.batch === 'function') {
        try {
          const [rootRes] = await this.db.batch([
            restoreRootStmt,
            buildPreviousWriteAssertionStatement(this.db),
            restoreDescendantFoldersStmt,
            restoreDescendantFilesStmt,
          ]);
          const rows = Array.isArray(rootRes?.results) ? rootRes.results : [];
          if (rows.length > 0) {
            restoredRoots.push(annotateRow(rows[0]));
          }
        } catch (err) {
          if (isPreviousWriteAssertionError(err)) {
            // 已被并发请求或父目录级联还原，幂等跳过
            continue;
          }
          throw err;
        }
      } else {
        const rootRes = await restoreRootStmt.all();
        const rows = Array.isArray(rootRes?.results) ? rootRes.results : [];
        if (rows.length > 0) {
          await restoreDescendantFoldersStmt.run();
          await restoreDescendantFilesStmt.run();
          restoredRoots.push(annotateRow(rows[0]));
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
    const { results = [] } = await this.db
      .prepare(
        `SELECT ${FOLDER_SAFE_COLUMNS_F}
         FROM folders f
         WHERE f.is_deleted = 1
         ORDER BY f.deleted_at DESC
         LIMIT ?`
      )
      .bind(safeLimit)
      .all();
    const rows = results || [];
    if (rows.length === 0) return [];
    const pathMap = await resolveFolderPathsByIds(
      this.db,
      rows.map((row) => row.parent_id)
    );
    return rows.map((row) => ({
      ...row,
      original_path:
        !row.parent_id || row.parent_id === 'root' ? '/' : pathMap.get(row.parent_id) || '/',
    }));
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
            ${FOLDER_DESCENDANTS_CTE}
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
    // 获取所有后代文件夹 ID（带深度上限与去环防护）
    const { results: descendantIds } = await this.db
      .prepare(
        `
            ${FOLDER_DESCENDANTS_CTE}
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
   * 原子认领并递归物理删除回收站文件夹及其子树文件（仅当根文件夹处于 is_deleted = 1 且无任何活跃后代时生效）。
   *
   * CAT-01 架构级防级联误杀：
   * 在单次 D1 batch 事务内执行 3 步：
   * 1. 首句活跃后代阻断断言：若子树下存在任何 `is_deleted = 0` 的子目录或文件（历史脏数据或并发异常），
   *    立即触发 `malformed JSON` 回滚整批并映射为 `409 Conflict`，彻底阻断 `ON DELETE CASCADE` 误杀活跃数据；
   * 2. 仅删除 `AND is_deleted = 1` 的子树文件并 `RETURNING` 实删行作为 CAS 认领凭证；
   * 3. 仅删除 `AND is_deleted = 1` 的子树文件夹。
   *
   * @param {string} folderId
   * @returns {Promise<{ deletedFolder: boolean, deletedFiles: Array<{ id: string, content_hash: string|null, storage_key: string }> }>}
   */
  async deleteTrashedRecursiveReturning(folderId) {
    if (!folderId) {
      return { deletedFolder: false, deletedFiles: [] };
    }

    const trashedDescendantsMatCte = buildFolderDescendantsCte({
      anchorWhere: 'id = ? AND is_deleted = 1',
      materialized: true,
    });
    const trashedDescendantsCte = buildFolderDescendantsCte({
      anchorWhere: 'id = ? AND is_deleted = 1',
    });

    const noActiveDescendantsAssertStmt = buildBooleanAssertionStatement(
      this.db,
      `NOT EXISTS (
         ${trashedDescendantsMatCte}
         SELECT 1 FROM folders
         WHERE id IN (SELECT id FROM descendant_folders)
           AND is_deleted = 0
         UNION ALL
         SELECT 1 FROM files
         WHERE folder_id IN (SELECT id FROM descendant_folders)
           AND is_deleted = 0
       )`,
      [folderId]
    );

    const deleteFilesStmt = this.db
      .prepare(
        `${trashedDescendantsCte}
         DELETE FROM files
         WHERE folder_id IN (SELECT id FROM descendant_folders)
           AND is_deleted = 1
         RETURNING id, content_hash, storage_key`
      )
      .bind(folderId);

    const deleteFoldersStmt = this.db
      .prepare(
        `${trashedDescendantsCte}
         DELETE FROM folders
         WHERE id IN (SELECT id FROM descendant_folders)
           AND is_deleted = 1
         RETURNING id`
      )
      .bind(folderId);

    let batchResults;
    try {
      batchResults = await this.db.batch([
        noActiveDescendantsAssertStmt,
        deleteFilesStmt,
        deleteFoldersStmt,
      ]);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        throw new ConflictError('无法彻底删除：该回收站目录下仍包含活跃文件或活跃子目录');
      }
      throw err;
    }

    const [, filesResult, foldersResult] = batchResults;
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
        'SELECT COUNT(*) as total FROM folders WHERE share_token IS NOT NULL AND is_deleted = 0'
      )
      .first();
    const total = totalResult?.total || 0;

    const { results } = await this.db
      .prepare(
        `SELECT ${FOLDER_SAFE_COLUMNS} FROM folders WHERE share_token IS NOT NULL AND is_deleted = 0 ORDER BY updated_at DESC LIMIT ? OFFSET ?`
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
   * 仪表盘分享概览单 SQL 合并查询（将活跃分享数、近 7 日分享趋势与最近分享列表 4 条 SQL 压为 1 条，
   * 严格使用安全列投影不含 password）。
   */
  async getDashboardShareOverview({ now = Date.now(), weekStart, limit = 5 } = {}) {
    const safeLimit = normalizeBoundedLimit(limit, 5, 100);
    const { results = [] } = await this.db
      .prepare(
        `SELECT
           'public_agg' AS row_type,
           CASE WHEN created_at >= ? THEN ${chinaDateExpr()} ELSE NULL END AS trend_date,
           COUNT(*) AS trend_count,
           COALESCE(SUM(CASE WHEN share_expires_at IS NULL OR share_expires_at > ? THEN 1 ELSE 0 END), 0) AS active_count,
           NULL AS id,
           NULL AS parent_id,
           NULL AS name,
           NULL AS description,
           NULL AS share_token,
           NULL AS is_public,
           NULL AS share_expires_at,
           NULL AS created_by,
           NULL AS is_system,
           NULL AS is_deleted,
           NULL AS deleted_at,
           NULL AS created_at,
           NULL AS updated_at,
           NULL AS has_password,
           0 AS sort_rank
         FROM folders
         WHERE is_public = 1
           AND is_deleted = 0
         GROUP BY trend_date
         UNION ALL
         SELECT
           'recent_share' AS row_type,
           NULL, NULL, NULL,
           id, parent_id, name, description, share_token, is_public, share_expires_at,
           created_by, is_system, is_deleted, deleted_at, created_at, updated_at, has_password,
           sort_rank
         FROM (
           SELECT ${FOLDER_SAFE_COLUMNS},
                  ROW_NUMBER() OVER (ORDER BY updated_at DESC) AS sort_rank
           FROM folders
           WHERE share_token IS NOT NULL
             AND is_deleted = 0
           ORDER BY updated_at DESC
           LIMIT ?
         )`
      )
      .bind(weekStart, now, safeLimit)
      .all();

    let activeSharesCount = 0;
    const shareTrendMap = new Map();
    const recentSharesRows = [];

    for (const row of results) {
      if (row.row_type === 'recent_share') {
        recentSharesRows.push(row);
        continue;
      }
      activeSharesCount += Number(row.active_count || 0);
      if (row.trend_date !== null && row.trend_date !== undefined) {
        shareTrendMap.set(
          row.trend_date,
          (shareTrendMap.get(row.trend_date) || 0) + Number(row.trend_count || 0)
        );
      }
    }

    recentSharesRows.sort((a, b) => Number(a.sort_rank || 0) - Number(b.sort_rank || 0));

    return {
      activeSharesCount,
      shareTrend: [...shareTrendMap.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([date, count]) => ({ date, count })),
      recentShares: recentSharesRows.map((row) => ({
        id: row.id,
        parent_id: row.parent_id,
        name: row.name,
        description: row.description,
        share_token: row.share_token,
        is_public: row.is_public,
        share_expires_at: row.share_expires_at,
        created_by: row.created_by,
        is_system: row.is_system,
        is_deleted: row.is_deleted,
        deleted_at: row.deleted_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
        has_password: row.has_password,
      })),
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
                (SELECT COUNT(*) FROM folders sub_f WHERE sub_f.parent_id = f.id AND sub_f.is_deleted = 0) as subfolderCount,
                (SELECT COUNT(*) FROM files cf WHERE cf.folder_id = f.id AND cf.is_deleted = 0) as fileCount
            FROM folders f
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
          'SELECT * FROM files WHERE folder_id = ? AND is_deleted = 0 ORDER BY created_at DESC LIMIT ?'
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
   * @param {{ isPublic: boolean, password?: string|null, expiresAt?: string|number|null, shareToken?: string|null }} settings
   * @returns {Promise<Object|null>} 更新后的分享信息
   */
  async updateShareSettings(id, { isPublic, password, expiresAt, shareToken }, pepper) {
    const expiresAtTs =
      expiresAt === null || expiresAt === undefined
        ? null
        : typeof expiresAt === 'number'
          ? expiresAt
          : new Date(expiresAt).getTime();
    const timestamp = this.now();

    // C-R7（C-F8）：password === undefined 时不动密码列——API 调用方只想改
    // 过期时间却把加密分享静默清空的旧语义是越权面扩大；显式 null 才清空
    const setClauses = ['is_public = ?', 'share_expires_at = ?', 'updated_at = ?'];
    const values = [isPublic ? 1 : 0, expiresAtTs, timestamp];
    if (password !== undefined) {
      setClauses.splice(1, 0, 'password = ?');
      values.splice(1, 0, await encodeSharePasswordForStorage(password, pepper));
    }
    if (shareToken !== undefined) {
      setClauses.splice(1, 0, 'share_token = ?');
      values.splice(1, 0, shareToken);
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
            ${FOLDER_DESCENDANTS_CTE}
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
          'SELECT COUNT(*) as count FROM files WHERE folder_id = ? AND is_deleted = 0'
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
