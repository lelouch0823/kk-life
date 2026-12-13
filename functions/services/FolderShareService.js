/**
 * 文件夹分享状态机服务（CAT-13 单一真源）
 * ============================================
 *
 * 统一收敛 `PUT /api/manage/folders/:id` 与 `PUT /api/manage/folders/:id/share` 两条路由的
 * 分享状态迁移规则，消除以下契约断裂：
 * 1. 关闭分享时附带 `shareExpiresAt: null` 不再错误触发新 `share_token` 生成；
 * 2. 首次通过 `PUT /:id/share` 开启公开分享时自动生成 `share_token`；
 * 3. 对不存在或已移入回收站的目录一律返回 `404 NotFoundError`（绝不 200 成功并记审计）。
 */

import { generateShareToken, MSG } from '../_shared/utils.js';
import { encodeSharePasswordForStorage } from '../api/utils/id.js';
import { FolderRepository } from '../repositories/FolderRepository.js';
import { NotFoundError } from '../lib/hono/errors.js';

export class FolderShareService {
  /**
   * @param {D1Database} db
   * @param {{ folderRepo?: FolderRepository }} [deps]
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.folderRepo = deps.folderRepo || new FolderRepository(db);
  }

  /**
   * 计算文件夹编辑请求中的分享相关列补丁（供 `PUT /api/manage/folders/:id` 复用）。
   * 仅当最终状态 `nextIsPublic === true` 且有效令牌为空时自动生成新 `share_token`。
   *
   * @param {Object} existingFolder
   * @param {{ isPublic?: boolean, password?: string|null, shareExpiresAt?: number|null, shareToken?: null }} data
   * @param {{ pepper?: string }} [options]
   * @returns {Promise<Record<string, unknown>>}
   */
  async computeShareUpdatePatch(existingFolder, data = {}, { pepper } = {}) {
    const updates = {};

    if (data.isPublic !== undefined) {
      updates.is_public = data.isPublic ? 1 : 0;
    }

    if (data.password !== undefined) {
      updates.password = await encodeSharePasswordForStorage(data.password, pepper);
    }

    if (data.shareExpiresAt !== undefined) {
      updates.share_expires_at = data.shareExpiresAt;
    }

    // C-R5（F-7）：撤销分享时允许显式传 null 清除旧令牌
    if (data.shareToken === null) {
      updates.share_token = null;
    }

    const nextIsPublic =
      data.isPublic !== undefined ? Boolean(data.isPublic) : Boolean(existingFolder?.is_public);
    const effectiveShareToken =
      updates.share_token !== undefined ? updates.share_token : existingFolder?.share_token;

    // 仅在最终公开状态下缺失令牌时生成新令牌，严禁在 isPublic=false 时因 shareExpiresAt 再生令牌
    if (nextIsPublic && !effectiveShareToken) {
      updates.share_token = generateShareToken();
    }

    return updates;
  }

  /**
   * 更新活跃目录的分享配置（供 `PUT /api/manage/folders/:id/share` 使用）。
   *
   * @param {string} folderId
   * @param {{ isPublic: boolean, password?: string|null, expiresAt?: string|number|null }} payload
   * @param {{ pepper?: string }} [options]
   * @returns {Promise<{ shareToken: string|null, isPublic: boolean, hasPassword: boolean, expiresAt: number|null, folderName: string }>}
   */
  async updateFolderShare(folderId, { isPublic, password, expiresAt }, { pepper } = {}) {
    const folder = await this.folderRepo.findActiveById(folderId);
    if (!folder) {
      throw new NotFoundError(MSG.FOLDER.NOT_FOUND);
    }

    const nextIsPublic = Boolean(isPublic);
    const nextShareToken =
      nextIsPublic && !folder.share_token ? generateShareToken() : undefined;

    const shareInfo = await this.folderRepo.updateShareSettings(
      folderId,
      {
        isPublic: nextIsPublic,
        password,
        expiresAt,
        ...(nextShareToken !== undefined ? { shareToken: nextShareToken } : {}),
      },
      pepper
    );

    if (!shareInfo) {
      throw new NotFoundError(MSG.FOLDER.NOT_FOUND);
    }

    return {
      shareToken: shareInfo.share_token || null,
      isPublic: Boolean(shareInfo.is_public),
      hasPassword: Boolean(shareInfo.has_password ?? shareInfo.password),
      expiresAt: shareInfo.share_expires_at ?? null,
      folderName: folder.name || folderId,
    };
  }
}
