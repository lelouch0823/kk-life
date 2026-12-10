import { generateId } from '../api/utils/id.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
import {
  cleanRawCodeText,
  normalizeLookupToken,
  sortUpstreamCodeRecords,
} from '../../shared/utils/upstream-code-normalizer.js';

const SAFE_IN_CHUNK_SIZE = 80;
const D1_SAFE_BATCH_CHUNK_SIZE = 80;
const ALLOWED_CURRENCIES = new Set(['CNY', 'EUR', 'USD', 'GBP', 'JPY']);

/**
 * 销售端上游查货编码硬脱敏白名单转换器：
 * 严禁包含 supplier_name、purchase_price、currency、remark 等内部采购与成本字段。
 *
 * @param {Record<string, any>} row
 */
export function toSalesUpstreamCodeDto(row) {
  return {
    id: String(row?.id || ''),
    system_code: cleanRawCodeText(row?.system_code),
    supplier_code: cleanRawCodeText(row?.supplier_code) || '',
    year: row?.year ? String(row.year).trim() : null,
    standard_price:
      row?.standard_price !== null &&
      row?.standard_price !== undefined &&
      row?.standard_price !== '' &&
      Number.isFinite(Number(row.standard_price))
        ? Number(row.standard_price)
        : null,
    is_primary: Number(row?.is_primary) === 1 || row?.is_primary === true,
  };
}

function isMissingUpstreamTableError(error) {
  const message = String(error?.message || '');
  return /no such table:\s*variant_upstream_codes/i.test(message);
}

function toNullableNonNegativeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

/**
 * 归一化待写入变体的上游款号组列表（同变体内按 system_code 去重、排序并保证唯一主推项）
 *
 * @param {Array<Record<string, any>>} items
 * @returns {Array<Record<string, any>>}
 */
export function normalizeUpstreamCodeInputs(items = []) {
  if (!Array.isArray(items)) return [];

  const seenSystemCodes = new Set();
  const prepared = [];

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== 'object') continue;

    const systemCode = cleanRawCodeText(raw.system_code ?? raw.systemCode);
    if (!systemCode) continue;

    const systemCodeUpper = systemCode.normalize('NFKC').trim();
    const dedupeKey = systemCodeUpper.toUpperCase();
    if (seenSystemCodes.has(dedupeKey)) continue;
    seenSystemCodes.add(dedupeKey);

    const supplierCodeRaw = cleanRawCodeText(raw.supplier_code ?? raw.supplierCode);
    const supplierCode = supplierCodeRaw || null;
    const systemCodeNorm = normalizeLookupToken(systemCodeUpper);
    if (!systemCodeNorm) continue;
    const supplierCodeNorm = supplierCode ? normalizeLookupToken(supplierCode) || null : null;

    const rawCurrency = String(raw.currency ?? 'CNY').trim().toUpperCase();
    const currency = ALLOWED_CURRENCIES.has(rawCurrency) ? rawCurrency : 'CNY';
    const status = raw.status === 'archived' ? 'archived' : 'active';
    const yearStr = cleanRawCodeText(raw.year);

    prepared.push({
      id: cleanRawCodeText(raw.id) || null,
      system_code: systemCodeUpper,
      supplier_code: supplierCode,
      system_code_norm: systemCodeNorm,
      supplier_code_norm: supplierCodeNorm,
      supplier_name: cleanRawCodeText(raw.supplier_name ?? raw.supplierName) || null,
      year: yearStr || null,
      currency,
      purchase_price: toNullableNonNegativeNumber(raw.purchase_price ?? raw.purchasePrice),
      standard_price: toNullableNonNegativeNumber(raw.standard_price ?? raw.standardPrice),
      is_primary: raw.is_primary === true || Number(raw.is_primary) === 1 ? 1 : 0,
      sort_order: Number.isFinite(Number(raw.sort_order)) ? Number(raw.sort_order) : i,
      status,
      remark: cleanRawCodeText(raw.remark) || null,
    });
  }

  const sorted = sortUpstreamCodeRecords(prepared);

  // 确保 active 记录中有且仅有 1 条 is_primary = 1
  let primaryAssigned = false;
  return sorted.map((entry, idx) => {
    let isPrimary = 0;
    if (entry.status === 'active') {
      if (!primaryAssigned && entry.is_primary === 1) {
        isPrimary = 1;
        primaryAssigned = true;
      }
    }
    return {
      ...entry,
      is_primary: isPrimary,
      sort_order: idx,
    };
  }).map((entry, idx, arr) => {
    if (!primaryAssigned && entry.status === 'active') {
      const firstActiveIdx = arr.findIndex((item) => item.status === 'active');
      if (idx === firstActiveIdx) {
        return { ...entry, is_primary: 1 };
      }
    }
    return entry;
  });
}

