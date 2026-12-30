import { generateId, now } from '../api/utils/id.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { inClause } from '../api/utils/sql.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import { executeAtomicBatch } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError, isUniqueConstraintError } from '../lib/db/errors.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../lib/hono/errors.js';
import { assertStoreInScope } from '../lib/hono/_shared/data-scope.js';
import { SettingsRepository } from '../repositories/SettingsRepository.js';
import { StoreRepository } from '../repositories/StoreRepository.js';

export const CROSS_STORE_VISIBILITY_SETTING_KEY = 'inventory.cross_store_visibility_mode';
export const VALID_VISIBILITY_MODES = Object.freeze(['off', 'availability_only', 'exact_quantity']);

export function normalizeVisibilityMode(raw) {
  const value = String(raw || '')
    .trim()
    .toLowerCase();
  if (VALID_VISIBILITY_MODES.includes(value)) return value;
  return 'off';
}

function formatTransferNo(timestamp = Date.now()) {
  const d = new Date(timestamp);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const suffix = generateId().replace(/-/g, '').slice(0, 6).toUpperCase();
  return `TRF-${y}${m}${day}-${suffix}`;
}

function mapTransferRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    transferNo: row.transfer_no,
    fromStoreId: row.from_store_id,
    fromStoreName: row.from_store_name || null,
    fromStoreCode: row.from_store_code || null,
    toStoreId: row.to_store_id,
    toStoreName: row.to_store_name || null,
    toStoreCode: row.to_store_code || null,
    variantId: row.variant_id,
    variantSku: row.variant_sku || null,
    productId: row.product_id || null,
    productName: row.product_name || null,
    quantity: Number(row.quantity || 0),
    status: row.status,
    note: row.note || null,
    requestedBy: row.requested_by || null,
    approvedBy: row.approved_by || null,
    dispatchedBy: row.dispatched_by || null,
    receivedBy: row.received_by || null,
    cancelledBy: row.cancelled_by || null,
    cancelReason: row.cancel_reason || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dispatchedAt: row.dispatched_at || null,
    receivedAt: row.received_at || null,
    cancelledAt: row.cancelled_at || null,
  };
}

/**
 * 门店本地现货库存、三档跨店可见性裁剪与原子调拨引擎（INV-08）
 *
 * 严格保持既有 B1 总账（inventory_balances）纯净，仅读写 store_inventory_balances、
 * store_inventory_ledger 与 store_inventory_transfers；保证每笔门店库存变更与台账
 * 同 batch 原子落库（SUM(quantity_delta) === store_inventory_balances.on_hand）。
 */
export class StoreInventoryService {
  db;
  storeRepo;
  settingsRepo;
  now;

  constructor(db, deps = {}) {
    this.db = db;
    this.storeRepo = deps.storeRepo || new StoreRepository(db, { now: deps.now });
    this.settingsRepo = deps.settingsRepo || new SettingsRepository(db);
    this.now = deps.now || now;
  }

  _buildActiveLocalStoreGuardStatements(storeId) {
    return [
      this.db
        .prepare(
          `UPDATE stores
           SET updated_at = updated_at
           WHERE id = ? AND is_active = 1 AND has_local_inventory = 1`
        )
        .bind(storeId),
      buildPreviousWriteAssertionStatement(this.db),
    ];
  }

  _buildStoreLedgerFromCurrentBalanceStatements({
    storeId,
    variantId,
    eventType,
    quantityDelta,
    referenceType,
    referenceId,
    actorId = null,
    note = null,
    createdAt,
  }) {
    return [
      this.db
        .prepare(
          `INSERT INTO store_inventory_ledger (
             id, store_id, variant_id, event_type, quantity_delta, balance_after,
             reference_type, reference_id, actor_id, note, created_at
           )
           SELECT ?, ?, ?, ?, ?, sib.on_hand, ?, ?, ?, ?, ?
           FROM store_inventory_balances sib
           WHERE sib.store_id = ? AND sib.variant_id = ?`
        )
        .bind(
          generateId(),
          storeId,
          variantId,
          eventType,
          quantityDelta,
          referenceType,
          referenceId,
          actorId,
          note,
          createdAt,
          storeId,
          variantId
        ),
      buildPreviousWriteAssertionStatement(this.db),
    ];
  }

  async getGlobalVisibilityMode() {
    try {
      const row = await this.settingsRepo.get(CROSS_STORE_VISIBILITY_SETTING_KEY);
      return normalizeVisibilityMode(row?.value);
    } catch {
      return 'off';
    }
  }

