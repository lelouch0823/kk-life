import { generateId, now } from '../api/utils/id.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { safeJsonParse } from '../api/utils/json.js';
import { chunkArray, executeAtomicBatch, executeBatchChunks } from '../lib/db/batch.js';
import { mapDbConstraintError } from '../lib/db/errors.js';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/hono/errors.js';

const ACTIVE_STATUS = 'active';
const ARCHIVED_STATUS = 'archived';
const SAFE_DIMENSION_IN_CHUNK_SIZE = 90;

/**
 * 构建 SQLite json_extract 安全的带引号键路径（正确转义反斜杠与双引号，支持含 `.` / `[` 等字符的键名）
 * @param {string} key
 * @returns {string}
 */
export function buildJsonFieldPath(key) {
  const escaped = String(key ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
  return `$."${escaped}"`;
}

const stableOptions = (optionsValues = {}) => {
  const entries = Object.entries(optionsValues || {})
    .filter(
      ([key, value]) =>
        String(key || '').trim() &&
        value !== undefined &&
        value !== null &&
        String(value).trim() !== ''
    )
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
};

const buildSignature = (optionsValues = {}) => JSON.stringify(stableOptions(optionsValues));

const formatMeta = (meta) => {
  if (meta === undefined || meta === null || meta === '') return null;
  return typeof meta === 'string' ? meta : JSON.stringify(meta);
};

const parseJSON = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  return safeJsonParse(value, fallback);
};

export class ProductDimensionRepository {
  constructor(db) {
    this.db = db;
  }

  async findActiveDimensionByName(productId, name, { excludeDimensionId = null } = {}) {
    const normalizedName = String(name || '').trim();
    if (!normalizedName) return null;

    const sql = excludeDimensionId
      ? "SELECT id FROM product_dimensions WHERE product_id = ? AND status = 'active' AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id <> ? LIMIT 1"
      : "SELECT id FROM product_dimensions WHERE product_id = ? AND status = 'active' AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1";
    const statement = this.db.prepare(sql);

    return excludeDimensionId
      ? statement.bind(productId, normalizedName, excludeDimensionId).first()
      : statement.bind(productId, normalizedName).first();
  }

  async findDuplicateValueByLabel(
    dimensionId,
    value,
    { productId = null, excludeValueId = null } = {}
  ) {
    const normalizedValue = String(value || '').trim();
    if (!normalizedValue) return null;

    if (productId && excludeValueId) {
      return this.db
        .prepare(
          `SELECT v.id
                    FROM product_dimension_values v
                    JOIN product_dimensions d ON d.id = v.dimension_id
                    WHERE d.product_id = ? AND v.dimension_id = ? AND LOWER(TRIM(v.value)) = LOWER(TRIM(?)) AND v.status = 'active' AND v.id <> ?
                    LIMIT 1`
        )
        .bind(productId, dimensionId, normalizedValue, excludeValueId)
        .first();
    }

    return this.db
      .prepare(
        'SELECT id FROM product_dimension_values WHERE dimension_id = ? AND LOWER(TRIM(value)) = LOWER(TRIM(?)) LIMIT 1'
      )
      .bind(dimensionId, normalizedValue)
      .first();
  }

  async findValueRowsByProductAndValueId(productId, valueId) {
    const result = await this.db
      .prepare(
        `SELECT v.id, v.value, v.dimension_id, v.status
                FROM product_dimension_values v
                JOIN product_dimensions d ON d.id = v.dimension_id
                WHERE d.product_id = ?
                  AND v.dimension_id = (
                    SELECT v2.dimension_id
                    FROM product_dimension_values v2
                    JOIN product_dimensions d2 ON d2.id = v2.dimension_id
                    WHERE v2.id = ? AND d2.product_id = ?
                  )
                  AND v.value = (
                    SELECT v3.value
                    FROM product_dimension_values v3
                    JOIN product_dimensions d3 ON d3.id = v3.dimension_id
                    WHERE v3.id = ? AND d3.product_id = ?
                  )`
      )
      .bind(productId, valueId, productId, valueId, productId)
      .all();
    return result.results || [];
  }

