/**
 * 目录树与回收站生命周期服务（CAT-01 单一真源）
 * ================================================
 *
 * 强制维护 Active-Under-Active 不变量：
 * 1. 活跃目录/文件写操作一律要求目标目录及父目录处于 `is_deleted = 0`；
 * 2. 回收站还原严格先还原子树目录（父先于子）、再还原文件，父目录仍处于回收站时自动重挂至安全根，
 *    并返回 `reparentedIds` 供调用方感知；
 * 3. 彻底删除目录前由底层单 batch 活跃后代阻断断言拦截 `ON DELETE CASCADE` 误杀，并映射为 `409 Conflict`；
 * 4. 清空回收站实施显式批次上限（默认 50）并返回 `{ deletedFiles, deletedFolders, hasMore }`，
 *    防止单请求突破 Workers 子请求配额或静默截断。
 */

import { generateId, generateShareToken, MSG } from '../_shared/utils.js';
import { encodeSharePasswordForStorage } from '../api/utils/id.js';
import { FolderRepository } from '../repositories/FolderRepository.js';
import { FileRepository } from '../repositories/FileRepository.js';
import { VariantImageRepository } from '../repositories/VariantImageRepository.js';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/hono/errors.js';
import { isUniqueConstraintError } from '../lib/db/errors.js';
import { FOLDER_DESCENDANTS_CTE } from '../lib/db/trash-paths-cte.js';
import { FolderShareService } from './FolderShareService.js';

export const DEFAULT_EMPTY_TRASH_BATCH_LIMIT = 50;
const SOFT_DELETE_PROMOTE_FILES_LIMIT = 5000;

export class FolderLifecycleService {
  /**
   * @param {D1Database} db
   * @param {{ folderRepo?: FolderRepository, fileRepo?: FileRepository, shareService?: FolderShareService, now?: Function }} [deps]
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.folderRepo = deps.folderRepo || new FolderRepository(db);
    this.fileRepo = deps.fileRepo || new FileRepository(db);
    this.shareService = deps.shareService || new FolderShareService(db, { folderRepo: this.folderRepo });
    this.now = deps.now || Date.now;
  }

  /**
   * 校验目录存在且处于活跃状态（`is_deleted = 0`）
   */
  async assertActiveFolder(folderId, { notFoundError } = {}) {
    const folder = await this.folderRepo.findActiveById(folderId);
    if (!folder) {
      throw notFoundError ? notFoundError() : new NotFoundError(MSG.FOLDER.NOT_FOUND);
    }
    return folder;
  }

  /**
   * 创建活跃文件夹（校验父目录活跃、名称唯一与口令哈希）
   */
  async createFolder({ name, description, parentId, isPublic, password }, { pepper } = {}) {
    const trimmedName = String(name || '').trim();
    const trimmedDescription = String(description || '').trim();
    const normalizedParentId = parentId || null;

    if (normalizedParentId && normalizedParentId !== 'root') {
      const parent = await this.folderRepo.findActiveById(normalizedParentId);
      if (!parent) {
        throw new BadRequestError(MSG.FOLDER.PARENT_NOT_FOUND);
      }
    }

    const hasConflict = await this.folderRepo.checkNameConflict(normalizedParentId, trimmedName);
    if (hasConflict) {
      throw new ConflictError(MSG.FOLDER.NAME_CONFLICT || '当前目录下已存在同名文件夹');
    }

    const folderId = generateId();
    const shareToken = isPublic ? generateShareToken() : null;
    const nowMs = this.now();

    try {
      await this.folderRepo.create({
        id: folderId,
        parentId: normalizedParentId,
        name: trimmedName,
        description: trimmedDescription,
        shareToken,
        isPublic: Boolean(isPublic),
        password: await encodeSharePasswordForStorage(password, pepper),
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError(MSG.FOLDER.NAME_CONFLICT || '当前目录下已存在同名文件夹');
      }
      throw err;
    }

    return {
      id: folderId,
      name: trimmedName,
      description: trimmedDescription,
      parentId: normalizedParentId,
      shareToken,
      isPublic: Boolean(isPublic),
      createdAt: nowMs,
    };
  }

  /**
   * 更新活跃文件夹（校验父目录活跃、防环、防重名并统一经 FolderShareService 计算分享补丁）
   */
  async updateFolder(folderId, data, { pepper } = {}) {
    const folder = await this.assertActiveFolder(folderId);

    let checkParentId = folder.parent_id;
    let checkName = folder.name;
    if (data.parentId !== undefined) checkParentId = data.parentId || null;
    if (data.name !== undefined) checkName = data.name.trim();

    if (data.parentId !== undefined && data.parentId && data.parentId !== 'root') {
      const targetParent = await this.folderRepo.findActiveById(data.parentId);
      if (!targetParent) {
        throw new BadRequestError(MSG.FOLDER.PARENT_NOT_FOUND);
      }
      const isDescendant = await this.folderRepo.isDescendantOrSelf(folderId, data.parentId);
      if (isDescendant) {
        throw new BadRequestError(MSG.FOLDER.MOVE_TO_SELF);
      }
    }

    if (data.name !== undefined || data.parentId !== undefined) {
      if (checkParentId !== folder.parent_id || checkName !== folder.name) {
        const hasConflict = await this.folderRepo.checkNameConflict(checkParentId, checkName, folderId);
        if (hasConflict) {
          throw new ConflictError(MSG.FOLDER.NAME_CONFLICT || '在目标目录下已存在同名文件夹');
        }
      }
    }

    const sharePatch = await this.shareService.computeShareUpdatePatch(folder, data, { pepper });
    const updates = { ...sharePatch };
    if (data.name !== undefined) updates.name = data.name.trim();
    if (data.description !== undefined) updates.description = String(data.description || '').trim();
    if (data.parentId !== undefined) updates.parent_id = data.parentId || null;

    try {
      const changed = await this.folderRepo.update(folderId, updates);
      if (changed === false) {
        throw new NotFoundError(MSG.FOLDER.NOT_FOUND);
      }
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError(MSG.FOLDER.NAME_CONFLICT || '在目标目录下已存在同名文件夹');
      }
      throw err;
    }

    return this.assertActiveFolder(folderId);
  }

