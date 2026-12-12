import { chunkArray, executeBatchChunks } from '../../lib/db/batch.js';
import { VariantImageRepository } from '../../repositories/VariantImageRepository.js';
import { VariantUpstreamCodeRepository } from '../../repositories/VariantUpstreamCodeRepository.js';
import {
  buildCatalogRollbackPayload,
  buildProductRollbackPayload,
  cloneVariantImages,
} from './batch-import.js';

const CLEANUP_BATCH_CHUNK_SIZE = 80;

function isOptionalTableMissingError(error) {
  const message = String(error?.message || '').toLowerCase();
  return message.includes('no such table');
}

export async function cleanupCreatedCatalogRecords({ db, created }) {
  if (!db || typeof db.prepare !== 'function' || !created) return;

  const variantIds = [...new Set((created.variantIds || []).filter(Boolean))];
  const valueIds = [...new Set((created.dimensionValueIds || []).filter(Boolean))];
  const dimensionIds = [...new Set((created.dimensionIds || []).filter(Boolean))];

  // 1. 先清理 variant_init 的 inventory_events（外键为 ON DELETE SET NULL，删变体前必清防孤儿事件）
  for (const idChunk of chunkArray(variantIds, CLEANUP_BATCH_CHUNK_SIZE)) {
    const placeholders = idChunk.map(() => '?').join(',');
    try {
      await db
        .prepare(
          `DELETE FROM inventory_events WHERE source_type = 'variant_init' AND variant_id IN (${placeholders})`
        )
        .bind(...idChunk)
        .run();
    } catch (error) {
      if (!isOptionalTableMissingError(error)) throw error;
    }
  }

  // 2. 删除本次新建的变体图片、变体、维度值、维度与商品记录（支持 db.batch 单事务优先，兼容仅提供 prepare 的轻量 mock）
  const statements = [];
  for (const variantId of variantIds) {
    statements.push(
      db.prepare('DELETE FROM variant_images WHERE variant_id = ?').bind(variantId),
      db.prepare('DELETE FROM product_variants WHERE id = ?').bind(variantId)
    );
  }
  for (const valueId of valueIds) {
    statements.push(
      db.prepare('DELETE FROM product_dimension_values WHERE id = ?').bind(valueId)
    );
  }
  for (const dimensionId of dimensionIds) {
    statements.push(db.prepare('DELETE FROM product_dimensions WHERE id = ?').bind(dimensionId));
  }
  if (created.productId) {
    statements.push(db.prepare('DELETE FROM products WHERE id = ?').bind(created.productId));
  }

  if (statements.length === 0) return;

  if (typeof db.batch === 'function') {
    await executeBatchChunks(db, statements, CLEANUP_BATCH_CHUNK_SIZE);
    return;
  }

  for (const stmt of statements) {
    await stmt.run();
  }
}

/**
 * 清理本请求编辑/导入期间临时新建且无业务引用的变体（含 variant_init 库存事件、余额、台账与上游码）
 */
export async function cleanupTransientCreatedVariants({ db, productId, retainedVariantIds }) {
  if (!db || typeof db.prepare !== 'function' || !productId) return [];
  const retainedSet =
    retainedVariantIds instanceof Set
      ? retainedVariantIds
      : new Set((retainedVariantIds || []).filter(Boolean));

  let transientVariantIds = [];
  try {
    const query = db.prepare('SELECT id FROM product_variants WHERE product_id = ?').bind(productId);
    if (typeof query?.all !== 'function') return [];
    const { results = [] } = await query.all();
    transientVariantIds = (results || [])
      .map((row) => String(row?.id || '').trim())
      .filter((id) => id && !retainedSet.has(id));
  } catch {
    return [];
  }

  if (transientVariantIds.length === 0) return [];

  for (const idChunk of chunkArray(transientVariantIds, 40)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const deleteInitEventsSql = `DELETE FROM inventory_events WHERE source_type = 'variant_init' AND variant_id IN (${placeholders})`;
    const deleteVariantsSql = `DELETE FROM product_variants WHERE product_id = ? AND id IN (${placeholders})`;

    if (typeof db.batch === 'function') {
      try {
        await db.batch([
          db.prepare(deleteInitEventsSql).bind(...idChunk),
          db.prepare(deleteVariantsSql).bind(productId, ...idChunk),
        ]);
        continue;
      } catch (error) {
        if (!isOptionalTableMissingError(error)) {
          // 若个别变体已被外部业务表引用，降级逐条安全清理未引用变体
          for (const vid of idChunk) {
            try {
              await db.batch([
                db
                  .prepare(
                    "DELETE FROM inventory_events WHERE source_type = 'variant_init' AND variant_id = ?"
                  )
                  .bind(vid),
                db
                  .prepare('DELETE FROM product_variants WHERE product_id = ? AND id = ?')
                  .bind(productId, vid),
              ]);
            } catch {
              // 保留已被业务引用的变体（保持 archived 态）
            }
          }
          continue;
        }
      }
    }

    try {
      await db.prepare(deleteInitEventsSql).bind(...idChunk).run();
    } catch (error) {
      if (!isOptionalTableMissingError(error)) {
        // ignore in fallback
      }
    }
    try {
      await db.prepare(deleteVariantsSql).bind(productId, ...idChunk).run();
    } catch {
      // ignore referenced variants
    }
  }

  return transientVariantIds;
}