  async getScopedValueRow(productId, valueId, { rejectAmbiguous = false } = {}) {
    const rows = await this.findValueRowsByProductAndValueId(productId, valueId);
    const target = rows.find((row) => row.id === valueId) || null;
    if (!target) {
      throw new NotFoundError('value not found');
    }
    if (rejectAmbiguous && rows.length > 1) {
      throw new BadRequestError('duplicate dimension values with same label are not supported');
    }
    return target;
  }

  async findDimension(productId, dimensionId) {
    return this.db
      .prepare('SELECT * FROM product_dimensions WHERE id = ? AND product_id = ?')
      .bind(dimensionId, productId)
      .first();
  }

  /**
   * 批量读取多个商品的完整维度树（含 values 与 aliases），消除批量导入预加载 N+1 查询
   * @param {string[]} productIds
   * @returns {Promise<Map<string, Array<Object>>>}
   */
  async listByProductIds(productIds = []) {
    const normalizedIds = [
      ...new Set(
        (Array.isArray(productIds) ? productIds : [])
          .map((id) => String(id || '').trim())
          .filter(Boolean)
      ),
    ];
    const resultMap = new Map(normalizedIds.map((id) => [id, []]));
    if (normalizedIds.length === 0) return resultMap;

    const allDimensions = [];
    for (const idChunk of chunkArray(normalizedIds, SAFE_DIMENSION_IN_CHUNK_SIZE)) {
      const placeholders = idChunk.map(() => '?').join(',');
      const dimRes = await this.db
        .prepare(
          `SELECT * FROM product_dimensions
           WHERE product_id IN (${placeholders})
           ORDER BY sort_order ASC, created_at ASC`
        )
        .bind(...idChunk)
        .all();
      allDimensions.push(...(dimRes?.results || []));
    }

    if (allDimensions.length === 0) return resultMap;

    const allDimensionIds = [...new Set(allDimensions.map((d) => d.id).filter(Boolean))];
    const valuesByDimension = new Map();
    const aliasesByDimension = new Map();

    for (const dimChunk of chunkArray(allDimensionIds, SAFE_DIMENSION_IN_CHUNK_SIZE)) {
      const placeholders = dimChunk.map(() => '?').join(',');
      const [valuesResult, aliasesResult] = await Promise.all([
        this.db
          .prepare(
            `SELECT * FROM product_dimension_values
             WHERE dimension_id IN (${placeholders})
             ORDER BY sort_order ASC, created_at ASC`
          )
          .bind(...dimChunk)
          .all(),
        this.db
          .prepare(
            `SELECT * FROM product_dimension_aliases
             WHERE dimension_id IN (${placeholders})
             ORDER BY created_at DESC`
          )
          .bind(...dimChunk)
          .all(),
      ]);

      for (const value of valuesResult?.results || []) {
        const list = valuesByDimension.get(value.dimension_id) || [];
        list.push(value);
        valuesByDimension.set(value.dimension_id, list);
      }

      for (const alias of aliasesResult?.results || []) {
        const list = aliasesByDimension.get(alias.dimension_id) || [];
        list.push(alias);
        aliasesByDimension.set(alias.dimension_id, list);
      }
    }

    for (const dimension of allDimensions) {
      const list = resultMap.get(dimension.product_id) || [];
      list.push({
        ...dimension,
        values: valuesByDimension.get(dimension.id) || [],
        aliases: aliasesByDimension.get(dimension.id) || [],
      });
      resultMap.set(dimension.product_id, list);
    }

    return resultMap;
  }

