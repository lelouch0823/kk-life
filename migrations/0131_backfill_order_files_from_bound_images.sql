-- Backfill order_files from bound product/variant images for orders without uploaded attachments.
-- 销售预订单未上传附件时，建单仅回填 orders.main_image_id 与 order_lines.snapshot_image，
-- order_files 为空会导致管理端列表有缩略图、详情图片区却显示 No images；此处补写历史关联。

INSERT OR IGNORE INTO order_files (id, order_id, file_id, section, sort_order, added_at)
SELECT
  lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || '4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
  o.id,
  o.main_image_id,
  'product',
  0,
  o.created_at
FROM orders o
WHERE o.main_image_id IS NOT NULL
  AND o.main_image_id != ''
  AND NOT EXISTS (SELECT 1 FROM order_files of WHERE of.order_id = o.id);

INSERT OR IGNORE INTO order_files (id, order_id, file_id, section, sort_order, added_at)
SELECT
  lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || '4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
  o.id,
  (
    SELECT ol.snapshot_image
    FROM order_lines ol
    WHERE ol.order_id = o.id
      AND ol.snapshot_image IS NOT NULL
      AND ol.snapshot_image != ''
    ORDER BY ol.created_at ASC, ol.id ASC
    LIMIT 1
  ),
  'product',
  0,
  o.created_at
FROM orders o
WHERE NOT EXISTS (SELECT 1 FROM order_files of WHERE of.order_id = o.id)
  AND EXISTS (
    SELECT 1
    FROM order_lines ol
    WHERE ol.order_id = o.id
      AND ol.snapshot_image IS NOT NULL
      AND ol.snapshot_image != ''
  );
