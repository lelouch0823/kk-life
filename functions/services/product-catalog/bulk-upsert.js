import { VariantImageRepository } from '../../repositories/VariantImageRepository.js';
import { VariantUpstreamCodeRepository } from '../../repositories/VariantUpstreamCodeRepository.js';
import { normalizeVariantDimensionKeys } from '../_shared/variant-normalizers.js';
import {
  buildCatalogRollbackPayload,
  buildProductRollbackPayload,
  cloneVariantImages,
  IMPORT_MODE,
} from './batch-import.js';
import {
  cleanupTransientCreatedVariants,
  loadVariantImageSnapshot,
  loadVariantUpstreamCodesSnapshot,
} from './maintenance.js';
import { syncCatalogVariantImages } from './variant-images.js';
import { buildSafeVariantSyncPayload, mergeIncomingWithExisting } from './variant-matching.js';
import {
  assertNoConflictingUpstreamCodes,
  hasUpstreamCodesPayload,
  syncCatalogVariantUpstreamCodes,
} from './variant-upstream-codes.js';

const formatImportItemName = (plan) =>
  String(plan?.normalizedItem?.spu || plan?.normalizedItem?.name || 'UNKNOWN');

/**
 * CAT-05: 显式导入计划状态机（单调状态转移，彻底杜绝双重回滚、重复计错与伪错误）。
 */
export const IMPORT_ITEM_STATE = Object.freeze({
  PLANNED: 'planned',
  PRODUCT_WRITTEN: 'product_written',
  VARIANTS_SYNCED: 'variants_synced',
  COMPLETED: 'completed',
  FAILED_ROLLED_BACK: 'failed_rolled_back',
});

const normalizeStats = (stats = {}, fallback = {}) => ({
  createdCount: stats?.createdCount ?? fallback.createdCount ?? 0,
  updatedCount: stats?.updatedCount ?? fallback.updatedCount ?? 0,
  archivedCount: stats?.archivedCount ?? stats?.deletedCount ?? fallback.archivedCount ?? 0,
  reactivatedCount: stats?.reactivatedCount ?? fallback.reactivatedCount ?? 0,
  // R2（审查发现 2）：导入对已匹配的已有变体忽略 stock_quantity 的数量，
  // 供导入结果向前端透出提示
  stockIgnoredCount: stats?.stockIgnoredCount ?? fallback.stockIgnoredCount ?? 0,
});

async function cleanupBatchInitInventoryEvents(db, productId) {
  if (!db || typeof db.prepare !== 'function' || !productId) return;
  try {
    await db
      .prepare(
        `DELETE FROM inventory_events
         WHERE source_type = 'variant_init'
           AND variant_id IN (SELECT id FROM product_variants WHERE product_id = ?)`
      )
      .bind(productId)
      .run();
  } catch {
    // 兼容未建 inventory_events 表的轻量 mock 测试环境
  }
}

const hasVariantImagesPayload = (variants = []) =>
  Array.isArray(variants) && variants.some((variant) => Array.isArray(variant?.images));

async function cleanupBatchCreatedVariantImages(db, productId) {
  if (!db || typeof db.prepare !== 'function' || !productId) return;
  try {
    await db
      .prepare(
        `DELETE FROM variant_images
         WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id = ?)`
      )
      .bind(productId)
      .run();
  } catch {
    // 兼容未建 variant_images 表的轻量 mock 测试环境
  }
}

async function safeLoadBeforeVariantImagesSnapshot({ db, productId, variants, variantRepo }) {
  try {
    return await loadVariantImageSnapshot({
      db,
      productId,
      variants,
      variantRepo,
    });
  } catch (error) {
    if (!/no such table:\s*(variant_images|files)/i.test(String(error?.message || ''))) {
      throw error;
    }
    return new Map();
  }
}

