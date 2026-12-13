import { parseRepoPagination } from '../api/utils/pagination.js';
import { safeJsonParse } from '../api/utils/json.js';
import { hasChanges } from '../api/utils/result.js';
import { buildSetClause } from '../api/utils/sql.js';
import { checkFtsTable, sanitizeFts5Query } from '../api/utils/fts.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { isUniqueConstraintError } from '../lib/db/errors.js';
import { MS_PER_DAY } from '../api/utils/constants.js';
import { chunkArray } from '../lib/db/batch.js';
import { BadRequestError } from '../lib/hono/errors.js';

const SAFE_D1_IN_CHUNK_SIZE = 90;
const SAFE_D1_TAG_PAIR_BATCH_CUSTOMERS = 50;
const MAX_CUSTOMER_TAGS_PER_ATOMIC_BATCH = 90;

/** 允许动态更新的列名白名单 */
const ALLOWED_UPDATE_COLUMNS = new Set([
    'name',
    'phone',
    'company',
    'email',
    'address',
    'remark',
    'tags',
]);

function normalizeTagList(tags) {
    if (!Array.isArray(tags))
        return [];
    const unique = [];
    const seen = new Set();
    for (const raw of tags) {
        const normalized = String(raw ?? '').trim();
        if (!normalized || seen.has(normalized))
            continue;
        seen.add(normalized);
        unique.push(normalized);
    }
    return unique;
}
/**
 * 客户仓库
 * 处理客户的 CRUD 和数据转换
 */
/**
 * 根据订单数和最近下单天数判断 RFM 分段
 */
function classifyRfmSegment(orderCount, recencyDays) {
    if (orderCount === 0)
        return 'new';
    if (recencyDays <= 90 && orderCount >= 5)
        return 'vip';
    if (recencyDays <= 90)
        return 'active';
    if (recencyDays <= 180)
        return 'at-risk';
    return 'lost';
}
/**
 * 构造客户门店作用域谓词（纯函数单一真源）：
 * 使用 SQLite json_each(?) 彻底消除硬截断，同时支持 0123_ primary_store_id 显式门店归属、
 * 活跃订单门店关联与创建人标识三种可见路径。
 * @param {string[]|null} storeIds 允许的门店 ID 列表（null 表示全局）
 * @param {string[]} createdByIdentifiers 允许的创建人标识列表
 * @param {string} alias customers 表别名
 * @returns {{ empty: boolean, clause: string, bindings: any[] }}
 */
export function buildCustomerScopePredicate(
    storeIds = null,
    createdByIdentifiers = [],
    alias = 'customers'
) {
    if (!Array.isArray(storeIds)) {
        return { empty: false, clause: '', bindings: [] };
    }
    const scopedStores = [...new Set(storeIds.map((v) => String(v || '').trim()).filter(Boolean))];
    const creators = [
        ...new Set((createdByIdentifiers || []).map((v) => String(v || '').trim()).filter(Boolean)),
    ];
    if (scopedStores.length === 0 && creators.length === 0) {
        return { empty: true, clause: ' AND 1=0', bindings: [] };
    }
    const conditions = [];
    const bindings = [];
    if (creators.length > 0) {
        conditions.push(`${alias}.created_by IN (SELECT value FROM json_each(?))`);
        bindings.push(JSON.stringify(creators));
    }
    if (scopedStores.length > 0) {
        const storesJson = JSON.stringify(scopedStores);
        conditions.push(`${alias}.primary_store_id IN (SELECT value FROM json_each(?))`);
        bindings.push(storesJson);
        conditions.push(
            `EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = ${alias}.id AND o.archived_at IS NULL AND o.store_id IN (SELECT value FROM json_each(?)))`
        );
        bindings.push(storesJson);
    }
    return {
        empty: false,
        clause: ` AND (${conditions.join(' OR ')})`,
        bindings,
    };
}

