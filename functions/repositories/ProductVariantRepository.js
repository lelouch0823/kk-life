import { generateId, now } from '../api/utils/id.js';
import { parseJsonArray, parseJsonObject } from '../api/utils/json.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { hasChanges } from '../api/utils/result.js';
import { chunkArray } from '../lib/db/batch.js';
import { mapDbConstraintError } from '../lib/db/errors.js';
import { ConflictError } from '../lib/hono/errors.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { buildVariantDisplayName } from '../lib/utils/variant-meta.js';
import { buildInitialBalanceStatement } from '../services/_shared/inventory-write-statements.js';

// D1 单条 SQL 绑定参数硬上限为 100；含固定参数（如 timestamp + productId）的 IN 查询
// 统一按 90 分块，确保总绑定参数 <= 92 < 100
const SAFE_D1_IN_CHUNK_SIZE = 90;
// 单变体建账最多包含 4 条语句（variant + balance + ledger + event），
// 每块最多打包 24 个原子变体组（24 × 4 = 96 <= D1_MAX_BATCH_SIZE 100），严禁跨块劈裂同一变体
const MAX_ATOMIC_VARIANT_GROUPS_PER_BATCH = 24;

async function executeAtomicStatementGroups(
    db,
    statementGroups = [],
    maxGroupsPerChunk = MAX_ATOMIC_VARIANT_GROUPS_PER_BATCH
) {
    let currentChunk = [];
    let currentGroupCount = 0;
    for (const group of statementGroups) {
        if (!Array.isArray(group) || group.length === 0) continue;
        if (
            currentChunk.length > 0 &&
            (currentChunk.length + group.length > D1_MAX_BATCH_SIZE ||
                currentGroupCount >= maxGroupsPerChunk)
        ) {
            await db.batch(currentChunk);
            currentChunk = [];
            currentGroupCount = 0;
        }
        currentChunk.push(...group);
        currentGroupCount += 1;
    }
    if (currentChunk.length > 0) {
        await db.batch(currentChunk);
    }
}
const normalizeAlertThreshold = (value, fallback = 10) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
};

/**
 * R2（审查发现 2）：新建变体初始建账的台账初始行（ledger + events）。
 * 与 inventory_balances 初始 INSERT 同 batch 提交，保证
 * Σ(inventory_ledger.quantity_delta) = inventory_balances.on_hand 从 0 起
 * 成立——此前建账是"无台账的绝对写"，余额与事件溯源从第一天就背离。
 * event_type='manual_adjustment' 在 inventory_events 的 CHECK 白名单内；
 * reference_type/source_type='variant_init'、metadata.source='catalog_create'
 * 标识目录建账来源，供对账区分盘点/收货等业务调整。
 */
function buildVariantInitLedgerStatements(db, { variantId, productId, initialStock, timestamp }) {
    const metadata = JSON.stringify({ source: 'catalog_create', product_id: productId });
    return [
        db
            .prepare(
                `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
                 VALUES (?, ?, 'manual_adjustment', ?, 'variant_init', ?, ?, ?, ?)`
            )
            .bind(
                generateId(),
                variantId,
                initialStock,
                variantId,
                timestamp,
                metadata,
                timestamp
            ),
        db
            .prepare(
                `INSERT INTO inventory_events (
                    id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta,
                    source_type, source_id, metadata, occurred_at, created_at
                ) VALUES (?, ?, NULL, NULL, 'manual_adjustment', ?, 'variant_init', ?, ?, ?, ?)`
            )
            .bind(generateId(), variantId, initialStock, variantId, metadata, timestamp, timestamp),
    ];
}
/** 库存余额 JOIN 子句 */
const VARIANT_INVENTORY_JOIN = 'LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id';
/** 库存余额 SELECT 字段 */
const VARIANT_INVENTORY_SELECT = `
    COALESCE(ib.on_hand, pv.stock_quantity, 0) AS stock_quantity,
    COALESCE(ib.on_hand, pv.stock_quantity, 0) AS on_hand,
    COALESCE(ib.reserved, 0) AS reserved,
    COALESCE(ib.available, COALESCE(ib.on_hand, pv.stock_quantity, 0)) AS available_quantity`;
