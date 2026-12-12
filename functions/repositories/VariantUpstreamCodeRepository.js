import { generateId } from '../api/utils/id.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
import { ConflictError } from '../lib/hono/errors.js';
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

  // 同变体内按规范化 system_code_norm 去重，若同一规范码同时出现 active 与 archived 则优先保留 active
  const preparedByNorm = new Map();

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== 'object') continue;

    const systemCode = cleanRawCodeText(raw.system_code ?? raw.systemCode);
    if (!systemCode) continue;

    const systemCodeUpper = systemCode.normalize('NFKC').trim();
    const systemCodeNorm = normalizeLookupToken(systemCodeUpper);
    if (!systemCodeNorm) continue;

    const supplierCodeRaw = cleanRawCodeText(raw.supplier_code ?? raw.supplierCode);
    const supplierCode = supplierCodeRaw || null;
    const supplierCodeNorm = supplierCode ? normalizeLookupToken(supplierCode) || null : null;

    const rawCurrency = String(raw.currency ?? 'CNY').trim().toUpperCase();
    const currency = ALLOWED_CURRENCIES.has(rawCurrency) ? rawCurrency : 'CNY';
    const status = raw.status === 'archived' ? 'archived' : 'active';
    const yearStr = cleanRawCodeText(raw.year);

    const entry = {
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
      is_primary: status === 'active' && (raw.is_primary === true || Number(raw.is_primary) === 1) ? 1 : 0,
      sort_order: Number.isFinite(Number(raw.sort_order)) ? Number(raw.sort_order) : i,
      status,
      remark: cleanRawCodeText(raw.remark) || null,
    };

    const existing = preparedByNorm.get(systemCodeNorm);
    if (!existing || (existing.status === 'archived' && entry.status === 'active')) {
      preparedByNorm.set(systemCodeNorm, entry);
    }
  }

  const sorted = sortUpstreamCodeRecords([...preparedByNorm.values()]);

  // 严格保证同变体 active 记录中有且仅有 1 条 is_primary = 1，archived 记录恒为 0
  let primaryAssigned = false;
  const normalized = sorted.map((entry, idx) => {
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
  });

  if (!primaryAssigned) {
    const firstActiveIdx = normalized.findIndex((item) => item.status === 'active');
    if (firstActiveIdx !== -1) {
      normalized[firstActiveIdx] = { ...normalized[firstActiveIdx], is_primary: 1 };
    }
  }

  return normalized;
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
   * 检查活跃 system_code（按规范化码 system_code_norm 严格比对）是否已被其他商品或变体占用
   *
   * @param {string[]} systemCodes
   * @param {{ excludeProductId?: string | null, excludeVariantId?: string | null, excludeVariantIds?: string[] }} [options]
   * @returns {Promise<Array<{ system_code: string, system_code_norm: string, product_id: string, variant_id: string }>>}
   */
  async findConflictingSystemCodes(
    systemCodes = [],
    { excludeProductId = null, excludeVariantId = null, excludeVariantIds = [] } = {}
  ) {
    const normalizedNorms = [
      ...new Set(
        (systemCodes || [])
          .map((c) => normalizeLookupToken(cleanRawCodeText(c)))
          .filter(Boolean)
      ),
    ];
    if (!this.db || normalizedNorms.length === 0) return [];

    const excludedVariantIdSet = new Set(
      [excludeVariantId, ...(Array.isArray(excludeVariantIds) ? excludeVariantIds : [])].filter(
        Boolean
      )
    );

    const conflicts = [];
    try {
      for (const normChunk of chunkArray(normalizedNorms, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = normChunk.map(() => '?').join(', ');
        const extraClauses = [];
        const bindArgs = [...normChunk];
        if (excludeProductId) {
          extraClauses.push('AND product_id != ?');
          bindArgs.push(excludeProductId);
        }
        if (excludeVariantId && excludedVariantIdSet.size === 1) {
          extraClauses.push('AND variant_id != ?');
          bindArgs.push(excludeVariantId);
        }
        const { results } = await this.db
          .prepare(
            `SELECT system_code, system_code_norm, product_id, variant_id
             FROM variant_upstream_codes
             WHERE status = 'active'
               AND system_code_norm IN (${placeholders})
               ${extraClauses.join(' ')}`
          )
          .bind(...bindArgs)
          .all();

        for (const row of results || []) {
          if (excludedVariantIdSet.has(row?.variant_id)) continue;
          conflicts.push(row);
        }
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
   * 批量查询目标变体当前已归属的上游款号 ID 集合，防止客户端传入他变体主键引发冲突
   *
   * @param {string[]} variantIds
   * @returns {Promise<Map<string, Set<string>>>}
   */
  async _loadOwnedIdsByVariantIds(variantIds = []) {
    const uniqueIds = [...new Set((variantIds || []).filter(Boolean))];
    const ownedMap = new Map();
    if (!this.db || uniqueIds.length === 0) return ownedMap;

    for (const idChunk of chunkArray(uniqueIds, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = idChunk.map(() => '?').join(', ');
      const { results } = await this.db
        .prepare(
          `SELECT id, variant_id
           FROM variant_upstream_codes
           WHERE variant_id IN (${placeholders})`
        )
        .bind(...idChunk)
        .all();
      for (const row of results || []) {
        if (!row?.variant_id || !row?.id) continue;
        if (!ownedMap.has(row.variant_id)) {
          ownedMap.set(row.variant_id, new Set());
        }
        ownedMap.get(row.variant_id).add(row.id);
      }
    }
    return ownedMap;
  }

  /**
   * 构建单个变体同步上游款号的 D1 statements（并同步回写主款号至 product_variants.supplier_sku）
   *
   * @param {string} productId
   * @param {string} variantId
   * @param {Array<Record<string, any>>} items
   * @param {number} [timestamp=Date.now()]
   * @param {{ allowedIds?: Set<string> | null, includeDelete?: boolean, normalizedItems?: Array<Record<string, any>> }} [options]
   */
  buildReplaceStatementsForVariant(
    productId,
    variantId,
    items = [],
    timestamp = Date.now(),
    { allowedIds = null, includeDelete = true, normalizedItems = null } = {}
  ) {
    const baseNormalized = Array.isArray(normalizedItems)
      ? normalizedItems
      : normalizeUpstreamCodeInputs(items);
    const statements = [];
    if (includeDelete) {
      statements.push(
        this.db.prepare('DELETE FROM variant_upstream_codes WHERE variant_id = ?').bind(variantId)
      );
    }

    // 二次校验单变体单主码不变式
    let activePrimaryCount = 0;
    const usedIds = new Set();
    const normalized = [];

    for (const item of baseNormalized) {
      if (item.status === 'active' && item.is_primary === 1) {
        activePrimaryCount += 1;
        if (activePrimaryCount > 1) {
          throw new ConflictError(`变体 ${variantId} 仅允许存在 1 条活跃主上游款号`);
        }
      }
      const canReuseId =
        Boolean(item.id) &&
        allowedIds instanceof Set &&
        allowedIds.has(item.id) &&
        !usedIds.has(item.id);
      const id = canReuseId ? item.id : `vuc_${generateId()}`;
      usedIds.add(id);

      const finalItem = { ...item, id };
      normalized.push(finalItem);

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
            finalItem.system_code,
            finalItem.supplier_code,
            finalItem.system_code_norm,
            finalItem.supplier_code_norm,
            finalItem.supplier_name,
            finalItem.year,
            finalItem.currency,
            finalItem.purchase_price,
            finalItem.standard_price,
            finalItem.is_primary,
            finalItem.sort_order,
            finalItem.status,
            finalItem.remark,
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
    const resultMap = await this.syncForProductVariants(
      productId,
      [{ variantId, upstreamCodes: items }],
      timestamp
    );
    return resultMap.get(variantId) || [];
  }

  /**
   * 批量同步一个商品下多个变体的上游款号列表（仅处理显式传入了 Array.isArray(v.upstream_codes) 的变体）
   *
   * 原子性与防冲突策略：
   * 1. 写入前在应用层严格校验跨变体及库内活跃 `system_code_norm` 唯一性与单变体单主码；
   * 2. 校验入参 `item.id` 必须归属当前目标变体，否则重新生成主键；
   * 3. 先统一清理全部目标 `variant_id` 旧记录（避免同商品变体互换款号撞唯一索引），再按单变体原子组打包写入（严禁跨 80 语句块劈裂单变体）。
   *
   * @param {string} productId
   * @param {Array<{ variantId: string, upstreamCodes?: Array<Record<string, any>> }>} variantEntries
   * @param {number} [timestamp=Date.now()]
   */
  async syncForProductVariants(productId, variantEntries = [], timestamp = Date.now()) {
    // 若同一次同步重复出现同一 variantId，以最后一条为准，避免重复插入
    const dedupedByVariant = new Map();
    for (const entry of variantEntries || []) {
      if (entry?.variantId && Array.isArray(entry.upstreamCodes)) {
        dedupedByVariant.set(entry.variantId, entry.upstreamCodes);
      }
    }
    if (dedupedByVariant.size === 0) return new Map();

    const targetVariantIds = [...dedupedByVariant.keys()];

    // 1. 归一化全部变体入参并校验批内跨变体 system_code_norm 唯一性
    const normalizedByVariant = new Map();
    const seenActiveNormAcrossVariants = new Map();
    const allActiveSystemCodes = [];

    for (const [variantId, upstreamCodes] of dedupedByVariant.entries()) {
      const normalized = normalizeUpstreamCodeInputs(upstreamCodes);
      normalizedByVariant.set(variantId, normalized);

      for (const item of normalized) {
        if (item.status !== 'active') continue;
        const ownerVariant = seenActiveNormAcrossVariants.get(item.system_code_norm);
        if (ownerVariant && ownerVariant !== variantId) {
          throw new ConflictError(
            `同一商品不同规格间不能绑定相同的上游系统款号（规范化冲突）: ${item.system_code}`
          );
        }
        seenActiveNormAcrossVariants.set(item.system_code_norm, variantId);
        allActiveSystemCodes.push(item.system_code);
      }
    }

    // 2. 写入前检查库内其他变体/商品是否存在活跃 system_code_norm 冲突（拒绝于 DELETE 之前，防止丢数）
    if (allActiveSystemCodes.length > 0) {
      const dbConflicts = await this.findConflictingSystemCodes(allActiveSystemCodes, {
        excludeVariantIds: targetVariantIds,
      });
      if (dbConflicts.length > 0) {
        const sampleCodes = [...new Set(dbConflicts.map((c) => c.system_code))]
          .slice(0, 5)
          .join(', ');
        throw new ConflictError(`系统款号已被其他商品或规格绑定: ${sampleCodes}`);
      }
    }

    // 3. 查询目标变体已归属的 ID 集合（校验 item.id 归属）
    const ownedIdsByVariant = await this._loadOwnedIdsByVariantIds(targetVariantIds);

    // 4. 构建统一分块 DELETE 语句与按单变体分组的写入语句
    const deleteStatements = chunkArray(targetVariantIds, SAFE_IN_CHUNK_SIZE).map((idChunk) => {
      const placeholders = idChunk.map(() => '?').join(', ');
      return this.db
        .prepare(`DELETE FROM variant_upstream_codes WHERE variant_id IN (${placeholders})`)
        .bind(...idChunk);
    });

    const resultByVariant = new Map();
    const variantWriteGroups = [];
    let totalWriteStatements = 0;

    for (const [variantId, normalizedItems] of normalizedByVariant.entries()) {
      const { statements, normalized } = this.buildReplaceStatementsForVariant(
        productId,
        variantId,
        normalizedItems,
        timestamp,
        {
          allowedIds: ownedIdsByVariant.get(variantId) || null,
          includeDelete: false,
          normalizedItems,
        }
      );
      resultByVariant.set(variantId, normalized);
      if (statements.length > 0) {
        variantWriteGroups.push(statements);
        totalWriteStatements += statements.length;
      }
    }

    // 5. 若全量 DELETE + 写入可落入单批安全上限（<= 80），直接单次 db.batch 原子提交；
    //    否则先统一分块 DELETE 全部目标变体，再按单变体原子组打包提交，绝不劈裂单个变体。
    if (deleteStatements.length + totalWriteStatements <= D1_SAFE_BATCH_CHUNK_SIZE) {
      const singleBatch = [...deleteStatements, ...variantWriteGroups.flat()];
      if (singleBatch.length > 0) {
        await this.db.batch(singleBatch);
      }
      return resultByVariant;
    }

    if (deleteStatements.length > 0) {
      await executeBatchChunks(this.db, deleteStatements, D1_SAFE_BATCH_CHUNK_SIZE);
    }

    let currentBatch = [];
    for (const group of variantWriteGroups) {
      if (group.length > D1_SAFE_BATCH_CHUNK_SIZE) {
        if (currentBatch.length > 0) {
          await this.db.batch(currentBatch);
          currentBatch = [];
        }
        if (group.length <= D1_MAX_BATCH_SIZE) {
          await this.db.batch(group);
        } else {
          await executeBatchChunks(this.db, group, D1_SAFE_BATCH_CHUNK_SIZE);
        }
        continue;
      }

      if (currentBatch.length + group.length > D1_SAFE_BATCH_CHUNK_SIZE) {
        await this.db.batch(currentBatch);
        currentBatch = [];
      }
      currentBatch.push(...group);
    }

    if (currentBatch.length > 0) {
      await this.db.batch(currentBatch);
    }

    return resultByVariant;
  }
}
