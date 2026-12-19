/**
 * DomainOutboxConsumers — 以图搜图索引轻量标脏消费者（visualIndex）。
 *
 * 严格约束：
 * - 绝不在业务写链路或 Outbox 消费中同步调用 AI 模型，避免拖慢接口或击穿免费配额；
 * - 仅将受影响商品的新增/变更图片在 D1 `product_image_embeddings` 中标记为 `pending` 或 `deleted`，
 *   交由 `functions/api/cron/visual-index.js` 在安全配额池内异步编码并原子发布新 R2 快照。
 */

import { parseJsonArray, safeJsonParse } from '../../api/utils/json.js';
import { chunkArray, executeBatchChunks } from '../../lib/db/batch.js';
import {
  isNonSellableBoutiqueCategory,
  NON_SELLABLE_CATEGORY_IDS,
  NON_SELLABLE_CATEGORY_NAMES,
} from '../../../shared/utils/category-taxonomy.js';
import { resolveVisualSearchConfig } from '../visual-search/config.js';
import { hasProjectionBoutiqueVmColumn } from '../SalesCatalogPolicy.js';

const VISUAL_DIRTY_QUERY_CHUNK_SIZE = 90;
const VISUAL_DIRTY_BATCH_CHUNK_SIZE = 90;
const EXTERNAL_URL_RE = /^https?:\/\//i;

function isMissingTableOrColumnError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('no such table') || msg.includes('no such column');
}

function isMissingTableError(err) {
  return String(err?.message || '')
    .toLowerCase()
    .includes('no such table');
}

/**
 * 过滤待入队 `pending` 的图片：仅保留站内未删除且非外链（http/https）的 R2 文件。
 * 若测试环境未迁移 `files` 表，则退化为仅过滤外链 URL。
 */
async function resolveIndexableFileIds(db, candidateFileIds) {
  const uniqueIds = [
    ...new Set(
      (candidateFileIds || [])
        .map((id) => String(id || '').trim())
        .filter((id) => Boolean(id) && !EXTERNAL_URL_RE.test(id))
    ),
  ];
  const validSet = new Set();
  if (uniqueIds.length === 0) return validSet;

  try {
    for (const chunk of chunkArray(uniqueIds, VISUAL_DIRTY_QUERY_CHUNK_SIZE)) {
      const { results = [] } = await db
        .prepare(
          `SELECT id
           FROM files
           WHERE id IN (SELECT value FROM json_each(?))
             AND COALESCE(is_deleted, 0) = 0
             AND COALESCE(storage_key, '') <> ''
             AND LOWER(storage_key) NOT LIKE 'http://%'
             AND LOWER(storage_key) NOT LIKE 'https://%'`
        )
        .bind(JSON.stringify(chunk))
        .all();
      for (const row of results) {
        if (row?.id) validSet.add(String(row.id));
      }
    }
    return validSet;
  } catch (err) {
    if (isMissingTableOrColumnError(err)) {
      return new Set(uniqueIds);
    }
    throw err;
  }
}

/**
 * 查询共享同一 `file_id` 的其他在售可售商品（按主图优先、product_id 升序），
 * 防止一个商品移除图片或下架时误杀其他在售商品仍在使用的共享图片向量。
 */
async function findActiveOwnersForFiles(
  db,
  fileIds,
  { nonSellableIdsJson, nonSellableCategoryTokensJson, excludeProductIds = new Set() }
) {
  const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
  const ownersByFileId = new Map();
  if (uniqueIds.length === 0) return ownersByFileId;

  const hasBoutiqueVmCol = await hasProjectionBoutiqueVmColumn(db);
  const boutiqueFastGuard = hasBoutiqueVmCol ? 'AND pp.is_boutique_vm = 0\n           ' : '';

  for (const chunk of chunkArray(uniqueIds, VISUAL_DIRTY_QUERY_CHUNK_SIZE)) {
    const { results = [] } = await db
      .prepare(
        `SELECT CAST(je.value AS TEXT) AS file_id,
                p.id AS product_id,
                CASE WHEN je.key = 0 THEN 1 ELSE 0 END AS is_primary
         FROM products p
         JOIN product_projection pp ON pp.product_id = p.id
         JOIN json_each(
           CASE
             WHEN json_valid(p.images) = 1 AND json_type(p.images) = 'array' THEN p.images
             ELSE '[]'
           END
         ) je
         WHERE pp.active_variant_count > 0
           AND CAST(je.value AS TEXT) IN (SELECT value FROM json_each(?))
           ${boutiqueFastGuard}AND (
             p.category IS NULL
             OR p.category NOT IN (SELECT value FROM json_each(?))
           )
           AND NOT EXISTS (
             SELECT 1
             FROM product_categories pc_ex
             WHERE pc_ex.product_id = p.id
               AND pc_ex.category_id IN (SELECT value FROM json_each(?))
           )
         ORDER BY is_primary DESC, p.id ASC`
      )
      .bind(JSON.stringify(chunk), nonSellableCategoryTokensJson, nonSellableIdsJson)
      .all();

    for (const row of results) {
      if (!row?.file_id || !row?.product_id) continue;
      if (excludeProductIds.has(row.product_id)) continue;
      if (!ownersByFileId.has(row.file_id)) {
        ownersByFileId.set(row.file_id, []);
      }
      ownersByFileId.get(row.file_id).push({
        productId: row.product_id,
        isPrimary: Number(row.is_primary || 0) === 1 ? 1 : 0,
      });
    }
  }
  return ownersByFileId;
}