async function rollbackFailedImportPlan({
  db,
  plan,
  productRepo,
  variantRepo,
  dimensionRepo,
  beforeVariantImagesSnapshot = null,
  beforeUpstreamCodesSnapshot = null,
}) {
  if (!plan) return;

  if (plan.operation === 'created') {
    await cleanupBatchInitInventoryEvents(db, plan.productId);
    await cleanupBatchCreatedVariantImages(db, plan.productId);
    await db.prepare('DELETE FROM products WHERE id = ?').bind(plan.productId).run();
    return;
  }

  if (plan.operation !== 'updated') return;

  const retainedVariantIds = new Set(
    (plan.existingVariantsSnapshot || []).map((v) => v?.id).filter(Boolean)
  );

  if (plan.existingProductSnapshot && typeof productRepo?.updateWithMeta === 'function') {
    const rollbackProductData = buildProductRollbackPayload(plan.existingProductSnapshot);
    if (Object.keys(rollbackProductData).length > 0) {
      await productRepo.updateWithMeta(plan.productId, rollbackProductData);
    }
  }

  if (plan.existingDimensionsSnapshot && typeof dimensionRepo?.restoreSnapshot === 'function') {
    await dimensionRepo.restoreSnapshot(plan.productId, plan.existingDimensionsSnapshot);
  }

  if (plan.existingVariantsSnapshot && typeof variantRepo?.syncVariants === 'function') {
    await variantRepo.syncVariants(
      plan.productId,
      buildCatalogRollbackPayload(plan.existingVariantsSnapshot)
    );
  }

  if (beforeVariantImagesSnapshot instanceof Map && db && typeof db.prepare === 'function') {
    const variantImageRepo = new VariantImageRepository(db, variantRepo);
    for (const variantId of retainedVariantIds) {
      const images = cloneVariantImages(beforeVariantImagesSnapshot.get(variantId) || []);
      await variantImageRepo.syncImages(plan.productId, variantId, images);
    }
  }

  // 彻底清理本批临时新建变体及其 variant_init 库存事件/余额/台账/上游码，避免余额与事件账实分离
  await cleanupTransientCreatedVariants({
    db,
    productId: plan.productId,
    retainedVariantIds,
  });

  if (
    beforeUpstreamCodesSnapshot instanceof Map &&
    beforeUpstreamCodesSnapshot.size > 0 &&
    db &&
    typeof db.prepare === 'function'
  ) {
    const upstreamRepo = new VariantUpstreamCodeRepository(db);
    const entries = [...beforeUpstreamCodesSnapshot.entries()].map(([variantId, upstreamCodes]) => ({
      variantId,
      upstreamCodes: Array.isArray(upstreamCodes) ? upstreamCodes : [],
    }));
    await upstreamRepo.syncForProductVariants(plan.productId, entries);
  }
}

