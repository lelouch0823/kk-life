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
} from '../../../shared/utils/category-taxonomy.js';
import { resolveVisualSearchConfig } from '../visual-search/config.js';

const VISUAL_DIRTY_QUERY_CHUNK_SIZE = 90;
const VISUAL_DIRTY_BATCH_CHUNK_SIZE = 90;

function isMissingTableError(err) {
  return String(err?.message || '')
    .toLowerCase()
    .includes('no such table');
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
  let markedPending = 0;
  let markedDeleted = 0;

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
      const stmts = [];

      for (const productId of idChunk) {
        const product = productById.get(productId);
        const isSellableActive =
          product &&
          Number(product.active_variant_count || 0) > 0 &&
          !isNonSellableBoutiqueCategory(product.category) &&
          Number(product.has_non_sellable_category || 0) === 0;

        if (!isSellableActive) {
          inactiveProductIds.push(productId);
          continue;
        }

        const rawImages = parseJsonArray(product.images, [])
          .map((id) => String(id || '').trim())
          .filter(Boolean);
        const currentImages = [...new Set(rawImages)];
        const currentSet = new Set(currentImages);

        const productExistingRows = existingByProduct.get(productId) || [];
        const existingMap = new Map(productExistingRows.map((r) => [r.file_id, r]));

        // 已移除的图片标为 deleted
        for (const row of productExistingRows) {
          if (!currentSet.has(row.file_id) && row.status !== 'deleted') {
            stmts.push(
              db
                .prepare(
                  `UPDATE product_image_embeddings
                   SET status = 'deleted', updated_at = ?
                   WHERE file_id = ? AND product_id = ?`
                )
                .bind(nowMs, row.file_id, productId)
            );
            markedDeleted += 1;
          }
        }

        // 新增图片标为 pending；主图顺序变化同步 is_primary
        currentImages.forEach((fileId, index) => {
          const isPrimary = index === 0 ? 1 : 0;
          const existing = existingMap.get(fileId);
          if (!existing) {
            stmts.push(
              db
                .prepare(
                  `INSERT OR IGNORE INTO product_image_embeddings (
                     file_id, product_id, is_primary, content_hash, model_id, dimensions, status, updated_at
                   ) VALUES (?, ?, ?, '', ?, ?, 'pending', ?)`
                )
                .bind(fileId, productId, isPrimary, cfg.modelId, cfg.dimensions, nowMs)
            );
            markedPending += 1;
          } else if (existing.status === 'deleted') {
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

      if (inactiveProductIds.length > 0) {
        const res = await db
          .prepare(
            `UPDATE product_image_embeddings
             SET status = 'deleted', updated_at = ?
             WHERE product_id IN (SELECT value FROM json_each(?))
               AND status <> 'deleted'`
          )
          .bind(nowMs, JSON.stringify(inactiveProductIds))
          .run();
        markedDeleted += Number(res?.meta?.changes || 0);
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

  return { markedPending, markedDeleted };
}
