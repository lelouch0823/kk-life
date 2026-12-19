import { parseRepoPagination } from '../api/utils/pagination.js';
import { parseJsonArray, parseJsonObject } from '../api/utils/json.js';
import { buildSetClause } from '../api/utils/sql.js';
import { hasChanges } from '../api/utils/result.js';
import { generateId } from '../api/utils/id.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
import { execute, query, queryFirst } from '../lib/db/query.js';
import { checkFtsTable, sanitizeFts5Query } from '../api/utils/fts.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { ProductProjectionRepository } from './ProductProjectionRepository.js';
import { normalizeLookupToken } from '../../shared/utils/upstream-code-normalizer.js';
import {
    expandStaticCategoryTokens,
    matchSellableCategoriesByKeyword,
    NON_SELLABLE_CATEGORY_IDS,
    NON_SELLABLE_CATEGORY_NAMES,
    SALES_RECOMMENDED_CATEGORY_TIERS,
    SALES_RECOMMENDED_DEFAULT_WEIGHT,
    SALES_RECOMMENDED_MAJOR_WEIGHTS,
    SELLABLE_CATEGORY_TREE,
} from '../../shared/utils/category-taxonomy.js';
import {
    isPinyinCandidateQuery,
    matchTextWithPinyin,
    sanitizePinyinInput,
} from '../../shared/utils/pinyin-match.js';