  async listByProduct(productId) {
    const dimensionsResult = await this.db
      .prepare(
        'SELECT * FROM product_dimensions WHERE product_id = ? ORDER BY sort_order ASC, created_at ASC'
      )
      .bind(productId)
      .all();
    const dimensions = dimensionsResult.results || [];
    if (dimensions.length === 0) return [];

    const dimensionIds = dimensions.map((item) => item.id);
    const valuesByDimension = new Map();
    const aliasesByDimension = new Map();

    for (const dimChunk of chunkArray(dimensionIds, SAFE_DIMENSION_IN_CHUNK_SIZE)) {
      const placeholders = dimChunk.map(() => '?').join(',');
      const [valuesResult, aliasesResult] = await Promise.all([
        this.db
          .prepare(
            `SELECT * FROM product_dimension_values WHERE dimension_id IN (${placeholders}) ORDER BY sort_order ASC, created_at ASC`
          )
          .bind(...dimChunk)
          .all(),
        this.db
          .prepare(
            `SELECT * FROM product_dimension_aliases WHERE dimension_id IN (${placeholders}) ORDER BY created_at DESC`
          )
          .bind(...dimChunk)
          .all(),
      ]);

      for (const value of valuesResult?.results || []) {
        const list = valuesByDimension.get(value.dimension_id) || [];
        list.push(value);
        valuesByDimension.set(value.dimension_id, list);
      }

      for (const alias of aliasesResult?.results || []) {
        const list = aliasesByDimension.get(alias.dimension_id) || [];
        list.push(alias);
        aliasesByDimension.set(alias.dimension_id, list);
      }
    }

    return dimensions.map((dimension) => ({
      ...dimension,
      values: valuesByDimension.get(dimension.id) || [],
      aliases: aliasesByDimension.get(dimension.id) || [],
    }));
  }

  async getDimensionMap(productId) {
    const result = await this.db
      .prepare(
        'SELECT id, name FROM product_dimensions WHERE product_id = ? ORDER BY sort_order ASC, created_at ASC'
      )
      .bind(productId)
      .all();
    return (result.results || []).reduce((acc, item) => {
      acc[item.id] = item.name;
      return acc;
    }, {});
  }

  /**
   * 批量获取多个商品的 dimension map（避免 N+1 查询）
   * @param {string[]} productIds
   * @returns {Promise<Map<string, Object>>} productId -> { dimensionId: name }
   */
  async getDimensionMapByProductIds(productIds = []) {
    const normalizedIds = [
      ...new Set(
        (Array.isArray(productIds) ? productIds : [])
          .map((id) => String(id || '').trim())
          .filter(Boolean)
      ),
    ];
    const map = new Map();
    if (normalizedIds.length === 0) return map;

    // D1 参数上限安全处理
    const chunkSize = 98;
    for (let i = 0; i < normalizedIds.length; i += chunkSize) {
      const chunk = normalizedIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const result = await this.db
        .prepare(
          `SELECT id, name, product_id FROM product_dimensions WHERE product_id IN (${placeholders}) ORDER BY sort_order ASC, created_at ASC`
        )
        .bind(...chunk)
        .all();
      for (const row of result?.results || []) {
        const pid = String(row.product_id || '');
        if (!map.has(pid)) map.set(pid, {});
        map.get(pid)[row.id] = row.name;
      }
    }
    return map;
  }

  async createDimension(productId, payload = {}) {
    const name = String(payload.name || '').trim();
    if (!name) {
      throw new BadRequestError('dimension name is required');
    }

    const duplicateDimension = await this.findActiveDimensionByName(productId, name);
    if (duplicateDimension) {
      throw new BadRequestError('duplicate dimension names are not supported');
    }

    const countRow = await this.db
      .prepare(
        "SELECT COUNT(*) AS total FROM product_dimensions WHERE product_id = ? AND status = 'active'"
      )
      .bind(productId)
      .first();
    if (Number(countRow?.total || 0) >= 3) {
      throw new BadRequestError('active dimensions limit reached');
    }

    const timestamp = now();
    const id = generateId();
    const sortOrder = Number.isInteger(payload.sort_order)
      ? payload.sort_order
      : Number(countRow?.total || 0);
    try {
      await this.db
        .prepare(
          `INSERT INTO product_dimensions (id, product_id, name, status, sort_order, created_at, updated_at)
                VALUES (?, ?, ?, 'active', ?, ?, ?)`
        )
        .bind(id, productId, name, sortOrder, timestamp, timestamp)
        .run();
    } catch (error) {
      const mapped = mapDbConstraintError(error, {
        uniqueMessage: 'duplicate dimension names are not supported',
      });
      if (mapped) throw mapped;
      throw error;
    }

    return this.db.prepare('SELECT * FROM product_dimensions WHERE id = ?').bind(id).first();
  }

