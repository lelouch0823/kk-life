import { inClause } from '../api/utils/sql.js';
import { chunkArray, executeAtomicBatch } from '../lib/db/batch.js';

// INSERT 语句除 IN (...) 外额外绑定 1 个 timestamp 参数，单块控制在 90 以内保证总绑定参数 <= 91 < D1 100 上限
const VARIANT_SNAPSHOT_CHUNK_SIZE = 90;

function buildProjectionInsertSql(filterSql = '') {
  return `
    INSERT INTO variant_snapshot_projection (
      variant_id,
      product_id,
      snapshot_name,
      snapshot_sku,
      snapshot_brand,
      snapshot_category,
      current_brand,
      original_brand,
      current_category,
      original_category,
      snapshot_specs,
      snapshot_image,
      updated_at
    )
    SELECT
      ranked.variant_id,
      ranked.product_id,
      ranked.snapshot_name,
      ranked.snapshot_sku,
      ranked.snapshot_brand,
      ranked.snapshot_category,
      ranked.current_brand,
      ranked.original_brand,
      ranked.current_category,
      ranked.original_category,
      ranked.snapshot_specs,
      ranked.snapshot_image,
      ?
    FROM (
      SELECT
        ol.variant_id AS variant_id,
        ol.product_id AS product_id,
        ol.snapshot_name AS snapshot_name,
        ol.snapshot_sku AS snapshot_sku,
        CASE WHEN json_valid(ol.snapshot_specs) THEN json_extract(ol.snapshot_specs, '$.brand') END AS snapshot_brand,
        CASE WHEN json_valid(ol.snapshot_specs) THEN json_extract(ol.snapshot_specs, '$.category') END AS snapshot_category,
        CASE WHEN json_valid(o.current_data) THEN json_extract(o.current_data, '$.brand') END AS current_brand,
        CASE WHEN json_valid(o.original_data) THEN json_extract(o.original_data, '$.brand') END AS original_brand,
        CASE WHEN json_valid(o.current_data) THEN json_extract(o.current_data, '$.category') END AS current_category,
        CASE WHEN json_valid(o.original_data) THEN json_extract(o.original_data, '$.category') END AS original_category,
        ol.snapshot_specs AS snapshot_specs,
        ol.snapshot_image AS snapshot_image,
        ROW_NUMBER() OVER (
          PARTITION BY ol.variant_id
          ORDER BY
            CASE
              WHEN o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected') THEN 0
              ELSE 1
            END ASC,
            COALESCE(ol.created_at, o.created_at, 0) DESC,
            ol.id DESC
        ) AS rn
      FROM order_lines ol
      JOIN orders o ON o.id = ol.order_id
      WHERE ol.variant_id IS NOT NULL${filterSql}
    ) ranked
    WHERE ranked.rn = 1
  `;
}

export class VariantSnapshotProjectionRefreshService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
  }

  async refreshAll() {
    const timestamp = this.now();
    // DELETE 与 INSERT 放入同一原子 batch 执行：
    // 分开执行会让并发读者在两语句之间看到空投影
    await executeAtomicBatch(this.db, [
      this.db.prepare('DELETE FROM variant_snapshot_projection'),
      this.db.prepare(buildProjectionInsertSql()).bind(timestamp),
    ]);
  }

  async refreshByVariantIds(variantIds = []) {
    const normalizedIds = [...new Set((variantIds || []).filter(Boolean))];
    if (normalizedIds.length === 0) {
      return [];
    }

    const timestamp = this.now();
    for (const chunk of chunkArray(normalizedIds, VARIANT_SNAPSHOT_CHUNK_SIZE)) {
      const placeholders = inClause(chunk);
      await executeAtomicBatch(this.db, [
        this.db
          .prepare(`DELETE FROM variant_snapshot_projection WHERE variant_id IN ${placeholders}`)
          .bind(...chunk),
        this.db
          .prepare(buildProjectionInsertSql(` AND ol.variant_id IN ${placeholders}`))
          .bind(timestamp, ...chunk),
      ]);
    }

    return normalizedIds;
  }

  async refreshByOrderId(orderId) {
    if (!orderId) {
      return [];
    }

    const { results } = await this.db
      .prepare(
        `
        SELECT DISTINCT variant_id
        FROM order_lines
        WHERE order_id = ?
          AND variant_id IS NOT NULL
      `
      )
      .bind(orderId)
      .all();

    return this.refreshByVariantIds((results || []).map((row) => row.variant_id).filter(Boolean));
  }
}