export async function loadVariantUpstreamCodesSnapshot({
  db,
  variants = [],
  upstreamRepo = db && typeof db.prepare === 'function' ? new VariantUpstreamCodeRepository(db) : null,
}) {
  const snapshot = new Map();
  if (!upstreamRepo || typeof upstreamRepo.listByVariantIds !== 'function') return snapshot;
  const variantIds = (variants || [])
    .map((variant) => String(variant?.id || '').trim())
    .filter(Boolean);
  if (variantIds.length === 0) return snapshot;

  const map = await upstreamRepo.listByVariantIds(variantIds, { includeArchived: true });
  for (const variantId of variantIds) {
    const rows = map.get(variantId) || [];
    snapshot.set(
      variantId,
      rows.map((row) => ({ ...row }))
    );
  }
  return snapshot;
}

export async function loadVariantImageSnapshot({
  db,
  productId,
  variants = [],
  variantRepo,
  variantImageRepo = new VariantImageRepository(db, variantRepo),
}) {
  const snapshot = new Map();
  for (const variant of variants || []) {
    const variantId = String(variant?.id || '').trim();
    if (!variantId) continue;
    const images = await variantImageRepo.listByVariant({ productId, variantId });
    snapshot.set(variantId, cloneVariantImages(images));
  }
  return snapshot;
}

export async function rollbackPatchedProduct({
  db,
  productRepo,
  dimensionRepo,
  variantRepo,
  productId,
  existingProductSnapshot = null,
  existingDimensionsSnapshot = null,
  shouldRollbackProduct = false,
  shouldRollbackDimensions = false,
  didSyncVariants = false,
  beforeVariants = [],
  beforeVariantImages = new Map(),
  beforeVariantUpstreamCodes = null,
  afterVariants = [],
}) {
  if (shouldRollbackProduct && existingProductSnapshot) {
    const rollbackProductData = buildProductRollbackPayload(existingProductSnapshot);
    if (Object.keys(rollbackProductData).length > 0) {
      await productRepo.updateWithMeta(productId, rollbackProductData);
    }
  }

  if (
    shouldRollbackDimensions &&
    existingDimensionsSnapshot &&
    typeof dimensionRepo.restoreSnapshot === 'function'
  ) {
    await dimensionRepo.restoreSnapshot(productId, existingDimensionsSnapshot);
  }

  if (!didSyncVariants || !beforeVariants) return;

  await variantRepo.syncVariants(productId, buildCatalogRollbackPayload(beforeVariants));

  const variantImageRepo = new VariantImageRepository(db, variantRepo);
  const beforeVariantIds = new Set(
    (beforeVariants || []).map((variant) => String(variant?.id || '').trim()).filter(Boolean)
  );
  const rollbackVariantIds = new Set([
    ...Array.from(beforeVariantIds),
    ...(afterVariants || []).map((variant) => String(variant?.id || '').trim()).filter(Boolean),
  ]);

  for (const variantId of rollbackVariantIds) {
    const images = beforeVariantIds.has(variantId)
      ? cloneVariantImages(beforeVariantImages.get(variantId) || [])
      : [];
    await variantImageRepo.syncImages(productId, variantId, images);
  }

  // 彻底清理本请求临时新建变体（连同 variant_init 库存事件、余额、台账与上游码），避免残留幽灵库存
  await cleanupTransientCreatedVariants({
    db,
    productId,
    retainedVariantIds: beforeVariantIds,
  });

  // 回滚已有变体的上游款号快照
  if (
    beforeVariantUpstreamCodes instanceof Map &&
    beforeVariantUpstreamCodes.size > 0 &&
    db &&
    typeof db.prepare === 'function'
  ) {
    const upstreamRepo = new VariantUpstreamCodeRepository(db);
    const entries = [...beforeVariantUpstreamCodes.entries()].map(([variantId, upstreamCodes]) => ({
      variantId,
      upstreamCodes: Array.isArray(upstreamCodes) ? upstreamCodes : [],
    }));
    await upstreamRepo.syncForProductVariants(productId, entries);
  }
}
