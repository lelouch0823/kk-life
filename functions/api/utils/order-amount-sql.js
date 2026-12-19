/**
 * 订单行净数量与金额 SQL 表达式（单一真源 · ORD-05）
 *
 * 语义：
 * - 净可结算数量 = MAX(ordered_qty - cancelled_qty - 非取消退货数量, 0)；
 * - 单价快照 = COALESCE(ol.unit_price, pv.price, 0)（下单时点价优先，缺失时回退变体售价，未绑定按 0 计）。
 *
 * 使用方必须以 `ol` 引用 `order_lines`、以 `pv` 引用 LEFT JOIN 的 `product_variants`。
 */
export const ORDER_LINE_RETURNED_QTY_SQL =
  "COALESCE((SELECT SUM(r.quantity) FROM order_returns r WHERE r.order_line_id = ol.id AND r.status != 'cancelled'), 0)";

export const ORDER_LINE_NET_QTY_SQL = `MAX(ol.ordered_qty - COALESCE(ol.cancelled_qty, 0) - ${ORDER_LINE_RETURNED_QTY_SQL}, 0)`;

export const ORDER_LINE_NET_AMOUNT_SQL = `(${ORDER_LINE_NET_QTY_SQL}) * COALESCE(ol.unit_price, pv.price, 0)`;

/**
 * 预聚合退货数量 CTE（替代逐行相关标量子查询 `ORDER_LINE_RETURNED_QTY_SQL`）。
 * 调用方需在后续查询中 `LEFT JOIN ${cteName} lr ON lr.order_line_id = ol.id`。
 */
export function buildOrderLineReturnsCte(
  sourceCteAlias = 'target_lines',
  lineIdCol = 'id',
  cteName = 'line_returns'
) {
  return `${cteName} AS (
        SELECT
          r.order_line_id,
          COALESCE(SUM(r.quantity), 0) AS returned_qty
        FROM order_returns r
        WHERE r.status != 'cancelled'
          AND r.order_line_id IN (SELECT ${lineIdCol} FROM ${sourceCteAlias})
        GROUP BY r.order_line_id
      )`;
}

export const ORDER_LINE_JOINED_NET_QTY_SQL =
  'MAX(ol.ordered_qty - COALESCE(ol.cancelled_qty, 0) - COALESCE(lr.returned_qty, 0), 0)';

export const ORDER_LINE_JOINED_NET_AMOUNT_SQL = `(${ORDER_LINE_JOINED_NET_QTY_SQL}) * COALESCE(ol.unit_price, pv.price, 0)`;
