import { hasChanges } from '../api/utils/result.js';
import { BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { buildBooleanAssertionStatement } from '../lib/db/assertions.js';
import { chunkArray, executeAtomicBatch } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import { hydratePurchaseItemSnapshots } from './purchase-order-item-snapshots.js';

const SAFE_IN_CHUNK_SIZE = 90;
// 单次原子 batch 上限 100 条：保留 1 条 purchase_orders.updated_at + 1 条整批校验断言
const ATOMIC_ITEM_CHUNK_SIZE = 98;

export function buildInsertPurchaseOrderItemStatement(
  db,
  { id, poId, item, now, requireConfirmedPreOrder = false }
) {
  const preOrderId = item.pre_order_id || null;
  const orderLineId = item.order_line_id || null;

  let duplicateGuardSql = '';
  const extraParams = [];

  if (requireConfirmedPreOrder && preOrderId) {
    duplicateGuardSql += `
        AND EXISTS (
          SELECT 1
          FROM orders o
          WHERE o.id = ?
            AND o.status = 'confirmed'
            AND o.archived_at IS NULL
        )`;
    extraParams.push(preOrderId);
  }

  if (preOrderId && orderLineId) {
    duplicateGuardSql += `
        AND NOT EXISTS (
          SELECT 1
          FROM purchase_order_items existing_poi
          JOIN purchase_orders existing_po ON existing_po.id = existing_poi.po_id
          WHERE existing_poi.pre_order_id = ?
            AND existing_po.status != 'cancelled'
            AND (existing_poi.order_line_id = ? OR existing_poi.order_line_id IS NULL)
        )`;
    extraParams.push(preOrderId, orderLineId);
  } else if (preOrderId) {
    duplicateGuardSql += `
        AND NOT EXISTS (
          SELECT 1
          FROM purchase_order_items existing_poi
          JOIN purchase_orders existing_po ON existing_po.id = existing_poi.po_id
          WHERE existing_poi.pre_order_id = ?
            AND existing_po.status != 'cancelled'
            AND (
              existing_poi.order_line_id IS NULL
              OR (existing_poi.product_id = ? AND existing_poi.variant_id = ?)
            )
        )`;
    extraParams.push(preOrderId, item.product_id, item.variant_id);
  }

  return db
    .prepare(
      `
        INSERT INTO purchase_order_items (
          id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, unit_cost, snapshot_name, snapshot_sku, snapshot_specs, snapshot_image, created_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM purchase_orders po WHERE po.id = ? AND po.status = 'draft'
        )${duplicateGuardSql}
      `
    )
    .bind(
      id,
      poId,
      item.product_id,
      item.variant_id,
      preOrderId,
      orderLineId,
      item.quantity || 1,
      item.unit_cost || 0,
      item.snapshot_name || null,
      item.snapshot_sku || null,
      item.snapshot_specs || null,
      item.snapshot_image || null,
      now,
      poId,
      ...extraParams
    );
}

async function resolveAddItemsAssertionError(db, poId) {
  try {
    const po = await db
      .prepare('SELECT status FROM purchase_orders WHERE id = ?')
      .bind(poId)
      .first();
    if (!po || po.status !== 'draft') {
      return new BadRequestError('仅草稿状态允许添加采购明细');
    }
  } catch {
    // 读取状态失败时回退通用冲突错误
  }
  return new ConflictError('采购单明细写入冲突（状态变更或预订单行已绑定），请刷新后重试');
}

export async function addPurchaseOrderItems({
  db,
  poId,
  items,
  requireConfirmedPreOrder = false,
}) {
  if (!items || items.length === 0) return [];

  const now = Date.now();
  const hydratedItems = await hydratePurchaseItemSnapshots({ db, items });
  const preparedEntries = [];
  const createdIds = [];

  for (const item of hydratedItems) {
    if (!item.product_id) {
      throw new Error('product_id is required');
    }
    if (!item.variant_id) {
      throw new Error('variant_id is required');
    }
    const id = crypto.randomUUID();
    createdIds.push(id);
    preparedEntries.push({
      id,
      statement: buildInsertPurchaseOrderItemStatement(db, {
        id,
        poId,
        item,
        now,
        requireConfirmedPreOrder: Boolean(requireConfirmedPreOrder),
      }),
    });
  }

  // <= 98 条：全部 INSERT + header updated_at + 整批原子计数断言同 batch 提交，失败整批回滚，无需任何危险 catch DELETE
  if (preparedEntries.length <= ATOMIC_ITEM_CHUNK_SIZE) {
    const touchStatement = db
      .prepare(`UPDATE purchase_orders SET updated_at = ? WHERE id = ? AND status = 'draft'`)
      .bind(now, poId);
    const assertionStatement = buildBooleanAssertionStatement(
      db,
      `changes() = 1 AND (
        SELECT COUNT(*)
        FROM purchase_order_items
        WHERE po_id = ?
          AND id IN (SELECT value FROM json_each(?))
      ) = ?`,
      [poId, JSON.stringify(createdIds), createdIds.length]
    );

    const batchStatements = [
      ...preparedEntries.map((entry) => entry.statement),
      touchStatement,
      assertionStatement,
    ];

    try {
      const results = await executeAtomicBatch(db, batchStatements);
      const insertResults = (results || []).slice(0, preparedEntries.length);
      const skippedInsert = insertResults.some(
        (res) => res?.meta && res.meta.changes !== undefined && Number(res.meta.changes) !== 1
      );
      const touchResult = (results || [])[preparedEntries.length];
      const skippedTouch =
        touchResult?.meta &&
        touchResult.meta.changes !== undefined &&
        Number(touchResult.meta.changes) !== 1;
      if (skippedInsert || skippedTouch) {
        throw await resolveAddItemsAssertionError(db, poId);
      }
      return createdIds;
    } catch (error) {
      if (isPreviousWriteAssertionError(error)) {
        throw await resolveAddItemsAssertionError(db, poId);
      }
      throw error;
    }
  }

  // > 98 条大批量：按 98 条分块，每块同批更新 updated_at 并做原子计数断言；
  // 仅当后续块失败且 PO 仍处于 draft 状态时，对前序已提交块执行草稿守卫清理。
  const committedIds = [];
  const chunks = chunkArray(preparedEntries, ATOMIC_ITEM_CHUNK_SIZE);
  try {
    for (const chunk of chunks) {
      const chunkIds = chunk.map((entry) => entry.id);
      const touchStatement = db
        .prepare(`UPDATE purchase_orders SET updated_at = ? WHERE id = ? AND status = 'draft'`)
        .bind(now, poId);
      const assertionStatement = buildBooleanAssertionStatement(
        db,
        `changes() = 1 AND (
          SELECT COUNT(*)
          FROM purchase_order_items
          WHERE po_id = ?
            AND id IN (SELECT value FROM json_each(?))
        ) = ?`,
        [poId, JSON.stringify(chunkIds), chunkIds.length]
      );

      const results = await executeAtomicBatch(db, [
        ...chunk.map((entry) => entry.statement),
        touchStatement,
        assertionStatement,
      ]);
      const insertResults = (results || []).slice(0, chunk.length);
      const skippedInsert = insertResults.some(
        (res) => res?.meta && res.meta.changes !== undefined && Number(res.meta.changes) !== 1
      );
      const touchResult = (results || [])[chunk.length];
      const skippedTouch =
        touchResult?.meta &&
        touchResult.meta.changes !== undefined &&
        Number(touchResult.meta.changes) !== 1;
      if (skippedInsert || skippedTouch) {
        throw await resolveAddItemsAssertionError(db, poId);
      }
      committedIds.push(...chunkIds);
    }
  } catch (error) {
    if (committedIds.length > 0) {
      for (const idChunk of chunkArray(committedIds, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(',');
        try {
          await db
            .prepare(
              `DELETE FROM purchase_order_items
               WHERE po_id = ?
                 AND id IN (${placeholders})
                 AND COALESCE(received_qty, 0) = 0
                 AND COALESCE(cancelled_qty, 0) = 0
                 AND EXISTS (SELECT 1 FROM purchase_orders po WHERE po.id = ? AND po.status = 'draft')`
            )
            .bind(poId, ...idChunk, poId)
            .run();
        } catch (cleanupError) {
          console.error('[addPurchaseOrderItems] multi-chunk rollback cleanup failed:', cleanupError);
        }
      }
    }
    if (isPreviousWriteAssertionError(error)) {
      throw await resolveAddItemsAssertionError(db, poId);
    }
    throw error;
  }

  return createdIds;
}

export async function removePurchaseOrderItem({ db, poIdOrItemId, itemIdMaybe }) {
  const useScopedDelete = typeof itemIdMaybe === 'string';
  // 草稿校验下沉到 DELETE 谓词，消除 check-then-act 窗口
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
    ? await executeAtomicBatch(db, statements)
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

  // 草稿状态守卫并入 UPDATE 谓词，阻止并发推进到 ordered 后修改已下单明细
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
  const [result] = scoped ? await executeAtomicBatch(db, statements) : [await statements[0].run()];

  return hasChanges(result);
}
