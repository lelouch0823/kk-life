/**
 * 海外情报白名单关注源仓储（procurement_intel_sources）
 *
 * 只做数据访问与参数化 SQL；URL 安全性校验由 Service / 路由调用 assertSafeExternalUrl 把关。
 * 支持动态 UPDATE 列显式白名单 ALLOWED_UPDATE_COLUMNS 与有界分页查询。
 */

import { generateId } from '../api/utils/id.js';
import { buildSetClause } from '../api/utils/sql.js';
import { hasChanges } from '../api/utils/result.js';

const ALLOWED_UPDATE_COLUMNS = new Set([
  'product_id',
  'brand',
  'name',
  'url',
  'language',
  'is_enabled',
  'sort_order',
  'notes',
  'updated_at',
]);

const SOURCE_COLUMNS = `
  id, product_id, brand, name, url, language, is_enabled, sort_order, notes, created_at, updated_at
`;

export class ProcurementIntelSourceRepository {
  constructor(db) {
    this.db = db;
  }

  /**
   * 匹配目标商品可用的启用关注源（精确商品源优先，其次品牌级/通用源），硬 LIMIT。
   */
  async listMatchingForProduct({ productId = null, brand = '' } = {}, { limit = 10 } = {}) {
    const safeLimit = Math.min(50, Math.max(1, Math.trunc(Number(limit) || 10)));
    const { results = [] } = await this.db
      .prepare(
        `SELECT ${SOURCE_COLUMNS}
         FROM procurement_intel_sources
         WHERE is_enabled = 1
           AND (
             (product_id IS NOT NULL AND product_id = ?)
             OR (product_id IS NULL AND (brand IS NULL OR brand = '' OR LOWER(brand) = LOWER(?)))
           )
         ORDER BY CASE WHEN product_id IS NOT NULL THEN 0 ELSE 1 END ASC, sort_order ASC, created_at DESC
         LIMIT ?`
      )
      .bind(String(productId || ''), String(brand || ''), safeLimit)
      .all();
    return results || [];
  }

  async list({ page = 1, limit = 50, isEnabled = null, productId = null, language = null } = {}) {
    const conditions = [];
    const params = [];
    if (isEnabled === 0 || isEnabled === 1) {
      conditions.push('is_enabled = ?');
      params.push(isEnabled);
    }
    if (productId) {
      conditions.push('product_id = ?');
      params.push(productId);
    }
    if (language && ['en', 'ja', 'fr'].includes(language)) {
      conditions.push('language = ?');
      params.push(language);
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 50)));
    const safePage = Math.max(1, Math.trunc(Number(page) || 1));
    const offset = (safePage - 1) * safeLimit;

    const countRow = await this.db
      .prepare(`SELECT COUNT(*) AS total FROM procurement_intel_sources ${whereSql}`)
      .bind(...params)
      .first();

    const { results = [] } = await this.db
      .prepare(
        `SELECT ${SOURCE_COLUMNS}
         FROM procurement_intel_sources
         ${whereSql}
         ORDER BY sort_order ASC, created_at DESC, id ASC
         LIMIT ? OFFSET ?`
      )
      .bind(...params, safeLimit, offset)
      .all();

    return {
      items: results || [],
      total: Number(countRow?.total || 0),
      page: safePage,
      limit: safeLimit,
    };
  }

  async findById(id) {
    return this.db
      .prepare(`SELECT ${SOURCE_COLUMNS} FROM procurement_intel_sources WHERE id = ? LIMIT 1`)
      .bind(id)
      .first();
  }

  async create(data = {}) {
    const id = data.id || generateId();
    const nowMs = Date.now();
    await this.db
      .prepare(
        `INSERT INTO procurement_intel_sources (
           id, product_id, brand, name, url, language, is_enabled, sort_order, notes, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        data.product_id || null,
        data.brand || null,
        data.name,
        data.url,
        data.language || 'en',
        data.is_enabled === 0 ? 0 : 1,
        Number.isFinite(Number(data.sort_order)) ? Math.trunc(Number(data.sort_order)) : 0,
        data.notes || null,
        nowMs,
        nowMs
      )
      .run();
    return this.findById(id);
  }

  async update(id, partial = {}) {
    const withTimestamp = { ...partial, updated_at: partial.updated_at ?? Date.now() };
    const entries = Object.entries(withTimestamp).filter(
      ([key, value]) => ALLOWED_UPDATE_COLUMNS.has(key) && value !== undefined
    );
    if (entries.length === 0) return this.findById(id);

    const { clause, values } = buildSetClause(Object.fromEntries(entries));
    if (!clause) return this.findById(id);
    const res = await this.db
      .prepare(`UPDATE procurement_intel_sources SET ${clause} WHERE id = ?`)
      .bind(...values, id)
      .run();
    if (!hasChanges(res) && !(await this.findById(id))) return null;
    return this.findById(id);
  }

  async remove(id) {
    const res = await this.db
      .prepare('DELETE FROM procurement_intel_sources WHERE id = ?')
      .bind(id)
      .run();
    return hasChanges(res);
  }
}