  async updateDimension(productId, dimensionId, payload = {}) {
    const current = await this.db
      .prepare('SELECT * FROM product_dimensions WHERE id = ? AND product_id = ?')
      .bind(dimensionId, productId)
      .first();
    if (!current) {
      throw new NotFoundError('dimension not found');
    }

    const nextName = payload.name !== undefined ? String(payload.name || '').trim() : current.name;
    if (!nextName) {
      throw new BadRequestError('dimension name is required');
    }
    const duplicateDimension = await this.findActiveDimensionByName(productId, nextName, {
      excludeDimensionId: dimensionId,
    });
    if (duplicateDimension) {
      throw new BadRequestError('duplicate dimension names are not supported');
    }
    const nextSortOrder = Number.isInteger(payload.sort_order)
      ? payload.sort_order
      : current.sort_order;
    const timestamp = now();
    const updateStmt = this.db
      .prepare(
        'UPDATE product_dimensions SET name = ?, sort_order = ?, updated_at = ? WHERE id = ?'
      )
      .bind(nextName, nextSortOrder, timestamp, dimensionId);

    try {
      if (nextName !== current.name) {
        const aliasStmt = this.db
          .prepare(
            'INSERT INTO product_dimension_aliases (id, dimension_id, from_name, to_name, created_at) VALUES (?, ?, ?, ?, ?)'
          )
          .bind(generateId(), dimensionId, current.name, nextName, timestamp);
        await this.db.batch([updateStmt, aliasStmt]);
      } else {
        await updateStmt.run();
      }
    } catch (error) {
      const mapped = mapDbConstraintError(error, {
        uniqueMessage: 'duplicate dimension names are not supported',
      });
      if (mapped) throw mapped;
      throw error;
    }

    return this.db
      .prepare('SELECT * FROM product_dimensions WHERE id = ?')
      .bind(dimensionId)
      .first();
  }

  async addValue(productId, dimensionId, payload = {}) {
    const dimension = await this.db
      .prepare('SELECT id FROM product_dimensions WHERE id = ? AND product_id = ?')
      .bind(dimensionId, productId)
      .first();
    if (!dimension) {
      throw new NotFoundError('dimension not found');
    }

    const value = String(payload.value || '').trim();
    if (!value) {
      throw new BadRequestError('value is required');
    }

    const duplicateRow = await this.findDuplicateValueByLabel(dimensionId, value);
    if (duplicateRow) {
      throw new BadRequestError('duplicate dimension values with same label are not supported');
    }

    const metaStr = formatMeta(payload.meta);

    const countRow = await this.db
      .prepare(
        "SELECT COUNT(*) AS total FROM product_dimension_values WHERE dimension_id = ? AND status = 'active'"
      )
      .bind(dimensionId)
      .first();
    const sortOrder = Number.isInteger(payload.sort_order)
      ? payload.sort_order
      : Number(countRow?.total || 0);
    const timestamp = now();
    const id = generateId();
    try {
      await this.db
        .prepare(
          `INSERT INTO product_dimension_values (id, dimension_id, value, status, sort_order, meta, created_at, updated_at)
                VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`
        )
        .bind(id, dimensionId, value, sortOrder, metaStr, timestamp, timestamp)
        .run();
    } catch (error) {
      const mapped = mapDbConstraintError(error, {
        uniqueMessage: 'duplicate dimension values with same label are not supported',
      });
      if (mapped) throw mapped;
      throw error;
    }
    return this.db.prepare('SELECT * FROM product_dimension_values WHERE id = ?').bind(id).first();
  }

  async updateValueMeta(productId, dimensionId, valueId, meta) {
    // verify ownership
    const valueRow = await this.db
      .prepare(
        `
            SELECT v.id FROM product_dimension_values v
            JOIN product_dimensions d ON d.id = v.dimension_id
            WHERE v.id = ? AND d.product_id = ? AND d.id = ?
        `
      )
      .bind(valueId, productId, dimensionId)
      .first();

    if (!valueRow) throw new NotFoundError('dimension value not found for product');

    const timestamp = now();
    const metaStr = formatMeta(meta);

    await this.db
      .prepare('UPDATE product_dimension_values SET meta = ?, updated_at = ? WHERE id = ?')
      .bind(metaStr, timestamp, valueId)
      .run();
  }

