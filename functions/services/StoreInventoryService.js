import { generateId, now } from '../api/utils/id.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { inClause } from '../api/utils/sql.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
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

const PREVIOUS_WRITE_ASSERT_SQL =
  "SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$') AS assert_ok";

function isPreviousWriteAssertionError(err) {
  return /malformed json/i.test(String(err?.message || err || ''));
}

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
 * 门店本地现货库存、三档跨店可见性裁剪与原子调拨引擎（Wave 6）
 *
 * 严格保持既有 B1 总账（inventory_balances）纯净，仅读写 store_inventory_balances 与 store_inventory_transfers。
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
    if (!VALID_VISIBILITY_MODES.includes(String(mode || '').trim().toLowerCase())) {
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
   * 后端统一跨店现货可见性裁剪：
   * - global（总部）→ 返回全部启用门店本地库存的精确明细；
   * - store/sales → 返回本人所属门店精确现货；仅当有效跨店策略不为 off 时，
   *   返回 share_inventory_to_peers = 1 且 on_hand > 0 的兄弟门店：
   *   - availability_only：仅返回 { storeId, storeName, storeCode, inStock: true }（绝不下发 onHand）
   *   - exact_quantity：返回 { storeId, storeName, storeCode, inStock: true, onHand }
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

    const { results: allStores = [] } = await this.db
      .prepare(
        `SELECT id, code, name, is_active, has_local_inventory,
                allow_cross_store_inventory_view, share_inventory_to_peers, sort_order
         FROM stores
         WHERE is_active = 1
         ORDER BY sort_order ASC, name ASC`
      )
      .all();

    const storeById = new Map(allStores.map((s) => [s.id, s]));

    // 计算当前查看方的有效跨店可见性模式（锚点门店必须是已授权门店）
    let effectivePeerMode = 'off';
    if (isGlobal) {
      effectivePeerMode = 'exact_quantity';
    } else {
      const authorizedActiveStoreId =
        activeStoreId && ownStoreIdSet.has(activeStoreId) ? activeStoreId : null;
      const anchorStoreId = authorizedActiveStoreId || [...ownStoreIdSet][0] || null;
      const anchorStore = anchorStoreId ? storeById.get(anchorStoreId) : null;
      if (anchorStore && anchorStore.allow_cross_store_inventory_view === 0) {
        effectivePeerMode = 'off';
      } else if (anchorStore && anchorStore.allow_cross_store_inventory_view === 1) {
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

    const localStores = allStores.filter((s) => Boolean(s.has_local_inventory));

    for (const vid of uniqueVariantIds) {
      const variantStoreBalances = balancesByVariant.get(vid) || new Map();
      const ownStores = [];
      const peerStores = [];

      if (isGlobal) {
        for (const st of localStores) {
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
        for (const st of localStores) {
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
            // 严格隐私裁剪：仅下发门店与有货状态，绝不包含 onHand 数值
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
   * 原子调整门店本地现货库存（支持 set 绝对盘点与 delta 增减，严防负库存）
   */
  async adjustStoreInventory(storeId, variantId, { mode = 'set', quantity }, { scope }) {
    assertStoreInScope(scope, storeId, '无权调整该门店的现货库存');

    const store = await this.storeRepo.findById(storeId);
    if (!store) throw new NotFoundError('门店不存在');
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

    const timestamp = this.now();
    if (mode === 'set') {
      if (qty < 0) {
        throw new BadRequestError('库存数量不能为负数');
      }
      await this.db
        .prepare(
          `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(store_id, variant_id) DO UPDATE SET
             on_hand = excluded.on_hand,
             updated_at = excluded.updated_at`
        )
        .bind(storeId, variantId, qty, timestamp)
        .run();
    } else if (mode === 'delta') {
      if (qty === 0) {
        throw new BadRequestError('库存变更量不能为 0');
      }
      if (qty > 0) {
        await this.db
          .prepare(
            `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(store_id, variant_id) DO UPDATE SET
               on_hand = store_inventory_balances.on_hand + excluded.on_hand,
               updated_at = excluded.updated_at`
          )
          .bind(storeId, variantId, qty, timestamp)
          .run();
      } else {
        const deduct = Math.abs(qty);
        try {
          await this.db.batch([
            this.db
              .prepare(
                `UPDATE store_inventory_balances
                 SET on_hand = on_hand - ?, updated_at = ?
                 WHERE store_id = ? AND variant_id = ? AND on_hand >= ?`
              )
              .bind(deduct, timestamp, storeId, variantId, deduct),
            this.db.prepare(PREVIOUS_WRITE_ASSERT_SQL),
          ]);
        } catch (err) {
          if (isPreviousWriteAssertionError(err)) {
            throw new ConflictError('门店现货库存不足，无法扣减');
          }
          throw err;
        }
      }
    } else {
      throw new BadRequestError('不支持的库存调整模式');
    }

    const updated = await this.db
      .prepare(
        'SELECT store_id, variant_id, on_hand, updated_at FROM store_inventory_balances WHERE store_id = ? AND variant_id = ? LIMIT 1'
      )
      .bind(storeId, variantId)
      .first();

    return {
      storeId: updated.store_id,
      variantId: updated.variant_id,
      onHand: Number(updated.on_hand || 0),
      updatedAt: updated.updated_at,
    };
  }

  async listTransfers({ storeId = '', status = '', page = 1, limit = 50, scope } = {}) {
    const { limit: safeLimit, offset } = parseRepoPagination(
      { page, limit },
      { defaultPage: 1, defaultLimit: 50, maxLimit: 100 }
    );

    const conditions = ['1=1'];
    const bindings = [];

    if (scope?.mode === 'stores') {
      const scoped = [...new Set((scope.storeIds || []).filter(Boolean))].slice(0, 40);
      if (scoped.length === 0) return { results: [], total: 0, pages: 0 };
      conditions.push(`(t.from_store_id IN ${inClause(scoped)} OR t.to_store_id IN ${inClause(scoped)})`);
      bindings.push(...scoped, ...scoped);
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

  async createTransfer({ fromStoreId, toStoreId, variantId, quantity, note = null }, { actor, scope }) {
    if (!fromStoreId || !toStoreId || fromStoreId === toStoreId) {
      throw new BadRequestError('调出门店与调入门店必须为两家不同的门店');
    }

    const qty = Math.trunc(Number(quantity));
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new BadRequestError('调拨数量必须大于 0');
    }

    if (scope?.mode === 'stores') {
      const allowed =
        scope.storeIds.includes(fromStoreId) || scope.storeIds.includes(toStoreId);
      if (!allowed) {
        throw new ForbiddenError('无权发起与所辖门店无关的调拨单');
      }
    } else if (!scope || scope.mode === 'none') {
      throw new ForbiddenError('无权发起门店调拨单');
    }

    const [fromStore, toStore, variant] = await Promise.all([
      this.storeRepo.findById(fromStoreId),
      this.storeRepo.findById(toStoreId),
      this.db.prepare('SELECT id FROM product_variants WHERE id = ? LIMIT 1').bind(variantId).first(),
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

    await this.db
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
        note ? String(note).trim() : null,
        actor?.id || null,
        timestamp,
        timestamp
      )
      .run();

    return this._getTransferByIdRaw(id);
  }

  /**
   * 门店调拨状态机原子推进：approve / dispatch(扣减调出方防负库存) / receive(增加调入方) / cancel(在途取消自动退回)
   */
  async transitionTransfer(id, action, { actor, scope, cancelReason = null }) {
    const existing = await this._getTransferByIdRaw(id);
    if (!existing) throw new NotFoundError('调拨单不存在');

    const timestamp = this.now();
    const actorId = actor?.id || null;

    if (action === 'approve') {
      assertStoreInScope(scope, existing.fromStoreId, '仅调出门店或总部有权审批该调拨单');
      try {
        await this.db.batch([
          this.db
            .prepare(
              `UPDATE store_inventory_transfers
               SET status = 'approved', approved_by = ?, updated_at = ?
               WHERE id = ? AND status = 'requested'`
            )
            .bind(actorId, timestamp, id),
          this.db.prepare(PREVIOUS_WRITE_ASSERT_SQL),
        ]);
      } catch (err) {
        if (isPreviousWriteAssertionError(err)) {
          throw new ConflictError('调拨单当前状态不支持审批');
        }
        throw err;
      }
      return this._getTransferByIdRaw(id);
    }

    if (action === 'dispatch') {
      assertStoreInScope(scope, existing.fromStoreId, '仅调出门店或总部有权确认调出');
      try {
        await this.db.batch([
          this.db
            .prepare(
              `UPDATE store_inventory_balances
               SET on_hand = on_hand - ?, updated_at = ?
               WHERE store_id = ? AND variant_id = ? AND on_hand >= ?`
            )
            .bind(existing.quantity, timestamp, existing.fromStoreId, existing.variantId, existing.quantity),
          this.db.prepare(PREVIOUS_WRITE_ASSERT_SQL),
          this.db
            .prepare(
              `UPDATE store_inventory_transfers
               SET status = 'in_transit', dispatched_by = ?, dispatched_at = ?, updated_at = ?
               WHERE id = ? AND status IN ('requested', 'approved')`
            )
            .bind(actorId, timestamp, timestamp, id),
          this.db.prepare(PREVIOUS_WRITE_ASSERT_SQL),
        ]);
      } catch (err) {
        if (isPreviousWriteAssertionError(err)) {
          throw new ConflictError('调出门店现货库存不足或调拨单状态已变更');
        }
        throw err;
      }
      return this._getTransferByIdRaw(id);
    }

    if (action === 'receive') {
      assertStoreInScope(scope, existing.toStoreId, '仅调入门店或总部有权确认签收');
      try {
        await this.db.batch([
          this.db
            .prepare(
              `UPDATE store_inventory_transfers
               SET status = 'received', received_by = ?, received_at = ?, updated_at = ?
               WHERE id = ? AND status = 'in_transit'`
            )
            .bind(actorId, timestamp, timestamp, id),
          this.db.prepare(PREVIOUS_WRITE_ASSERT_SQL),
          this.db
            .prepare(
              `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(store_id, variant_id) DO UPDATE SET
                 on_hand = store_inventory_balances.on_hand + excluded.on_hand,
                 updated_at = excluded.updated_at`
            )
            .bind(existing.toStoreId, existing.variantId, existing.quantity, timestamp),
        ]);
      } catch (err) {
        if (isPreviousWriteAssertionError(err)) {
          throw new ConflictError('调拨单当前状态不支持签收（需为在途状态）');
        }
        throw err;
      }
      return this._getTransferByIdRaw(id);
    }

    if (action === 'cancel') {
      if (scope?.mode === 'stores') {
        if (existing.status === 'in_transit') {
          // 在途调拨单已扣减调出门店库存，仅允许调出门店或总部取消回滚，防止调入方单边退账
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
      if (existing.status === 'in_transit') {
        try {
          await this.db.batch([
            this.db
              .prepare(
                `UPDATE store_inventory_transfers
                 SET status = 'cancelled', cancelled_by = ?, cancel_reason = ?, cancelled_at = ?, updated_at = ?
                 WHERE id = ? AND status = 'in_transit'`
              )
              .bind(actorId, reason, timestamp, timestamp, id),
            this.db.prepare(PREVIOUS_WRITE_ASSERT_SQL),
            this.db
              .prepare(
                `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(store_id, variant_id) DO UPDATE SET
                   on_hand = store_inventory_balances.on_hand + excluded.on_hand,
                   updated_at = excluded.updated_at`
              )
              .bind(existing.fromStoreId, existing.variantId, existing.quantity, timestamp),
          ]);
        } catch (err) {
          if (isPreviousWriteAssertionError(err)) {
            throw new ConflictError('调拨单状态已变更，无法取消');
          }
          throw err;
        }
      } else {
        try {
          await this.db.batch([
            this.db
              .prepare(
                `UPDATE store_inventory_transfers
                 SET status = 'cancelled', cancelled_by = ?, cancel_reason = ?, cancelled_at = ?, updated_at = ?
                 WHERE id = ? AND status IN ('requested', 'approved')`
              )
              .bind(actorId, reason, timestamp, timestamp, id),
            this.db.prepare(PREVIOUS_WRITE_ASSERT_SQL),
          ]);
        } catch (err) {
          if (isPreviousWriteAssertionError(err)) {
            throw new ConflictError('调拨单已完成或已取消，无法重复取消');
          }
          throw err;
        }
      }

      return this._getTransferByIdRaw(id);
    }

    throw new BadRequestError(`不支持的调拨操作: ${action}`);
  }
}