const OPTIONAL_TABLE_FALSE_TTL_MS = 30_000;
const optionalTableCacheByDb = new WeakMap();
const projectionSalesColumnsCacheByDb = new WeakMap();
export class ProductRepository {
    /** 商品生命周期状态常量 */
    static VALID_STATUSES = Object.freeze(['active', 'archived']);
    static PRODUCT_SORT_FIELDS = Object.freeze({
        price: 'price',
        stock: 'available_quantity',
        updatedAt: 'p.updated_at',
        name: 'p.name COLLATE NOCASE',
    });
    db;
    _pinyinMatchCache;
    _pinyinMatchInFlight;
    _populatedCategoriesPromise;
    constructor(db) {
        this.db = db;
        this._pinyinMatchCache = new Map();
        this._pinyinMatchInFlight = new Map();
        this._populatedCategoriesPromise = null;
    }
    /**
     * 针对拼音/中拼混合检索词，在有界活跃商品集（LIMIT 4000）与在售品类树中执行精准连续拼音召回，
     * 单次请求内经实例级短表缓存复用（上限 8 条），避免同请求内列表/计数/分面重复扫描。
     */
    async _resolvePinyinRecall(rawSearch, { status = 'active' } = {}) {
        const cleaned = sanitizePinyinInput(rawSearch);
        if (!cleaned || !isPinyinCandidateQuery(cleaned)) {
            return { productIds: [], categoryNames: [], categoryIds: [] };
        }
        const cacheKey = `${status || 'any'}::${cleaned.toLowerCase()}`;
        if (this._pinyinMatchCache.has(cacheKey)) {
            return this._pinyinMatchCache.get(cacheKey);
        }
        if (this._pinyinMatchInFlight.has(cacheKey)) {
            return this._pinyinMatchInFlight.get(cacheKey);
        }

        const pending = (async () => {
            // 1. 匹配在售一二级品类（支持如 tp -> 深盘与汤盘、lz -> 香氛蜡烛与补充装）
            const matchedCatTokens = [];
            for (const group of SELLABLE_CATEGORY_TREE) {
                if (matchTextWithPinyin(group.name, cleaned).matched) {
                    matchedCatTokens.push(group.name);
                }
                for (const child of group.children || []) {
                    if (matchTextWithPinyin(child.name, cleaned).matched) {
                        matchedCatTokens.push(child.name);
                    }
                }
            }
            const expandedCats =
                matchedCatTokens.length > 0
                    ? expandStaticCategoryTokens(matchedCatTokens)
                    : { names: [], ids: [] };

            // 2. 有界活跃商品投影扫描（仅取 5 个短文本列，严格加硬 LIMIT 4000）
            const scoredIds = [];
            if (this.db && typeof this.db.prepare === 'function') {
                try {
                    const statusCondition =
                        status === 'active'
                            ? 'pp.active_variant_count > 0'
                            : status === 'archived'
                              ? 'COALESCE(pp.active_variant_count, 0) = 0'
                              : '1=1';
                    const { results: candidateRows = [] } = await this.db
                        .prepare(
                            `SELECT p.id, p.name, p.brand, p.series, p.category
                             FROM products p
                             LEFT JOIN product_projection pp ON pp.product_id = p.id
                             WHERE ${statusCondition}
                             LIMIT 4000`
                        )
                        .all();

                    const tokens = cleaned.split(/\s+/).filter(Boolean);
                    for (const row of candidateRows) {
                        if (!row?.id) continue;
                        const nameMatch = matchTextWithPinyin(row.name || '', cleaned);
                        if (nameMatch.matched) {
                            scoredIds.push({ id: row.id, score: nameMatch.score + 20 });
                            continue;
                        }
                        const catMatch = matchTextWithPinyin(row.category || '', cleaned);
                        if (catMatch.matched) {
                            scoredIds.push({ id: row.id, score: catMatch.score });
                            continue;
                        }
                        if (tokens.length >= 2) {
                            const combined = `${row.name || ''} ${row.brand || ''} ${row.series || ''} ${row.category || ''}`;
                            const combinedMatch = matchTextWithPinyin(combined, cleaned);
                            if (combinedMatch.matched) {
                                scoredIds.push({ id: row.id, score: combinedMatch.score });
                            }
                        }
                    }
                }
                catch {
                    // 极简 mock DB 或表缺失时优雅降级，不影响主 SQL LIKE / FTS5 查询
                }
            }

            scoredIds.sort((a, b) => b.score - a.score);
            const maxIds = cleaned.replace(/\s+/g, '').length <= 1 ? 250 : 2000;
            const resolved = {
                productIds: scoredIds.slice(0, maxIds).map((item) => item.id),
                categoryNames: expandedCats.names,
                categoryIds: expandedCats.ids,
            };
            if (this._pinyinMatchCache.size >= 8) {
                this._pinyinMatchCache.clear();
            }
            this._pinyinMatchCache.set(cacheKey, resolved);
            return resolved;
        })().finally(() => {
            this._pinyinMatchInFlight.delete(cacheKey);
        });
        this._pinyinMatchInFlight.set(cacheKey, pending);
        return pending;
    }
    async _hasOptionalTable(tableName) {
        if (!this.db || typeof this.db !== 'object' || typeof this.db.prepare !== 'function') {
            return false;
        }
        const now = Date.now();
        let perDbCache = optionalTableCacheByDb.get(this.db);
        if (!perDbCache) {
            perDbCache = new Map();
            optionalTableCacheByDb.set(this.db, perDbCache);
        }
        const cached = perDbCache.get(tableName);
        if (cached) {
            if (cached.exists || cached.expiresAt > now) {
                return cached.exists;
            }
            perDbCache.delete(tableName);
        }
        try {
            const row = await this.db
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
                .bind(tableName)
                .first();
            const exists = Boolean(row);
            perDbCache.set(tableName, {
                exists,
                expiresAt: exists ? Infinity : now + OPTIONAL_TABLE_FALSE_TTL_MS,
            });
            return exists;
        }
        catch {
            // 瞬态 D1 异常不写入 false 缓存，防止永久降级
            return false;
        }
    }
    async _hasProjectionSalesColumns() {
        if (!this.db || typeof this.db !== 'object' || typeof this.db.prepare !== 'function') {
            return false;
        }
        if (projectionSalesColumnsCacheByDb.get(this.db) === true) {
            return true;
        }
        try {
            await this.db
                .prepare('SELECT is_boutique_vm, recommended_weight FROM product_projection LIMIT 0')
                .all();
            projectionSalesColumnsCacheByDb.set(this.db, true);
            return true;
        }
        catch {
            // 瞬态 D1 异常或尚未执行 0127 迁移时返回 false，且不写入 false 缓存
            return false;
        }
    }
    static PRODUCT_CURRENCY_SET = new Set(['CNY', 'USD', 'EUR', 'GBP', 'JPY']);
    normalizeCurrency(value, { allowEmpty = true } = {}) {
        const normalized = String(value ?? '').trim().toUpperCase();
        if (!normalized)
            return allowEmpty ? 'CNY' : null;
        if (!ProductRepository.PRODUCT_CURRENCY_SET.has(normalized)) {
            return null;
        }
        return normalized;
    }
    /**
     * @deprecated 使用 product_projection 表替代，保留用于数据验证
     */
    _variantAggregateCTE() {
        return `
            WITH variant_agg AS (
                SELECT
                    pv.product_id,
                    MIN(CASE WHEN pv.status = 'active' THEN price END) AS min_price,
                    MIN(CASE WHEN pv.status = 'active' THEN COALESCE(cost_price, 0) END) AS min_cost_price,
                    SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.on_hand, pv.stock_quantity, 0) ELSE 0 END) AS total_stock_quantity,
                    SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.available, pv.stock_quantity, 0) ELSE 0 END) AS total_available_quantity,
                    MIN(CASE WHEN pv.status = 'active' THEN COALESCE(alert_threshold, 10) END) AS min_alert_threshold,
                    SUM(CASE WHEN pv.status = 'active' THEN 1 ELSE 0 END) AS active_variant_count
                FROM product_variants pv
                LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
                GROUP BY pv.product_id
            )
        `;
    }
    /**
     * 使用 product_projection 表的 SELECT SQL（O(1) 查找替代 O(M) 全表 GROUP BY）
     */
    _productSelectSQL(whereClause = '1=1') {
        return `
            SELECT
                p.*,
                COALESCE(pp.min_price, 0) AS price,
                COALESCE(pp.min_cost_price, 0) AS cost_price,
                COALESCE(pp.total_stock, 0) AS stock_quantity,
                COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available_quantity,
                COALESCE(pp.min_alert_threshold, 10) AS alert_threshold,
                CASE
                    WHEN COALESCE(pp.active_variant_count, 0) > 0 THEN 'active'
                    ELSE 'archived'
                END AS status
            FROM products p
            LEFT JOIN product_projection pp ON pp.product_id = p.id
            WHERE ${whereClause}
        `;
    }
    _productCountSQL(whereClause = '1=1') {
        return `
            SELECT COUNT(*) as total
            FROM products p
            LEFT JOIN product_projection pp ON pp.product_id = p.id
            WHERE ${whereClause}
        `;
    }
    async _hasPopulatedCategoriesTable() {
        if (this._populatedCategoriesPromise) {
            return this._populatedCategoriesPromise;
        }
        const checkPromise = (async () => {
            const hasTable = await this._hasOptionalTable('categories');
            if (!hasTable) return false;
            try {
                const row = await queryFirst(
                    this.db,
                    'SELECT 1 AS ok FROM categories LIMIT 1',
                    [],
                    { label: 'product.filter.categories_non_empty' }
                );
                return Boolean(row);
            }
            catch {
                // 瞬态异常不写入实例级缓存，下次调用允许重试
                this._populatedCategoriesPromise = null;
                return false;
            }
        })();
        this._populatedCategoriesPromise = checkPromise;
        return checkPromise;
    }
    async buildProductFilterClause(filters = {}, { omit = [] } = {}) {
        const clauses = [];
        const params = [];
        if (filters.status && !omit.includes('status')) {
            if (filters.status === 'active') {
                clauses.push('pp.active_variant_count > 0');
            }
            else if (filters.status === 'archived') {
                clauses.push('COALESCE(pp.active_variant_count, 0) = 0');
            }
        }
        if (filters.excludeBoutiqueVm && !omit.includes('excludeBoutiqueVm')) {
            if (await this._hasProjectionSalesColumns()) {
                if (filters.status === 'active' && !omit.includes('status')) {
                    clauses.push('pp.is_boutique_vm = 0');
                }
                else {
                    clauses.push('COALESCE(pp.is_boutique_vm, 0) = 0');
                }
            }
            else {
                const [hasPopulatedCategories, hasProductCategories] = await Promise.all([
                    this._hasPopulatedCategoriesTable(),
                    this._hasOptionalTable('product_categories'),
                ]);
                const excludedSeedJson = JSON.stringify([
                    ...new Set([...NON_SELLABLE_CATEGORY_IDS, ...NON_SELLABLE_CATEGORY_NAMES]),
                ]);

                if (hasPopulatedCategories) {
                    const vmTreeCte = `WITH RECURSIVE
                        vm_seed(val) AS (SELECT value FROM json_each(?)),
                        vm_tree(id, name) AS (
                            SELECT val, val FROM vm_seed
                            UNION
                            SELECT c.id, c.name FROM categories c JOIN vm_seed s ON (c.id = s.val OR c.name = s.val)
                            UNION
                            SELECT child.id, child.name FROM categories child JOIN vm_tree parent ON child.parent_id = parent.id
                        )`;
                    // 使用非相关 IN (WITH RECURSIVE ...) 让 SQLite 仅物化一次排除树，避免逐行重算递归 CTE
                    clauses.push(
                        `(p.category IS NULL OR p.category NOT IN (${vmTreeCte} SELECT name FROM vm_tree))`
                    );
                    params.push(excludedSeedJson);
                    if (hasProductCategories) {
                        clauses.push(
                            `NOT EXISTS (
                                SELECT 1 FROM product_categories pc_ex
                                WHERE pc_ex.product_id = p.id
                                  AND pc_ex.category_id IN (${vmTreeCte} SELECT id FROM vm_tree)
                            )`
                        );
                        params.push(excludedSeedJson);
                    }
                }
                else {
                    clauses.push(
                        '(p.category IS NULL OR p.category NOT IN (SELECT value FROM json_each(?)))'
                    );
                    params.push(JSON.stringify(NON_SELLABLE_CATEGORY_NAMES));
                    if (hasProductCategories) {
                        clauses.push(
                            'NOT EXISTS (SELECT 1 FROM product_categories pc_ex WHERE pc_ex.product_id = p.id AND pc_ex.category_id IN (SELECT value FROM json_each(?)))'
                        );
                        params.push(JSON.stringify(NON_SELLABLE_CATEGORY_IDS));
                    }
                }
            }
        }
        const normalizeList = (single, multi, maxItems = 30) => {
            const values = [];
            if (Array.isArray(multi)) {
                for (const item of multi) {
                    const trimmed = String(item ?? '').trim();
                    if (trimmed) values.push(trimmed);
                }
            }
            if (Array.isArray(single)) {
                for (const item of single) {
                    const trimmed = String(item ?? '').trim();
                    if (trimmed) values.push(trimmed);
                }
            } else if (single !== undefined && single !== null && String(single).trim() !== '') {
                values.push(String(single).trim());
            }
            return [...new Set(values)].slice(0, maxItems);
        };
        const categories = normalizeList(filters.category, filters.categories, 100);
        if (categories.length > 0 && !omit.includes('category')) {
            const staticProbe = expandStaticCategoryTokens(categories);
            const shouldExpandHierarchy =
                staticProbe.recognized || categories.some((token) => token.startsWith('cat_'));

            if (shouldExpandHierarchy) {
                const [hasPopulatedCategories, hasProductCategoriesTable] = await Promise.all([
                    this._hasPopulatedCategoriesTable(),
                    this._hasOptionalTable('product_categories'),
                ]);

                if (hasPopulatedCategories) {
                    // 同时注入权威静态展开结果，保证即使 categories 表部分缺失或混有自定义品类也 100% 精准展开；
                    // 使用非相关 IN (WITH RECURSIVE ...) 仅物化一次分类子树，仅占 1~2 个绑定参数且消除逐行重算瓶颈
                    const categorySeedJson = JSON.stringify([
                        ...new Set([...categories, ...staticProbe.names, ...staticProbe.ids]),
                    ]);
                    const catTreeCte = `WITH RECURSIVE
                        cat_seed(val) AS (SELECT value FROM json_each(?)),
                        cat_sub(id, name) AS (
                            SELECT val, val FROM cat_seed
                            UNION
                            SELECT c.id, c.name FROM categories c JOIN cat_seed s ON (c.id = s.val OR c.name = s.val)
                            UNION
                            SELECT child.id, child.name FROM categories child JOIN cat_sub s ON child.parent_id = s.id
                        )`;
                    if (hasProductCategoriesTable) {
                        clauses.push(
                            `(p.category IN (${catTreeCte} SELECT name FROM cat_sub) OR EXISTS (
                                SELECT 1 FROM product_categories pc
                                WHERE pc.product_id = p.id
                                  AND pc.category_id IN (${catTreeCte} SELECT id FROM cat_sub)
                            ))`
                        );
                        params.push(categorySeedJson, categorySeedJson);
                    }
                    else {
                        clauses.push(`p.category IN (${catTreeCte} SELECT name FROM cat_sub)`);
                        params.push(categorySeedJson);
                    }
                }
                else {
                    // 无 categories 表或空表时回退静态权威分类树，同样使用 json_each(?) 压缩为 1~2 个绑定参数
                    const targetNames = staticProbe.names.length > 0 ? staticProbe.names : categories;
                    const targetIds = staticProbe.ids;
                    if (hasProductCategoriesTable && targetIds.length > 0) {
                        clauses.push(
                            '(p.category IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM product_categories pc WHERE pc.product_id = p.id AND pc.category_id IN (SELECT value FROM json_each(?))))'
                        );
                        params.push(JSON.stringify(targetNames), JSON.stringify(targetIds));
                    }
                    else {
                        clauses.push('p.category IN (SELECT value FROM json_each(?))');
                        params.push(JSON.stringify(targetNames));
                    }
                }
            }
            else if (categories.length === 1) {
                clauses.push('p.category = ?');
                params.push(categories[0]);
            }
            else {
                clauses.push('p.category IN (SELECT value FROM json_each(?))');
                params.push(JSON.stringify(categories));
            }
        }
        const brands = normalizeList(filters.brand, filters.brands);
        if (brands.length === 1 && !omit.includes('brand')) {
            clauses.push('p.brand = ?');
            params.push(brands[0]);
        }
        else if (brands.length > 1 && !omit.includes('brand')) {
            clauses.push('p.brand IN (SELECT value FROM json_each(?))');
            params.push(JSON.stringify(brands));
        }
        const seriesList = normalizeList(filters.series, filters.seriesList);
        if (seriesList.length === 1 && !omit.includes('series')) {
            clauses.push('p.series = ?');
            params.push(seriesList[0]);
        }
        else if (seriesList.length > 1 && !omit.includes('series')) {
            clauses.push('p.series IN (SELECT value FROM json_each(?))');
            params.push(JSON.stringify(seriesList));
        }
        if (filters.search && !omit.includes('search')) {
            const rawSearch = String(filters.search).trim();
            if (rawSearch) {
                // 联合匹配：FTS5/主表字段 + 品类语义展开(含多品类关联表) + 活跃变体编码 + 上游归一化系统款号/供应商款号
                const [hasFts, hasVariantsTable, hasUpstreamTable, hasProductCategoriesTable] = await Promise.all([
                    checkFtsTable(this.db, 'products_fts'),
                    this._hasOptionalTable('product_variants'),
                    this._hasOptionalTable('variant_upstream_codes'),
                    this._hasOptionalTable('product_categories'),
                ]);
                const subClauses = [];
                if (hasFts) {
                    const sanitized = sanitizeFts5Query(rawSearch);
                    if (sanitized) {
                        subClauses.push('p.rowid IN (SELECT rowid FROM products_fts WHERE products_fts MATCH ?)');
                        params.push(`"${sanitized}"*`);
                    }
                }
                const term = buildContainsPattern(rawSearch);
                // SQLite 默认 FTS5 unicode61 分词器不对中文分词，仅能匹配前缀词元（如搜「迷宫」会漏掉「小号迷宫碟」），
                // 因此无论是否启用 products_fts，均保留全字段子串 LIKE 匹配（含 brand/series），并用 OR 联合 FTS5 全文命中
                subClauses.push(
                    `(p.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.series LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.category LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.product_code LIKE ? ${LIKE_ESCAPE_CLAUSE})`
                );
                params.push(term, term, term, term, term, term);
                // 空格多词联合匹配（如「小号 迷宫」「阿德莱德 汤盘」），每个词元仅占 1 个绑定参数
                const searchTokens = rawSearch.split(/\s+/).filter(Boolean).slice(0, 4);
                if (searchTokens.length >= 2) {
                    const concatExpr =
                        "COALESCE(p.name, '') || ' ' || COALESCE(p.brand, '') || ' ' || COALESCE(p.series, '') || ' ' || COALESCE(p.category, '') || ' ' || COALESCE(p.spu, '') || ' ' || COALESCE(p.product_code, '')";
                    const tokenClauses = searchTokens.map(
                        () => `(${concatExpr} LIKE ? ${LIKE_ESCAPE_CLAUSE})`
                    );
                    subClauses.push(`(${tokenClauses.join(' AND ')})`);
                    for (const tk of searchTokens) {
                        params.push(buildContainsPattern(tk));
                    }
                }
                const matchedCategories = matchSellableCategoriesByKeyword(rawSearch);
                if (matchedCategories.names.length > 0) {
                    subClauses.push('p.category IN (SELECT value FROM json_each(?))');
                    params.push(JSON.stringify(matchedCategories.names));
                    if (hasProductCategoriesTable && matchedCategories.ids.length > 0) {
                        subClauses.push(
                            'EXISTS (SELECT 1 FROM product_categories pc_s WHERE pc_s.product_id = p.id AND pc_s.category_id IN (SELECT value FROM json_each(?)))'
                        );
                        params.push(JSON.stringify(matchedCategories.ids));
                    }
                }
                if (hasVariantsTable) {
                    subClauses.push(
                        `EXISTS (SELECT 1 FROM product_variants pv WHERE pv.product_id = p.id AND pv.status = 'active' AND (pv.sku LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.variant_code LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.supplier_sku LIKE ? ${LIKE_ESCAPE_CLAUSE}))`
                    );
                    params.push(term, term, term);
                }
                const normToken = normalizeLookupToken(rawSearch);
                if (hasUpstreamTable && normToken) {
                    const normTerm = buildContainsPattern(normToken);
                    subClauses.push(
                        `EXISTS (SELECT 1 FROM variant_upstream_codes vuc WHERE vuc.product_id = p.id AND vuc.status = 'active' AND (vuc.system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR vuc.supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}))`
                    );
                    params.push(normTerm, normTerm);
                }
                const cleanedPinyin = sanitizePinyinInput(rawSearch);
                if (cleanedPinyin && isPinyinCandidateQuery(cleanedPinyin)) {
                    const pinyinRecall =
                        filters.precomputedPinyinRecall && typeof filters.precomputedPinyinRecall === 'object'
                            ? filters.precomputedPinyinRecall
                            : await this._resolvePinyinRecall(cleanedPinyin, {
                                  status: filters.status,
                              });
                    if (pinyinRecall.productIds.length > 0) {
                        subClauses.push('p.id IN (SELECT value FROM json_each(?))');
                        params.push(JSON.stringify(pinyinRecall.productIds));
                    }
                    if (pinyinRecall.categoryNames.length > 0) {
                        subClauses.push('p.category IN (SELECT value FROM json_each(?))');
                        params.push(JSON.stringify(pinyinRecall.categoryNames));
                        if (hasProductCategoriesTable && pinyinRecall.categoryIds.length > 0) {
                            subClauses.push(
                                'EXISTS (SELECT 1 FROM product_categories pc_py WHERE pc_py.product_id = p.id AND pc_py.category_id IN (SELECT value FROM json_each(?)))'
                            );
                            params.push(JSON.stringify(pinyinRecall.categoryIds));
                        }
                    }
                }
                clauses.push(`(${subClauses.join(' OR ')})`);
            }
        }
        if (!omit.includes('price')) {
            const rawMin = filters.minPrice;
            const rawMax = filters.maxPrice;
            const hasMin = rawMin !== undefined && rawMin !== null && String(rawMin).trim() !== '';
            const hasMax = rawMax !== undefined && rawMax !== null && String(rawMax).trim() !== '';
            const parsedMin = hasMin ? Number(rawMin) : NaN;
            const parsedMax = hasMax ? Number(rawMax) : NaN;
            if (Number.isFinite(parsedMin) && parsedMin > 0) {
                clauses.push('COALESCE(pp.min_price, 0) >= ?');
                params.push(parsedMin);
            }
            if (Number.isFinite(parsedMax) && parsedMax >= 0) {
                if (parsedMax === 0) {
                    clauses.push('COALESCE(pp.min_price, 0) <= 0');
                }
                else {
                    clauses.push('COALESCE(pp.min_price, 0) > 0 AND COALESCE(pp.min_price, 0) <= ?');
                    params.push(parsedMax);
                }
            }
        }
        if (filters.hasStock === 'in_stock' && !omit.includes('hasStock')) {
            clauses.push('COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) > 0');
        }
        else if (filters.hasStock === 'low_stock' && !omit.includes('hasStock')) {
            clauses.push('COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) > 0 AND COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) <= COALESCE(pp.min_alert_threshold, 10)');
        }
        else if (filters.hasStock === 'out_of_stock' && !omit.includes('hasStock')) {
            clauses.push('COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) <= 0');
        }
        return {
            clause: clauses.length > 0 ? clauses.join(' AND ') : '1=1',
            params,
        };
    }
    async listAvailableBrands(filters = {}) {
        const { clause, params } = await this.buildProductFilterClause(filters, { omit: ['brand'] });
        const sql = `
            SELECT DISTINCT p.brand AS brand
            FROM products p
            LEFT JOIN product_projection pp ON pp.product_id = p.id
            WHERE ${clause}
              AND p.brand IS NOT NULL
              AND p.brand != ''
            ORDER BY p.brand COLLATE NOCASE
        `;
        const result = await query(this.db, sql, params, {
            label: 'product.search.filters.brands',
        });
        return (result.results || []).map((row) => row.brand).filter(Boolean);
    }
    async listAvailableCategories(filters = {}) {
        const { clause, params } = await this.buildProductFilterClause(filters, { omit: ['category'] });
        const [hasPopulatedCategories, hasProductCategories] = await Promise.all([
            this._hasPopulatedCategoriesTable(),
            this._hasOptionalTable('product_categories'),
        ]);
        let sql;
        let queryParams;
        if (hasPopulatedCategories && hasProductCategories) {
            sql = `
                WITH matched_products AS MATERIALIZED (
                    SELECT p.id, p.category
                    FROM products p
                    LEFT JOIN product_projection pp ON pp.product_id = p.id
                    WHERE ${clause}
                )
                SELECT category FROM (
                    SELECT mp.category AS category
                    FROM matched_products mp
                    WHERE mp.category IS NOT NULL AND mp.category != ''
                    UNION
                    SELECT c.name AS category
                    FROM matched_products mp
                    JOIN product_categories pc ON pc.product_id = mp.id
                    JOIN categories c ON c.id = pc.category_id
                    WHERE c.name IS NOT NULL AND c.name != ''
                )
                ORDER BY category COLLATE NOCASE
            `;
            queryParams = params;
        }
        else {
            sql = `
                SELECT DISTINCT p.category AS category
                FROM products p
                LEFT JOIN product_projection pp ON pp.product_id = p.id
                WHERE ${clause}
                  AND p.category IS NOT NULL
                  AND p.category != ''
                ORDER BY p.category COLLATE NOCASE
            `;
            queryParams = params;
        }
        const result = await query(this.db, sql, queryParams, {
            label: 'product.search.filters.categories',
        });
        return (result.results || []).map((row) => row.category).filter(Boolean);
    }
    async listAvailableSeries(filters = {}) {
        const { clause, params } = await this.buildProductFilterClause(filters, { omit: ['series'] });
        const sql = `
            SELECT DISTINCT p.series AS series
            FROM products p
            LEFT JOIN product_projection pp ON pp.product_id = p.id
            WHERE ${clause}
              AND p.series IS NOT NULL
              AND p.series != ''
            ORDER BY p.series COLLATE NOCASE
        `;
        const result = await query(this.db, sql, params, {
            label: 'product.search.filters.series',
        });
        return (result.results || []).map((row) => row.series).filter(Boolean);
    }
    /**
     * 创建商品
     * @param data 商品数据
     * @returns 创建的商品
     */
    async create(data) {
        const now = Date.now();
        const id = generateId();
        const currency = this.normalizeCurrency(data.currency);
        if (!currency) {
            throw new Error('Invalid currency code');
        }
        const product = {
            id,
            name: data.name,
            spu: data.spu || null,
            slug: data.slug || null,
            category: data.category || null,
            brand: data.brand || null,
            series: data.series || null,
            currency,
            description: data.description || '',
            images: JSON.stringify(data.images || []),
            specifications: JSON.stringify(data.specifications || {}),
            options: JSON.stringify(data.options || []),
            created_at: now,
            updated_at: now
        };
        // status 由数据库 DEFAULT 'active' 处理，不再写入 INSERT
        const keys = Object.keys(product);
        const placeholders = keys.map(() => '?').join(', ');
        const values = Object.values(product);
        const querySql = `INSERT INTO products (${keys.join(', ')}) VALUES (${placeholders}) RETURNING *`;
        const result = await execute(this.db, querySql, values, {
            label: 'product.create',
        });
        // 新创建的商品无 variants，派生字段使用默认值（省去写后读回的 findById 调用）
        // product_code 由数据库 trigger 生成，应用层计算一致的值
        const inserted = result.results?.[0] || product;
        const product_code = 'P' + id.replace(/-/g, '').toUpperCase().slice(0, 12);
        return {
            ...inserted,
            product_code: inserted.product_code || product_code,
            price: 0,
            cost_price: 0,
            stock_quantity: 0,
            available_quantity: 0,
            alert_threshold: 10,
        };
    }
    /**
     * 批量创建商品
     * @param items 商品数据数组
     * @returns 批量创建结果
     */
    async createBatch(items) {
        if (!items || items.length === 0)
            return { success: true, count: 0, errors: [] };
        const now = Date.now();
        const stmts = [];
        const errors = [];
        const validItems = [];
        // 1. Prepare data
        for (const data of items) {
            // Basic validation
            if (!data.name) {
                errors.push({ spu: data.spu || 'UNKNOWN', error: 'Missing name' });
                continue;
            }
            const id = generateId();
            const currency = this.normalizeCurrency(data.currency);
            if (!currency) {
                errors.push({ spu: data.spu || 'UNKNOWN', error: 'Invalid currency code' });
                continue;
            }
            validItems.push({
                data,
                id
            });
            const product = {
                id,
                name: data.name,
                spu: data.spu || null,
                slug: data.slug || null,
                category: data.category || null,
                brand: data.brand || null,
                series: data.series || null,
                currency,
                description: data.description || '',
                images: JSON.stringify(data.images || []),
                specifications: JSON.stringify(data.specifications || {}),
                options: JSON.stringify(data.options || []),
                created_at: now,
                updated_at: now
            };
            const keys = Object.keys(product);
            const placeholders = keys.map(() => '?').join(', ');
            const values = Object.values(product);
            // Use INSERT OR IGNORE to skip duplicates elegantly, or we could handle errors.
            // For now, let's try standard INSERT and let batch fail if strict.
            // Actually, D1 batch is all-or-nothing by default unless we handle it cautiously.
            // But to avoid one dup killing the whole batch, INSERT OR IGNORE is safer for "import".
            const querySql = `INSERT OR IGNORE INTO products (${keys.join(', ')}) VALUES (${placeholders})`;
            stmts.push(this.db.prepare(querySql).bind(...values));
        }
        if (stmts.length === 0) {
            return { success: false, count: 0, errors };
        }
        try {
            // 2. Execute batch
            const results = await executeBatchChunks(this.db, stmts);
            // 3. Count successes (check changes)
            let successCount = 0;
            results.forEach((res, index) => {
                if (res.success) {
                    if (res.meta && res.meta.changes > 0) {
                        successCount++;
                    }
                    else {
                        // If changes is 0, it means INSERT OR IGNORE ignored it (duplicate)
                        errors.push({ spu: validItems[index].data.spu, error: 'Duplicate SPU or insert failed' });
                    }
                }
                else {
                    errors.push({ spu: validItems[index].data.spu, error: 'Database error' });
                }
            });
            return { success: true, count: successCount, errors };
        }
        catch (e) {
            console.error('[ProductRepository.createBatch] Error:', e);
            return { success: false, count: 0, errors: [{ error: e.message }] };
        }
    }
    /**
     * 更新商品
     * @param id 商品 ID
     * @param updates 更新数据
     * @returns 是否成功
     */
    async update(id, updates) {
        const result = await this.updateWithMeta(id, updates);
        return result.success && result.changes > 0;
    }
    /**
     * 更新商品 (带元数据)
     * @param id 商品 ID
     * @param updates 更新数据
     * @returns 更新结果元数据
     */
    async updateWithMeta(id, updates) {
        const built = this._buildUpdateParams(id, updates);
        if (built.error) {
            return { success: false, changes: 0, error: built.error };
        }
        try {
            const result = await execute(this.db, `UPDATE products SET ${built.clause} WHERE id = ?`, built.values, { label: 'product.update' });
            return {
                success: result.success,
                changes: hasChanges(result) ? (result.meta?.changes || 0) : 0,
            };
        }
        catch (e) {
            console.error('[ProductRepository.updateWithMeta] Error:', e);
            return { success: false, changes: 0, error: e.message };
        }
    }
    /**
     * 更新商品状态
     * @param id 商品 ID
     * @param status 新状态
     * @returns 更新结果元数据
     */
    async updateStatus(id, status) {
        if (!ProductRepository.VALID_STATUSES.includes(status)) {
            return { success: false, changes: 0, error: `Invalid status: ${status}. Valid values: ${ProductRepository.VALID_STATUSES.join(', ')}` };
        }
        const now = Date.now();
        try {
            const nextVariantStatus = status === 'active' ? 'active' : 'archived';
            // 变体状态与商品 touch 合并到单个 batch 原子执行，
            // 避免中途失败让投影里的 active_variant_count 与实际变体状态脱节
            const batchResults = await executeBatchChunks(this.db, [
                this.db.prepare('UPDATE product_variants SET status = ?, updated_at = ? WHERE product_id = ?').bind(nextVariantStatus, now, id),
                this.db.prepare('UPDATE products SET updated_at = ? WHERE id = ?').bind(now, id),
            ]);
            const variantChanges = Number(batchResults?.[0]?.meta?.changes || 0);
            await new ProductProjectionRepository(this.db).refreshByProductId(id);
            return {
                success: true,
                changes: variantChanges,
            };
        }
        catch (e) {
            console.error('[ProductRepository.updateStatus] Error:', e);
            return { success: false, changes: 0, error: e.message };
        }
    }
    /**
     * 根据 SPU 查找
     * @param spu SPU 编码
     * @returns 商品对象，不存在时返回 null
     */
    async findBySpu(spu) {
        const result = await queryFirst(this.db, this._productSelectSQL('p.spu = ?'), [spu], { label: 'product.findBySpu' });
        return this._parseResult(result);
    }
    async findBySpuBatch(spus = []) {
        const normalizedSpus = [...new Set((Array.isArray(spus) ? spus : [])
                .map((spu) => String(spu || '').trim())
                .filter(Boolean))];
        const productsBySpu = new Map();
        if (normalizedSpus.length === 0)
            return productsBySpu;
        for (const spuChunk of chunkArray(normalizedSpus, 90)) {
            const placeholders = spuChunk.map(() => '?').join(', ');
            const result = await query(this.db, this._productSelectSQL(`p.spu IN (${placeholders})`), spuChunk, { label: 'product.findBySpuBatch' });
            for (const row of result.results || []) {
                const parsed = this._parseResult(row);
                const key = String(parsed?.spu || '').trim();
                if (key) {
                    productsBySpu.set(key, parsed);
                }
            }
        }
        return productsBySpu;
    }
    async bulkUpsertFromImport(plans = []) {
        const planList = Array.isArray(plans) ? plans : [];
        const successes = [];
        const failures = [];
        const batchEntries = [];
        // Phase 1: 验证所有计划并构建 statements
        for (const plan of planList) {
            const operation = String(plan?.operation || '').trim();
            const productId = String(plan?.productId || '').trim();
            const productData = plan?.productData || {};
            const needsProductUpsert = plan?.needsProductUpsert !== false;
            if (!needsProductUpsert) {
                successes.push({ itemKey: plan?.itemKey, operation, productId });
                continue;
            }
            try {
                if (operation === 'created') {
                    const now = Date.now();
                    const currency = this.normalizeCurrency(productData.currency);
                    if (!currency)
                        throw new Error('Invalid currency code');
                    const payload = {
                        id: productId,
                        name: productData.name,
                        spu: productData.spu || null,
                        slug: productData.slug || null,
                        category: productData.category || null,
                        brand: productData.brand || null,
                        series: productData.series || null,
                        currency,
                        description: productData.description || '',
                        images: JSON.stringify(productData.images || []),
                        specifications: JSON.stringify(productData.specifications || {}),
                        options: JSON.stringify(productData.options || []),
                        created_at: now,
                        updated_at: now,
                    };
                    const keys = Object.keys(payload);
                    const placeholders = keys.map(() => '?').join(', ');
                    batchEntries.push({
                        plan: plan,
                        statement: this.db
                            .prepare(`INSERT INTO products (${keys.join(', ')}) VALUES (${placeholders})`)
                            .bind(...Object.values(payload)),
                    });
                }
                else if (operation === 'updated') {
                    const updateResult = this._buildUpdateParams(productId, productData);
                    if (updateResult.error)
                        throw new Error(updateResult.error);
                    batchEntries.push({
                        plan: plan,
                        statement: this.db
                            .prepare(`UPDATE products SET ${updateResult.clause} WHERE id = ?`)
                            .bind(...updateResult.values),
                    });
                }
                else {
                    throw new Error('Unsupported product import operation');
                }
            }
            catch (error) {
                failures.push({
                    itemKey: plan?.itemKey,
                    operation: plan?.operation,
                    productId: plan?.productId || null,
                    error,
                });
            }
        }
        // Phase 2: 按 chunk 独立批量执行，区分已提交和未提交的条目
        // 每个 chunk 独立 try/catch，chunk N 失败不影响 chunk N-1 的成功记录
        if (batchEntries.length > 0) {
            const chunks = chunkArray(batchEntries, 100);
            for (const chunk of chunks) {
                try {
                    await executeBatchChunks(this.db, chunk.map((e) => e.statement));
                    for (const entry of chunk) {
                        successes.push({
                            itemKey: entry.plan?.itemKey,
                            operation: entry.plan?.operation,
                            productId: entry.plan?.productId,
                        });
                    }
                }
                catch (error) {
                    // 仅当前 chunk 的条目标记为失败，已提交的 chunk 保持成功
                    for (const entry of chunk) {
                        failures.push({
                            itemKey: entry.plan?.itemKey,
                            operation: entry.plan?.operation,
                            productId: entry.plan?.productId || null,
                            error,
                        });
                    }
                }
            }
        }
        return { successes, failures };
    }
    /**
     * 构建商品更新参数（不执行）
     * @returns 更新参数构建结果
     */
    _buildUpdateParams(id, updates) {
        const allowedFields = [
            'name', 'spu', 'slug', 'category', 'brand', 'series',
            'currency', 'description', 'images', 'specifications', 'options',
        ];
        const updateData = {};
        const now = Date.now();
        for (const [key, value] of Object.entries(updates)) {
            if (!allowedFields.includes(key))
                continue;
            if (['images', 'specifications', 'options'].includes(key) && typeof value === 'object') {
                updateData[key] = JSON.stringify(value);
            }
            else if (key === 'currency') {
                const normalizedCurrency = this.normalizeCurrency(value, { allowEmpty: false });
                if (!normalizedCurrency)
                    return { clause: null, values: null, error: 'Invalid currency code' };
                updateData[key] = normalizedCurrency;
            }
            else {
                updateData[key] = value;
            }
        }
        if (Object.keys(updateData).length === 0) {
            return { clause: null, values: null, error: 'No valid fields to update' };
        }
        updateData.updated_at = now;
        const { clause, values } = buildSetClause(updateData);
        return { clause, values: [...values, id], error: null };
    }
    /**
     * 根据 ID 查找
     * @param id 商品 ID
     * @returns 商品对象，不存在时返回 null
     */
    async findById(id) {
        const result = await queryFirst(this.db, this._productSelectSQL('p.id = ?'), [id], { label: 'product.findById' });
        return this._parseResult(result);
    }
    /**
     * 按主键列表批量查询商品并保持输入顺序（分块 <= 90 防 D1 绑定参数超限）
     * @param {string[]} ids
     * @returns {Promise<Array<object>>}
     */
    async findByIds(ids = []) {
        const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
        if (uniqueIds.length === 0) return [];
        const byId = new Map();
        for (const idChunk of chunkArray(uniqueIds, 90)) {
            const placeholders = idChunk.map(() => '?').join(', ');
            const result = await query(
                this.db,
                this._productSelectSQL(`p.id IN (${placeholders})`),
                idChunk,
                { label: 'product.findByIds' }
            );
            for (const row of result.results || []) {
                const parsed = this._parseResult(row);
                if (parsed?.id) {
                    byId.set(parsed.id, parsed);
                }
            }
        }
        return uniqueIds.map((id) => byId.get(id)).filter(Boolean);
    }
    async _buildRecommendedOrderByClause() {
        if (await this._hasProjectionSalesColumns()) {
            return {
                clause: ` ORDER BY COALESCE(pp.recommended_weight, ${SALES_RECOMMENDED_DEFAULT_WEIGHT}) DESC, CASE WHEN COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) > 0 THEN 0 ELSE 1 END ASC, CASE WHEN p.images IS NOT NULL AND TRIM(p.images) != '' AND TRIM(p.images) != '[]' THEN 0 ELSE 1 END ASC, p.created_at DESC, p.id DESC`,
                params: [],
            };
        }
        const [hasPopulatedCategories, hasProductCategories] = await Promise.all([
            this._hasPopulatedCategoriesTable(),
            this._hasOptionalTable('product_categories'),
        ]);
        const majorWeightCase = (colExpr) =>
            `CASE ${colExpr}
                WHEN 'cat_tableware' THEN ${SALES_RECOMMENDED_MAJOR_WEIGHTS.cat_tableware}
                WHEN 'cat_homedecor' THEN ${SALES_RECOMMENDED_MAJOR_WEIGHTS.cat_homedecor}
                WHEN 'cat_fragrance' THEN ${SALES_RECOMMENDED_MAJOR_WEIGHTS.cat_fragrance}
                WHEN 'cat_perfume_care' THEN ${SALES_RECOMMENDED_MAJOR_WEIGHTS.cat_perfume_care}
                WHEN 'cat_accessories' THEN ${SALES_RECOMMENDED_MAJOR_WEIGHTS.cat_accessories}
                WHEN 'cat_stationery' THEN ${SALES_RECOMMENDED_MAJOR_WEIGHTS.cat_stationery}
                ELSE NULL
            END`;

        const orderParams = [];
        const staticWhenClauses = SALES_RECOMMENDED_CATEGORY_TIERS.map((tier) => {
            orderParams.push(JSON.stringify(tier.tokens));
            if (tier.majorId === 'cat_tableware') {
                return `WHEN p.category IN (SELECT value FROM json_each(?)) OR p.category LIKE '%瓷%' THEN ${tier.weight}`;
            }
            if (tier.majorId === 'cat_stationery') {
                return `WHEN p.category IN (SELECT value FROM json_each(?)) OR p.category LIKE '%杂志%' OR p.category LIKE '%文具%' OR p.category LIKE '%书刊%' OR p.category LIKE '%画册%' THEN ${tier.weight}`;
            }
            return `WHEN p.category IN (SELECT value FROM json_each(?)) THEN ${tier.weight}`;
        });
        const staticWeightCase = `CASE ${staticWhenClauses.join(' ')} ELSE ${SALES_RECOMMENDED_DEFAULT_WEIGHT} END`;

        let weightExpr = staticWeightCase;
        if (hasPopulatedCategories) {
            const coalesceCandidates = [
                `(SELECT ${majorWeightCase('COALESCE(c_w.parent_id, c_w.id)')} FROM categories c_w WHERE c_w.name = p.category OR c_w.id = p.category LIMIT 1)`,
            ];
            if (hasProductCategories) {
                coalesceCandidates.push(
                    `CASE WHEN p.category IS NULL OR TRIM(p.category) = '' THEN (SELECT MAX(${majorWeightCase('COALESCE(c_pc.parent_id, c_pc.id)')}) FROM product_categories pc_w JOIN categories c_pc ON c_pc.id = pc_w.category_id WHERE pc_w.product_id = p.id) ELSE NULL END`
                );
            }
            coalesceCandidates.push(staticWeightCase);
            weightExpr = `COALESCE(${coalesceCandidates.join(', ')})`;
        }

        const clause = ` ORDER BY ${weightExpr} DESC, CASE WHEN COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) > 0 THEN 0 ELSE 1 END ASC, CASE WHEN p.images IS NOT NULL AND TRIM(p.images) != '' AND TRIM(p.images) != '[]' THEN 0 ELSE 1 END ASC, p.created_at DESC, p.id DESC`;
        return { clause, params: orderParams };
    }
    /**
     * 根据条件搜索
     * @param filters 搜索过滤器
     * @param options 搜索选项
     * @returns 搜索结果
     */
    async search(filters = {}, options = {}) {
        const { includeFilters = true, skipItems = false, skipCount = false } = options;
        const { page: safePage, limit: safeLimit, offset } = parseRepoPagination({ page: filters.page, limit: filters.limit }, { defaultPage: 1, defaultLimit: 20, maxLimit: 100 });
        const normalizedSortOrder = String(filters.sortOrder || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
        const requestedSortField = ProductRepository.PRODUCT_SORT_FIELDS[filters.sortBy || ''];
        const { clause, params } = await this.buildProductFilterClause(filters);
        let listQuery = this._productSelectSQL(clause);
        const countQuery = this._productCountSQL(clause);
        const countParams = [...params];
        if (!skipItems) {
            if (filters.sortBy === 'recommended') {
                const recommendedOrder = await this._buildRecommendedOrderByClause();
                listQuery += recommendedOrder.clause;
                params.push(...recommendedOrder.params);
            }
            else if (filters.sortBy === 'price') {
                // 按标价升/降序时始终将无标价（0）商品排在最后，避免 0 元未定价项霸占「价格从低到高」首位
                listQuery += ` ORDER BY CASE WHEN COALESCE(pp.min_price, 0) > 0 THEN 0 ELSE 1 END ASC, COALESCE(pp.min_price, 0) ${normalizedSortOrder}, p.created_at DESC, p.id DESC`;
            }
            else if (requestedSortField) {
                listQuery += ` ORDER BY ${requestedSortField} ${normalizedSortOrder}, p.created_at DESC, p.id DESC`;
            }
            else {
                listQuery += ' ORDER BY p.created_at DESC, p.id DESC';
            }
            listQuery += ' LIMIT ? OFFSET ?';
            params.push(safeLimit, offset);
        }
        let results = { results: [] };
        let countResult;
        let brands = [];
        let categories = [];
        let series = [];
        if (includeFilters) {
            [results, countResult, brands, categories, series] = await Promise.all([
                skipItems
                    ? Promise.resolve({ results: [] })
                    : query(this.db, listQuery, params, { label: 'product.search.list' }),
                skipCount
                    ? Promise.resolve({ total: 0 })
                    : queryFirst(this.db, countQuery, countParams, { label: 'product.search.count' }),
                this.listAvailableBrands(filters),
                this.listAvailableCategories(filters),
                this.listAvailableSeries(filters),
            ]);
        }
        else {
            [results, countResult] = await Promise.all([
                skipItems
                    ? Promise.resolve({ results: [] })
                    : query(this.db, listQuery, params, { label: 'product.search.list' }),
                skipCount
                    ? Promise.resolve({ total: 0 })
                    : queryFirst(this.db, countQuery, countParams, { label: 'product.search.count' }),
            ]);
        }
        const safeTotal = Number(countResult?.total || 0);
        return {
            items: (results.results || []).map(item => this._parseResult(item)),
            total: safeTotal,
            page: safePage,
            limit: safeLimit,
            totalPages: Math.ceil(safeTotal / safeLimit),
            filters: includeFilters
                ? {
                    brands,
                    categories,
                    series,
                }
                : {
                    brands: [],
                    categories: [],
                },
        };
    }
    _parseResult(item) {
        if (!item)
            return null;
        try {
            return {
                ...item,
                images: parseJsonArray(item.images, []),
                specifications: parseJsonObject(item.specifications, {}),
                options: parseJsonArray(item.options, []),
            };
        }
        catch (e) {
            console.error('Error parsing product JSON:', e);
            // 返回安全默认值，避免将未解析的字符串暴露给调用方
            return {
                ...item,
                images: [],
                specifications: {},
                options: [],
            };
        }
    }
    /**
     * 搜索商品变体（分页）
     * @param options 搜索选项
     * @returns 分页的变体列表
     */
    async searchVariants(options = {}) {
        const { page: safePage, limit: safeLimit, offset } = parseRepoPagination({ page: options.page, limit: options.limit }, { defaultPage: 1, defaultLimit: 50, maxLimit: 100 });
        const conditions = ['pv.status = ?'];
        const countParams = ['active'];
        const listParams = ['active'];
        if (options.search && options.search.trim()) {
            const term = buildContainsPattern(options.search.trim());
            conditions.push(
                `(p.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE})`
            );
            countParams.push(term, term, term);
            listParams.push(term, term, term);
        }
        const whereClause = conditions.join(' AND ');
        const countSql = `
            SELECT COUNT(*) as total
            FROM product_variants pv
            LEFT JOIN products p ON p.id = pv.product_id
            WHERE ${whereClause}
        `;
        const listSql = `
            SELECT
                pv.id AS variant_id,
                pv.product_id,
                p.name AS product_name,
                p.brand,
                p.spu,
                p.images AS product_images,
                pv.sku AS variant_sku,
                pv.variant_code,
                pv.options_values AS variant_options,
                pv.cost_price,
                pv.stock_quantity,
                COALESCE(ib.available, pv.stock_quantity, 0) AS available_quantity,
                pv.alert_threshold,
                pv.moq,
                pv.pack_size,
                pv.order_step,
                pv.image_id AS variant_image_id
            FROM product_variants pv
            LEFT JOIN products p ON p.id = pv.product_id
            LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
            WHERE ${whereClause}
            ORDER BY p.name ASC, pv.sku ASC
            LIMIT ? OFFSET ?
        `;
        listParams.push(safeLimit, offset);
        const [countResult, listResult] = await Promise.all([
            this.db.prepare(countSql).bind(...countParams).first(),
            this.db.prepare(listSql).bind(...listParams).all(),
        ]);
        const items = (listResult.results || []).map((row) => ({
            ...row,
            sku: row.variant_sku,
            unit_cost: row.cost_price,
            image: row.variant_image_id || null,
            variant_options: parseJsonObject(row.variant_options, {}),
            product_images: parseJsonArray(row.product_images, []),
        }));
        return {
            items,
            total: countResult?.total || 0,
            page: safePage,
            limit: safeLimit,
        };
    }
    /**
     * 商品名称搜索建议（轻量级，仅返回必要字段）
     * @param query 搜索关键词
     * @param limit 最大返回条数
     * @returns 搜索建议列表
     */
    async suggest(query, limit = 10) {
        if (!query || !query.trim())
            return [];
        const term = buildContainsPattern(query.trim());
        const { results } = await this.db.prepare(`SELECT id, name, brand, spu FROM products
             WHERE name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR brand LIKE ? ${LIKE_ESCAPE_CLAUSE} OR spu LIKE ? ${LIKE_ESCAPE_CLAUSE}
             ORDER BY name ASC LIMIT ?`).bind(term, term, term, limit).all();
        return results;
    }
}