function addNormalizedProductId(targetSet, rawId) {
  const id = String(rawId ?? '').trim();
  if (!id || id === 'products') return;
  targetSet.add(id);
}

function extractProductIdsFromEvent(event, payload) {
  const ids = new Set();
  if (event?.aggregate_type === 'product' && event?.aggregate_id) {
    addNormalizedProductId(ids, event.aggregate_id);
  }
  if (payload?.productId) addNormalizedProductId(ids, payload.productId);
  if (payload?.product_id) addNormalizedProductId(ids, payload.product_id);
  if (Array.isArray(payload?.productIds)) {
    for (const id of payload.productIds) {
      addNormalizedProductId(ids, id);
    }
  }
  if (Array.isArray(payload?.product_ids)) {
    for (const id of payload.product_ids) {
      addNormalizedProductId(ids, id);
    }
  }
  return [...ids];
}

export async function markVisualIndexDirty({ db, env, event }) {
  if (!db) return { skipped: true };
  const payload = safeJsonParse(
    typeof event?.payload_json === 'string' ? event.payload_json || null : null,
    {}
  );
  const productIds = extractProductIdsFromEvent(event, payload);
  if (productIds.length === 0) return { skipped: true };

  const cfg = resolveVisualSearchConfig(env);
  const nowMs = Date.now();
  const nonSellableIdsJson = JSON.stringify(NON_SELLABLE_CATEGORY_IDS);
  const nonSellableCategoryTokensJson = JSON.stringify([
    ...NON_SELLABLE_CATEGORY_NAMES,
    ...NON_SELLABLE_CATEGORY_IDS,
  ]);
  let markedPending = 0;
  let markedDeleted = 0;
  let migratedOwners = 0;

  try {
    for (const idChunk of chunkArray(productIds, VISUAL_DIRTY_QUERY_CHUNK_SIZE)) {
      const idChunkJson = JSON.stringify(idChunk);

      const [{ results: productRows }, { results: existingRows }] = await Promise.all([
        db
          .prepare(
            `SELECT p.id, p.category, p.images,
                    COALESCE(pp.active_variant_count, 0) AS active_variant_count,
                    EXISTS (
                      SELECT 1
                      FROM product_categories pc_ex
                      WHERE pc_ex.product_id = p.id
                        AND pc_ex.category_id IN (SELECT value FROM json_each(?))
                    ) AS has_non_sellable_category
             FROM products p
             LEFT JOIN product_projection pp ON pp.product_id = p.id
             WHERE p.id IN (SELECT value FROM json_each(?))`
          )
          .bind(nonSellableIdsJson, idChunkJson)
          .all(),
        db
          .prepare(
            `SELECT product_id, file_id, is_primary, status
             FROM product_image_embeddings
             WHERE product_id IN (SELECT value FROM json_each(?))`
          )
          .bind(idChunkJson)
          .all(),
      ]);

      const productById = new Map((productRows || []).map((row) => [row.id, row]));
      const existingByProduct = new Map();
      for (const row of existingRows || []) {
        if (!row?.product_id) continue;
        if (!existingByProduct.has(row.product_id)) {
          existingByProduct.set(row.product_id, []);
        }
        existingByProduct.get(row.product_id).push(row);
      }

      const inactiveProductIds = [];
      const activeProducts = [];
      const candidateDeleteRows = [];
      const candidatePendingFileIds = [];

      for (const productId of idChunk) {
        const product = productById.get(productId);
        const isSellableActive =
          product &&
          Number(product.active_variant_count || 0) > 0 &&
          !isNonSellableBoutiqueCategory(product.category) &&
          Number(product.has_non_sellable_category || 0) === 0;

        const productExistingRows = existingByProduct.get(productId) || [];

        if (!isSellableActive) {
          inactiveProductIds.push(productId);
          for (const row of productExistingRows) {
            if (row.status !== 'deleted') {
              candidateDeleteRows.push({
                fileId: row.file_id,
                productId,
              });
            }
          }
          continue;
        }

        const rawImages = parseJsonArray(product.images, [])
          .map((id) => String(id || '').trim())
          .filter(Boolean);
        const currentImages = [...new Set(rawImages)];
        const currentSet = new Set(currentImages);
        const existingMap = new Map(productExistingRows.map((r) => [r.file_id, r]));

        for (const row of productExistingRows) {
          if (!currentSet.has(row.file_id) && row.status !== 'deleted') {
            candidateDeleteRows.push({
              fileId: row.file_id,
              productId,
            });
          }
        }

        for (const fileId of currentImages) {
          const existing = existingMap.get(fileId);
          if (!existing || existing.status === 'deleted') {
            candidatePendingFileIds.push(fileId);
          }
        }

        activeProducts.push({
          productId,
          currentImages,
          existingMap,
        });
      }

      const inactiveProductIdSet = new Set(inactiveProductIds);
      const [indexableFileIds, activeOwnersByFileId] = await Promise.all([
        resolveIndexableFileIds(db, candidatePendingFileIds),
        findActiveOwnersForFiles(
          db,
          candidateDeleteRows.map((item) => item.fileId),
          {
            nonSellableIdsJson,
            nonSellableCategoryTokensJson,
            excludeProductIds: inactiveProductIdSet,
          }
        ),
      ]);

      const stmts = [];

      // 已移除或已下架商品持有的图片：若其他在售可售商品仍引用同一 file_id，则迁移归属而非标删
      for (const candidate of candidateDeleteRows) {
        const owners = activeOwnersByFileId.get(candidate.fileId) || [];
        const fallbackOwner = owners.find((owner) => owner.productId !== candidate.productId);
        if (fallbackOwner) {
          stmts.push(
            db
              .prepare(
                `UPDATE product_image_embeddings
                 SET product_id = ?, is_primary = ?, updated_at = ?
                 WHERE file_id = ? AND product_id = ?`
              )
              .bind(
                fallbackOwner.productId,
                fallbackOwner.isPrimary,
                nowMs,
                candidate.fileId,
                candidate.productId
              )
          );
          migratedOwners += 1;
        } else {
          stmts.push(
            db
              .prepare(
                `UPDATE product_image_embeddings
                 SET status = 'deleted', updated_at = ?
                 WHERE file_id = ? AND product_id = ?`
              )
              .bind(nowMs, candidate.fileId, candidate.productId)
          );
          markedDeleted += 1;
        }
      }

      // 新增图片标为 pending（仅限站内未删除 R2 图）；主图顺序变化同步 is_primary
      for (const { productId, currentImages, existingMap } of activeProducts) {
        currentImages.forEach((fileId, index) => {
          const isPrimary = index === 0 ? 1 : 0;
          const existing = existingMap.get(fileId);
          if (!existing) {
            if (!indexableFileIds.has(fileId)) return;
            stmts.push(
              db
                .prepare(
                  `INSERT INTO product_image_embeddings (
                     file_id, product_id, is_primary, content_hash, model_id, dimensions, status, updated_at
                   ) VALUES (?, ?, ?, '', ?, ?, 'pending', ?)
                   ON CONFLICT(file_id) DO UPDATE SET
                     product_id = excluded.product_id,
                     is_primary = excluded.is_primary,
                     status = 'pending',
                     retry_count = 0,
                     updated_at = excluded.updated_at
                   WHERE product_image_embeddings.status = 'deleted'`
                )
                .bind(fileId, productId, isPrimary, cfg.modelId, cfg.dimensions, nowMs)
            );
            markedPending += 1;
          } else if (existing.status === 'deleted') {
            if (!indexableFileIds.has(fileId)) return;
            stmts.push(
              db
                .prepare(
                  `UPDATE product_image_embeddings
                   SET status = 'pending', is_primary = ?, retry_count = 0, updated_at = ?
                   WHERE file_id = ?`
                )
                .bind(isPrimary, nowMs, fileId)
            );
            markedPending += 1;
          } else if (Number(existing.is_primary) !== isPrimary) {
            stmts.push(
              db
                .prepare(
                  `UPDATE product_image_embeddings
                   SET is_primary = ?, updated_at = ?
                   WHERE file_id = ?`
                )
                .bind(isPrimary, nowMs, fileId)
            );
          }
        });
      }

      if (stmts.length > 0) {
        await executeBatchChunks(db, stmts, VISUAL_DIRTY_BATCH_CHUNK_SIZE);
      }
    }
  } catch (err) {
    if (isMissingTableError(err)) {
      return { skipped: true, reason: 'table_not_migrated' };
    }
    throw err;
  }

  return { markedPending, markedDeleted, migratedOwners };
}
