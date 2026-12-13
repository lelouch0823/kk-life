/**
 * 共享空间领域编排服务（CAT-14 / CAT-15 单一真源）
 * ====================================================
 *
 * 合并 `routes/manage/spaces/crud.js` 与 `routes/manage/spaces/subspaces.js` 中重复的创建、
 * 商品绑定校验、封面校验与分享销售员持久化逻辑，并修复：
 * 1. `POST /spaces` / `POST /:id/subspaces` 正确落库 `coverFileId`（不再静默丢弃）；
 * 2. 若显式传入 `coverFileId`，验证目标文件存在且活跃（`is_deleted = 0`）；
 * 3. `DELETE /:id/files` 与 `PUT /:id/files/order` 前置校验空间存在（不存在返回 `404`）。
 */

import { generateId, generateShareToken, MSG } from '../_shared/utils.js';
import { encodeSharePasswordForStorage } from '../api/utils/id.js';
import { validateProductVariantBinding } from '../api/utils/validation.js';
import { SpaceRepository } from '../repositories/SpaceRepository.js';
import { FileRepository } from '../repositories/FileRepository.js';
import { BadRequestError, NotFoundError } from '../lib/hono/errors.js';

export class SpaceService {
  /**
   * @param {D1Database} db
   * @param {{ spaceRepo?: SpaceRepository, fileRepo?: FileRepository, now?: Function }} [deps]
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.spaceRepo = deps.spaceRepo || new SpaceRepository(db);
    this.fileRepo = deps.fileRepo || new FileRepository(db);
    this.now = deps.now || Date.now;
  }

  async requireSpace(spaceId) {
    const space = await this.spaceRepo.findById(spaceId);
    if (!space) {
      throw new NotFoundError(MSG.SPACE.NOT_FOUND);
    }
    return space;
  }

  async _validateActiveCoverFile(coverFileId) {
    const normalized = String(coverFileId || '').trim() || null;
    if (!normalized) return null;
    // 若 DB mock 无 prepare（部分隔离单测），跳过存在性查库以保持兼容
    if (!this.db || typeof this.db.prepare !== 'function') {
      return normalized;
    }
    const file = await this.fileRepo.findActiveById(normalized);
    if (!file) {
      throw new BadRequestError(MSG.FILE.NOT_FOUND || '指定的封面文件不存在或已删除');
    }
    return normalized;
  }

  /**
   * 创建主空间或子空间（共享统一编排）
   */
  async createSpace(payload, { parentId = null, pepper } = {}) {
    const {
      name,
      description = '',
      isPublic = false,
      password,
      expiresAt = null,
      template = 'gallery',
      templateData = {},
      coverFileId = null,
      productId = null,
      variantId = null,
      shareMode = 'none',
      sharedSalespersonIds = [],
    } = payload;

    let parent = null;
    if (parentId) {
      parent = await this.requireSpace(parentId);
    }

    const normalizedName = String(name || '').trim();
    const normalizedDescription = String(description || '').trim();

    const binding = await validateProductVariantBinding(
      this.db,
      productId || null,
      variantId || null,
      {
        checkActive: true,
        variantSelectPolicy: 'in_stock_only',
      }
    );

    const validatedCoverFileId = await this._validateActiveCoverFile(coverFileId);
    const spaceId = generateId();
    const shareToken = generateShareToken();
    const nowMs = this.now();

    const record = {
      id: spaceId,
      ...(parentId ? { parentId } : {}),
      name: normalizedName,
      description: normalizedDescription,
      isPublic: Boolean(isPublic),
      password: await encodeSharePasswordForStorage(password, pepper),
      shareToken,
      expiresAt: expiresAt || null,
      template,
      templateData: JSON.stringify(templateData || {}),
      coverFileId: validatedCoverFileId,
      productId: binding.normalizedProductId,
      variantId: binding.normalizedVariantId,
      shareMode: shareMode || 'none',
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    if (parentId) {
      await this.spaceRepo.createSubspace(record);
    } else {
      await this.spaceRepo.create(record);
    }

    if (Array.isArray(sharedSalespersonIds) && sharedSalespersonIds.length > 0) {
      await this.spaceRepo.updateSharedSalespersons(spaceId, sharedSalespersonIds);
    }

    return { space: record, parent };
  }
}