  async restoreSnapshot(productId, snapshot = []) {
    const current = await this.listByProduct(productId);
    const snapshotDimensionIds = new Set((snapshot || []).map((dimension) => dimension.id));
    const archiveStatements = [];
    const upsertDimensionStatements = [];
    const valueStatements = [];
    const timestamp = now();

    // 1. 先归档不在快照中的多余维度及快照中目标状态为 archived 的维度，避免 3 活跃维度触发器先插后删必败
    for (const dimension of current || []) {
      if (snapshotDimensionIds.has(dimension.id)) continue;
      archiveStatements.push(
        this.db
          .prepare("UPDATE product_dimensions SET status = 'archived', updated_at = ? WHERE id = ?")
          .bind(timestamp, dimension.id),
        this.db
          .prepare(
            "UPDATE product_dimension_values SET status = 'archived', updated_at = ? WHERE dimension_id = ? AND status = 'active'"
          )
          .bind(timestamp, dimension.id)
      );
    }

    for (const dimension of snapshot || []) {
      const dimensionId = String(dimension?.id || '').trim();
      if (!dimensionId) continue;
      const dimensionName = String(dimension?.name || '').trim();
      const dimensionStatus = dimension?.status || ACTIVE_STATUS;
      const sortOrder = Number.isInteger(dimension?.sort_order) ? dimension.sort_order : 0;
      const createdAt = Number(dimension?.created_at || timestamp);

      const upsertStmt = this.db
        .prepare(
          `INSERT INTO product_dimensions (id, product_id, name, status, sort_order, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                      name = excluded.name,
                      status = excluded.status,
                      sort_order = excluded.sort_order,
                      updated_at = excluded.updated_at`
        )
        .bind(
          dimensionId,
          productId,
          dimensionName,
          dimensionStatus,
          sortOrder,
          createdAt,
          timestamp
        );

      if (dimensionStatus === ARCHIVED_STATUS) {
        archiveStatements.push(upsertStmt);
      } else {
        upsertDimensionStatements.push(upsertStmt);
      }

      const snapshotValues = Array.isArray(dimension?.values) ? dimension.values : [];
      const snapshotValueIds = new Set();
      for (const value of snapshotValues) {
        const valueId = String(value?.id || '').trim();
        if (!valueId) continue;
        snapshotValueIds.add(valueId);
        valueStatements.push(
          this.db
            .prepare(
              `INSERT INTO product_dimension_values (id, dimension_id, value, status, sort_order, meta, created_at, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            value = excluded.value,
                            status = excluded.status,
                            sort_order = excluded.sort_order,
                            meta = excluded.meta,
                            updated_at = excluded.updated_at`
            )
            .bind(
              valueId,
              dimensionId,
              String(value?.value || '').trim(),
              value?.status || ACTIVE_STATUS,
              Number.isInteger(value?.sort_order) ? value.sort_order : 0,
              formatMeta(value?.meta),
              Number(value?.created_at || timestamp),
              timestamp
            )
        );
      }

      const existingDimension = (current || []).find((item) => item.id === dimensionId);
      for (const value of existingDimension?.values || []) {
        if (snapshotValueIds.has(value.id)) continue;
        valueStatements.push(
          this.db
            .prepare(
              "UPDATE product_dimension_values SET status = 'archived', updated_at = ? WHERE id = ?"
            )
            .bind(timestamp, value.id)
        );
      }
    }

    const statements = [...archiveStatements, ...upsertDimensionStatements, ...valueStatements];
    if (statements.length > 0) {
      await executeBatchChunks(this.db, statements);
    }
  }

  async archiveDimension(productId, dimensionId) {
    const row = await this.findDimension(productId, dimensionId);
    if (!row) {
      throw new NotFoundError('dimension not found');
    }

    const timestamp = now();
    await this.db.batch([
      this.db
        .prepare(
          "UPDATE product_dimensions SET status = 'archived', updated_at = ? WHERE id = ? AND product_id = ?"
        )
        .bind(timestamp, dimensionId, productId),
      this.db
        .prepare(
          "UPDATE product_dimension_values SET status = 'archived', updated_at = ? WHERE dimension_id = ? AND status = 'active'"
        )
        .bind(timestamp, dimensionId),
    ]);
    return { ...row, status: ARCHIVED_STATUS, updated_at: timestamp };
  }

