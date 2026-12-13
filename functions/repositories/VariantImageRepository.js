import { generateId, now } from '../api/utils/id.js';
import {
  buildBooleanAssertionStatement,
  buildChangesAssertionStatement,
  buildPreviousWriteAssertionStatement,
} from '../lib/db/assertions.js';
import { chunkArray } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import { ConflictError } from '../lib/hono/errors.js';
import { ProductVariantRepository } from './ProductVariantRepository.js';

export const MAX_VARIANT_IMAGES = 49;
const MAX_SORT_ORDER_RETRY = 3;
const SAFE_D1_IN_CHUNK_SIZE = 90;

/**
 * 统一活跃变体图视图条件（CAT-09）：
 * 所有读/数/排序/设主/补主图查询统一与未软删的 files 记录对齐（同时兼容 image_id 为 file.id 或 storage_key）。
 */
const ACTIVE_VARIANT_IMAGE_FILE_JOIN =
  'JOIN files f ON (f.id = vi.image_id OR f.storage_key = vi.image_id) AND COALESCE(f.is_deleted, 0) = 0';

const isVariantImageLinkConflictError = (error) => {
  const message = String(error?.message || error || '').toLowerCase();
  return (
    message.includes('unique constraint failed') &&
    message.includes('variant_images.variant_id') &&
    message.includes('variant_images.image_id')
  );
};

const isVariantImageSortOrderConflictError = (error) => {
  const message = String(error?.message || error || '').toLowerCase();
  return (
    message.includes('unique constraint failed') &&
    message.includes('variant_images.variant_id') &&
    message.includes('variant_images.sort_order')
  );
};

const isMissingVariantImagesTableError = (error) =>
  /no such table:\s*(variant_images|files)/i.test(String(error?.message || ''));

export class VariantImageRepository {
  constructor(db, productVariantRepository = null) {
    this.db = db;
    this.productVariantRepository = productVariantRepository || new ProductVariantRepository(db);
  }

  async findVariantImage(variantId, imageId) {
    return await this.db
      .prepare('SELECT * FROM variant_images WHERE variant_id = ? AND image_id = ?')
      .bind(variantId, imageId)
      .first();
  }

  async findActiveVariantImage(variantId, imageId) {
    return await this.db
      .prepare(
        `SELECT vi.*
         FROM variant_images vi
         ${ACTIVE_VARIANT_IMAGE_FILE_JOIN}
         WHERE vi.variant_id = ? AND vi.image_id = ?`
      )
      .bind(variantId, imageId)
      .first();
  }