  async setGlobalVisibilityMode(mode) {
    const normalized = normalizeVisibilityMode(mode);
    if (
      !VALID_VISIBILITY_MODES.includes(
        String(mode || '')
          .trim()
          .toLowerCase()
      )
    ) {
      throw new BadRequestError('跨店库存可见性仅支持 off / availability_only / exact_quantity');
    }
    await this.settingsRepo.upsert(CROSS_STORE_VISIBILITY_SETTING_KEY, {
      value: normalized,
      category: 'inventory',
      description:
        '跨店库存可见性模式：off(严格隔离) | availability_only(仅显示有货门店) | exact_quantity(显示精确现货件数)',
    });
    return normalized;
  }

  /**
   * 后端统一跨店现货可见性裁剪（INV-08 停用锚点 Fail-Closed）：
   * - global（总部）→ 返回全部启用门店本地库存的精确明细；
   * - store/sales → 返回本人所属启用门店精确现货；
   *   锚点门店缺失、已停用（is_active != 1）或 allow_cross_store_inventory_view === 0 时
   *   一律 Fail-Closed 强制 effectivePeerMode = 'off'，绝不回落全局模式泄露他店库存。
   */
  async resolveVisibleStoreInventory(
    variantIds = [],
    {
      scope = null,
      viewerStoreIds = null,
      activeStoreId = null,
      globalMode = null,
      strictActiveStore = false,
    } = {}
  ) {
    const uniqueVariantIds = [...new Set((variantIds || []).filter(Boolean))];
    const result = {};
    for (const vid of uniqueVariantIds) {
      result[vid] = {
        visibilityMode: 'off',
        ownStores: [],
        peerStores: [],
      };
    }
    if (uniqueVariantIds.length === 0) return result;

    const isGlobal = scope?.mode === 'global';
    const ownStoreIdSet = new Set();
    if (!isGlobal) {
      for (const sid of viewerStoreIds || []) {
        if (sid) ownStoreIdSet.add(sid);
      }
      for (const sid of scope?.storeIds || []) {
        if (sid) ownStoreIdSet.add(sid);
      }
      for (const sid of scope?.salesStoreIds || []) {
        if (sid) ownStoreIdSet.add(sid);
      }
      // 严禁将未授权的外部 activeStoreId 加入 ownStoreIdSet（防跨店库存 IDOR 泄露）
      if (activeStoreId && !ownStoreIdSet.has(activeStoreId)) {
        if (strictActiveStore) {
          throw new ForbiddenError('无权按未授权门店视角查询跨店库存');
        }
      }
    }

    if (!isGlobal && scope?.mode === 'none' && ownStoreIdSet.size === 0) {
      if (strictActiveStore) {
        throw new ForbiddenError('无权查看门店库存');
      }
      return result;
    }

    const effectiveGlobalMode =
      globalMode !== null && globalMode !== undefined
        ? normalizeVisibilityMode(globalMode)
        : await this.getGlobalVisibilityMode();

    // INV-08：加载门店时不按 is_active 过滤，确保已停用锚点门店可被准确识别并 Fail-Closed
    const { results: allStores = [] } = await this.db
      .prepare(
        `SELECT id, code, name, is_active, has_local_inventory,
                allow_cross_store_inventory_view, share_inventory_to_peers, sort_order
         FROM stores
         ORDER BY sort_order ASC, name ASC
         LIMIT 1000`
      )
      .all();

    const storeById = new Map(allStores.map((s) => [s.id, s]));

    // 计算当前查看方的有效跨店可见性模式（锚点门店缺失、已停用或显式关闭均 Fail-Closed 为 off）
    let effectivePeerMode = 'off';
    if (isGlobal) {
      effectivePeerMode = 'exact_quantity';
    } else {
      const authorizedActiveStoreId =
        activeStoreId && ownStoreIdSet.has(activeStoreId) ? activeStoreId : null;
      const anchorStoreId = authorizedActiveStoreId || [...ownStoreIdSet][0] || null;
      const anchorStore = anchorStoreId ? storeById.get(anchorStoreId) : null;
      if (
        !anchorStore ||
        Number(anchorStore.is_active) !== 1 ||
        anchorStore.allow_cross_store_inventory_view === 0
      ) {
        effectivePeerMode = 'off';
      } else if (anchorStore.allow_cross_store_inventory_view === 1) {
        effectivePeerMode =
          effectiveGlobalMode === 'off' ? 'availability_only' : effectiveGlobalMode;
      } else {
        effectivePeerMode = effectiveGlobalMode;
      }
    }

    // 分块拉取变体在启用本地库存门店中的现货余额
    const balanceRows = [];
    for (let i = 0; i < uniqueVariantIds.length; i += 80) {
      const chunk = uniqueVariantIds.slice(i, i + 80);
      const { results = [] } = await this.db
        .prepare(
          `SELECT sib.store_id, sib.variant_id, sib.on_hand, sib.updated_at
           FROM store_inventory_balances sib
           JOIN stores st ON st.id = sib.store_id
           WHERE st.is_active = 1
             AND st.has_local_inventory = 1
             AND sib.variant_id IN ${inClause(chunk)}`
        )
        .bind(...chunk)
        .all();
      balanceRows.push(...results);
    }

    const balancesByVariant = new Map();
    for (const row of balanceRows) {
      if (!balancesByVariant.has(row.variant_id)) {
        balancesByVariant.set(row.variant_id, new Map());
      }
      balancesByVariant.get(row.variant_id).set(row.store_id, Number(row.on_hand || 0));
    }

    const activeLocalStores = allStores.filter(
      (s) => Number(s.is_active) === 1 && Boolean(s.has_local_inventory)
    );

    for (const vid of uniqueVariantIds) {
      const variantStoreBalances = balancesByVariant.get(vid) || new Map();
      const ownStores = [];
      const peerStores = [];

      if (isGlobal) {
        for (const st of activeLocalStores) {
          const onHand = variantStoreBalances.get(st.id) || 0;
          ownStores.push({
            storeId: st.id,
            storeName: st.name,
            storeCode: st.code,
            inStock: onHand > 0,
            onHand,
          });
        }
      } else {
        for (const st of activeLocalStores) {
          const onHand = variantStoreBalances.get(st.id) || 0;
          if (ownStoreIdSet.has(st.id)) {
            ownStores.push({
              storeId: st.id,
              storeName: st.name,
              storeCode: st.code,
              inStock: onHand > 0,
              onHand,
            });
            continue;
          }

          if (effectivePeerMode === 'off') continue;
          if (st.share_inventory_to_peers === 0) continue;
          if (onHand <= 0) continue;

          if (effectivePeerMode === 'availability_only') {
            peerStores.push({
              storeId: st.id,
              storeName: st.name,
              storeCode: st.code,
              inStock: true,
            });
          } else {
            peerStores.push({
              storeId: st.id,
              storeName: st.name,
              storeCode: st.code,
              inStock: true,
              onHand,
            });
          }
        }
      }

      result[vid] = {
        visibilityMode: effectivePeerMode,
        ownStores,
        peerStores,
      };
    }

    return result;
  }