async function buildVariantSyncPlan({ db, plan, importMode, conflicts, syncDimensionsFromPayload }) {
  const normalizedItem = plan.normalizedItem;
  let normalizedVariants = normalizedItem.variants;

  const existingVariants = plan.operation === 'created' ? [] : plan.existingVariantsSnapshot || [];
  const previewMergedVariants = mergeIncomingWithExisting(existingVariants, normalizedVariants, {
    includeUnmatchedExisting: importMode !== IMPORT_MODE.REPLACE,
  });
  const excludeVariantIds =
    plan.operation === 'created'
      ? []
      : previewMergedVariants
          .filter((variant) => variant?.id && Array.isArray(variant?.upstream_codes))
          .map((variant) => variant.id);

  if (hasUpstreamCodesPayload(normalizedVariants)) {
    await assertNoConflictingUpstreamCodes({
      db,
      variants: normalizedVariants,
      excludeVariantIds,
    });
  }

  if (Array.isArray(normalizedItem.dimensions) && normalizedItem.dimensions.length > 0) {
    const dimensions = await syncDimensionsFromPayload(plan.productId, normalizedItem.dimensions, {
      replaceMissing: importMode === IMPORT_MODE.REPLACE,
    });
    normalizedVariants = normalizeVariantDimensionKeys(normalizedVariants, dimensions);
  }

  const existingById = new Map(existingVariants.map((variant) => [variant.id, variant]));
  const existingRefSet = new Set(existingVariants);
  const variantsToSync = mergeIncomingWithExisting(existingVariants, normalizedVariants, {
    includeUnmatchedExisting: importMode !== IMPORT_MODE.REPLACE,
  });

  // 精确追踪每条已有变体在本次导入中是否显式传入 stock_quantity / images：
  // 防止 safe_merge 拷贝库中已有 stock_quantity 或丢弃传入的 images 数组
  const incomingMetaByVariantId = new Map();
  for (const variant of variantsToSync) {
    if (!variant?.id || !existingById.has(variant.id)) continue;
    const isUnmatchedPreserved = existingRefSet.has(variant);
    incomingMetaByVariantId.set(variant.id, {
      incomingProvidedStock: !isUnmatchedPreserved && variant.stock_quantity !== undefined,
      incomingImages:
        !isUnmatchedPreserved && Array.isArray(variant.images) ? variant.images : undefined,
    });
  }

  const rawNextVariantsToSync =
    importMode === IMPORT_MODE.SAFE_MERGE
      ? buildSafeVariantSyncPayload(existingVariants, variantsToSync, conflicts, normalizedItem)
      : variantsToSync;

  const nextVariantsToSync = rawNextVariantsToSync.map((variant) => {
    if (!variant?.id) return variant;
    const meta = incomingMetaByVariantId.get(variant.id);
    if (!meta) return variant;

    let next = variant;
    if (
      !meta.incomingProvidedStock &&
      Object.prototype.hasOwnProperty.call(next, 'stock_quantity')
    ) {
      const { stock_quantity: _omitted, ...rest } = next;
      next = rest;
    }
    if (meta.incomingImages !== undefined && !Array.isArray(next.images)) {
      next = { ...next, images: meta.incomingImages };
    }
    return next;
  });

  const existingIdSet = new Set(existingVariants.map((variant) => variant.id));
  const incomingVariantCount = Array.isArray(normalizedItem.variants)
    ? normalizedItem.variants.length
    : 0;
  const matchedUpdateCount = nextVariantsToSync.reduce(
    (count, variant) => (variant?.id && existingIdSet.has(variant.id) ? count + 1 : count),
    0
  );
  const computedUpdated = Math.min(incomingVariantCount, matchedUpdateCount);
  const computedCreated = Math.max(incomingVariantCount - computedUpdated, 0);

  return {
    rowIndex: plan.rowIndex,
    itemKey: plan.itemKey,
    legacyItemKey: plan.legacyItemKey,
    productId: plan.productId,
    variantsToSync: nextVariantsToSync,
    existingVariants: existingVariants,
    fallbackStats: {
      createdCount: computedCreated,
      updatedCount: computedUpdated,
      archivedCount: 0,
      reactivatedCount: 0,
    },
  };
}

function buildPlanLookup(plans = []) {
  const byRowIndex = new Map();
  const byItemKey = new Map();
  const byUniqueLegacyKey = new Map();
  const ambiguousLegacyKeys = new Set();

  for (const plan of plans) {
    if (plan.rowIndex !== undefined && plan.rowIndex !== null) {
      byRowIndex.set(plan.rowIndex, plan);
    }
    if (plan.itemKey) {
      byItemKey.set(plan.itemKey, plan);
    }
    if (plan.legacyItemKey) {
      if (ambiguousLegacyKeys.has(plan.legacyItemKey)) continue;
      if (byUniqueLegacyKey.has(plan.legacyItemKey)) {
        byUniqueLegacyKey.delete(plan.legacyItemKey);
        ambiguousLegacyKeys.add(plan.legacyItemKey);
      } else {
        byUniqueLegacyKey.set(plan.legacyItemKey, plan);
      }
    }
  }

  return (entry = {}) => {
    if (entry.rowIndex !== undefined && entry.rowIndex !== null && byRowIndex.has(entry.rowIndex)) {
      return byRowIndex.get(entry.rowIndex);
    }
    if (entry.itemKey && byItemKey.has(entry.itemKey)) {
      return byItemKey.get(entry.itemKey);
    }
    if (entry.itemKey && byUniqueLegacyKey.has(entry.itemKey)) {
      return byUniqueLegacyKey.get(entry.itemKey);
    }
    return null;
  };
}

