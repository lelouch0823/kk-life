import { hasChanges } from '../api/utils/result.js';
import { BadRequestError } from '../lib/hono/errors.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
import { hydratePurchaseItemSnapshots } from './purchase-order-item-snapshots.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';

const SAFE_IN_CHUNK_SIZE = 90;

export async function addPurchaseOrderItems({ db, poId, items }) {
  if (!items || items.length === 0) return [];

  const now = Date.now();
  const statements = [];
  const createdIds = [];
  const hydratedItems = await hydratePurchaseItemSnapshots({ db, items });

  for (const item of hydratedItems) {
    if (!item.product_id) {
      throw new Error('product_id is required');
    }
    if (!item.variant_id) {
      throw new Error('variant_id is required');
    }
    const id = crypto.randomUUID();
    createdIds.push(id);

    // 草稿状态守卫下沉到 SQL 谓词，消除并发推进到 ordered 后继续插入明细的窗口
    statements.push(
      db
        .prepare(
          `
        INSERT INTO purchase_order_items (
          id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, unit_cost, snapshot_name, snapshot_sku, snapshot_specs, snapshot_image, created_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM purchase_orders po WHERE po.id = ? AND po.status = 'draft'
        )
      `
        )
        .bind(
          id,
          poId,
          item.product_id,
          item.variant_id,
          item.pre_order_id || null,
          item.order_line_id || null,
          item.quantity || 1,
          item.unit_cost || 0,
          item.snapshot_name || null,
          item.snapshot_sku || null,
          item.snapshot_specs || null,
          item.snapshot_image || null,
          now,
          poId
        )
    );
  }

  let insertedCount = 0;
  try {
    // 这里分块的是语句数量（batch 容量），不是 IN 子句的绑定参数数量
    for (const chunk of chunkArray(statements, D1_MAX_BATCH_SIZE)) {
      const chunkResults = await executeBatchChunks(db, chunk);
      const skipped = (chunkResults || []).some(
        (res) => res?.meta && res.meta.changes !== undefined && Number(res.meta.changes) !== 1
      );
      if (skipped) {
        insertedCount += chunk.length;
        throw new BadRequestError('仅草稿状态允许添加采购明细');
      }
      insertedCount += chunk.length;
    }
  } catch (error) {
    const insertedIds = createdIds.slice(0, insertedCount);
    if (insertedIds.length > 0) {
      for (const idChunk of chunkArray(insertedIds, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(',');
        try {
          await db
            .prepare(
              `DELETE FROM purchase_order_items WHERE id IN (${placeholders}) AND COALESCE(received_qty, 0) = 0 AND COALESCE(cancelled_qty, 0) = 0`
            )
            .bind(...idChunk)
            .run();
        } catch (cleanupError) {
          console.error('[addPurchaseOrderItems] rollback cleanup failed:', cleanupError);
        }
      }
    }
    throw error;
  }

  try {
    const touchResult = await db
      .prepare(`UPDATE purchase_orders SET updated_at = ? WHERE id = ? AND status = 'draft'`)
      .bind(now, poId)
      .run();
    if (
      touchResult?.meta &&
      touchResult.meta.changes !== undefined &&
      Number(touchResult.meta.changes) !== 1
    ) {
      throw new BadRequestError('仅草稿状态允许添加采购明细');
    }
  } catch (error) {
    if (createdIds.length > 0) {
      for (const idChunk of chunkArray(createdIds, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(',');
        try {
          await db
            .prepare(
              `DELETE FROM purchase_order_items WHERE id IN (${placeholders}) AND COALESCE(received_qty, 0) = 0 AND COALESCE(cancelled_qty, 0) = 0`
            )
            .bind(...idChunk)
            .run();
        } catch (cleanupError) {
          console.error('[addPurchaseOrderItems] touch rollback cleanup failed:', cleanupError);
        }
      }
    }
    throw error;
  }

  return createdIds;
}

export async function removePurchaseOrderItem({ db, poIdOrItemId, itemIdMaybe }) {
  const useScopedDelete = typeof itemIdMaybe === 'string';
  // R9（发现 9）：草稿校验下沉到 DELETE 谓词，消除 check-then-act 窗口
  const sql = useScopedDelete
    ? `DELETE FROM purchase_order_items
       WHERE id = ? AND po_id = ?
         AND EXISTS (SELECT 1 FROM purchase_orders po WHERE po.id = ? AND po.status = 'draft')`
    : `DELETE FROM purchase_order_items WHERE id = ?`;
  const params = useScopedDelete ? [itemIdMaybe, poIdOrItemId, poIdOrItemId] : [poIdOrItemId];

  const statements = useScopedDelete
    ? [
        db.prepare(sql).bind(...params),
        db
          .prepare(
            `UPDATE purchase_orders SET updated_at = ? WHERE id = ? AND status = 'draft' AND changes() > 0`
          )
          .bind(Date.now(), poIdOrItemId),
      ]
    : [db.prepare(sql).bind(...params)];
  const [result] = useScopedDelete
    ? await executeBatchChunks(db, statements)
    : [await statements[0].run()];
  return hasChanges(result);
}

export async function updatePurchaseOrderItem({ db, poIdOrItemId, itemIdOrUpdates, updatesMaybe }) {
  const scoped = updatesMaybe !== undefined;
  const poId = scoped ? poIdOrItemId : null;
  const itemId = scoped ? itemIdOrUpdates : poIdOrItemId;
  const updates = scoped ? updatesMaybe : itemIdOrUpdates;

  const fields = [];
  const values = [];

  if (updates.quantity !== undefined) {
    fields.push('quantity = ?');
    values.push(updates.quantity);
  }
  if (updates.unit_cost !== undefined) {
    fields.push('unit_cost = ?');
    values.push(updates.unit_cost);
  }

  if (fields.length === 0) return false;

  // R9（发现 9）：草稿状态守卫并入 UPDATE 谓词——batch 外 requireDraft 校验
  // 通过后、UPDATE 提交前，并发请求可能已把 PO 推进到 ordered，无守卫时
  // 已下单的明细数量/单价仍会被修改
  const where = scoped
    ? `WHERE id = ? AND po_id = ?
         AND EXISTS (SELECT 1 FROM purchase_orders po WHERE po.id = ? AND po.status = 'draft')`
    : 'WHERE id = ?';
  if (scoped) {
    values.push(itemId, poId, poId);
  } else {
    values.push(itemId);
  }
  const statements = scoped
    ? [
        db.prepare(`UPDATE purchase_order_items SET ${fields.join(', ')} ${where}`).bind(...values),
        db
          .prepare(
            `UPDATE purchase_orders SET updated_at = ? WHERE id = ? AND status = 'draft' AND changes() > 0`
          )
          .bind(Date.now(), poId),
      ]
    : [db.prepare(`UPDATE purchase_order_items SET ${fields.join(', ')} ${where}`).bind(...values)];
  const [result] = scoped ? await executeBatchChunks(db, statements) : [await statements[0].run()];

  return hasChanges(result);
}