  /**
   * 软删除活跃文件夹（拦截根目录与系统目录）
   */
  async softDeleteFolder(folderId) {
    if (folderId === 'root') {
      throw new BadRequestError(MSG.FOLDER.ROOT_CANNOT_DELETE);
    }

    const folder = await this.assertActiveFolder(folderId);
    if (folder.is_system) {
      throw new ForbiddenError(MSG.FOLDER.SYSTEM_FOLDER_DELETE);
    }

    await this.folderRepo.softDelete(folderId);
    // CAT-09: 目录级联软删后，同步对子树内已被软删的文件触发变体主图顺延
    if (this.db && typeof this.db.prepare === 'function') {
      try {
        const deletedFilesRes = await this.db
          .prepare(
            `${FOLDER_DESCENDANTS_CTE}
             SELECT id, storage_key
             FROM files
             WHERE folder_id IN (SELECT id FROM descendant_folders)
               AND is_deleted = 1
             LIMIT ${SOFT_DELETE_PROMOTE_FILES_LIMIT}`
          )
          .bind(folderId)
          .all();
        const fileIdentifiers = (deletedFilesRes?.results || []).flatMap((row) => [
          row?.id,
          row?.storage_key,
        ]);
        if (fileIdentifiers.length > 0) {
          await new VariantImageRepository(this.db).promoteNextPrimaryForDeletedFiles(fileIdentifiers);
        }
      } catch (error) {
        if (!/no such table:\s*(variant_images|files|folders)/i.test(String(error?.message || ''))) {
          throw error;
        }
      }
    }
    return folder;
  }

  /**
   * 还原回收站条目：先还原目录（拓扑父先于子），再还原文件，自动维护 Active-Under-Active 不变量。
   */
  async restoreTrashItems({ fileIds = [], folderIds = [] } = {}) {
    let restoredFolders = [];
    let restoredFiles = [];

    try {
      if (folderIds.length > 0) {
        restoredFolders = (await this.folderRepo.restoreBatchReturning(folderIds)) || [];
      }
      if (fileIds.length > 0) {
        restoredFiles = (await this.fileRepo.restoreBatchReturning(fileIds)) || [];
      }
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError(MSG.FOLDER.NAME_CONFLICT || '目标目录下已存在同名活跃文件夹，无法还原');
      }
      throw err;
    }

    const reparentedFolderIds = restoredFolders.filter((f) => f?.reparented).map((f) => f.id);
    const reparentedFileIds = restoredFiles.filter((f) => f?.reparented).map((f) => f.id);
    const reparentedIds = [...reparentedFolderIds, ...reparentedFileIds];

    return {
      restoredFiles,
      restoredFolders,
      reparentedFileIds,
      reparentedFolderIds,
      reparentedIds,
    };
  }
}