  async archiveValue(productId, valueId) {
    const row = await this.db
      .prepare(
        `SELECT v.*, d.product_id
                FROM product_dimension_values v
                JOIN product_dimensions d ON d.id = v.dimension_id
                WHERE v.id = ? AND d.product_id = ?`
      )
      .bind(valueId, productId)
      .first();
    if (!row) {
      throw new NotFoundError('value not found');
    }
    const timestamp = now();
    await this.db
      .prepare(
        "UPDATE product_dimension_values SET status = 'archived', updated_at = ? WHERE id = ?"
      )
      .bind(timestamp, valueId)
      .run();
    return { ...row, status: ARCHIVED_STATUS, updated_at: timestamp };
  }

  /**
   * CAT-12: 单批原子归档规格值及其关联活跃变体，并同步刷新 products.updated_at，
   * 杜绝“变体已归档但规格值未归档”的半提交状态。
   */
  async archiveValueWithVariants(productId, valueId) {
    const valueRow = await this.getScopedValueRow(productId, valueId, { rejectAmbiguous: true });
    const fullRow = await this.db
      .prepare(
        `SELECT v.*, d.product_id
         FROM product_dimension_values v
         JOIN product_dimensions d ON d.id = v.dimension_id
         WHERE v.id = ? AND d.product_id = ?`
      )
      .bind(valueId, productId)
      .first();
    if (!fullRow) {
      throw new NotFoundError('value not found');
    }

    const timestamp = now();
    const jsonPath = buildJsonFieldPath(valueRow.dimension_id);
    const batchResults = await this.db.batch([
      this.db
        .prepare(
          `UPDATE product_variants
           SET status = 'archived', updated_at = ?
           WHERE product_id = ? AND status = 'active' AND json_extract(options_values, ?) = ?`
        )
        .bind(timestamp, productId, jsonPath, valueRow.value),
      this.db
        .prepare(
          "UPDATE product_dimension_values SET status = 'archived', updated_at = ? WHERE id = ?"
        )
        .bind(timestamp, valueId),
      this.db.prepare('UPDATE products SET updated_at = ? WHERE id = ?').bind(timestamp, productId),
    ]);

    return {
      value: { ...fullRow, status: ARCHIVED_STATUS, updated_at: timestamp },
      effect: {
        changes: Number(batchResults?.[0]?.meta?.changes || 0),
        dimensionId: valueRow.dimension_id,
        value: valueRow.value,
      },
    };
  }

  async restoreValue(productId, valueId) {
    const row = await this.db
      .prepare(
        `SELECT v.*, d.product_id, d.status AS dimension_status
                FROM product_dimension_values v
                JOIN product_dimensions d ON d.id = v.dimension_id
                WHERE v.id = ? AND d.product_id = ?`
      )
      .bind(valueId, productId)
      .first();
    if (!row) {
      throw new NotFoundError('value not found');
    }
    if (row.dimension_status === ARCHIVED_STATUS) {
      throw new BadRequestError('cannot restore value for archived dimension');
    }
    const duplicateActiveRow = await this.findDuplicateValueByLabel(row.dimension_id, row.value, {
      productId,
      excludeValueId: valueId,
    });
    if (duplicateActiveRow) {
      throw new BadRequestError('duplicate dimension values with same label are not supported');
    }
    const timestamp = now();
    await this.db
      .prepare("UPDATE product_dimension_values SET status = 'active', updated_at = ? WHERE id = ?")
      .bind(timestamp, valueId)
      .run();
    return { ...row, status: ACTIVE_STATUS, updated_at: timestamp };
  }

