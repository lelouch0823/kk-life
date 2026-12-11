/**
 * DomainOutboxConsumers — 以图搜图索引轻量标脏消费者（visualIndex）。
 *
 * 严格约束：
 * - 绝不在业务写链路或 Outbox 消费中同步调用 AI 模型，避免拖慢接口或击穿免费配额；
 * - 仅将受影响商品的新增/变更图片在 D1 `product_image_embeddings` 中标记为 `pending` 或 `deleted`，
 *   交由 `functions/api/cron/visual-index.js` 在安全配额池内异步编码并原子发布新 R2 快照。
 */

import { parseJsonArray, safeJsonParse } from '../../api/utils/json.js';
import { isNonSellableBoutiqueCategory } from '../../../shared/utils/category-taxonomy.js';
import { resolveVisualSearchConfig } from '../visual-search/config.js';

function isMissingTableError(err) {
  return String(err?.message || '')
    .toLowerCase()
    .includes('no such table');
}

function extractProductIdsFromEvent(event, payload) {
  const ids = new Set();
  if (event?.aggregate_type === 'product' && event?.aggregate_id) {
    ids.add(String(event.aggregate_id));
  }
  if (payload?.productId) ids.add(String(payload.productId));
  if (payload?.product_id) ids.add(String(payload.product_id));
  if (Array.isArray(payload?.productIds)) {
    for (const id of payload.productIds) {
      if (id) ids.add(String(id));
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
  let markedPending = 0;
  let markedDeleted = 0;

  try {
    for (const productId of productIds) {
      const product = await db
        .prepare(
          `SELECT p.id, p.category, p.images, COALESCE(pp.active_variant_count, 0) AS active_variant_count
           FROM products p
           LEFT JOIN product_projection pp ON pp.product_id = p.id
           WHERE p.id = ?`
        )
        .bind(productId)
        .first();

      const isSellableActive =
        product &&
        Number(product.active_variant_count || 0) > 0 &&
        !isNonSellableBoutiqueCategory(product.category);

      if (!isSellableActive) {
        const res = await db
          .prepare(
            `UPDATE product_image_embeddings
             SET status = 'deleted', updated_at = ?
             WHERE product_id = ? AND status <> 'deleted'`
          )
          .bind(nowMs, productId)
          .run();
        markedDeleted += Number(res?.meta?.changes || 0);
        continue;
      }

      const currentImages = parseJsonArray(product.images, [])
        .map((id) => String(id || '').trim())
        .filter(Boolean);
      const currentSet = new Set(currentImages);

      const { results: existingRows } = await db
        .prepare(
          `SELECT file_id, is_primary, status
           FROM product_image_embeddings
           WHERE product_id = ?`
        )
        .bind(productId)
        .all();

      const existingMap = new Map((existingRows || []).map((r) => [r.file_id, r]));
      const stmts = [];

      // 已移除的图片标为 deleted
      for (const row of existingRows || []) {
        if (!currentSet.has(row.file_id) && row.status !== 'deleted') {
          stmts.push(
            db
              .prepare(
                `UPDATE product_image_embeddings
                 SET status = 'deleted', updated_at = ?
                 WHERE file_id = ?`
              )
              .bind(nowMs, row.file_id)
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

      if (stmts.length > 0) {
        await db.batch(stmts);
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
