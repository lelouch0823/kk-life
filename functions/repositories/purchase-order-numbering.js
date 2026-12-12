export function isPurchaseOrderNoConflictError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return message.includes('unique constraint failed') && message.includes('purchase_orders.po_no');
}

export async function generatePurchaseOrderNo(db) {
  const now = new Date();
  const year = now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric' });
  const month = now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai', month: '2-digit' });
  const day = now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai', day: '2-digit' });
  const prefix = `PO-${year}${month}${day}`;

  // 使用 >= / < 范围查询命中 purchase_orders(po_no) BINARY 唯一索引（ASCII '-'=45, '.'=46）
  const latest = await db
    .prepare(
      `SELECT po_no
       FROM purchase_orders
       WHERE po_no >= ? AND po_no < ?
       ORDER BY CAST(SUBSTR(po_no, LENGTH(?) + 2) AS INTEGER) DESC, po_no DESC
       LIMIT 1`
    )
    .bind(`${prefix}-`, `${prefix}.`, prefix)
    .first();

  const seq =
    Number(
      String(latest?.po_no || '')
        .split('-')
        .at(-1) || 0
    ) + 1;
  return `${prefix}-${String(seq).padStart(3, '0')}`;
}