  async getImpactPreview(productId, payload = {}) {
    const action = String(payload.action || '').trim();
    const variantsResult = await this.db
      .prepare(
        "SELECT id, sku, options_values, status FROM product_variants WHERE product_id = ? AND status = 'active' ORDER BY created_at ASC"
      )
      .bind(productId)
      .all();
    const variants = (variantsResult.results || []).map((item) => ({
      ...item,
      options_values: parseJSON(item.options_values, {}),
    }));

    let affected = [];
    if (action === 'archive_dimension') {
      const dimensionId = String(payload.dimensionId || '').trim();
      affected = variants.filter((item) =>
        Object.prototype.hasOwnProperty.call(item.options_values || {}, dimensionId)
      );
    } else if (action === 'archive_value') {
      const valueId = String(payload.valueId || '').trim();
      const valueRow = await this.getScopedValueRow(productId, valueId, { rejectAmbiguous: true });
      affected = variants.filter(
        (item) => (item.options_values || {})[valueRow.dimension_id] === valueRow.value
      );
    } else {
      throw new BadRequestError('unsupported impact action');
    }

    return {
      affectedVariantsCount: affected.length,
      sampleVariants: affected.slice(0, 10),
    };
  }

  async archiveVariantsByDimension(productId, dimensionId) {
    const jsonPath = buildJsonFieldPath(dimensionId);
    const result = await this.db
      .prepare(
        `UPDATE product_variants
                SET status = 'archived', updated_at = ?
                WHERE product_id = ? AND status = 'active' AND json_extract(options_values, ?) IS NOT NULL`
      )
      .bind(now(), productId, jsonPath)
      .run();
    return Number(result?.meta?.changes || 0);
  }

  async archiveVariantsByValue(productId, valueId) {
    const valueRow = await this.getScopedValueRow(productId, valueId, { rejectAmbiguous: true });
    const jsonPath = buildJsonFieldPath(valueRow.dimension_id);
    const result = await this.db
      .prepare(
        `UPDATE product_variants
                SET status = 'archived', updated_at = ?
                WHERE product_id = ? AND status = 'active' AND json_extract(options_values, ?) = ?`
      )
      .bind(now(), productId, jsonPath, valueRow.value)
      .run();
    return {
      changes: Number(result?.meta?.changes || 0),
      dimensionId: valueRow.dimension_id,
      value: valueRow.value,
    };
  }

  /**
   * 原子校验维度存在性并执行归档（合并变体归档/去重 + 维度与规格值归档）
   * @param {string} productId
   * @param {string} dimensionId
   * @param {'archive_variants'|'merge_keep'} [mode='archive_variants']
   */
  async archiveDimensionWithVariants(productId, dimensionId, mode = 'archive_variants') {
    const row = await this.findDimension(productId, dimensionId);
    if (!row) {
      throw new NotFoundError('dimension not found');
    }

    const timestamp = now();
    const archiveDimStmt = this.db
      .prepare(
        "UPDATE product_dimensions SET status = 'archived', updated_at = ? WHERE id = ? AND product_id = ?"
      )
      .bind(timestamp, dimensionId, productId);
    const archiveValuesStmt = this.db
      .prepare(
        "UPDATE product_dimension_values SET status = 'archived', updated_at = ? WHERE dimension_id = ? AND status = 'active'"
      )
      .bind(timestamp, dimensionId);
    const touchProductStmt = this.db
      .prepare('UPDATE products SET updated_at = ? WHERE id = ?')
      .bind(timestamp, productId);

    if (mode !== 'merge_keep') {
      const jsonPath = buildJsonFieldPath(dimensionId);
      const batchResults = await this.db.batch([
        this.db
          .prepare(
            `UPDATE product_variants
             SET status = 'archived', updated_at = ?
             WHERE product_id = ? AND status = 'active' AND json_extract(options_values, ?) IS NOT NULL`
          )
          .bind(timestamp, productId, jsonPath),
        archiveDimStmt,
        archiveValuesStmt,
        touchProductStmt,
      ]);
      return {
        dimension: { ...row, status: ARCHIVED_STATUS, updated_at: timestamp },
        effect: { archivedVariants: Number(batchResults?.[0]?.meta?.changes || 0) },
      };
    }

    const mergePlan = await this._buildMergeKeepStatements(productId, dimensionId, timestamp);
    const allStatements = [...mergePlan.statements, archiveDimStmt, archiveValuesStmt, touchProductStmt];
    if (allStatements.length > D1_MAX_BATCH_SIZE) {
      throw new BadRequestError(
        `该维度合并移除涉及 ${allStatements.length} 条写入语句，超出单事务原子上限 ${D1_MAX_BATCH_SIZE}，请先分批归档多余变体后重试`
      );
    }
    try {
      await executeAtomicBatch(this.db, allStatements);
    } catch (error) {
      const mapped = mapDbConstraintError(error, {
        uniqueMessage: '维度合并移除时变体签名发生并发冲突，请刷新后重试',
      });
      if (mapped) throw mapped;
      throw error;
    }
    return {
      dimension: { ...row, status: ARCHIVED_STATUS, updated_at: timestamp },
      effect: { deduped: mergePlan.deduped, updated: mergePlan.updated },
    };
  }

