import { generateId } from '../../api/utils/id.js';
import { normalizeVariantExternalCodes } from '../_shared/variant-normalizers.js';
import { BadRequestError } from '../../lib/hono/errors.js';
import { validateProductPayload } from '../_shared/product-schema.js';
import { assertBatchItem, IMPORT_MODE, normalizeImportMode } from './batch-import.js';
import { preloadBatchImportExistingState, chunkBatchImportItems } from './preload-existing.js';
import { executeBulkProductImportUpsert } from './bulk-upsert.js';
import { buildSafeProductUpdateData } from './variant-matching.js';

const BATCH_IMPORT_LIMIT = 500;

function normalizeSpu(value) {
  const normalized = String(value || '').trim();
  return normalized || null;
}

function buildProductImportPayload(normalizedItem = {}) {
  const productData = { ...normalizedItem };
  delete productData.variants;
  delete productData.dimensions;
  return productData;
}

function normalizeBatchImportVariants(variants = []) {
  return (Array.isArray(variants) ? variants : []).map((variant) => {
    const normalized = {
      ...variant,
      cost_price: variant?.cost_price ?? 0,
      alert_threshold: variant?.alert_threshold ?? 10,
      status: variant?.status || 'active',
    };
    if (variant?.stock_quantity === undefined) {
      delete normalized.stock_quantity;
    } else {
      normalized.stock_quantity = variant.stock_quantity;
    }
    return normalized;
  });
}

function buildImportErrorLabel(item = {}) {
  return item?.spu || item?.name || 'UNKNOWN';
}

export async function executeProductCatalogBatchImport({
  db,
  env = null,
  body = {},
  productRepo,
  variantRepo,
  dimensionRepo,
  syncDimensionsFromPayload,
}) {
  const items = body.items;
  const importMode = normalizeImportMode(body.import_mode);

  if (!Array.isArray(items) || items.length === 0) {
    throw new BadRequestError('Invalid items array');
  }

  if (items.length > BATCH_IMPORT_LIMIT) {
    throw new BadRequestError('Batch size limit exceeded (max 500)');
  }

  const summary = {
    createdProducts: 0,
    updatedProducts: 0,
    createdVariants: 0,
    updatedVariants: 0,
    archivedVariants: 0,
    reactivatedVariants: 0,
    // R2（审查发现 2）：对已匹配的已有变体忽略导入库存列的数量
    ignoredStockVariants: 0,
    failedProducts: 0,
    conflicts: 0,
  };
  const errors = [];
  const conflicts = [];
  const updatedProductIds = new Set();
  let nextRowIndex = 0;

  const pendingChunks = chunkBatchImportItems(items).map((chunk) =>
    chunk.map((item) => ({ item, rowIndex: nextRowIndex++ }))
  );

  while (pendingChunks.length > 0) {
    const chunkEntries = pendingChunks.shift();
    const existingState = await preloadBatchImportExistingState({
      items: chunkEntries.map((entry) => entry.item),
      productRepo,
      variantRepo,
      dimensionRepo,
    });

    const plans = [];
    const deferredEntries = [];
    const seenNewSpusInChunk = new Set();
    const seenTargetProductIdsInChunk = new Set();

    for (const { item, rowIndex } of chunkEntries) {
      try {
        assertBatchItem(item);
        const normalizedItem = validateProductPayload(
          {
            ...item,
            variants: normalizeVariantExternalCodes(normalizeBatchImportVariants(item.variants)),
          },
          { requireVariants: true, allowOptionalStockQuantity: true }
        );
        const spu = normalizeSpu(normalizedItem.spu);
        const baseLabel = spu || normalizedItem.name;
        const trackingKey = `row:${rowIndex}:${baseLabel}`;
        const existingProduct = spu ? existingState.productsBySpu.get(spu) || null : null;

        if (existingProduct) {
          const productId = existingProduct.id;
          // CAT-05: 同块内重复命中同一既有 SPU 时推迟到下一微块串行重读最新快照，
          // 杜绝多行共享陈旧快照导致后行失败回滚踩踏前行已提交数据。
          if (seenTargetProductIdsInChunk.has(productId)) {
            deferredEntries.push({ item, rowIndex });
            continue;
          }
          seenTargetProductIdsInChunk.add(productId);

          const existingProductSnapshot =
            existingState.productsById.get(productId) || existingProduct;
          const existingVariantsSnapshot = existingState.variantsByProductId.get(productId) || [];
          const existingDimensionsSnapshot =
            existingState.dimensionsByProductId.get(productId) || [];
          const updateData = buildProductImportPayload(normalizedItem);
          const nextUpdateData =
            importMode === IMPORT_MODE.SAFE_MERGE
              ? buildSafeProductUpdateData(
                  existingProductSnapshot || existingProduct,
                  updateData,
                  conflicts
                )
              : updateData;

          plans.push({
            rowIndex,
            itemKey: trackingKey,
            legacyItemKey: baseLabel,
            normalizedItem,
            operation: 'updated',
            productId,
            productData: nextUpdateData,
            needsProductUpsert: Object.keys(nextUpdateData).length > 0,
            existingProductSnapshot,
            existingVariantsSnapshot,
            existingDimensionsSnapshot,
          });
          updatedProductIds.add(productId);
          continue;
        }

        // 防同批重复新 SPU 撞 UNIQUE(spu) 导致整个 100 商品 chunk 连坐回滚
        if (spu) {
          if (seenNewSpusInChunk.has(spu)) {
            throw new Error(`Duplicate SPU in batch payload: ${spu}`);
          }
          seenNewSpusInChunk.add(spu);
        }

        const productId = generateId();
        plans.push({
          rowIndex,
          itemKey: trackingKey,
          legacyItemKey: baseLabel,
          normalizedItem,
          operation: 'created',
          productId,
          productData: buildProductImportPayload(normalizedItem),
          needsProductUpsert: true,
          existingProductSnapshot: null,
          existingVariantsSnapshot: [],
          existingDimensionsSnapshot: [],
        });
        updatedProductIds.add(productId);
      } catch (error) {
        summary.failedProducts += 1;
        errors.push(`Failed to process item ${buildImportErrorLabel(item)}: ${error.message}`);
      }
    }

    await executeBulkProductImportUpsert({
      db,
      env,
      plans,
      importMode,
      productRepo,
      variantRepo,
      dimensionRepo,
      syncDimensionsFromPayload,
      summary,
      errors,
      conflicts,
      updatedProductIds,
    });

    if (deferredEntries.length > 0) {
      pendingChunks.unshift(deferredEntries);
    }
  }

  summary.conflicts = conflicts.length;
  const success = summary.createdProducts > 0 || summary.updatedProducts > 0;

  return {
    success,
    importMode,
    count: summary.createdProducts + summary.updatedProducts,
    summary,
    errors,
    conflicts: conflicts.slice(0, 200),
    productIds: [...updatedProductIds],
  };
}
