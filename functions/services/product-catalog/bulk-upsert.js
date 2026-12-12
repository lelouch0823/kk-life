import { VariantUpstreamCodeRepository } from '../../repositories/VariantUpstreamCodeRepository.js';
import { normalizeVariantDimensionKeys } from '../_shared/variant-normalizers.js';
import {
  buildCatalogRollbackPayload,
  buildProductRollbackPayload,
  IMPORT_MODE,
} from './batch-import.js';
import {
  cleanupTransientCreatedVariants,
  loadVariantUpstreamCodesSnapshot,
} from './maintenance.js';
import { buildSafeVariantSyncPayload, mergeIncomingWithExisting } from './variant-matching.js';
import {
  assertNoConflictingUpstreamCodes,
  hasUpstreamCodesPayload,
  syncCatalogVariantUpstreamCodes,
} from './variant-upstream-codes.js';

const formatImportItemName = (plan) =>
  String(plan?.normalizedItem?.spu || plan?.normalizedItem?.name || 'UNKNOWN');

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

async function rollbackFailedImportPlan({
  db,
  plan,
  productRepo,
  variantRepo,
  dimensionRepo,
  beforeUpstreamCodesSnapshot = null,
}) {
  if (!plan) return;

  if (plan.operation === 'created') {
    await cleanupBatchInitInventoryEvents(db, plan.productId);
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

  if (hasUpstreamCodesPayload(normalizedVariants)) {
    await assertNoConflictingUpstreamCodes({
      db,
      variants: normalizedVariants,
      excludeProductId: plan.productId,
    });
  }

  if (Array.isArray(normalizedItem.dimensions) && normalizedItem.dimensions.length > 0) {
    const dimensions = await syncDimensionsFromPayload(plan.productId, normalizedItem.dimensions, {
      replaceMissing: importMode === IMPORT_MODE.REPLACE,
    });
    normalizedVariants = normalizeVariantDimensionKeys(normalizedVariants, dimensions);
  }

  const existingVariants = plan.operation === 'created' ? [] : plan.existingVariantsSnapshot || [];
  const variantsToSync = mergeIncomingWithExisting(existingVariants, normalizedVariants, {
    includeUnmatchedExisting: importMode !== IMPORT_MODE.REPLACE,
  });
  const nextVariantsToSync =
    importMode === IMPORT_MODE.SAFE_MERGE
      ? buildSafeVariantSyncPayload(existingVariants, variantsToSync, conflicts, normalizedItem)
      : variantsToSync;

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
  const failedProductKeys = new Set();
  for (const success of productResult?.successes || []) {
    const plan = resolvePlan(success);
    if (!plan) continue;
    const resolvedProductId = String(success.productId || '').trim();
    if (resolvedProductId && resolvedProductId !== plan.productId) {
      updatedProductIds.delete(plan.productId);
      plan.productId = resolvedProductId;
      updatedProductIds.add(resolvedProductId);
    }
  }
  for (const failure of productResult?.failures || []) {
    const plan = resolvePlan(failure);
    if (!plan) continue;
    failedProductKeys.add(plan.itemKey);
    summary.failedProducts += 1;
    updatedProductIds.delete(plan.productId);
    const itemLabel = formatImportItemName(plan);
    errors.push(
      `Failed to process item ${itemLabel}: ${failure.error?.message || 'Product upsert failed'}`
    );
  }

  const productSuccessPlans = plans.filter((plan) => !failedProductKeys.has(plan.itemKey));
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
      try {
        await rollbackFailedImportPlan({ db, plan, productRepo, variantRepo, dimensionRepo });
      } catch (rollbackError) {
        console.error('Batch product update rollback failed:', rollbackError);
      }
      summary.failedProducts += 1;
      updatedProductIds.delete(plan.productId);
      const itemLabel = formatImportItemName(plan);
      errors.push(`Failed to process item ${itemLabel}: ${error.message}`);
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
    if (failedProductKeys.has(plan.itemKey)) continue;
    const failedVariant = failedVariantMap.get(plan.itemKey);
    if (failedVariant) {
      try {
        await rollbackFailedImportPlan({ db, plan, productRepo, variantRepo, dimensionRepo });
      } catch (rollbackError) {
        console.error('Batch product rollback failed:', rollbackError);
      }
      summary.failedProducts += 1;
      updatedProductIds.delete(plan.productId);
      const itemLabel = formatImportItemName(plan);
      errors.push(
        `Failed to process item ${itemLabel}: ${failedVariant.error?.message || 'Variant upsert failed'}`
      );
      continue;
    }

    const successEntry = successfulVariantMap.get(plan.itemKey);
    if (!successEntry) {
      try {
        await rollbackFailedImportPlan({ db, plan, productRepo, variantRepo, dimensionRepo });
      } catch (rollbackError) {
        console.error('Batch product rollback failed:', rollbackError);
      }
      summary.failedProducts += 1;
      updatedProductIds.delete(plan.productId);
      const itemLabel = formatImportItemName(plan);
      errors.push(`Failed to process item ${itemLabel}: Variant upsert did not return result`);
      continue;
    }

    const vp = variantPlanByKey.get(plan.itemKey);
    if (vp && hasUpstreamCodesPayload(vp.variantsToSync) && typeof variantRepo?.findByProductId === 'function') {
      let beforeUpstreamCodesSnapshot = null;
      try {
        if (plan.operation === 'updated' && Array.isArray(plan.existingVariantsSnapshot)) {
          beforeUpstreamCodesSnapshot = await loadVariantUpstreamCodesSnapshot({
            db,
            variants: plan.existingVariantsSnapshot,
          });
        }
        const persistedVariants = await variantRepo.findByProductId(plan.productId);
        await syncCatalogVariantUpstreamCodes({
          db,
          productId: plan.productId,
          inputVariants: vp.variantsToSync,
          persistedVariants,
        });
      } catch (upstreamError) {
        try {
          await rollbackFailedImportPlan({
            db,
            plan,
            productRepo,
            variantRepo,
            dimensionRepo,
            beforeUpstreamCodesSnapshot,
          });
        } catch (rollbackError) {
          console.error('Batch product upstream rollback failed:', rollbackError);
        }
        summary.failedProducts += 1;
        updatedProductIds.delete(plan.productId);
        const itemLabel = formatImportItemName(plan);
        errors.push(`Failed to process item ${itemLabel}: ${upstreamError.message}`);
        continue;
      }
    }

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