  async _buildMergeKeepStatements(productId, dimensionId, timestamp = now()) {
    // 预加载全量变体（含 archived），防止 idx_product_variants_signature_unique 跨状态撞唯一约束
    const list = await this.db
      .prepare(
        'SELECT * FROM product_variants WHERE product_id = ? ORDER BY created_at ASC, id ASC'
      )
      .bind(productId)
      .all();
    const allRows = list.results || [];
    const activeRows = allRows.filter((row) => (row?.status || ACTIVE_STATUS) === ACTIVE_STATUS);
    if (activeRows.length === 0) {
      return { statements: [], deduped: 0, updated: 0 };
    }

    const seen = new Set();
    // 1. 先登记所有既有 archived 变体占用的签名，避免新签名撞归档行
    for (const row of allRows) {
      if ((row?.status || ACTIVE_STATUS) !== ACTIVE_STATUS) {
        const archivedSig = String(row.variant_signature || '').trim();
        if (archivedSig) {
          seen.add(archivedSig);
        }
      }
    }

    // 2. 再登记不含目标维度的活跃变体（其现有签名无需修改，优先保留以防签名互撞）
    const rowsWithDimension = [];
    for (const row of activeRows) {
      const optionsValues = parseJSON(row.options_values, {});
      if (!Object.prototype.hasOwnProperty.call(optionsValues, dimensionId)) {
        const currentSig = String(row.variant_signature || '').trim() || buildSignature(optionsValues);
        if (currentSig) seen.add(currentSig);
      } else {
        rowsWithDimension.push({ row, optionsValues });
      }
    }

    const archiveStatements = [];
    const updateStatements = [];
    let deduped = 0;
    let updated = 0;

    for (const { row, optionsValues } of rowsWithDimension) {
      const nextOptions = { ...optionsValues };
      delete nextOptions[dimensionId];
      const signature = buildSignature(nextOptions);
      if (seen.has(signature)) {
        deduped += 1;
        archiveStatements.push(
          this.db
            .prepare("UPDATE product_variants SET status = 'archived', updated_at = ? WHERE id = ?")
            .bind(timestamp, row.id)
        );
        continue;
      }
      seen.add(signature);
      updated += 1;
      updateStatements.push(
        this.db
          .prepare(
            'UPDATE product_variants SET options_values = ?, variant_signature = ?, updated_at = ? WHERE id = ?'
          )
          .bind(JSON.stringify(stableOptions(nextOptions)), signature, timestamp, row.id)
      );
    }

    // 先归档待去重行，再更新保留行签名
    return {
      statements: [...archiveStatements, ...updateStatements],
      deduped,
      updated,
    };
  }

  async mergeKeepByDimensionRemoval(productId, dimensionId) {
    const plan = await this._buildMergeKeepStatements(productId, dimensionId, now());
    if (plan.statements.length > D1_MAX_BATCH_SIZE) {
      throw new ConflictError(
        `该维度合并移除涉及 ${plan.statements.length} 条写入语句，超出单事务原子上限 ${D1_MAX_BATCH_SIZE}，请先分批归档多余变体后重试`
      );
    }
    if (plan.statements.length > 0) {
      try {
        await executeAtomicBatch(this.db, plan.statements);
      } catch (error) {
        const mapped = mapDbConstraintError(error, {
          uniqueMessage: '维度合并移除时变体签名发生并发冲突，请刷新后重试',
        });
        if (mapped) throw mapped;
        throw error;
      }
    }
    return { deduped: plan.deduped, updated: plan.updated };
  }
}