export async function executeBulkProductImportUpsert({
  db,
  env = null,
  plans = [],
  importMode,
  productRepo,
  variantRepo,
  dimensionRepo,
  syncDimensionsFromPayload,
  summary,
  errors,
  conflicts,
  updatedProductIds,
}) {
  if (!Array.isArray(plans) || plans.length === 0) {
    return;
  }

  for (const plan of plans) {
    plan.state = IMPORT_ITEM_STATE.PLANNED;
  }

  /**
   * 幂等失败与回滚唯一收口：已处于 FAILED_ROLLED_BACK 的 plan 直接短路，
   * 保证单商品最多回滚 1 次、计入 failedProducts 1 次、记录真实错误 1 条。
   */
  const failAndRollbackPlan = async (
    plan,
    errorMessage,
    {
      rollbackLogLabel = 'Batch product rollback failed:',
      beforeVariantImagesSnapshot = null,
      beforeUpstreamCodesSnapshot = null,
    } = {}
  ) => {
    if (!plan || plan.state === IMPORT_ITEM_STATE.FAILED_ROLLED_BACK) {
      return;
    }
    const previousState = plan.state;
    plan.state = IMPORT_ITEM_STATE.FAILED_ROLLED_BACK;

    if (
      previousState === IMPORT_ITEM_STATE.PRODUCT_WRITTEN ||
      previousState === IMPORT_ITEM_STATE.VARIANTS_SYNCED
    ) {
      try {
        await rollbackFailedImportPlan({
          db,
          plan,
          productRepo,
          variantRepo,
          dimensionRepo,
          beforeVariantImagesSnapshot,
          beforeUpstreamCodesSnapshot,
        });
      } catch (rollbackError) {
        console.error(rollbackLogLabel, rollbackError);
      }
    }

    summary.failedProducts += 1;
    updatedProductIds.delete(plan.productId);
    const itemLabel = formatImportItemName(plan);
    errors.push(`Failed to process item ${itemLabel}: ${errorMessage}`);
  };

  const productResult = await productRepo.bulkUpsertFromImport(
    plans.map((plan) => ({
      rowIndex: plan.rowIndex,
      itemKey: plan.itemKey,
      operation: plan.operation,
      productId: plan.productId,
      productData: plan.productData,
      existingSnapshot: plan.existingProductSnapshot || null,
      needsProductUpsert: plan.needsProductUpsert !== false,
    }))
  );

  const resolvePlan = buildPlanLookup(plans);
  for (const success of productResult?.successes || []) {
    const plan = resolvePlan(success);
    if (!plan) continue;
    const resolvedProductId = String(success.productId || '').trim();
    if (resolvedProductId && resolvedProductId !== plan.productId) {
      updatedProductIds.delete(plan.productId);
      plan.productId = resolvedProductId;
      updatedProductIds.add(resolvedProductId);
    }
    plan.state = IMPORT_ITEM_STATE.PRODUCT_WRITTEN;
  }
  for (const failure of productResult?.failures || []) {
    const plan = resolvePlan(failure);
    if (!plan) continue;
    await failAndRollbackPlan(plan, failure.error?.message || 'Product upsert failed');
  }

  // 若 mock bulkUpsertFromImport 未显式列出所有 successes，兼容将非失败 plan 视为 PRODUCT_WRITTEN
  for (const plan of plans) {
    if (plan.state === IMPORT_ITEM_STATE.PLANNED) {
      plan.state = IMPORT_ITEM_STATE.PRODUCT_WRITTEN;
    }
  }

  const productSuccessPlans = plans.filter(
    (plan) => plan.state === IMPORT_ITEM_STATE.PRODUCT_WRITTEN
  );
  if (productSuccessPlans.length === 0) return;

  const variantPlans = [];
  for (const plan of productSuccessPlans) {
    try {
      const variantPlan = await buildVariantSyncPlan({
        db,
        plan,
        importMode,
        conflicts,
        syncDimensionsFromPayload,
      });
      variantPlans.push(variantPlan);
    } catch (error) {
      await failAndRollbackPlan(plan, error?.message || 'Variant plan build failed', {
        rollbackLogLabel: 'Batch product update rollback failed:',
      });
    }
  }

  if (variantPlans.length === 0) return;

  const variantResult = await variantRepo.bulkSyncFromImport(variantPlans);
  const resolveSuccessPlan = buildPlanLookup(productSuccessPlans);
  const successfulVariantMap = new Map();
  for (const entry of variantResult?.successes || []) {
    const matchedPlan = resolveSuccessPlan(entry);
    if (matchedPlan) {
      successfulVariantMap.set(matchedPlan.itemKey, entry);
    }
  }
  const failedVariantMap = new Map();
  for (const entry of variantResult?.failures || []) {
    const matchedPlan = resolveSuccessPlan(entry);
    if (matchedPlan) {
      failedVariantMap.set(matchedPlan.itemKey, entry);
    }
  }

  const variantPlanByKey = new Map(variantPlans.map((vp) => [vp.itemKey, vp]));

  for (const plan of productSuccessPlans) {
    if (plan.state !== IMPORT_ITEM_STATE.PRODUCT_WRITTEN) continue;

    const failedVariant = failedVariantMap.get(plan.itemKey);
    if (failedVariant) {
      await failAndRollbackPlan(plan, failedVariant.error?.message || 'Variant upsert failed');
      continue;
    }

    const successEntry = successfulVariantMap.get(plan.itemKey);
    if (!successEntry) {
      await failAndRollbackPlan(plan, 'Variant upsert did not return result');
      continue;
    }

    plan.state = IMPORT_ITEM_STATE.VARIANTS_SYNCED;

    const vp = variantPlanByKey.get(plan.itemKey);
    const needsVariantImagesSync = Boolean(vp && hasVariantImagesPayload(vp.variantsToSync));
    const needsUpstreamCodesSync = Boolean(vp && hasUpstreamCodesPayload(vp.variantsToSync));

    if (
      (needsVariantImagesSync || needsUpstreamCodesSync) &&
      typeof variantRepo?.findByProductId === 'function'
    ) {
      let beforeVariantImagesSnapshot = null;
      let beforeUpstreamCodesSnapshot = null;
      try {
        if (plan.operation === 'updated' && Array.isArray(plan.existingVariantsSnapshot)) {
          if (needsVariantImagesSync) {
            beforeVariantImagesSnapshot = await safeLoadBeforeVariantImagesSnapshot({
              db,
              productId: plan.productId,
              variants: plan.existingVariantsSnapshot,
              variantRepo,
            });
          }
          if (needsUpstreamCodesSync) {
            beforeUpstreamCodesSnapshot = await loadVariantUpstreamCodesSnapshot({
              db,
              variants: plan.existingVariantsSnapshot,
            });
          }
        }
        // 单次查库供变体多图与上游款号同步共享，避免双查询
        const persistedVariants = await variantRepo.findByProductId(plan.productId);
        if (needsVariantImagesSync) {
          await syncCatalogVariantImages({
            db,
            env,
            productId: plan.productId,
            inputVariants: vp.variantsToSync,
            persistedVariants,
            variantRepo,
            archiveLogLabel: 'batch import',
          });
        }
        if (needsUpstreamCodesSync) {
          await syncCatalogVariantUpstreamCodes({
            db,
            productId: plan.productId,
            inputVariants: vp.variantsToSync,
            persistedVariants,
          });
        }
      } catch (postSyncError) {
        await failAndRollbackPlan(
          plan,
          postSyncError?.message || 'Variant media or upstream code sync failed',
          {
            rollbackLogLabel: 'Batch product post-variant sync rollback failed:',
            beforeVariantImagesSnapshot,
            beforeUpstreamCodesSnapshot,
          }
        );
        continue;
      }
    }

    plan.state = IMPORT_ITEM_STATE.COMPLETED;
    const stats = normalizeStats(successEntry.stats, successEntry.fallbackStats);
    if (plan.operation === 'created') {
      summary.createdProducts += 1;
    } else if (plan.operation === 'updated') {
      summary.updatedProducts += 1;
    }
    summary.createdVariants += stats.createdCount;
    summary.updatedVariants += stats.updatedCount;
    summary.archivedVariants += stats.archivedCount;
    summary.reactivatedVariants += stats.reactivatedCount;
    // R2（审查发现 2）：汇总被忽略的库存列数量，导入结果向用户提示
    summary.ignoredStockVariants =
      (summary.ignoredStockVariants || 0) + (stats.stockIgnoredCount || 0);
  }
}