export class VariantUpstreamCodeRepository {
  /**
   * @param {import('../types/database.js').D1Database} db
   */
  constructor(db) {
    this.db = db;
  }

  /**
   * 按变体 ID 批量读取上游款号列表（严格遵循 IN <= 80 分块）
   * @param {string[]} variantIds
   * @param {{ includeArchived?: boolean }} [options]
   * @returns {Promise<Map<string, Array<Record<string, any>>>>}
   */
  async listByVariantIds(variantIds = [], { includeArchived = false } = {}) {
    const uniqueIds = [...new Set((variantIds || []).filter(Boolean))];
    const map = new Map();
    if (!this.db || uniqueIds.length === 0) return map;

    const statusFilter = includeArchived ? '' : "AND status = 'active'";
    try {
      for (const idChunk of chunkArray(uniqueIds, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(', ');
        const { results } = await this.db
          .prepare(
            `SELECT *
             FROM variant_upstream_codes
             WHERE variant_id IN (${placeholders}) ${statusFilter}
             ORDER BY is_primary DESC, year DESC, sort_order ASC, created_at ASC`
          )
          .bind(...idChunk)
          .all();

        for (const row of results || []) {
          const vid = row?.variant_id;
          if (!vid) continue;
          if (!map.has(vid)) map.set(vid, []);
          map.get(vid).push(row);
        }
      }
    } catch (error) {
      if (isMissingUpstreamTableError(error)) {
        return map;
      }
      throw error;
    }

    for (const [vid, rows] of map.entries()) {
      map.set(vid, sortUpstreamCodeRecords(rows));
    }
    return map;
  }

  /**
   * 按商品 ID 批量读取上游款号列表（严格遵循 IN <= 80 分块）
   * @param {string[]} productIds
   * @param {{ includeArchived?: boolean }} [options]
   * @returns {Promise<Map<string, Array<Record<string, any>>>>}
   */
  async listByProductIds(productIds = [], { includeArchived = false } = {}) {
    const uniqueIds = [...new Set((productIds || []).filter(Boolean))];
    const map = new Map();
    if (!this.db || uniqueIds.length === 0) return map;

    const statusFilter = includeArchived ? '' : "AND status = 'active'";
    try {
      for (const idChunk of chunkArray(uniqueIds, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(', ');
        const { results } = await this.db
          .prepare(
            `SELECT *
             FROM variant_upstream_codes
             WHERE product_id IN (${placeholders}) ${statusFilter}
             ORDER BY is_primary DESC, year DESC, sort_order ASC, created_at ASC`
          )
          .bind(...idChunk)
          .all();

        for (const row of results || []) {
          const pid = row?.product_id;
          if (!pid) continue;
          if (!map.has(pid)) map.set(pid, []);
          map.get(pid).push(row);
        }
      }
    } catch (error) {
      if (isMissingUpstreamTableError(error)) {
        return map;
      }
      throw error;
    }

    for (const [pid, rows] of map.entries()) {
      map.set(pid, sortUpstreamCodeRecords(rows));
    }
    return map;
  }

  /**
   * 检查活跃 system_code 是否已被其他商品或变体占用（用于写入前返回明确 409 ConflictError）
   *
   * @param {string[]} systemCodes
   * @param {{ excludeProductId?: string | null, excludeVariantId?: string | null }} [options]
   * @returns {Promise<Array<{ system_code: string, product_id: string, variant_id: string }>>}
   */
  async findConflictingSystemCodes(
    systemCodes = [],
    { excludeProductId = null, excludeVariantId = null } = {}
  ) {
    const normalizedCodes = [
      ...new Set(
        (systemCodes || [])
          .map((c) => cleanRawCodeText(c).normalize('NFKC').trim())
          .filter(Boolean)
      ),
    ];
    if (!this.db || normalizedCodes.length === 0) return [];

    const conflicts = [];
    try {
      for (const codeChunk of chunkArray(normalizedCodes, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = codeChunk.map(() => '?').join(', ');
        const extraClauses = [];
        const bindArgs = [...codeChunk];
        if (excludeProductId) {
          extraClauses.push('AND product_id != ?');
          bindArgs.push(excludeProductId);
        }
        if (excludeVariantId) {
          extraClauses.push('AND variant_id != ?');
          bindArgs.push(excludeVariantId);
        }
        const { results } = await this.db
          .prepare(
            `SELECT system_code, product_id, variant_id
             FROM variant_upstream_codes
             WHERE status = 'active'
               AND system_code IN (${placeholders})
               ${extraClauses.join(' ')}`
          )
          .bind(...bindArgs)
          .all();
        conflicts.push(...(results || []));
      }
    } catch (error) {
      if (isMissingUpstreamTableError(error)) {
        return [];
      }
      throw error;
    }
    return conflicts;
  }

  /**
   * 构建单个变体同步上游款号的 D1 statements（并同步回写主款号至 product_variants.supplier_sku）
   *
   * @param {string} productId
   * @param {string} variantId
   * @param {Array<Record<string, any>>} items
   * @param {number} [timestamp=Date.now()]
   */
  buildReplaceStatementsForVariant(productId, variantId, items = [], timestamp = Date.now()) {
    const normalized = normalizeUpstreamCodeInputs(items);
    const statements = [
      this.db.prepare('DELETE FROM variant_upstream_codes WHERE variant_id = ?').bind(variantId),
    ];

    for (const item of normalized) {
      const id = item.id || `vuc_${generateId()}`;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO variant_upstream_codes (
              id, product_id, variant_id,
              system_code, supplier_code, system_code_norm, supplier_code_norm,
              supplier_name, year, currency, purchase_price, standard_price,
              is_primary, sort_order, status, remark, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            id,
            productId,
            variantId,
            item.system_code,
            item.supplier_code,
            item.system_code_norm,
            item.supplier_code_norm,
            item.supplier_name,
            item.year,
            item.currency,
            item.purchase_price,
            item.standard_price,
            item.is_primary,
            item.sort_order,
            item.status,
            item.remark,
            timestamp,
            timestamp
          )
      );
    }

    const primaryActive =
      normalized.find((item) => item.status === 'active' && item.is_primary === 1) ||
      normalized.find((item) => item.status === 'active') ||
      null;
    const primarySupplierSku = primaryActive?.supplier_code || null;

    statements.push(
      this.db
        .prepare('UPDATE product_variants SET supplier_sku = ?, updated_at = ? WHERE id = ?')
        .bind(primarySupplierSku, timestamp, variantId)
    );

    return { statements, normalized };
  }

  /**
   * 替换单个变体的上游款号列表
   *
   * @param {string} productId
   * @param {string} variantId
   * @param {Array<Record<string, any>>} items
   * @param {number} [timestamp=Date.now()]
   */
  async replaceForVariant(productId, variantId, items = [], timestamp = Date.now()) {
    const { statements, normalized } = this.buildReplaceStatementsForVariant(
      productId,
      variantId,
      items,
      timestamp
    );
    await executeBatchChunks(this.db, statements, D1_SAFE_BATCH_CHUNK_SIZE);
    return normalized;
  }

  /**
   * 批量同步一个商品下多个变体的上游款号列表（仅处理显式传入了 Array.isArray(v.upstream_codes) 的变体）
   *
   * @param {string} productId
   * @param {Array<{ variantId: string, upstreamCodes?: Array<Record<string, any>> }>} variantEntries
   * @param {number} [timestamp=Date.now()]
   */
  async syncForProductVariants(productId, variantEntries = [], timestamp = Date.now()) {
    const targetEntries = (variantEntries || []).filter(
      (entry) => entry?.variantId && Array.isArray(entry.upstreamCodes)
    );
    if (targetEntries.length === 0) return new Map();

    const resultByVariant = new Map();
    const allStatements = [];
    for (const entry of targetEntries) {
      const { statements, normalized } = this.buildReplaceStatementsForVariant(
        productId,
        entry.variantId,
        entry.upstreamCodes,
        timestamp
      );
      resultByVariant.set(entry.variantId, normalized);
      allStatements.push(...statements);
    }

    if (allStatements.length > 0) {
      await executeBatchChunks(this.db, allStatements, D1_SAFE_BATCH_CHUNK_SIZE);
    }
    return resultByVariant;
  }
}