  /**
   * 只读查询指定门店与变体的本地现货 on_hand（供调拨充足性校验走 Service 边界）
   */
  async getLocalStockBalance(storeId, variantId) {
    if (!storeId || !variantId) return 0;
    const row = await this.db
      .prepare(
        `SELECT on_hand FROM store_inventory_balances WHERE store_id = ? AND variant_id = ? LIMIT 1`
      )
      .bind(storeId, variantId)
      .first();
    return Number(row?.on_hand || 0);
  }

  async listStoreInventory(
    storeId,
    { page = 1, limit = 50, search = '', onlyInStock = false, scope } = {}
  ) {
    assertStoreInScope(scope, storeId, '无权查看该门店的现货库存');
    const store = await this.storeRepo.findById(storeId);
    if (!store) throw new NotFoundError('门店不存在');

    const { limit: safeLimit, offset } = parseRepoPagination(
      { page, limit },
      { defaultPage: 1, defaultLimit: 50, maxLimit: 100 }
    );

    const conditions = ['sib.store_id = ?'];
    const bindings = [storeId];
    if (onlyInStock) {
      conditions.push('sib.on_hand > 0');
    }
    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const pattern = buildContainsPattern(trimmedSearch);
      conditions.push(
        `(COALESCE(pv.sku, '') LIKE ? ${LIKE_ESCAPE_CLAUSE} OR COALESCE(p.name, '') LIKE ? ${LIKE_ESCAPE_CLAUSE})`
      );
      bindings.push(pattern, pattern);
    }