export class CustomerRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    /**
     * 批量根据 ID 查找客户
     * @param ids 客户 ID 列表
     * @returns 客户列表（仅返回存在的记录）
     */
    async findByIds(ids) {
        if (!ids.length)
            return [];
        // D1 绑定参数上限为 100，超过必须分块查询（批量导出接口允许上万个 id）
        const results = [];
        for (const idChunk of chunkArray(ids, SAFE_D1_IN_CHUNK_SIZE)) {
            const placeholders = idChunk.map(() => '?').join(',');
            const { results: chunkResults } = await this.db
                .prepare(`SELECT * FROM customers WHERE id IN (${placeholders})`)
                .bind(...idChunk)
                .all();
            results.push(...chunkResults);
        }
        return results.map((customer) => {
            if (customer.tags) {
                const parsedTags = safeJsonParse(customer.tags, customer.tags);
                if (Array.isArray(parsedTags)) {
                    customer.tags = parsedTags;
                }
                else if (parsedTags !== null && parsedTags !== undefined && parsedTags !== '') {
                    customer.tags = [parsedTags];
                }
                else {
                    customer.tags = [];
                }
            }
            else {
                customer.tags = [];
            }
            return customer;
        });
    }
    /**
     * 根据 ID 查找客户
     * @param id 客户 ID
     * @returns 客户对象，不存在时返回 null
     */
    async findById(id) {
        const customer = await this.db
            .prepare(`
            SELECT * FROM customers WHERE id = ?
        `)
            .bind(id)
            .first();
        if (customer) {
            if (customer.tags) {
                const parsedTags = safeJsonParse(customer.tags, customer.tags);
                if (Array.isArray(parsedTags)) {
                    customer.tags = parsedTags;
                }
                else if (parsedTags !== null && parsedTags !== undefined && parsedTags !== '') {
                    customer.tags = [parsedTags];
                }
                else {
                    customer.tags = [];
                }
            }
            else {
                customer.tags = [];
            }
        }
        return customer;
    }
    /**
     * 构造将 customer_tags 单一真源同步回 customers.tags JSON 列的参数化语句
     * @private
     */
    _buildSyncCustomerTagsJsonStatement(customerId, timestamp) {
        return this.db
            .prepare(`
            UPDATE customers
            SET tags = COALESCE(
                (SELECT json_group_array(tag_name)
                 FROM (
                     SELECT tag_name
                     FROM customer_tags
                     WHERE customer_id = ?
                     ORDER BY created_at ASC, id ASC
                 )),
                '[]'
            ),
            updated_at = ?
            WHERE id = ?
        `)
            .bind(customerId, timestamp, customerId);
    }
    /**
     * 获取客户列表 (分页)
     * @param params 分页和搜索参数
     * @returns 分页结果
     */
    /**
     * 构造客户门店作用域谓词（单一真源）：
     * 使用 SQLite json_each(?) 彻底消除硬截断，同时支持 0123_ primary_store_id 显式门店归属、
     * 活跃订单门店关联与创建人标识三种可见路径。
     * @param {string[]|null} storeIds 允许的门店 ID 列表（null 表示全局）
     * @param {string[]} createdByIdentifiers 允许的创建人标识列表
     * @param {string} alias customers 表别名
     * @returns {{ empty: boolean, clause: string, bindings: any[] }}
     */
    buildScopePredicate(storeIds = null, createdByIdentifiers = [], alias = 'customers') {
        return buildCustomerScopePredicate(storeIds, createdByIdentifiers, alias);
    }

    _buildStoreScopeFilter(storeIds = null, createdByIdentifiers = [], alias = 'customers') {
        return this.buildScopePredicate(storeIds, createdByIdentifiers, alias);
    }

    async list({ page = 1, limit = 20, search = '', storeIds = null, createdByIdentifiers = [] }) {
        if (Array.isArray(storeIds) && storeIds.length === 0 && (!createdByIdentifiers || createdByIdentifiers.length === 0)) {
            return { results: [], total: 0, pages: 0 };
        }
        const { limit: safeLimit, offset } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 20, maxLimit: 100 });
        const trimmedSearch = typeof search === 'string' ? search.trim() : '';
        const scopeFilter = this._buildStoreScopeFilter(storeIds, createdByIdentifiers, 'customers');
        if (scopeFilter.empty) {
            return { results: [], total: 0, pages: 0 };
        }
        const storeFilterClause = scopeFilter.clause;
        const storeBindings = scopeFilter.bindings;

        const executeQuery = async (whereClause, bindings) => {
            const fullWhere = `${whereClause}${storeFilterClause}`;
            const fullBindings = [...bindings, ...storeBindings];
            return Promise.all([
                this.db
                    .prepare(`
                SELECT COUNT(*) as total FROM customers WHERE ${fullWhere}
            `)
                    .bind(...fullBindings)
                    .first(),
                this.db
                    .prepare(`
                SELECT * FROM customers
                WHERE ${fullWhere}
                ORDER BY created_at DESC, id DESC
                LIMIT ? OFFSET ?
            `)
                    .bind(...fullBindings, safeLimit, offset)
                    .all(),
            ]);
        };

        const executeLikeQuery = async () => {
            const term = buildContainsPattern(trimmedSearch);
            return executeQuery(
                `1=1 AND (name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR phone LIKE ? ${LIKE_ESCAPE_CLAUSE} OR company LIKE ? ${LIKE_ESCAPE_CLAUSE})`,
                [term, term, term]
            );
        };

        let countResult;
        let listResult;

        if (trimmedSearch) {
            const hasFts = await checkFtsTable(this.db, 'customers_fts');
            const sanitized = hasFts ? sanitizeFts5Query(trimmedSearch) : '';
            if (hasFts && sanitized) {
                const term = buildContainsPattern(trimmedSearch);
                try {
                    // FTS5 联合 LIKE：兼顾全文索引与中文子串/手机尾号匹配，FTS 异常时自动降级纯 LIKE
                    [countResult, listResult] = await executeQuery(
                        `1=1 AND (rowid IN (SELECT rowid FROM customers_fts WHERE customers_fts MATCH ?) OR name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR phone LIKE ? ${LIKE_ESCAPE_CLAUSE} OR company LIKE ? ${LIKE_ESCAPE_CLAUSE})`,
                        [`"${sanitized}"*`, term, term, term]
                    );
                }
                catch {
                    [countResult, listResult] = await executeLikeQuery();
                }
            }
            else {
                // FTS 不可用或 sanitized 为空（纯符号/保留词如 "---"/"OR"）时直接走 LIKE，绝不丢弃筛选条件
                [countResult, listResult] = await executeLikeQuery();
            }
        }
        else {
            [countResult, listResult] = await executeQuery('1=1', []);
        }

        const results = (listResult?.results || []).map((c) => {
            let tags = [];
            if (c.tags) {
                const parsedTags = safeJsonParse(c.tags, c.tags);
                if (Array.isArray(parsedTags)) {
                    tags = parsedTags;
                }
                else if (parsedTags !== null && parsedTags !== undefined && parsedTags !== '') {
                    tags = [parsedTags];
                }
            }
            return { ...c, tags };
        });
        return {
            results,
            total: countResult?.total ?? 0,
            pages: Math.ceil((countResult?.total ?? 0) / safeLimit),
        };
    }
    /**
     * 客户名称/手机搜索建议（轻量级，仅返回必要字段）
     * @param query 搜索关键词
     * @param limit 最大返回条数
     * @returns 客户建议列表
     */
    async suggest(query, limit = 10, { storeIds = null, createdByIdentifiers = [] } = {}) {
        if (!query || !query.trim())
            return [];
        const scopeFilter = this._buildStoreScopeFilter(storeIds, createdByIdentifiers, 'customers');
        if (scopeFilter.empty)
            return [];
        const term = buildContainsPattern(query.trim());
        const { results } = await this.db
            .prepare(`SELECT id, name, phone, company FROM customers
       WHERE (name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR phone LIKE ? ${LIKE_ESCAPE_CLAUSE} OR company LIKE ? ${LIKE_ESCAPE_CLAUSE})${scopeFilter.clause}
       ORDER BY name ASC LIMIT ?`)
            .bind(term, term, term, ...scopeFilter.bindings, limit)
            .all();
        return results;
    }
    /**
     * 创建客户
     * @param data 客户数据
     * @returns 创建的客户对象
     */
    async create(data) {
        const id = crypto.randomUUID();
        const now = Date.now();
        const normalizedTags = normalizeTagList(data.tags);
        if (normalizedTags.length > MAX_CUSTOMER_TAGS_PER_ATOMIC_BATCH) {
            throw new BadRequestError(`单个客户最多支持 ${MAX_CUSTOMER_TAGS_PER_ATOMIC_BATCH} 个标签`);
        }
        const tags = JSON.stringify(normalizedTags);
        const primaryStoreId =
            typeof data.primaryStoreId === 'string' && data.primaryStoreId.trim()
                ? data.primaryStoreId.trim()
                : null;
        const insertCustomerStmt = this.db
            .prepare(`
            INSERT INTO customers (id, name, phone, company, email, address, tags, remark, created_by, primary_store_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
            .bind(
                id,
                data.name,
                data.phone || '',
                data.company || '',
                data.email || '',
                data.address || '',
                tags,
                data.remark || '',
                data.createdBy || 'admin',
                primaryStoreId,
                now,
                now
            );
        if (normalizedTags.length === 0) {
            await insertCustomerStmt.run();
        }
        else {
            const tagStatements = normalizedTags.map((tagName) => this.db
                .prepare('INSERT OR IGNORE INTO customer_tags (customer_id, tag_name, created_at) VALUES (?, ?, ?)')
                .bind(id, tagName, now));
            if (typeof this.db.batch === 'function') {
                // 单客户主表 + 标签写入恒 <= 91 条语句，严格单次 db.batch 原子提交
                await this.db.batch([insertCustomerStmt, ...tagStatements]);
            }
            else {
                await insertCustomerStmt.run();
                for (const stmt of tagStatements) {
                    await stmt.run();
                }
            }
        }
        return {
            id,
            ...data,
            primaryStoreId,
            primary_store_id: primaryStoreId,
            tags: normalizedTags,
            created_at: now,
            updated_at: now,
        };
    }
    /**
     * 更新客户信息
     * @param id 客户 ID
     * @param data 更新数据
     * @returns 是否成功更新
     */
    async update(id, data) {
        const updateData = {};
        const fields = ['name', 'phone', 'company', 'email', 'address', 'remark'];
        fields.forEach((field) => {
            if (data[field] !== undefined) {
                updateData[field] = data[field];
            }
        });
        const hasTagsUpdate = data.tags !== undefined;
        const normalizedTags = hasTagsUpdate ? normalizeTagList(data.tags) : [];
        if (hasTagsUpdate && normalizedTags.length > MAX_CUSTOMER_TAGS_PER_ATOMIC_BATCH) {
            throw new BadRequestError(`单个客户最多支持 ${MAX_CUSTOMER_TAGS_PER_ATOMIC_BATCH} 个标签`);
        }
        if (hasTagsUpdate) {
            updateData.tags = JSON.stringify(normalizedTags);
        }
        const safeKeys = Object.keys(updateData).filter((k) => ALLOWED_UPDATE_COLUMNS.has(k));
        if (safeKeys.length === 0)
            return false;
        const filteredUpdateData = Object.fromEntries(safeKeys.map((k) => [k, updateData[k]]));
        const now = Date.now();
        filteredUpdateData.updated_at = now;
        const { clause, values } = buildSetClause(filteredUpdateData);
        if (!hasTagsUpdate) {
            const result = await this.db
                .prepare(`
            UPDATE customers SET ${clause} WHERE id = ?
        `)
                .bind(...values, id)
                .run();
            if (hasChanges(result))
                return true;
            const existing = await this.db.prepare('SELECT id FROM customers WHERE id = ?').bind(id).first();
            return Boolean(existing);
        }
        const existing = await this.db.prepare('SELECT id FROM customers WHERE id = ?').bind(id).first();
        if (!existing)
            return false;
        const statements = [
            this.db
                .prepare(`
            UPDATE customers SET ${clause} WHERE id = ?
        `)
                .bind(...values, id),
            this.db.prepare('DELETE FROM customer_tags WHERE customer_id = ?').bind(id),
            ...normalizedTags.map((tagName) => this.db
                .prepare('INSERT OR IGNORE INTO customer_tags (customer_id, tag_name, created_at) VALUES (?, ?, ?)')
                .bind(id, tagName, now)),
        ];
        if (typeof this.db.batch === 'function') {
            // 主表更新 + 清旧标签 + 插新标签恒 <= 92 条语句，严格单次 db.batch 原子提交
            await this.db.batch(statements);
        }
        else {
            for (const stmt of statements) {
                await stmt.run();
            }
        }
        return true;
    }
    /**
     * 删除客户
     * @param id 客户 ID
     * @returns 是否成功删除
     */
    async delete(id) {
        const result = await this.db
            .prepare(`
            DELETE FROM customers WHERE id = ?
        `)
            .bind(id)
            .run();
        return hasChanges(result);
    }
    /**
     * 检查是否有关联订单（含已归档订单，用于物理删除前防止触发 orders 外键约束崩溃）
     * @param id 客户 ID
     * @returns 是否有订单
     */
    async hasOrders(id) {
        const result = await this.db
            .prepare(`
            SELECT COUNT(*) as count FROM orders WHERE customer_id = ?
        `)
            .bind(id)
            .first();
        return (result?.count ?? 0) > 0;
    }
    /**
     * 检查客户是否在允许门店之外拥有活跃订单或归属门店（防止门店店长篡改/删除跨店共享客户）
     * @param {string} id 客户 ID
     * @param {string[]} allowedStoreIds 允许的门店 ID 列表
     * @returns {Promise<boolean>}
     */
    async isSharedOutsideStores(id, allowedStoreIds = []) {
        const scopedStores = [
            ...new Set((allowedStoreIds || []).map((v) => String(v || '').trim()).filter(Boolean)),
        ];
        if (scopedStores.length === 0) {
            return true;
        }
        const storesJson = JSON.stringify(scopedStores);
        const hit = await this.db
            .prepare(`
            SELECT 1 AS hit FROM orders o
            WHERE o.customer_id = ?
              AND o.archived_at IS NULL
              AND o.store_id IS NOT NULL
              AND o.store_id != ''
              AND o.store_id NOT IN (SELECT value FROM json_each(?))
            LIMIT 1
        `)
            .bind(id, storesJson)
            .first();
        if (hit)
            return true;
        const primaryHit = await this.db
            .prepare(`
            SELECT 1 AS hit FROM customers c
            WHERE c.id = ?
              AND c.primary_store_id IS NOT NULL
              AND c.primary_store_id != ''
              AND c.primary_store_id NOT IN (SELECT value FROM json_each(?))
            LIMIT 1
        `)
            .bind(id, storesJson)
            .first();
        return Boolean(primaryHit);
    }
    /**
     * 获取客户订单统计（支持门店作用域下推，严禁跨门店汇总泄露）
     * @param id 客户 ID
     * @param options 作用域选项
     * @returns 订单统计数据
     */
    async getOrderStats(id, { storeIds = null } = {}) {
        const hasStoreScope = Array.isArray(storeIds);
        const scopedStores = hasStoreScope
            ? [...new Set(storeIds.map((v) => String(v || '').trim()).filter(Boolean))]
            : null;
        if (hasStoreScope && scopedStores.length === 0) {
            return {
                orderCount: 0,
                firstOrderAt: null,
                lastOrderAt: null,
                recencyDays: null,
            };
        }
        const storeClause = hasStoreScope
            ? ' AND o.store_id IN (SELECT value FROM json_each(?))'
            : '';
        const bindings = hasStoreScope ? [id, JSON.stringify(scopedStores)] : [id];
        const stats = await this.db
            .prepare(`
          SELECT
            COUNT(o.id) AS order_count,
            MIN(o.created_at) AS first_order_at,
            MAX(o.created_at) AS last_order_at
          FROM orders o
          WHERE o.archived_at IS NULL AND o.customer_id = ?${storeClause}
        `)
            .bind(...bindings)
            .first();
        const now = Date.now();
        const lastOrderAt = stats?.last_order_at || null;
        const recencyDays = lastOrderAt ? Math.floor((now - lastOrderAt) / MS_PER_DAY) : null;
        return {
            orderCount: stats?.order_count || 0,
            firstOrderAt: stats?.first_order_at || null,
            lastOrderAt: lastOrderAt,
            recencyDays,
        };
    }
    /**
     * 获取客户最常订购的商品（支持门店作用域下推）
     * @param id 客户 ID
     * @param limit 返回数量限制
     * @param options 作用域选项
     * @returns 常用商品列表
     */
    async getFavoriteProducts(id, limit = 5, { storeIds = null } = {}) {
        const hasStoreScope = Array.isArray(storeIds);
        const scopedStores = hasStoreScope
            ? [...new Set(storeIds.map((v) => String(v || '').trim()).filter(Boolean))]
            : null;
        if (hasStoreScope && scopedStores.length === 0) {
            return [];
        }
        const storeClause = hasStoreScope
            ? ' AND o.store_id IN (SELECT value FROM json_each(?))'
            : '';
        const bindings = hasStoreScope ? [id, JSON.stringify(scopedStores), limit] : [id, limit];
        const { results } = await this.db
            .prepare(`
          SELECT
            o.product_id,
            o.summary_name AS product_name,
            COUNT(*) AS order_count
          FROM orders o
          WHERE o.archived_at IS NULL AND o.customer_id = ? AND o.product_id IS NOT NULL${storeClause}
          GROUP BY o.product_id
          ORDER BY order_count DESC
          LIMIT ?
        `)
            .bind(...bindings)
            .all();
        return (results || []).map((r) => ({
            productId: r.product_id,
            productName: r.product_name || '',
            orderCount: r.order_count,
        }));
    }
    /**
     * RFM 分段：根据客户订单数据自动分类（支持门店作用域下推）
     * @param id 客户 ID
     * @param options 作用域选项
     * @returns RFM 数据和分段标签
     */
    async getRfmSegment(id, { storeIds = null } = {}) {
        const stats = await this.getOrderStats(id, { storeIds });
        const { orderCount, recencyDays } = stats;
        const segment = classifyRfmSegment(orderCount, recencyDays);
        return {
            ...stats,
            segment,
        };
    }
    /**
     * 批量获取多个客户的 RFM 分段（用于列表与导出展示，支持门店作用域下推）
     * @param ids 客户 ID 列表
     * @param options 作用域选项
     * @returns 客户 ID 到 RFM 数据的映射
     */
    async getBatchRfmSegments(ids, { storeIds = null } = {}) {
        if (!ids.length)
            return new Map();
        const hasStoreScope = Array.isArray(storeIds);
        const scopedStores = hasStoreScope
            ? [...new Set(storeIds.map((v) => String(v || '').trim()).filter(Boolean))]
            : null;
        if (hasStoreScope && scopedStores.length === 0) {
            const emptyMap = new Map();
            for (const id of ids) {
                emptyMap.set(id, { segment: 'new', orderCount: 0, lastOrderAt: null, recencyDays: null });
            }
            return emptyMap;
        }
        const storesJson = hasStoreScope ? JSON.stringify(scopedStores) : null;
        const joinStoreClause = hasStoreScope
            ? ' AND o.store_id IN (SELECT value FROM json_each(?))'
            : '';
        // 分块查询，避免超出 D1 绑定参数上限（留足余量给门店 JSON 参数）
        const results = [];
        for (const idChunk of chunkArray(ids, SAFE_D1_IN_CHUNK_SIZE)) {
            const placeholders = idChunk.map(() => '?').join(',');
            const bindings = hasStoreScope ? [storesJson, ...idChunk] : [...idChunk];
            const { results: chunkResults } = await this.db
                .prepare(`
          SELECT
            c.id AS customer_id,
            COUNT(o.id) AS order_count,
            MAX(o.created_at) AS last_order_at
          FROM customers c
          LEFT JOIN orders o ON o.customer_id = c.id AND o.archived_at IS NULL${joinStoreClause}
          WHERE c.id IN (${placeholders})
          GROUP BY c.id
        `)
                .bind(...bindings)
                .all();
            results.push(...(chunkResults || []));
        }
        const now = Date.now();
        const segmentMap = new Map();
        for (const row of results) {
            const orderCount = row.order_count || 0;
            const lastOrderAt = row.last_order_at || null;
            const recencyDays = lastOrderAt ? Math.floor((now - lastOrderAt) / MS_PER_DAY) : null;
            const segment = classifyRfmSegment(orderCount, recencyDays);
            segmentMap.set(row.customer_id, { segment, orderCount, lastOrderAt, recencyDays });
        }
        // 确保所有请求的 ID 都有结果
        for (const id of ids) {
            if (!segmentMap.has(id)) {
                segmentMap.set(id, { segment: 'new', orderCount: 0, lastOrderAt: null, recencyDays: null });
            }
        }
        return segmentMap;
    }
    // ========================================
    // 标签管理 (Tags CRUD)
    // ========================================
    /**
     * 获取客户的所有标签
     * @param customerId 客户 ID
     * @returns 标签列表
     */
    async getTags(customerId) {
        const { results } = await this.db
            .prepare('SELECT id, tag_name, created_at FROM customer_tags WHERE customer_id = ? ORDER BY created_at DESC')
            .bind(customerId)
            .all();
        return results.map((r) => ({ id: r.id, name: r.tag_name, createdAt: r.created_at }));
    }
    /**
     * 添加标签（以 customer_tags 为单一真源，同 batch 同步 customers.tags）
     * @param customerId 客户 ID
     * @param tagName 标签名称
     * @returns 新标签，已存在时返回 null
     */
    async addTag(customerId, tagName) {
        const normalizedTag = String(tagName ?? '').trim();
        if (!normalizedTag)
            return null;
        const now = Date.now();
        const insertStmt = this.db
            .prepare('INSERT OR IGNORE INTO customer_tags (customer_id, tag_name, created_at) VALUES (?, ?, ?)')
            .bind(customerId, normalizedTag, now);
        const syncStmt = this._buildSyncCustomerTagsJsonStatement(customerId, now);
        if (typeof this.db.batch === 'function') {
            const batchResults = await this.db.batch([insertStmt, syncStmt]);
            if (!hasChanges(batchResults?.[0])) {
                return null;
            }
            return { customer_id: customerId, tag_name: normalizedTag, created_at: now };
        }
        try {
            const result = await insertStmt.run();
            await syncStmt.run();
            if (!hasChanges(result)) {
                return null;
            }
            return { customer_id: customerId, tag_name: normalizedTag, created_at: now };
        }
        catch (e) {
            if (isUniqueConstraintError(e))
                return null;
            throw e;
        }
    }
    /**
     * 批量为客户添加标签（以 customer_tags INSERT OR IGNORE 消除并发覆盖写，并同 batch 同步 customers.tags）
     * @param customerIds 客户 ID 列表
     * @param tagName 标签名称
     * @returns 实际新增标签的客户数量
     */
    async addTagBatch(customerIds = [], tagName = '') {
        const normalizedTag = String(tagName ?? '').trim();
        const uniqueIds = [...new Set((Array.isArray(customerIds) ? customerIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
        if (!normalizedTag || uniqueIds.length === 0) {
            return { count: 0 };
        }
        const existingIds = [];
        for (const idChunk of chunkArray(uniqueIds, SAFE_D1_IN_CHUNK_SIZE)) {
            const placeholders = idChunk.map(() => '?').join(',');
            const { results } = await this.db
                .prepare(`SELECT id FROM customers WHERE id IN (${placeholders})`)
                .bind(...idChunk)
                .all();
            for (const row of results || []) {
                if (row?.id)
                    existingIds.push(row.id);
            }
        }
        if (existingIds.length === 0) {
            return { count: 0 };
        }
        const now = Date.now();
        let addedCount = 0;
        // 每客户 2 条语句打包进同一批次（最多 50 客户 = 100 语句），避免跨 batch 拆裂单客户同步
        for (const customerChunk of chunkArray(existingIds, SAFE_D1_TAG_PAIR_BATCH_CUSTOMERS)) {
            const statements = [];
            for (const customerId of customerChunk) {
                statements.push(this.db
                    .prepare('INSERT OR IGNORE INTO customer_tags (customer_id, tag_name, created_at) VALUES (?, ?, ?)')
                    .bind(customerId, normalizedTag, now), this._buildSyncCustomerTagsJsonStatement(customerId, now));
            }
            if (typeof this.db.batch === 'function') {
                const batchResults = await this.db.batch(statements);
                for (let idx = 0; idx < statements.length; idx += 2) {
                    if (hasChanges(batchResults?.[idx])) {
                        addedCount += 1;
                    }
                }
            }
            else {
                for (let idx = 0; idx < statements.length; idx += 2) {
                    const insertRes = await statements[idx].run();
                    await statements[idx + 1].run();
                    if (hasChanges(insertRes)) {
                        addedCount += 1;
                    }
                }
            }
        }
        return { count: addedCount };
    }
    /**
     * 删除标签（以 customer_tags 为单一真源，同 batch 同步 customers.tags）
     * @param customerId 客户 ID
     * @param tagName 标签名称
     * @returns 是否成功删除
     */
    async removeTag(customerId, tagName) {
        const now = Date.now();
        const deleteStmt = this.db
            .prepare('DELETE FROM customer_tags WHERE customer_id = ? AND tag_name = ?')
            .bind(customerId, tagName);
        const syncStmt = this._buildSyncCustomerTagsJsonStatement(customerId, now);
        if (typeof this.db.batch === 'function') {
            const batchResults = await this.db.batch([deleteStmt, syncStmt]);
            return Number(batchResults?.[0]?.meta?.changes || 0) > 0;
        }
        const result = await deleteStmt.run();
        await syncStmt.run();
        return Number(result?.meta?.changes || 0) > 0;
    }
    /**
     * 获取所有客户使用过的标签列表（去重）
     * @returns 标签列表（含使用次数）
     */
    async getAllTags({ storeIds = null, createdByIdentifiers = [] } = {}) {
        if (!Array.isArray(storeIds)) {
            const { results } = await this.db
                .prepare('SELECT DISTINCT tag_name, COUNT(*) as usage_count FROM customer_tags GROUP BY tag_name ORDER BY usage_count DESC')
                .all();
            return results.map((r) => ({ name: r.tag_name, usageCount: r.usage_count }));
        }
        const scopeFilter = this._buildStoreScopeFilter(storeIds, createdByIdentifiers, 'c');
        if (scopeFilter.empty)
            return [];
        const { results } = await this.db
            .prepare(`SELECT ct.tag_name, COUNT(*) as usage_count
             FROM customer_tags ct
             JOIN customers c ON c.id = ct.customer_id
             WHERE 1=1${scopeFilter.clause}
             GROUP BY ct.tag_name
             ORDER BY usage_count DESC`)
            .bind(...scopeFilter.bindings)
            .all();
        return results.map((r) => ({ name: r.tag_name, usageCount: r.usage_count }));
    }
    // ========================================
    // 沟通记录 (Communications)
    // ========================================
    /**
     * 获取客户沟通记录（分页）
     * @param customerId 客户 ID
     * @param params 分页参数
     * @returns 分页结果
     */
    async getCommunications(customerId, { page = 1, limit = 20, storeIds = null, actorIdentifiers = [] } = {}) {
        const { limit: safeLimit, offset } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 20, maxLimit: 100 });
        const hasStoreScope = Array.isArray(storeIds);
        const scopedStores = hasStoreScope
            ? [...new Set(storeIds.map((v) => String(v || '').trim()).filter(Boolean))]
            : [];
        const actors = [
            ...new Set((actorIdentifiers || []).map((v) => String(v || '').trim()).filter(Boolean)),
        ];
        if (hasStoreScope && scopedStores.length === 0 && actors.length === 0) {
            return { results: [], total: 0 };
        }
        let scopeClause = '';
        const scopeBindings = [];
        if (hasStoreScope) {
            const clauses = ['store_id IS NULL'];
            if (scopedStores.length > 0) {
                clauses.push('store_id IN (SELECT value FROM json_each(?))');
                scopeBindings.push(JSON.stringify(scopedStores));
            }
            if (actors.length > 0) {
                clauses.push('created_by IN (SELECT value FROM json_each(?))');
                scopeBindings.push(JSON.stringify(actors));
            }
            scopeClause = ` AND (${clauses.join(' OR ')})`;
        }
        const [countResult, listResult] = await Promise.all([
            this.db
                .prepare(`SELECT COUNT(*) as total FROM customer_communications WHERE customer_id = ?${scopeClause}`)
                .bind(customerId, ...scopeBindings)
                .first(),
            this.db
                .prepare(`SELECT * FROM customer_communications WHERE customer_id = ?${scopeClause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
                .bind(customerId, ...scopeBindings, safeLimit, offset)
                .all(),
        ]);
        return {
            results: listResult?.results || [],
            total: countResult?.total ?? 0,
        };
    }
    /**
     * 按客户与记录 ID 查找沟通记录（用于校验归属与区分 403/404）
     */
    async findCommunicationById(customerId, id) {
        return (
            (await this.db
                .prepare('SELECT * FROM customer_communications WHERE id = ? AND customer_id = ? LIMIT 1')
                .bind(id, customerId)
                .first()) || null
        );
    }
    /**
     * 添加沟通记录（写入 0123_ store_id 用于门店级权限隔离）
     * @param customerId 客户 ID
     * @param type 记录类型
     * @param content 记录内容
     * @param createdBy 创建人
     * @param options 附加门店上下文
     * @returns 新记录
     */
    async addCommunication(customerId, type, content, createdBy, { storeId = null } = {}) {
        const id = crypto.randomUUID();
        const now = Date.now();
        const normalizedStoreId =
            typeof storeId === 'string' && storeId.trim() ? storeId.trim() : null;
        await this.db
            .prepare('INSERT INTO customer_communications (id, customer_id, type, content, created_at, created_by, store_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .bind(id, customerId, type, content, now, createdBy || null, normalizedStoreId)
            .run();
        return {
            id,
            customer_id: customerId,
            type,
            content,
            created_at: now,
            created_by: createdBy || null,
            store_id: normalizedStoreId,
        };
    }
    /**
     * 删除沟通记录
     * @param id 记录 ID
     * @returns 是否成功删除
     */
    async deleteCommunication(id) {
        const result = await this.db
            .prepare('DELETE FROM customer_communications WHERE id = ?')
            .bind(id)
            .run();
        return hasChanges(result);
    }

    /**
     * 删除指定客户的沟通记录（范围约束：记录必须属于该客户，门店视角下必须归属管辖门店或本人录入）
     * @param customerId 客户 ID
     * @param id 沟通记录 ID
     * @param options 门店与操作人范围约束
     * @returns 是否成功删除
     */
    async deleteCommunicationScoped(customerId, id, { storeIds = null, actorIdentifiers = [] } = {}) {
        if (!Array.isArray(storeIds)) {
            const result = await this.db
                .prepare('DELETE FROM customer_communications WHERE id = ? AND customer_id = ?')
                .bind(id, customerId)
                .run();
            return hasChanges(result);
        }
        const scopedStores = [
            ...new Set(storeIds.map((v) => String(v || '').trim()).filter(Boolean)),
        ];
        const actors = [
            ...new Set((actorIdentifiers || []).map((v) => String(v || '').trim()).filter(Boolean)),
        ];
        if (scopedStores.length === 0 && actors.length === 0) {
            return false;
        }
        const clauses = [];
        const bindings = [id, customerId];
        if (scopedStores.length > 0) {
            clauses.push('store_id IN (SELECT value FROM json_each(?))');
            bindings.push(JSON.stringify(scopedStores));
        }
        if (actors.length > 0) {
            clauses.push('(store_id IS NULL AND created_by IN (SELECT value FROM json_each(?)))');
            bindings.push(JSON.stringify(actors));
        }
        const result = await this.db
            .prepare(
                `DELETE FROM customer_communications WHERE id = ? AND customer_id = ? AND (${clauses.join(' OR ')})`
            )
            .bind(...bindings)
            .run();
        return hasChanges(result);
    }
}