export class ProductVariantRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    buildFallbackVariantSku(variantId) {
        const normalizedId = String(variantId || '')
            .trim()
            .replace(/[^a-zA-Z0-9]+/g, '')
            .toUpperCase();
        if (normalizedId)
            return `SKU-${normalizedId}`;
        return `SKU-${String(generateId()).replace(/[^a-zA-Z0-9]+/g, '').toUpperCase()}`;
    }
    buildVariantSku(inputSku, variantId) {
        const normalized = String(inputSku || '').trim();
        if (normalized)
            return normalized;
        throw new Error(`variant sku is required${variantId ? ` (${variantId})` : ''}`);
    }
    normalizeExternalCode(value) {
        const normalized = String(value ?? '').trim();
        return normalized || null;
    }
    normalizeOptionsValues(value) {
        const entries = Object.entries(value || {})
            .filter(([key, optionValue]) => String(key || '').trim() && optionValue !== undefined && optionValue !== null && String(optionValue).trim() !== '')
            .sort(([a], [b]) => a.localeCompare(b));
        return Object.fromEntries(entries);
    }
    buildVariantSignature(value) {
        return JSON.stringify(this.normalizeOptionsValues(value));
    }
    wrapConstraintError(error) {
        const message = String(error?.message || '');
        if (message.includes('product_variants.barcode')) {
            throw new ConflictError('barcode must be unique');
        }
        if (message.includes('idx_product_variants_product_signature_unique') ||
            message.includes('product_variants.product_id, product_variants.variant_signature')) {
            throw new ConflictError('variant signature must be unique per product');
        }
        const mapped = mapDbConstraintError(error, {
            uniqueByTarget: {
                'product_variants.barcode': 'barcode must be unique',
                'product_variants.sku': 'SKU already exists',
                'product_variants.variant_signature': 'variant signature must be unique per product',
                idx_product_variants_product_signature_unique: 'variant signature must be unique per product',
            },
        });
        if (mapped) {
            throw mapped;
        }
        throw error;
    }
    async createBatch(productId, variantsData) {
        if (!variantsData || variantsData.length === 0)
            return [];
        const timestamp = now();
        const statementGroups = [];
        const results = [];
        for (const v of variantsData) {
            const id = v.id || generateId();
            const sku = String(v.sku || '').trim() || this.buildFallbackVariantSku(id);
            const optionsValues = this.normalizeOptionsValues(v.options_values || {});
            const variantSignature = this.buildVariantSignature(optionsValues);
            const variantGroup = [
                this.db.prepare(`INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, alert_threshold, options_values, variant_signature, image_id, status, barcode, supplier_sku, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, productId, sku, Number(v.price) || 0, v.cost_price !== undefined && v.cost_price !== null ? Number(v.cost_price) : null, Number(v.stock_quantity) || 0, normalizeAlertThreshold(v.alert_threshold), JSON.stringify(optionsValues), variantSignature, v.image_id || null, v.status || 'active', this.normalizeExternalCode(v.barcode), this.normalizeExternalCode(v.supplier_sku), timestamp, timestamp),
            ];
            // R2（审查发现 2）& H-13 & CAT-06：新变体初始建账的 4 条语句作为不可拆分原子组打包，
            // 余额初始化统一收口至 inventory-write-statements.js，每块 <= 24 组（<= 96 语句）
            const initialStock = Math.max(Number(v.stock_quantity) || 0, 0);
            variantGroup.push(buildInitialBalanceStatement(this.db, {
                variantId: id,
                initialStock,
                timestamp,
            }));
            if (initialStock > 0) {
                variantGroup.push(...buildVariantInitLedgerStatements(this.db, {
                    variantId: id,
                    productId,
                    initialStock,
                    timestamp,
                }));
            }
            statementGroups.push(variantGroup);
            const stockQuantity = Number(v.stock_quantity) || 0;
            // 应用层计算 variant_code（与数据库 trigger trg_variants_generate_variant_code 一致）
            const variant_code = 'V' + id.replace(/-/g, '').toUpperCase().slice(0, 12);
            results.push({
                ...v,
                id,
                sku,
                variant_code,
                product_id: productId,
                stock_quantity: stockQuantity,
                on_hand: stockQuantity,
                reserved: 0,
                available_quantity: stockQuantity,
                options_values: optionsValues,
                created_at: timestamp,
                updated_at: timestamp,
            });
        }
        try {
            await executeAtomicStatementGroups(this.db, statementGroups);
        }
        catch (error) {
            this.wrapConstraintError(error);
        }
        // 批量执行后直接返回构建的结果，省去 findByProductId 的读回查询
        return results;
    }
    async findByProductId(productId) {
        const result = await this.db.prepare(`
            SELECT pv.*, ${VARIANT_INVENTORY_SELECT}
            FROM product_variants pv
            ${VARIANT_INVENTORY_JOIN}
            WHERE pv.product_id = ?
            ORDER BY pv.created_at ASC
        `).bind(productId).all();
        return (result?.results || []).map((r) => ({ ...r, options_values: parseJsonObject(r.options_values, {}) }));
    }
    async findByProductIds(productIds = []) {
        const normalizedIds = [...new Set((Array.isArray(productIds) ? productIds : [])
                .map((productId) => String(productId || '').trim())
                .filter(Boolean))];
        const rowsByProductId = new Map();
        if (normalizedIds.length === 0)
            return rowsByProductId;
        for (const idChunk of chunkArray(normalizedIds, SAFE_D1_IN_CHUNK_SIZE)) {
            const placeholders = idChunk.map(() => '?').join(',');
            const result = await this.db.prepare(`
                SELECT pv.*, ${VARIANT_INVENTORY_SELECT}
                FROM product_variants pv
                ${VARIANT_INVENTORY_JOIN}
                WHERE pv.product_id IN (${placeholders})
                ORDER BY pv.product_id ASC, pv.created_at ASC
            `).bind(...idChunk).all();
            for (const row of result?.results || []) {
                const productId = String(row?.product_id || '').trim();
                if (!productId)
                    continue;
                if (!rowsByProductId.has(productId))
                    rowsByProductId.set(productId, []);
                rowsByProductId.get(productId).push({
                    ...row,
                    options_values: parseJsonObject(row.options_values, {}),
                });
            }
        }
        return rowsByProductId;
    }
    async findById(variantId) {
        const row = await this.db.prepare(`
            SELECT pv.*, ${VARIANT_INVENTORY_SELECT}
            FROM product_variants pv
            ${VARIANT_INVENTORY_JOIN}
            WHERE pv.id = ?
        `).bind(variantId).first();
        if (!row)
            return null;
        return { ...row, options_values: parseJsonObject(row.options_values, {}) };
    }
    async findByIdAndProductId(variantId, productId) {
        const row = await this.db
            .prepare(`
                SELECT pv.*, ${VARIANT_INVENTORY_SELECT}
                FROM product_variants pv
                ${VARIANT_INVENTORY_JOIN}
                WHERE pv.id = ? AND pv.product_id = ?
            `)
            .bind(variantId, productId)
            .first();
        if (!row)
            return null;
        return { ...row, options_values: parseJsonObject(row.options_values, {}) };
    }
    async searchForAI(filters = {}) {
        const { limit: safeLimit } = parseRepoPagination({ limit: filters.limit }, { defaultPage: 1, defaultLimit: 10, maxLimit: 20 });
        const params = [];
        let where = 'WHERE 1=1';
        if (filters.status) {
            where += ' AND pv.status = ?';
            params.push(filters.status);
        }
        else {
            where += ' AND pv.status = ?';
            params.push('active');
        }
        if (filters.productId) {
            where += ' AND pv.product_id = ?';
            params.push(filters.productId);
        }
        if (filters.brand) {
            where += ' AND p.brand = ?';
            params.push(filters.brand);
        }
        if (filters.category) {
            where += ' AND p.category = ?';
            params.push(filters.category);
        }
        if (filters.search) {
            where += `
              AND (
                p.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.category LIKE ? ${LIKE_ESCAPE_CLAUSE}
                OR pv.sku LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.variant_code LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.barcode LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.supplier_sku LIKE ? ${LIKE_ESCAPE_CLAUSE}
              )
            `;
            const like = buildContainsPattern(String(filters.search).trim());
            params.push(like, like, like, like, like, like, like, like);
        }
        const sql = `
            SELECT pv.*, ${VARIANT_INVENTORY_SELECT},
                p.name AS product_name,
                p.spu AS product_spu,
                p.brand AS product_brand,
                p.category AS product_category
            FROM product_variants pv
            JOIN products p ON p.id = pv.product_id
            ${VARIANT_INVENTORY_JOIN}
            ${where}
            ORDER BY p.updated_at DESC, p.created_at DESC, pv.created_at ASC
            LIMIT ?
        `;
        const countSql = `
            SELECT COUNT(*) as total
            FROM product_variants pv
            JOIN products p ON p.id = pv.product_id
            ${where}
        `;
        const countResult = await this.db.prepare(countSql).bind(...params).first();
        const result = await this.db.prepare(sql).bind(...params, safeLimit).all();
        const items = (result.results || []).map((row) => {
            const optionsValues = parseJsonObject(row.options_values, {});
            return {
                ...row,
                options_values: optionsValues,
                variantLabel: buildVariantDisplayName(optionsValues),
                product: {
                    id: row.product_id,
                    name: row.product_name,
                    spu: row.product_spu || '',
                    brand: row.product_brand || '',
                    category: row.product_category || '',
                },
            };
        });
        return {
            items,
            total: countResult?.total || 0
        };
    }
    async assertBelongsToProduct(variantId, productId) {
        const variant = await this.findByIdAndProductId(variantId, productId);
        if (!variant) {
            throw new Error('Variant does not belong to product');
        }
        return variant;
    }
    async findExistingIdsByProduct(variantIds = [], productId) {
        const normalizedIds = [
            ...new Set((Array.isArray(variantIds) ? variantIds : [])
                .map((id) => String(id || '').trim())
                .filter(Boolean)),
        ];
        const ownedIds = new Set();
        if (normalizedIds.length === 0 || !productId) {
            return ownedIds;
        }
        // 固定参数 product_id 占 1 位，IN 列表每块 <= 90 严守 D1 100 绑定参数上限
        for (let i = 0; i < normalizedIds.length; i += 90) {
            const chunk = normalizedIds.slice(i, i + 90);
            const placeholders = chunk.map(() => '?').join(',');
            const { results } = await this.db
                .prepare(`SELECT id FROM product_variants WHERE product_id = ? AND id IN (${placeholders})`)
                .bind(productId, ...chunk)
                .all();
            for (const row of results || []) {
                if (row?.id) {
                    ownedIds.add(String(row.id));
                }
            }
        }
        return ownedIds;
    }
    async updateMovingAverageCost(variantId, newlyArrivedQuantity, totalArrivedCost) {
        const safeArrivedQty = Math.max(0, Number(newlyArrivedQuantity) || 0);
        if (!variantId || safeArrivedQty <= 0)
            return false;
        const maxAttempts = 3;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const row = await this.db
                .prepare(`
                    SELECT
                        COALESCE(ib.on_hand, pv.stock_quantity, 0) AS stock_quantity,
                        pv.cost_price,
                        pv.updated_at
                    FROM product_variants pv
                    LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
                    WHERE pv.id = ?
                `)
                .bind(variantId)
                .first();
            if (!row)
                return false;
            const currentStockQty = Math.max(0, Number(row.stock_quantity) || 0);
            const currentCost = Number(row.cost_price) || 0;
            const safeArrivedCost = Number(totalArrivedCost) || 0;
            const preArrivalQty = Math.max(currentStockQty - safeArrivedQty, 0);
            const denominator = preArrivalQty + safeArrivedQty;
            if (denominator <= 0)
                return false;
            const nextCost = ((preArrivalQty * currentCost) + safeArrivedCost) / denominator;
            const nextUpdatedAt = Math.max(now(), Number(row.updated_at || 0) + 1);
            const result = row.updated_at !== undefined && row.updated_at !== null
                ? await this.db
                    .prepare('UPDATE product_variants SET cost_price = ?, updated_at = ? WHERE id = ? AND updated_at = ?')
                    .bind(nextCost, nextUpdatedAt, variantId, row.updated_at)
                    .run()
                : await this.db
                    .prepare('UPDATE product_variants SET cost_price = ?, updated_at = ? WHERE id = ?')
                    .bind(nextCost, nextUpdatedAt, variantId)
                    .run();
            if (hasChanges(result)) {
                return true;
            }
        }
        return false;
    }
    buildAuditEvents(productId, beforeVariants = [], afterVariants = []) {
        const beforeMap = new Map((beforeVariants || []).map((variant) => [variant.id, variant]));
        const afterMap = new Map((afterVariants || []).map((variant) => [variant.id, variant]));
        const events = [];
        const trackedFields = [
            'sku', 'price', 'cost_price', 'stock_quantity', 'alert_threshold',
            'status', 'barcode', 'supplier_sku', 'options_values',
        ];
        const pickTracked = (variant) => trackedFields.reduce((acc, field) => {
            acc[field] = variant?.[field] ?? null;
            return acc;
        }, {});
        for (const afterVariant of afterVariants || []) {
            const beforeVariant = beforeMap.get(afterVariant.id);
            if (!beforeVariant) {
                events.push({
                    variant_id: afterVariant.id,
                    product_id: productId,
                    action: 'variant_created',
                    changes: { after: pickTracked(afterVariant) },
                });
                continue;
            }
            const beforeTracked = pickTracked(beforeVariant);
            const afterTracked = pickTracked(afterVariant);
            if (JSON.stringify(beforeTracked) !== JSON.stringify(afterTracked)) {
                events.push({
                    variant_id: afterVariant.id,
                    product_id: productId,
                    action: 'variant_updated',
                    changes: { before: beforeTracked, after: afterTracked },
                });
            }
        }
        for (const beforeVariant of beforeVariants || []) {
            if (!afterMap.has(beforeVariant.id)) {
                events.push({
                    variant_id: beforeVariant.id,
                    product_id: productId,
                    action: 'variant_archived',
                    changes: { before: pickTracked(beforeVariant), after: { status: 'archived' } },
                });
            }
        }
        return events;
    }
    async syncVariantPlan(productId, variantsData, existingRows = null, { collectMode = false, externalStatements = null } = {}) {
        const timestamp = now();
        const statements = collectMode ? (externalStatements || []) : [];
        const incomingList = Array.isArray(variantsData) ? variantsData : [];
        // R2（审查发现 2）：对已匹配的已有变体忽略传入的 stock_quantity 并
        // 汇总告知调用方——库存的唯一变更入口是盘点/收货/履约等带台账的
        // 业务事件，目录编辑/导入绝不再绝对覆盖 on_hand（旧实现会在并发
        // 出入库下丢失库存变动且不留任何 ledger 痕迹）
        const stockIgnored = [];
        const existingResult = existingRows == null && !collectMode
            ? await this.db
                .prepare(`
                    SELECT
                        pv.id,
                        pv.variant_signature,
                        pv.status,
                        COALESCE(ib.on_hand, pv.stock_quantity, 0) AS stock_quantity
                    FROM product_variants pv
                    LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
                    WHERE pv.product_id = ?
                `)
                .bind(productId)
                .all()
            : null;
        const resolvedExistingRows = existingRows == null
            ? (existingResult?.results || [])
            : (Array.isArray(existingRows) ? existingRows : []);
        const existingById = new Map(resolvedExistingRows.map((row) => [row.id, row]));
        const existingBySignature = new Map(resolvedExistingRows
            .filter((row) => String(row.variant_signature || '').trim() !== '')
            .map((row) => [row.variant_signature, row]));
        const retainedIds = new Set();
        const incomingSignatures = new Set();
        let createdCount = 0;
        let updatedCount = 0;
        let archivedCount = 0;
        let reactivatedCount = 0;
        // 1. Archive variants that are no longer retained (soft delete)
        // NOTE: We append this statement after retainedIds is finalized.
        // 2. Upsert each incoming variant
        // SQLite UPSERT syntax: INSERT INTO ... ON CONFLICT(id) DO UPDATE SET ...
        const variantStatementGroups = [];
        const results = [];
        for (const v of incomingList) {
            const optionsValues = this.normalizeOptionsValues(v.options_values || {});
            const variantSignature = this.buildVariantSignature(optionsValues);
            if (incomingSignatures.has(variantSignature)) {
                throw new Error('duplicate variant signature in payload');
            }
            incomingSignatures.add(variantSignature);
            let targetExisting = null;
            const existingByIncomingId = v.id ? existingById.get(v.id) : null;
            if (existingByIncomingId &&
                !retainedIds.has(existingByIncomingId.id)) {
                targetExisting = existingByIncomingId;
            }
            else {
                const existingBySameSignature = existingBySignature.get(variantSignature);
                if (existingBySameSignature && !retainedIds.has(existingBySameSignature.id)) {
                    targetExisting = existingBySameSignature;
                }
            }
            const id = targetExisting ? targetExisting.id : generateId();
            if (!targetExisting) {
                createdCount += 1;
            }
            else if (targetExisting.status === 'archived') {
                reactivatedCount += 1;
            }
            else {
                updatedCount += 1;
            }
            const sku = this.buildVariantSku(v.sku, id);
            // R2：已有变体（含归档复活）不消费传入 stock_quantity——ON CONFLICT
            // UPDATE 分支不再更新 stock_quantity，新建分支才使用初始值建账
            const isNewVariant = !targetExisting;
            const incomingStockProvided = v.stock_quantity !== undefined;
            const resolvedStockQuantity = isNewVariant
                ? Math.max(Number(v.stock_quantity) || 0, 0)
                : Math.max(0, Number(targetExisting?.stock_quantity) || 0);
            if (!isNewVariant && incomingStockProvided) {
                stockIgnored.push(id);
            }
            retainedIds.add(id);
            // 注意 ON CONFLICT UPDATE 的 SET 子句不含 stock_quantity：目录
            // 同步只维护商品属性，库存一律由带台账的业务事件推进（R2）
            const variantGroup = [
                this.db.prepare(`INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, alert_threshold, options_values, variant_signature, image_id, status, barcode, supplier_sku, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET
                        sku = excluded.sku,
                        price = excluded.price,
                        cost_price = excluded.cost_price,
                        alert_threshold = excluded.alert_threshold,
                        options_values = excluded.options_values,
                        variant_signature = excluded.variant_signature,
                        image_id = excluded.image_id,
                        status = excluded.status,
                        barcode = excluded.barcode,
                        supplier_sku = excluded.supplier_sku,
                        updated_at = excluded.updated_at`).bind(id, productId, sku, Number(v.price) || 0, v.cost_price !== undefined && v.cost_price !== null ? Number(v.cost_price) : null, resolvedStockQuantity, normalizeAlertThreshold(v.alert_threshold), JSON.stringify(optionsValues), variantSignature, v.image_id || null, v.status || 'active', this.normalizeExternalCode(v.barcode), this.normalizeExternalCode(v.supplier_sku), timestamp, timestamp),
            ];
            if (isNewVariant) {
                // R2 & H-13 & CAT-06：新变体初始建账统一走 inventory-write-statements.js，绝不覆盖既有余额
                variantGroup.push(buildInitialBalanceStatement(this.db, {
                    variantId: id,
                    initialStock: resolvedStockQuantity,
                    timestamp,
                }));
                if (resolvedStockQuantity > 0) {
                    variantGroup.push(...buildVariantInitLedgerStatements(this.db, {
                        variantId: id,
                        productId,
                        initialStock: resolvedStockQuantity,
                        timestamp,
                    }));
                }
            }
            variantStatementGroups.push(variantGroup);
            results.push({ ...v, id, sku, product_id: productId });
        }
        const idsToArchive = resolvedExistingRows
            .filter((row) => row.status !== 'archived' && !retainedIds.has(row.id))
            .map((row) => row.id);
        archivedCount = idsToArchive.length;
        const archiveGroups = [];
        if (idsToArchive.length > 0) {
            for (const archiveIdChunk of chunkArray(idsToArchive, SAFE_D1_IN_CHUNK_SIZE)) {
                const placeholders = archiveIdChunk.map(() => '?').join(',');
                archiveGroups.push([
                    this.db.prepare(`UPDATE product_variants
                         SET status = 'archived', updated_at = ?
                         WHERE product_id = ? AND status <> 'archived' AND id IN (${placeholders})`).bind(timestamp, productId, ...archiveIdChunk),
                ]);
            }
        }
        const allGroups = [...archiveGroups, ...variantStatementGroups];
        if (collectMode) {
            for (const group of allGroups) {
                statements.push(...group);
            }
        } else {
            try {
                await executeAtomicStatementGroups(this.db, allGroups);
            }
            catch (error) {
                this.wrapConstraintError(error);
            }
        }
        results.createdCount = createdCount;
        results.updatedCount = updatedCount;
        results.archivedCount = archivedCount;
        results.reactivatedCount = reactivatedCount;
        results.deletedCount = archivedCount;
        // R2：被忽略的 stock_quantity 对应的变体 id 清单，调用方负责日志/提示
        results.stockIgnored = stockIgnored;
        return results;
    }
    async syncVariants(productId, variantsData) {
        return this.syncVariantPlan(productId, variantsData);
    }
    async bulkSyncFromImport(plans = []) {
        const planList = Array.isArray(plans) ? plans : [];
        const successes = [];
        const failures = [];
        // 每产品独立执行 batch，保持原有的成功/失败粒度
        // 单产品失败不影响其他产品
        for (const plan of planList) {
            try {
                const results = await this.syncVariantPlan(plan.productId, plan.variantsToSync, plan.existingVariants || []);
                // R2：导入对已匹配的已有变体忽略 stock_quantity，逐计划告警
                if (Array.isArray(results.stockIgnored) && results.stockIgnored.length > 0) {
                    this.warnIgnoredStock(
                        `bulk import ${plan?.productId || plan?.itemKey || ''}`,
                        results.stockIgnored
                    );
                }
                successes.push({
                    itemKey: plan.itemKey,
                    productId: plan.productId,
                    stats: {
                        createdCount: results.createdCount ?? plan?.fallbackStats?.createdCount ?? 0,
                        updatedCount: results.updatedCount ?? plan?.fallbackStats?.updatedCount ?? 0,
                        archivedCount: results.archivedCount ?? plan?.fallbackStats?.archivedCount ?? 0,
                        reactivatedCount: results.reactivatedCount ?? plan?.fallbackStats?.reactivatedCount ?? 0,
                        // R2：导入对已有变体忽略 stock_quantity 的数量（供结果提示）
                        stockIgnoredCount: Array.isArray(results.stockIgnored)
                            ? results.stockIgnored.length
                            : 0,
                    },
                    variants: results,
                });
            }
            catch (error) {
                failures.push({
                    itemKey: plan?.itemKey,
                    productId: plan?.productId || null,
                    error,
                });
            }
        }
        return { successes, failures };
    }

    /**
     * CAT-04: 采购单/选择弹窗专用活跃变体分页查询。
     * 严格区分 available_quantity = 0 与 null/undefined（杜绝 `0 || stock_quantity` 虚报可用库存），
     * 同时返回 reserved_quantity。
     */
    async listActiveVariantsForPicker({ search = '', page = 1, limit = 50 } = {}) {
        const { page: safePage, limit: safeLimit, offset } = parseRepoPagination(
            { page, limit },
            { defaultPage: 1, defaultLimit: 50, maxLimit: 200 }
        );
        const keyword = String(search || '').trim();
        let where = 'WHERE pv.status = ?';
        const binds = ['active'];
        if (keyword) {
            where += `
              AND (
                p.name LIKE ? ${LIKE_ESCAPE_CLAUSE}
                OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE}
                OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE}
                OR pv.sku LIKE ? ${LIKE_ESCAPE_CLAUSE}
                OR pv.variant_code LIKE ? ${LIKE_ESCAPE_CLAUSE}
              )
            `;
            const like = buildContainsPattern(keyword);
            binds.push(like, like, like, like, like);
        }

        const countSql = `
            SELECT COUNT(*) AS total
            FROM product_variants pv
            JOIN products p ON p.id = pv.product_id
            ${where}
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
              COALESCE(ib.on_hand, pv.stock_quantity, 0) AS stock_quantity,
              COALESCE(ib.reserved, 0) AS reserved_quantity,
              COALESCE(ib.available, COALESCE(ib.on_hand, pv.stock_quantity, 0)) AS available_quantity,
              pv.alert_threshold,
              pv.moq,
              pv.pack_size,
              pv.order_step,
              pv.image_id AS variant_image_id
            FROM product_variants pv
            JOIN products p ON p.id = pv.product_id
            LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
            ${where}
            ORDER BY p.updated_at DESC, p.created_at DESC, pv.created_at ASC
            LIMIT ? OFFSET ?
        `;

        const countResult = await this.db.prepare(countSql).bind(...binds).all();
        const total = Number(countResult?.results?.[0]?.total || 0);
        const listResult = await this.db.prepare(listSql).bind(...binds, safeLimit, offset).all();

        const items = (listResult?.results || []).map((row) => {
            const productImages = parseJsonArray(row.product_images, []);
            const variantOptions = parseJsonObject(row.variant_options, {});
            const stockQuantity = Number(row.stock_quantity ?? 0);
            const availableQuantity =
                row.available_quantity !== null && row.available_quantity !== undefined
                    ? Number(row.available_quantity)
                    : stockQuantity;
            return {
                variant_id: row.variant_id,
                product_id: row.product_id,
                product_name: row.product_name,
                brand: row.brand || '',
                spu: row.spu || '',
                sku: row.variant_sku || '',
                variant_code: row.variant_code || null,
                variant_options: variantOptions,
                stock_quantity: Number.isFinite(stockQuantity) ? stockQuantity : 0,
                reserved_quantity: Number(row.reserved_quantity ?? 0) || 0,
                available_quantity: Number.isFinite(availableQuantity) ? availableQuantity : 0,
                unit_cost: Number(row.cost_price || 0),
                moq: row.moq ?? null,
                pack_size: row.pack_size ?? null,
                order_step: row.order_step ?? null,
                image: row.variant_image_id || (Array.isArray(productImages) && productImages[0]) || null,
            };
        });

        return {
            items,
            total,
            page: safePage,
            limit: safeLimit,
            totalPages: Math.ceil(total / safeLimit),
        };
    }

    /**
     * R2：目录编辑/导入的 stock_quantity 忽略告警（由调用方在响应/日志中透出）
     */
    warnIgnoredStock(context, stockIgnored = []) {
        if (!Array.isArray(stockIgnored) || stockIgnored.length === 0) return;
        console.warn(
            `[ProductVariantRepository] stock_quantity ignored for ${stockIgnored.length} existing ` +
                `variant(s) in ${context}: ${stockIgnored.join(', ')} — ` +
                `stock changes must go through stocktake/receipt/fulfillment events`
        );
    }
}