    const whereClause = conditions.join(' AND ');
    const [countRow, listRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM store_inventory_balances sib
           JOIN product_variants pv ON pv.id = sib.variant_id
           JOIN products p ON p.id = pv.product_id
           WHERE ${whereClause}`
        )
        .bind(...bindings)
        .first(),
      this.db
        .prepare(
          `SELECT sib.store_id, sib.variant_id, sib.on_hand, sib.updated_at,
                  pv.sku AS variant_sku, pv.product_id, pv.price AS variant_price,
                  p.name AS product_name, p.brand AS product_brand
           FROM store_inventory_balances sib
           JOIN product_variants pv ON pv.id = sib.variant_id
           JOIN products p ON p.id = pv.product_id
           WHERE ${whereClause}
           ORDER BY sib.on_hand DESC, sib.updated_at DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, safeLimit, offset)
        .all(),
    ]);

    const total = Number(countRow?.total || 0);
    return {
      store,
      results: (listRows?.results || []).map((row) => ({
        storeId: row.store_id,
        variantId: row.variant_id,
        productId: row.product_id,
        productName: row.product_name,
        brand: row.product_brand || null,
        sku: row.variant_sku || null,
        price: row.variant_price ?? null,
        onHand: Number(row.on_hand || 0),
        updatedAt: row.updated_at,
      })),
      total,
      pages: Math.ceil(total / safeLimit),
    };
  }

  /**
   * 构建原子调整门店本地现货库存批处理计划（P1-8：供路由层 `prepareAtomicBatch` 单批合并
   * 业务写 + `command_idempotency` finalize，以及服务层 `adjustStoreInventory` 共享真源）。
   * - `set` 与 `delta` 均采用严格行级 CAS + 活跃本地仓守卫，确保台账 `balance_after` 与
   *   幂等缓存响应 `data.onHand` 100% 精确一致且零重复扣减窗口。
   */
  async prepareAdjustStoreInventoryBatch(
    storeId,
    variantId,
    { mode = 'set', quantity, note = null },
    { scope, actor = null, referenceId = null }
  ) {
    assertStoreInScope(scope, storeId, '无权调整该门店的现货库存');

    const store = await this.storeRepo.findById(storeId);
    if (!store) throw new NotFoundError('门店不存在');
    if (!store.isActive) {
      throw new BadRequestError('该门店已停用，无法调整现货库存');
    }
    if (!store.hasLocalInventory) {
      throw new BadRequestError('该门店尚未开启「门店独立库存」，请先在门店设置中开启');
    }

    const variant = await this.db
      .prepare('SELECT id FROM product_variants WHERE id = ? LIMIT 1')
      .bind(variantId)
      .first();
    if (!variant) {
      throw new NotFoundError('商品规格不存在');
    }

    const qty = Math.trunc(Number(quantity));
    if (!Number.isFinite(qty)) {
      throw new BadRequestError('库存数量必须为整数');
    }
    if (mode !== 'set' && mode !== 'delta') {
      throw new BadRequestError('不支持的库存调整模式');
    }
    if (mode === 'set' && qty < 0) {
      throw new BadRequestError('库存数量不能为负数');
    }
    if (mode === 'delta' && qty === 0) {
      throw new BadRequestError('库存变更量不能为 0');
    }

    const timestamp = this.now();
    const actorId = actor?.id || actor?.sub || null;
    const normalizedNote = note ? String(note).trim() : null;
    const refId = referenceId || `${storeId}:${variantId}:${timestamp}`;

    const currentRow = await this.db
      .prepare(
        'SELECT on_hand FROM store_inventory_balances WHERE store_id = ? AND variant_id = ? LIMIT 1'
      )
      .bind(storeId, variantId)
      .first();
    const hasRow = Boolean(currentRow);
    const prevOnHand = hasRow ? Number(currentRow.on_hand || 0) : 0;

    let nextOnHand;
    let quantityDelta;
    let eventType;
    let conflictMessage;

    if (mode === 'set') {
      nextOnHand = qty;
      quantityDelta = qty - prevOnHand;
      eventType = 'manual_set';
      conflictMessage = '门店状态或现货库存已被并发修改，请刷新后重试';
    } else {
      nextOnHand = prevOnHand + qty;
      if (nextOnHand < 0) {
        throw new ConflictError('门店现货库存不足，无法扣减');
      }
      quantityDelta = qty;
      eventType = 'manual_delta';
      conflictMessage =
        qty < 0
          ? '门店现货库存不足或已被并发修改，无法扣减'
          : '门店状态或现货库存已被并发修改，请刷新后重试';
    }

    const balanceStatements = hasRow
      ? [
          this.db
            .prepare(
              `UPDATE store_inventory_balances
               SET on_hand = ?, updated_at = ?
               WHERE store_id = ? AND variant_id = ? AND on_hand = ?`
            )
            .bind(nextOnHand, timestamp, storeId, variantId, prevOnHand),
          buildPreviousWriteAssertionStatement(this.db),
        ]
      : [
          this.db
            .prepare(
              `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
               VALUES (?, ?, ?, ?)`
            )
            .bind(storeId, variantId, nextOnHand, timestamp),
        ];

    const statements = [
      ...this._buildActiveLocalStoreGuardStatements(storeId),
      ...balanceStatements,
      this.db
        .prepare(
          `INSERT INTO store_inventory_ledger (
             id, store_id, variant_id, event_type, quantity_delta, balance_after,
             reference_type, reference_id, actor_id, note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'store_inventory_adjust', ?, ?, ?, ?)`
        )
        .bind(
          generateId(),
          storeId,
          variantId,
          eventType,
          quantityDelta,
          nextOnHand,
          refId,
          actorId,
          normalizedNote,
          timestamp
        ),
    ];

    const mapError = (err) => {
      if (isPreviousWriteAssertionError(err) || isUniqueConstraintError(err)) {
        return new ConflictError(conflictMessage);
      }
      return err;
    };

    return {
      statements,
      data: {
        storeId,
        variantId,
        onHand: nextOnHand,
        updatedAt: timestamp,
      },
      mapError,
    };
  }

  /**
   * 原子调整门店本地现货库存（INV-08）：
   * - 严禁调整已停用或未启用独立库存的门店（并在 SQL 事务内再次守卫）；
   * - 支持 set 绝对盘点与 delta 增减，同 batch 原子落账 `store_inventory_ledger`，
   *   严格保障 `SUM(quantity_delta) === store_inventory_balances.on_hand`。
   */
  async adjustStoreInventory(storeId, variantId, payload, options) {
    const prepared = await this.prepareAdjustStoreInventoryBatch(
      storeId,
      variantId,
      payload,
      options
    );
    try {
      await executeAtomicBatch(this.db, prepared.statements);
    } catch (err) {
      throw prepared.mapError(err);
    }
    return prepared.data;
  }

  /**
   * 列表查询调拨单（INV-08：使用 json_each(?) 绑定多门店作用域，彻底消除 40 店截断）
   */
  async listTransfers({ storeId = '', status = '', page = 1, limit = 50, scope } = {}) {
    const { limit: safeLimit, offset } = parseRepoPagination(
      { page, limit },
      { defaultPage: 1, defaultLimit: 50, maxLimit: 100 }
    );

    const conditions = ['1=1'];
    const bindings = [];

    if (scope?.mode === 'stores') {
      const scoped = [
        ...new Set((scope.storeIds || []).map((id) => String(id || '').trim()).filter(Boolean)),
      ];
      if (scoped.length === 0) return { results: [], total: 0, pages: 0 };
      const scopedJson = JSON.stringify(scoped);
      conditions.push(
        '(t.from_store_id IN (SELECT value FROM json_each(?)) OR t.to_store_id IN (SELECT value FROM json_each(?)))'
      );
      bindings.push(scopedJson, scopedJson);
    } else if (!scope || scope.mode === 'none') {
      throw new ForbiddenError('无权查看门店调拨单');
    }

    const trimmedStoreId = String(storeId || '').trim();
    if (trimmedStoreId) {
      if (scope?.mode === 'stores') {
        assertStoreInScope(scope, trimmedStoreId, '无权筛选未授权门店的调拨单');
      }
      conditions.push('(t.from_store_id = ? OR t.to_store_id = ?)');
      bindings.push(trimmedStoreId, trimmedStoreId);
    }

    const trimmedStatus = String(status || '').trim();
    if (trimmedStatus) {
      conditions.push('t.status = ?');
      bindings.push(trimmedStatus);
    }

    const whereClause = conditions.join(' AND ');
    const [countRow, listRows] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM store_inventory_transfers t WHERE ${whereClause}`)
        .bind(...bindings)
        .first(),
      this.db
        .prepare(
          `SELECT t.*,
                  fs.name AS from_store_name, fs.code AS from_store_code,
                  ts.name AS to_store_name, ts.code AS to_store_code,
                  pv.sku AS variant_sku, pv.product_id,
                  p.name AS product_name
           FROM store_inventory_transfers t
           JOIN stores fs ON fs.id = t.from_store_id
           JOIN stores ts ON ts.id = t.to_store_id
           JOIN product_variants pv ON pv.id = t.variant_id
           JOIN products p ON p.id = pv.product_id
           WHERE ${whereClause}
           ORDER BY t.created_at DESC, t.id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, safeLimit, offset)
        .all(),
    ]);

    const total = Number(countRow?.total || 0);
    return {
      results: (listRows?.results || []).map(mapTransferRow),
      total,
      pages: Math.ceil(total / safeLimit),
    };
  }

  /**
   * 按主键 ID 查询单张调拨单（公开只读接口，供 AI 提案预检与槽位解析使用）
   */
  async getTransferById(id) {
    const normalized = String(id || '').trim();
    if (!normalized) return null;
    return this._getTransferByIdRaw(normalized);
  }

  /**
   * 按调拨单号关键字检索调拨单（参数化 SQL，按 scope 限制管辖门店，最多返回 limit 条）
   */
  async searchTransfersByNo(keyword, { scope = null, limit = 10 } = {}) {
    const trimmed = String(keyword || '').trim();
    if (!trimmed) return [];
    const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 20);
    const escaped = trimmed.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const likePattern = `%${escaped}%`;
    const params = [likePattern, trimmed];
    let scopeWhere = '';
    if (scope?.mode === 'stores') {
      const storeIds = Array.isArray(scope.storeIds) ? scope.storeIds : [];
      if (storeIds.length === 0) return [];
      scopeWhere =
        ' AND (t.from_store_id IN (SELECT value FROM json_each(?)) OR t.to_store_id IN (SELECT value FROM json_each(?)))';
      params.push(JSON.stringify(storeIds), JSON.stringify(storeIds));
    } else if (!scope || scope.mode === 'none') {
      return [];
    }
    params.push(safeLimit);

    const { results = [] } = await this.db
      .prepare(
        `SELECT t.id
         FROM store_inventory_transfers t
         WHERE (t.transfer_no LIKE ? ESCAPE '\\' OR t.id = ?)${scopeWhere}
         ORDER BY t.updated_at DESC, t.id DESC
         LIMIT ?`
      )
      .bind(...params)
      .all();

    const items = await Promise.all(results.map((row) => this._getTransferByIdRaw(row.id)));
    return items.filter(Boolean);
  }

  async _getTransferByIdRaw(id) {
    const row = await this.db
      .prepare(
        `SELECT t.*,
                fs.name AS from_store_name, fs.code AS from_store_code,
                ts.name AS to_store_name, ts.code AS to_store_code,
                pv.sku AS variant_sku, pv.product_id,
                p.name AS product_name
         FROM store_inventory_transfers t
         JOIN stores fs ON fs.id = t.from_store_id
         JOIN stores ts ON ts.id = t.to_store_id
         JOIN product_variants pv ON pv.id = t.variant_id
         JOIN products p ON p.id = pv.product_id
         WHERE t.id = ?
         LIMIT 1`
      )
      .bind(id)
      .first();
    return row ? mapTransferRow(row) : null;
  }

  /**
   * 构建原子创建调拨单批处理计划（P1-8：供路由 `prepareAtomicBatch` 单 batch 提交）。
   */
  async prepareCreateTransferBatch(
    { fromStoreId, toStoreId, variantId, quantity, note = null },
    { actor, scope }
  ) {
    if (!fromStoreId || !toStoreId || fromStoreId === toStoreId) {
      throw new BadRequestError('调出门店与调入门店必须为两家不同的门店');
    }

    const qty = Math.trunc(Number(quantity));
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new BadRequestError('调拨数量必须大于 0');
    }

    if (scope?.mode === 'stores') {
      const allowed = scope.storeIds.includes(fromStoreId) || scope.storeIds.includes(toStoreId);
      if (!allowed) {
        throw new ForbiddenError('无权发起与所辖门店无关的调拨单');
      }
    } else if (!scope || scope.mode === 'none') {
      throw new ForbiddenError('无权发起门店调拨单');
    }

    const [fromStore, toStore, variant] = await Promise.all([
      this.storeRepo.findById(fromStoreId),
      this.storeRepo.findById(toStoreId),
      this.db
        .prepare(
          `SELECT pv.id, pv.sku, pv.product_id, p.name AS product_name
           FROM product_variants pv
           LEFT JOIN products p ON p.id = pv.product_id
           WHERE pv.id = ?
           LIMIT 1`
        )
        .bind(variantId)
        .first(),
    ]);
    if (!fromStore || !fromStore.isActive) throw new NotFoundError('调出门店不存在或已停用');
    if (!toStore || !toStore.isActive) throw new NotFoundError('调入门店不存在或已停用');
    if (!fromStore.hasLocalInventory) {
      throw new BadRequestError('调出门店未启用独立现货库存，无法调出');
    }
    if (!toStore.hasLocalInventory) {
      throw new BadRequestError('调入门店未启用独立现货库存，无法接收调拨');
    }
    if (!variant) throw new NotFoundError('商品规格不存在');

    const id = `trf_${generateId().replace(/-/g, '').slice(0, 16)}`;
    const timestamp = this.now();
    const transferNo = formatTransferNo(timestamp);
    const normalizedNote = note ? String(note).trim() : null;
    const actorId = actor?.id || null;

    const statements = [
      ...this._buildActiveLocalStoreGuardStatements(fromStoreId),
      ...this._buildActiveLocalStoreGuardStatements(toStoreId),
      this.db
        .prepare(
          `INSERT INTO store_inventory_transfers (
             id, transfer_no, from_store_id, to_store_id, variant_id, quantity,
             status, note, requested_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?)`
        )
        .bind(
          id,
          transferNo,
          fromStoreId,
          toStoreId,
          variantId,
          qty,
          normalizedNote,
          actorId,
          timestamp,
          timestamp
        ),
    ];

    const transfer = {
      id,
      transferNo,
      fromStoreId,
      fromStoreName: fromStore.name || null,
      fromStoreCode: fromStore.code || null,
      toStoreId,
      toStoreName: toStore.name || null,
      toStoreCode: toStore.code || null,
      variantId,
      variantSku: variant.sku || null,
      productId: variant.product_id || null,
      productName: variant.product_name || null,
      quantity: qty,
      status: 'requested',
      note: normalizedNote,
      requestedBy: actorId,
      approvedBy: null,
      dispatchedBy: null,
      receivedBy: null,
      cancelledBy: null,
      cancelReason: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      dispatchedAt: null,
      receivedAt: null,
      cancelledAt: null,
    };

    const mapError = (err) => {
      if (isPreviousWriteAssertionError(err)) {
        return new ConflictError('调拨涉及门店状态已变更（已停用或关闭独立库存），请刷新后重试');
      }
      return err;
    };

    return { statements, transfer, mapError };
  }

  async createTransfer(payload, options) {
    const prepared = await this.prepareCreateTransferBatch(payload, options);
    try {
      await executeAtomicBatch(this.db, prepared.statements);
    } catch (err) {
      throw prepared.mapError(err);
    }
    return (await this._getTransferByIdRaw(prepared.transfer.id)) || prepared.transfer;
  }

  /**
   * 构建门店调拨状态机原子批处理计划（P1-8：供路由 `prepareAtomicBatch` 单 batch 合并
   * 状态推进 + 门店库存/台账 + `command_idempotency` finalize）。
   */
  async prepareTransitionTransferBatch(id, action, { actor, scope, cancelReason = null }) {
    const existing = await this._getTransferByIdRaw(id);
    if (!existing) throw new NotFoundError('调拨单不存在');

    const timestamp = this.now();
    const actorId = actor?.id || null;

    if (action === 'approve') {
      assertStoreInScope(scope, existing.fromStoreId, '仅调出门店或总部有权审批该调拨单');
      if (existing.status !== 'requested') {
        throw new ConflictError('调拨单当前状态不支持审批');
      }
      return {
        statements: [
          this.db
            .prepare(
              `UPDATE store_inventory_transfers
               SET status = 'approved', approved_by = ?, updated_at = ?
               WHERE id = ? AND status = 'requested'`
            )
            .bind(actorId, timestamp, id),
          buildPreviousWriteAssertionStatement(this.db),
        ],
        transfer: {
          ...existing,
          status: 'approved',
          approvedBy: actorId,
          updatedAt: timestamp,
        },
        mapError: (err) =>
          isPreviousWriteAssertionError(err) ? new ConflictError('调拨单当前状态不支持审批') : err,
      };
    }

    if (action === 'dispatch') {
      assertStoreInScope(scope, existing.fromStoreId, '仅调出门店或总部有权确认调出');
      const [fromStore, toStore] = await Promise.all([
        this.storeRepo.findById(existing.fromStoreId),
        this.storeRepo.findById(existing.toStoreId),
      ]);
      if (!fromStore || !fromStore.isActive || !fromStore.hasLocalInventory) {
        throw new BadRequestError('调出门店已停用或未启用独立现货库存，无法调出');
      }
      if (!toStore || !toStore.isActive || !toStore.hasLocalInventory) {
        throw new BadRequestError('调入门店已停用或未启用独立现货库存，无法调出');
      }

      return {
        statements: [
          ...this._buildActiveLocalStoreGuardStatements(existing.fromStoreId),
          ...this._buildActiveLocalStoreGuardStatements(existing.toStoreId),
          this.db
            .prepare(
              `UPDATE store_inventory_balances
               SET on_hand = on_hand - ?, updated_at = ?
               WHERE store_id = ? AND variant_id = ? AND on_hand >= ?`
            )
            .bind(
              existing.quantity,
              timestamp,
              existing.fromStoreId,
              existing.variantId,
              existing.quantity
            ),
          buildPreviousWriteAssertionStatement(this.db),
          this.db
            .prepare(
              `UPDATE store_inventory_transfers
               SET status = 'in_transit', dispatched_by = ?, dispatched_at = ?, updated_at = ?
               WHERE id = ? AND status IN ('requested', 'approved')`
            )
            .bind(actorId, timestamp, timestamp, id),
          buildPreviousWriteAssertionStatement(this.db),
          ...this._buildStoreLedgerFromCurrentBalanceStatements({
            storeId: existing.fromStoreId,
            variantId: existing.variantId,
            eventType: 'transfer_dispatch',
            quantityDelta: -existing.quantity,
            referenceType: 'store_transfer',
            referenceId: id,
            actorId,
            note: existing.note,
            createdAt: timestamp,
          }),
        ],
        transfer: {
          ...existing,
          status: 'in_transit',
          dispatchedBy: actorId,
          dispatchedAt: timestamp,
          updatedAt: timestamp,
        },
        mapError: (err) =>
          isPreviousWriteAssertionError(err)
            ? new ConflictError('调出门店现货库存不足、门店状态变更或调拨单状态已变更')
            : err,
      };
    }

    if (action === 'receive') {
      assertStoreInScope(scope, existing.toStoreId, '仅调入门店或总部有权确认签收');
      const toStore = await this.storeRepo.findById(existing.toStoreId);
      if (!toStore || !toStore.isActive || !toStore.hasLocalInventory) {
        throw new BadRequestError('调入门店已停用或未启用独立现货库存，无法签收');
      }

      return {
        statements: [
          ...this._buildActiveLocalStoreGuardStatements(existing.toStoreId),
          this.db
            .prepare(
              `UPDATE store_inventory_transfers
               SET status = 'received', received_by = ?, received_at = ?, updated_at = ?
               WHERE id = ? AND status = 'in_transit'`
            )
            .bind(actorId, timestamp, timestamp, id),
          buildPreviousWriteAssertionStatement(this.db),
          this.db
            .prepare(
              `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(store_id, variant_id) DO UPDATE SET
                 on_hand = store_inventory_balances.on_hand + excluded.on_hand,
                 updated_at = excluded.updated_at`
            )
            .bind(existing.toStoreId, existing.variantId, existing.quantity, timestamp),
          ...this._buildStoreLedgerFromCurrentBalanceStatements({
            storeId: existing.toStoreId,
            variantId: existing.variantId,
            eventType: 'transfer_receive',
            quantityDelta: existing.quantity,
            referenceType: 'store_transfer',
            referenceId: id,
            actorId,
            note: existing.note,
            createdAt: timestamp,
          }),
        ],
        transfer: {
          ...existing,
          status: 'received',
          receivedBy: actorId,
          receivedAt: timestamp,
          updatedAt: timestamp,
        },
        mapError: (err) =>
          isPreviousWriteAssertionError(err)
            ? new ConflictError('调拨单当前状态不支持签收（需为在途状态）或门店状态已变更')
            : err,
      };
    }

    if (action === 'cancel') {
      if (scope?.mode === 'stores') {
        if (existing.status === 'in_transit') {
          assertStoreInScope(scope, existing.fromStoreId, '在途调拨单仅允许调出门店或总部取消');
        } else {
          const allowed =
            scope.storeIds.includes(existing.fromStoreId) ||
            scope.storeIds.includes(existing.toStoreId);
          if (!allowed) {
            throw new ForbiddenError('无权取消与所辖门店无关的调拨单');
          }
        }
      } else if (!scope || scope.mode === 'none') {
        throw new ForbiddenError('无权取消调拨单');
      }

      const reason = cancelReason ? String(cancelReason).trim() : null;
      const nextTransfer = {
        ...existing,
        status: 'cancelled',
        cancelledBy: actorId,
        cancelReason: reason,
        cancelledAt: timestamp,
        updatedAt: timestamp,
      };

      if (existing.status === 'in_transit') {
        return {
          statements: [
            this.db
              .prepare(
                `UPDATE store_inventory_transfers
                 SET status = 'cancelled', cancelled_by = ?, cancel_reason = ?, cancelled_at = ?, updated_at = ?
                 WHERE id = ? AND status = 'in_transit'`
              )
              .bind(actorId, reason, timestamp, timestamp, id),
            buildPreviousWriteAssertionStatement(this.db),
            this.db
              .prepare(
                `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(store_id, variant_id) DO UPDATE SET
                   on_hand = store_inventory_balances.on_hand + excluded.on_hand,
                   updated_at = excluded.updated_at`
              )
              .bind(existing.fromStoreId, existing.variantId, existing.quantity, timestamp),
            ...this._buildStoreLedgerFromCurrentBalanceStatements({
              storeId: existing.fromStoreId,
              variantId: existing.variantId,
              eventType: 'transfer_cancel_restock',
              quantityDelta: existing.quantity,
              referenceType: 'store_transfer',
              referenceId: id,
              actorId,
              note: reason,
              createdAt: timestamp,
            }),
          ],
          transfer: nextTransfer,
          mapError: (err) =>
            isPreviousWriteAssertionError(err)
              ? new ConflictError('调拨单状态已变更，无法取消')
              : err,
        };
      }

      return {
        statements: [
          this.db
            .prepare(
              `UPDATE store_inventory_transfers
               SET status = 'cancelled', cancelled_by = ?, cancel_reason = ?, cancelled_at = ?, updated_at = ?
               WHERE id = ? AND status IN ('requested', 'approved')`
            )
            .bind(actorId, reason, timestamp, timestamp, id),
          buildPreviousWriteAssertionStatement(this.db),
        ],
        transfer: nextTransfer,
        mapError: (err) =>
          isPreviousWriteAssertionError(err)
            ? new ConflictError('调拨单已完成或已取消，无法重复取消')
            : err,
      };
    }

    throw new BadRequestError(`不支持的调拨操作: ${action}`);
  }

  /**
   * 门店调拨状态机原子推进（INV-08）：
   * - dispatch / receive 在 SQL 事务内强校验涉及门店 `is_active = 1 AND has_local_inventory = 1`；
   * - dispatch / receive / in_transit cancel 全部同 batch 落账 `store_inventory_ledger`。
   */
  async transitionTransfer(id, action, options) {
    const prepared = await this.prepareTransitionTransferBatch(id, action, options);
    try {
      await executeAtomicBatch(this.db, prepared.statements);
    } catch (err) {
      throw prepared.mapError(err);
    }
    return (await this._getTransferByIdRaw(id)) || prepared.transfer;
  }
}
