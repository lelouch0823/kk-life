import { parseJsonObject } from '../api/utils/json.js';

function normalizeRow(row) {
  if (!row) return null;

  return {
    variantId: row.variant_id,
    productId: row.product_id,
    snapshotName: row.snapshot_name || null,
    snapshotSku: row.snapshot_sku || null,
    snapshotBrand: row.snapshot_brand || null,
    snapshotCategory: row.snapshot_category || null,
    currentBrand: row.current_brand || null,
    originalBrand: row.original_brand || null,
    currentCategory: row.current_category || null,
    originalCategory: row.original_category || null,
    snapshotSpecs: parseJsonObject(row.snapshot_specs, {}),
    snapshotImage: row.snapshot_image || null,
    updatedAt: row.updated_at || null,
  };
}

const DEFAULT_PROJECTION_LIST_LIMIT = 5000;
const MAX_PROJECTION_LIST_LIMIT = 10000;

export class VariantSnapshotProjectionRepository {
  constructor(db) {
    this.db = db;
  }

  async listAll({ limit = DEFAULT_PROJECTION_LIST_LIMIT } = {}) {
    const safeLimit = Math.min(
      Math.max(1, Math.trunc(Number(limit) || DEFAULT_PROJECTION_LIST_LIMIT)),
      MAX_PROJECTION_LIST_LIMIT
    );
    const { results } = await this.db
      .prepare(`SELECT * FROM variant_snapshot_projection ORDER BY updated_at DESC LIMIT ${safeLimit}`)
      .all();

    return (results || []).map(normalizeRow);
  }
}
