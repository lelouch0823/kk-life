import { inClause } from '../../api/utils/sql.js';
import { chunkArray } from '../../lib/db/batch.js';

export async function prefetchOrderLineStates(db, orderIds = []) {
  return (await prefetchOrderLineSnapshots(db, orderIds)).states;
}

// 首行进度、需求计算和写入守卫必须来自同一次读取，不能再单独重查明细。
export async function prefetchOrderLineSnapshots(db, orderIds = []) {
  const normalizedOrderIds = [
    ...new Set((Array.isArray(orderIds) ? orderIds : []).filter(Boolean)),
  ];
  // null 表示已读且无行，避免兼容进度查询在同一准备流程中逐单重读。
  const states = new Map(normalizedOrderIds.map((id) => [id, null]));
  const linesByOrderId = new Map(normalizedOrderIds.map((id) => [id, []]));

  for (const idChunk of chunkArray(normalizedOrderIds, 90)) {
    const { results = [] } = await db
      .prepare(
        `SELECT
            order_id,
            id,
            product_id,
            variant_id,
            snapshot_name,
            snapshot_sku,
            snapshot_specs,
            snapshot_image,
            display_status,
            ordered_qty,
            procured_qty,
            received_qty,
            reserved_qty,
            shipped_qty,
            cancelled_qty,
            COUNT(*) OVER (PARTITION BY order_id) AS line_count,
            COALESCE(SUM(ordered_qty) OVER (PARTITION BY order_id), 0) AS total_ordered_qty,
            COALESCE(SUM(shipped_qty) OVER (PARTITION BY order_id), 0) AS total_shipped_qty,
            COALESCE(SUM(cancelled_qty) OVER (PARTITION BY order_id), 0) AS total_cancelled_qty,
            ROW_NUMBER() OVER (
              PARTITION BY order_id
              ORDER BY created_at ASC, id ASC
            ) AS row_num,
            COALESCE(SUM(reserved_qty) OVER (PARTITION BY order_id), 0) AS total_reserved_qty,
            COALESCE(SUM(received_qty) OVER (PARTITION BY order_id), 0) AS total_received_qty
         FROM order_lines
         WHERE order_id IN ${inClause(idChunk)}`
      )
      .bind(...idChunk)
      .all();

    for (const row of results) {
      if (!linesByOrderId.has(row?.order_id)) continue;
      if (Number(row.row_num) === 1) states.set(row.order_id, row);
      linesByOrderId.get(row.order_id).push(row);
    }
  }

  return { states, linesByOrderId };
}

export function getPrefetchedOrderLineState(prefetchedStates, orderId) {
  if (!(prefetchedStates instanceof Map) || !orderId) return null;
  return prefetchedStates.get(orderId) || null;
}
