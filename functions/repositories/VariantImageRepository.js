import { generateId, now } from '../api/utils/id.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import { ConflictError } from '../lib/hono/errors.js';
import { ProductVariantRepository } from './ProductVariantRepository.js';

export const MAX_VARIANT_IMAGES = 49;
const MAX_SORT_ORDER_RETRY = 3;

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

function buildChangesAssertionStatement(db, expectedChanges = 1) {
  return db
    .prepare(
      "SELECT json_extract(CASE WHEN changes() = ? THEN '{}' ELSE 'not-json' END, '$') AS guard_ok"
    )
    .bind(expectedChanges);
}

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

  async addImage({ productId, variantId, imageId, isPrimary = false }) {
    await this.productVariantRepository.assertBelongsToProduct(variantId, productId);

    const existingImage = await this.findVariantImage(variantId, imageId);
    if (existingImage) {
      throw new Error('Image already linked to variant');
    }

    const countRow = await this.db
      .prepare('SELECT COUNT(*) AS total FROM variant_images WHERE variant_id = ?')
      .bind(variantId)
      .first();
    if (Number(countRow?.total || 0) >= MAX_VARIANT_IMAGES) {
      throw new Error(`A variant can have at most ${MAX_VARIANT_IMAGES} images`);
    }

    const explicitPrimary = Boolean(isPrimary);
    for (let attempt = 0; attempt < MAX_SORT_ORDER_RETRY; attempt += 1) {
      const timestamp = now();
      const id = generateId();
      const insertStatement = this.db
        .prepare(
          `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
                   VALUES (
                     ?,
                     ?,
                     ?,
                     COALESCE((SELECT MAX(sort_order) FROM variant_images WHERE variant_id = ?), -1) + 1,
                     CASE
                       WHEN ? = 1 THEN 1
                       WHEN NOT EXISTS (SELECT 1 FROM variant_images WHERE variant_id = ? AND is_primary = 1) THEN 1
                       ELSE 0
                     END,
                     ?,
                     ?
                   )`
        )
        .bind(
          id,
          variantId,
          imageId,
          variantId,
          explicitPrimary ? 1 : 0,
          variantId,
          timestamp,
          timestamp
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
          ]);
        } else {
          await insertStatement.run();
        }
        return await this.db.prepare('SELECT * FROM variant_images WHERE id = ?').bind(id).first();
      } catch (error) {
        if (isVariantImageLinkConflictError(error)) {
          throw new Error('Image already linked to variant');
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
    const existingImage = await this.db
      .prepare('SELECT 1 FROM variant_images WHERE variant_id = ? AND image_id = ?')
      .bind(variantId, imageId)
      .first();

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
    const { results } = await this.db
      .prepare('SELECT image_id FROM variant_images WHERE variant_id = ?')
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
    const tempOffset = Math.max(Number(sortRow?.max_sort_order ?? 0), 0) + requestedImageIds.length + 10;

    // 1 条整体平移 + 1 条总数断言 + N 条最终排序 + N 条 changes() = 1 断言，N <= 49 时恒 <= 100 语句单 batch 原子提交
    const statements = [
      this.db
        .prepare(
          'UPDATE variant_images SET sort_order = sort_order + ?, updated_at = ? WHERE variant_id = ?'
        )
        .bind(tempOffset, timestamp, variantId),
      buildChangesAssertionStatement(this.db, requestedImageIds.length),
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

    const nextImage = await this.db
      .prepare(
        `SELECT image_id
                 FROM variant_images
                 WHERE variant_id = ? AND image_id <> ?
                 ORDER BY sort_order ASC, created_at ASC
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

  async listByVariant({ productId, variantId }) {
    await this.productVariantRepository.assertBelongsToProduct(variantId, productId);
    const { results } = await this.db
      .prepare(
        `SELECT vi.*
         FROM variant_images vi
         JOIN files f ON f.id = vi.image_id AND COALESCE(f.is_deleted, 0) = 0
         WHERE vi.variant_id = ?
         ORDER BY vi.is_primary DESC, vi.sort_order ASC, vi.created_at ASC`
      )
      .bind(variantId)
      .all();
    return results || [];
  }
}