  async addImage({ productId, variantId, imageId, isPrimary = false }) {
    await this.productVariantRepository.assertBelongsToProduct(variantId, productId);

    const existingImage = await this.findVariantImage(variantId, imageId);
    if (existingImage) {
      throw new Error('Image already linked to variant');
    }

    const countRow = await this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM variant_images vi
         ${ACTIVE_VARIANT_IMAGE_FILE_JOIN}
         WHERE vi.variant_id = ?`
      )
      .bind(variantId)
      .first();
    if (Number(countRow?.total || 0) >= MAX_VARIANT_IMAGES) {
      throw new Error(`A variant can have at most ${MAX_VARIANT_IMAGES} images`);
    }

    const explicitPrimary = Boolean(isPrimary);
    for (let attempt = 0; attempt < MAX_SORT_ORDER_RETRY; attempt += 1) {
      const timestamp = now();
      const id = generateId();
      // CAT-09: 将 < 49 上限下沉至 SQL 条件 INSERT + changes() = 1 原子断言，防止并发突破 49 张上限
      const insertStatement = this.db
        .prepare(
          `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
           SELECT
             ?,
             ?,
             ?,
             COALESCE((SELECT MAX(sort_order) FROM variant_images WHERE variant_id = ?), -1) + 1,
             CASE
               WHEN ? = 1 THEN 1
               WHEN NOT EXISTS (
                 SELECT 1
                 FROM variant_images vi2
                 JOIN files f2 ON (f2.id = vi2.image_id OR f2.storage_key = vi2.image_id) AND COALESCE(f2.is_deleted, 0) = 0
                 WHERE vi2.variant_id = ? AND vi2.is_primary = 1
               ) THEN 1
               ELSE 0
             END,
             ?,
             ?
           WHERE (
             SELECT COUNT(*)
             FROM variant_images vi_cnt
             JOIN files f_cnt ON (f_cnt.id = vi_cnt.image_id OR f_cnt.storage_key = vi_cnt.image_id) AND COALESCE(f_cnt.is_deleted, 0) = 0
             WHERE vi_cnt.variant_id = ?
           ) < ?`
        )
        .bind(
          id,
          variantId,
          imageId,
          variantId,
          explicitPrimary ? 1 : 0,
          variantId,
          timestamp,
          timestamp,
          variantId,
          MAX_VARIANT_IMAGES
        );

      try {
        if (explicitPrimary) {
          await this.db.batch([
            this.db
              .prepare(
                'UPDATE variant_images SET is_primary = 0, updated_at = ? WHERE variant_id = ?'
              )
              .bind(timestamp, variantId),
            insertStatement,
            buildPreviousWriteAssertionStatement(this.db),
          ]);
        } else if (typeof this.db.batch === 'function') {
          await this.db.batch([insertStatement, buildPreviousWriteAssertionStatement(this.db)]);
        } else {
          const runRes = await insertStatement.run();
          if (runRes?.meta?.changes !== undefined && Number(runRes.meta.changes) !== 1) {
            throw new Error(`A variant can have at most ${MAX_VARIANT_IMAGES} images`);
          }
        }
        return await this.db.prepare('SELECT * FROM variant_images WHERE id = ?').bind(id).first();
      } catch (error) {
        if (isVariantImageLinkConflictError(error)) {
          throw new Error('Image already linked to variant');
        }
        if (isPreviousWriteAssertionError(error)) {
          throw new Error(`A variant can have at most ${MAX_VARIANT_IMAGES} images`);
        }
        if (isVariantImageSortOrderConflictError(error) && attempt < MAX_SORT_ORDER_RETRY - 1) {
          continue;
        }
        throw error;
      }
    }

    throw new ConflictError('Concurrent variant image update conflict, please retry');
  }

  normalizeIncomingImages(images = []) {
    const normalized = [];
    const seen = new Set();
    let primaryIndex = -1;

    for (const item of images) {
      const rawImageId = typeof item === 'string' ? item : (item?.image_id ?? item?.id);
      const imageId = String(rawImageId ?? '').trim();
      if (!imageId || seen.has(imageId)) continue;
      seen.add(imageId);

      const isPrimaryFlag =
        typeof item === 'object' && item !== null
          ? Number(item.is_primary) === 1 || item.is_primary === true
          : false;

      if (isPrimaryFlag && primaryIndex === -1) {
        primaryIndex = normalized.length;
      }

      normalized.push({
        image_id: imageId,
        sort_order: normalized.length,
        is_primary: 0,
      });
    }

    if (normalized.length > 0) {
      const finalPrimaryIndex = primaryIndex === -1 ? 0 : primaryIndex;
      normalized[finalPrimaryIndex].is_primary = 1;
    }

    return normalized;
  }

  async syncImages(productId, variantId, images = []) {
    await this.productVariantRepository.assertBelongsToProduct(variantId, productId);
    const timestamp = now();
    const normalizedImages = this.normalizeIncomingImages(images);
    if (normalizedImages.length > MAX_VARIANT_IMAGES) {
      throw new Error(`A variant can have at most ${MAX_VARIANT_IMAGES} images`);
    }

    // 单变体图片上限 <= 49，DELETE + INSERT 合计 <= 50 语句，始终单 db.batch 原子提交
    const statements = [
      this.db.prepare('DELETE FROM variant_images WHERE variant_id = ?').bind(variantId),
    ];

    normalizedImages.forEach((image) => {
      const id = generateId();
      statements.push(
        this.db
          .prepare(
            `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            id,
            variantId,
            image.image_id,
            image.sort_order,
            image.is_primary,
            timestamp,
            timestamp
          )
      );
    });

    await this.db.batch(statements);
  }

  async setPrimary({ productId, variantId, imageId }) {
    await this.productVariantRepository.assertBelongsToProduct(variantId, productId);
    const existingImage = await this.findActiveVariantImage(variantId, imageId);

    if (!existingImage) {
      throw new Error('Variant image does not exist');
    }

    const timestamp = now();
    const statements = [
      this.db
        .prepare('UPDATE variant_images SET is_primary = 0, updated_at = ? WHERE variant_id = ?')
        .bind(timestamp, variantId),
      this.db
        .prepare(
          `UPDATE variant_images
                     SET is_primary = 1, updated_at = ?
                     WHERE variant_id = ? AND image_id = ?`
        )
        .bind(timestamp, variantId, imageId),
      buildChangesAssertionStatement(this.db, 1),
    ];

    try {
      await this.db.batch(statements);
    } catch (error) {
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('Variant image was modified concurrently, please retry');
      }
      throw error;
    }
  }

  async sortImages({ productId, variantId, imageIds }) {
    await this.productVariantRepository.assertBelongsToProduct(variantId, productId);
    // CAT-09: 与 listByVariant 统一活跃视图，避免已软删幽灵图阻塞前端对活跃图排序
    const { results } = await this.db
      .prepare(
        `SELECT vi.image_id
         FROM variant_images vi
         ${ACTIVE_VARIANT_IMAGE_FILE_JOIN}
         WHERE vi.variant_id = ?`
      )
      .bind(variantId)
      .all();
    const currentImageIds = (results || []).map((row) => row.image_id);
    const requestedImageIds = imageIds.map((imageId) => String(imageId));
    const requestedImageSet = new Set(requestedImageIds);
    const isCompleteUniqueMatch =
      requestedImageIds.length === currentImageIds.length &&
      requestedImageSet.size === requestedImageIds.length &&
      currentImageIds.every((imageId) => requestedImageSet.has(imageId));

    if (!isCompleteUniqueMatch) {
      throw new Error('imageIds must include each variant image exactly once');
    }
    if (requestedImageIds.length === 0) {
      return;
    }
    if (requestedImageIds.length > MAX_VARIANT_IMAGES) {
      throw new Error(`A variant can have at most ${MAX_VARIANT_IMAGES} images`);
    }

    const timestamp = now();
    const sortRow = await this.db
      .prepare('SELECT MAX(sort_order) as max_sort_order FROM variant_images WHERE variant_id = ?')
      .bind(variantId)
      .first();
    const tempOffset =
      Math.max(Number(sortRow?.max_sort_order ?? 0), 0) + requestedImageIds.length + 10;

    // 1 条整体平移（同时移开可能存在的软删幽灵行以避让 sort_order 唯一约束）+ 1 条 >= N 断言
    // + N 条最终排序 + N 条 changes() = 1 断言，N <= 49 时恒 <= 100 语句单 batch 原子提交
    const statements = [
      this.db
        .prepare(
          'UPDATE variant_images SET sort_order = sort_order + ?, updated_at = ? WHERE variant_id = ?'
        )
        .bind(tempOffset, timestamp, variantId),
      buildBooleanAssertionStatement(this.db, 'changes() >= ?', [requestedImageIds.length]),
    ];

    requestedImageIds.forEach((imageId, index) => {
      statements.push(
        this.db
          .prepare(
            `UPDATE variant_images
                     SET sort_order = ?, updated_at = ?
                     WHERE variant_id = ? AND image_id = ?`
          )
          .bind(index, timestamp, variantId, imageId),
        buildChangesAssertionStatement(this.db, 1)
      );
    });

    try {
      await this.db.batch(statements);
    } catch (error) {
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('Variant images changed concurrently during sorting, please retry');
      }
      throw error;
    }
  }

  async deleteImage({ productId, variantId, imageId }) {
    await this.productVariantRepository.assertBelongsToProduct(variantId, productId);
    const currentImage = await this.findVariantImage(variantId, imageId);
    if (!currentImage) {
      return false;
    }

    const timestamp = now();
    const deleteStatement = this.db
      .prepare('DELETE FROM variant_images WHERE variant_id = ? AND image_id = ?')
      .bind(variantId, imageId);

    if (Number(currentImage.is_primary) !== 1) {
      const result = await deleteStatement.run();
      return (result?.meta?.changes || 0) > 0;
    }

    // CAT-09: 删除主图后优先顺延下一张未软删的活跃变体图为主图
    const nextImage = await this.db
      .prepare(
        `SELECT vi.image_id
         FROM variant_images vi
         ${ACTIVE_VARIANT_IMAGE_FILE_JOIN}
         WHERE vi.variant_id = ? AND vi.image_id <> ?
         ORDER BY vi.sort_order ASC, vi.created_at ASC
         LIMIT 1`
      )
      .bind(variantId, imageId)
      .first();

    const statements = [deleteStatement];
    if (nextImage?.image_id) {
      statements.push(
        this.db
          .prepare(
            `UPDATE variant_images
                     SET is_primary = 1, updated_at = ?
                     WHERE variant_id = ? AND image_id = ?`
          )
          .bind(timestamp, variantId, nextImage.image_id)
      );
    }

    await this.db.batch(statements);
    return true;
  }

  /**
   * CAT-09: 当文件（单删/批量删/软删目录）进入回收站时，自动降级已软删的主图并顺延下一张活跃变体图为主图。
   * 兼容缺失 variant_images 表的极简测试库。
   *
   * @param {string[]} fileIdentifiers - 软删文件的 id 与 storage_key 集合
   * @returns {Promise<{ affectedVariants: number, promotedCount: number }>}
   */
  async promoteNextPrimaryForDeletedFiles(fileIdentifiers = []) {
    if (!this.db || typeof this.db.prepare !== 'function') {
      return { affectedVariants: 0, promotedCount: 0 };
    }
    const normalizedIds = [
      ...new Set((fileIdentifiers || []).map((id) => String(id || '').trim()).filter(Boolean)),
    ];
    if (normalizedIds.length === 0) {
      return { affectedVariants: 0, promotedCount: 0 };
    }

    const affectedVariantIds = new Set();
    try {
      for (const idChunk of chunkArray(normalizedIds, SAFE_D1_IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(',');
        const res = await this.db
          .prepare(
            `SELECT DISTINCT variant_id
             FROM variant_images
             WHERE is_primary = 1 AND image_id IN (${placeholders})`
          )
          .bind(...idChunk)
          .all();
        for (const row of res?.results || []) {
          if (row?.variant_id) affectedVariantIds.add(row.variant_id);
        }
      }
    } catch (error) {
      if (isMissingVariantImagesTableError(error)) {
        return { affectedVariants: 0, promotedCount: 0 };
      }
      throw error;
    }

    if (affectedVariantIds.size === 0) {
      return { affectedVariants: 0, promotedCount: 0 };
    }

    const timestamp = now();
    let promotedCount = 0;
    const variantStatementGroups = [];

    for (const variantId of affectedVariantIds) {
      const variantStatements = [];

      // 将已软删的主图降级为 0
      variantStatements.push(
        this.db
          .prepare(
            `UPDATE variant_images
             SET is_primary = 0, updated_at = ?
             WHERE variant_id = ?
               AND is_primary = 1
               AND NOT EXISTS (
                 SELECT 1 FROM files f
                 WHERE (f.id = variant_images.image_id OR f.storage_key = variant_images.image_id)
                   AND COALESCE(f.is_deleted, 0) = 0
               )`
          )
          .bind(timestamp, variantId)
      );

      const nextActive = await this.db
        .prepare(
          `SELECT vi.image_id
           FROM variant_images vi
           ${ACTIVE_VARIANT_IMAGE_FILE_JOIN}
           WHERE vi.variant_id = ?
           ORDER BY vi.is_primary DESC, vi.sort_order ASC, vi.created_at ASC
           LIMIT 1`
        )
        .bind(variantId)
        .first();

      if (nextActive?.image_id) {
        promotedCount += 1;
        variantStatements.push(
          this.db
            .prepare(
              `UPDATE variant_images
               SET is_primary = 1, updated_at = ?
               WHERE variant_id = ? AND image_id = ?`
            )
            .bind(timestamp, variantId, nextActive.image_id)
        );
      }

      variantStatementGroups.push(variantStatements);
    }

    // 按变体语句组原子打包（每批 ≤90 语句 / ≤45 变体），严禁把同一变体的降级+晋升劈裂到两个独立 batch
    const MAX_PROMOTE_BATCH_STATEMENTS = 90;
    const batches = [];
    let currentBatch = [];
    for (const group of variantStatementGroups) {
      if (
        currentBatch.length > 0 &&
        currentBatch.length + group.length > MAX_PROMOTE_BATCH_STATEMENTS
      ) {
        batches.push(currentBatch);
        currentBatch = [];
      }
      currentBatch.push(...group);
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    if (batches.length > 0) {
      if (typeof this.db.batch === 'function') {
        for (const stmtChunk of batches) {
          await this.db.batch(stmtChunk);
        }
      } else {
        for (const stmtChunk of batches) {
          for (const stmt of stmtChunk) {
            await stmt.run();
          }
        }
      }
    }

    return {
      affectedVariants: affectedVariantIds.size,
      promotedCount,
    };
  }

  async listByVariant({ productId, variantId }) {
    await this.productVariantRepository.assertBelongsToProduct(variantId, productId);
    const { results } = await this.db
      .prepare(
        `SELECT vi.*
         FROM variant_images vi
         ${ACTIVE_VARIANT_IMAGE_FILE_JOIN}
         WHERE vi.variant_id = ?
         ORDER BY vi.is_primary DESC, vi.sort_order ASC, vi.created_at ASC`
      )
      .bind(variantId)
      .all();
    return results || [];
  }
}
