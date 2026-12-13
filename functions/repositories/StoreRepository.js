import { generateId, now } from '../api/utils/id.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { hasChanges } from '../api/utils/result.js';
import { buildSetClause, inClause } from '../api/utils/sql.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { ConflictError, NotFoundError } from '../lib/hono/errors.js';
import { chunkArray } from '../lib/db/batch.js';
import { isForeignKeyError, isUniqueConstraintError } from '../lib/db/errors.js';

function isMissingTableError(error) {
  return /no such table/i.test(String(error?.message || error || ''));
}

const STORE_SELECT_COLUMNS = `
  id, code, name, region, address, phone,
  is_active, has_local_inventory, allow_cross_store_inventory_view, share_inventory_to_peers,
  sort_order, created_at, updated_at
`;

const ALLOWED_UPDATE_COLUMNS = new Set([
  'code',
  'name',
  'region',
  'address',
  'phone',
  'is_active',
  'has_local_inventory',
  'allow_cross_store_inventory_view',
  'share_inventory_to_peers',
  'sort_order',
]);

export function mapStoreRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    region: row.region ?? null,
    address: row.address ?? null,
    phone: row.phone ?? null,
    isActive: Boolean(row.is_active),
    hasLocalInventory: Boolean(row.has_local_inventory),
    allowCrossStoreInventoryView:
      row.allow_cross_store_inventory_view === null ||
      row.allow_cross_store_inventory_view === undefined
        ? null
        : Boolean(row.allow_cross_store_inventory_view),
    shareInventoryToPeers: row.share_inventory_to_peers !== 0,
    sortOrder: Number(row.sort_order || 0),
    ...(row.member_count !== undefined ? { memberCount: Number(row.member_count || 0) } : {}),
    ...(row.sales_count !== undefined ? { salesCount: Number(row.sales_count || 0) } : {}),
    ...(row.order_count !== undefined ? { orderCount: Number(row.order_count || 0) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 门店仓库（stores 一等公民实体）
 */
export class StoreRepository {
  db;
  now;

  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || now;
  }

  async findById(id) {
    if (!id) return null;
    const row = await this.db
      .prepare(`SELECT ${STORE_SELECT_COLUMNS} FROM stores WHERE id = ? LIMIT 1`)
      .bind(id)
      .first();
    return row ? mapStoreRow(row) : null;
  }

  async findByIds(ids = []) {
    const uniqueIds = [...new Set((ids || []).filter(Boolean))];
    if (uniqueIds.length === 0) return [];
    const results = [];
    for (let i = 0; i < uniqueIds.length; i += 90) {
      const chunk = uniqueIds.slice(i, i + 90);
      const { results: rows = [] } = await this.db
        .prepare(
          `SELECT ${STORE_SELECT_COLUMNS}
           FROM stores
           WHERE id IN ${inClause(chunk)}
           ORDER BY sort_order ASC, name ASC`
        )
        .bind(...chunk)
        .all();
      results.push(...rows.map(mapStoreRow));
    }
    return results;
  }

  async list({
    page = 1,
    limit = 50,
    search = '',
    isActive = undefined,
    storeIds = null,
  } = {}) {
    if (Array.isArray(storeIds) && storeIds.length === 0) {
      return { results: [], total: 0, pages: 0 };
    }

    const { limit: safeLimit, offset } = parseRepoPagination(
      { page, limit },
      { defaultPage: 1, defaultLimit: 50, maxLimit: 100 }
    );

    const conditions = ['1=1'];
    const bindings = [];

    if (Array.isArray(storeIds)) {
      const scoped = [...new Set(storeIds.map((id) => String(id || '').trim()).filter(Boolean))];
      if (scoped.length === 0) return { results: [], total: 0, pages: 0 };
      conditions.push('st.id IN (SELECT value FROM json_each(?))');
      bindings.push(JSON.stringify(scoped));
    }

    if (isActive !== undefined && isActive !== null) {
      conditions.push('st.is_active = ?');
      bindings.push(isActive ? 1 : 0);
    }

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      conditions.push(
        `(st.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR st.code LIKE ? ${LIKE_ESCAPE_CLAUSE} OR COALESCE(st.region, '') LIKE ? ${LIKE_ESCAPE_CLAUSE})`
      );
      const pattern = buildContainsPattern(trimmedSearch);
      bindings.push(pattern, pattern, pattern);
    }

    const whereClause = conditions.join(' AND ');

    const [countRow, listRows] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM stores st WHERE ${whereClause}`)
        .bind(...bindings)
        .first(),
      this.db
        .prepare(
          `SELECT
             st.id, st.code, st.name, st.region, st.address, st.phone,
             st.is_active, st.has_local_inventory, st.allow_cross_store_inventory_view,
             st.share_inventory_to_peers, st.sort_order, st.created_at, st.updated_at
           FROM stores st
           WHERE ${whereClause}
           ORDER BY st.is_active DESC, st.sort_order ASC, st.name ASC, st.id ASC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, safeLimit, offset)
        .all(),
    ]);

    const rows = listRows?.results || [];
    const pageStoreIds = [...new Set(rows.map((r) => r?.id).filter(Boolean))];
    const memberCountMap = new Map();
    const salesCountMap = new Map();
    const orderCountMap = new Map();

    for (const idChunk of chunkArray(pageStoreIds, 90)) {
      const [uraRes, orderRes] = await Promise.all([
        this.db
          .prepare(
            `SELECT scope_id AS store_id,
                    COUNT(DISTINCT user_id) AS member_count,
                    COUNT(DISTINCT CASE WHEN role = 'sales' THEN user_id END) AS sales_count
             FROM user_role_assignments
             WHERE scope_type = 'store' AND scope_id IN ${inClause(idChunk)}
             GROUP BY scope_id`
          )
          .bind(...idChunk)
          .all(),
        this.db
          .prepare(
            `SELECT store_id, COUNT(*) AS order_count
             FROM orders
             WHERE archived_at IS NULL AND store_id IN ${inClause(idChunk)}
             GROUP BY store_id`
          )
          .bind(...idChunk)
          .all(),
      ]);

      for (const row of uraRes?.results || []) {
        if (row?.store_id) {
          memberCountMap.set(row.store_id, Number(row.member_count || 0));
          salesCountMap.set(row.store_id, Number(row.sales_count || 0));
        }
      }
      for (const row of orderRes?.results || []) {
        if (row?.store_id) {
          orderCountMap.set(row.store_id, Number(row.order_count || 0));
        }
      }
    }

    const total = Number(countRow?.total || 0);
    return {
      results: rows.map((row) =>
        mapStoreRow({
          ...row,
          member_count: memberCountMap.get(row.id) ?? 0,
          sales_count: salesCountMap.get(row.id) ?? 0,
          order_count: orderCountMap.get(row.id) ?? 0,
        })
      ),
      total,
      pages: Math.ceil(total / safeLimit),
    };
  }

  async create(input) {
    const id = input.id || `store_${generateId().replace(/-/g, '').slice(0, 16)}`;
    const code = String(input.code || '')
      .trim()
      .toUpperCase();
    const name = String(input.name || '').trim();
    const timestamp = this.now();

    try {
      await this.db
        .prepare(
          `INSERT INTO stores (
             id, code, name, region, address, phone,
             is_active, has_local_inventory, allow_cross_store_inventory_view,
             share_inventory_to_peers, sort_order, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          code,
          name,
          input.region ? String(input.region).trim() : null,
          input.address ? String(input.address).trim() : null,
          input.phone ? String(input.phone).trim() : null,
          input.isActive === false ? 0 : 1,
          input.hasLocalInventory ? 1 : 0,
          input.allowCrossStoreInventoryView === null ||
            input.allowCrossStoreInventoryView === undefined
            ? null
            : input.allowCrossStoreInventoryView
              ? 1
              : 0,
          input.shareInventoryToPeers === false ? 0 : 1,
          Number.isFinite(Number(input.sortOrder)) ? Math.floor(Number(input.sortOrder)) : 0,
          timestamp,
          timestamp
        )
        .run();
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError('门店名称或门店编码已存在');
      }
      throw err;
    }

    return this.findById(id);
  }

  async update(id, input = {}) {
    const updateData = {};
    if (input.code !== undefined) updateData.code = String(input.code).trim().toUpperCase();
    if (input.name !== undefined) updateData.name = String(input.name).trim();
    if (input.region !== undefined) updateData.region = input.region ? String(input.region).trim() : null;
    if (input.address !== undefined) updateData.address = input.address ? String(input.address).trim() : null;
    if (input.phone !== undefined) updateData.phone = input.phone ? String(input.phone).trim() : null;
    if (input.isActive !== undefined) updateData.is_active = input.isActive ? 1 : 0;
    if (input.hasLocalInventory !== undefined) {
      updateData.has_local_inventory = input.hasLocalInventory ? 1 : 0;
    }
    if (input.allowCrossStoreInventoryView !== undefined) {
      updateData.allow_cross_store_inventory_view =
        input.allowCrossStoreInventoryView === null
          ? null
          : input.allowCrossStoreInventoryView
            ? 1
            : 0;
    }
    if (input.shareInventoryToPeers !== undefined) {
      updateData.share_inventory_to_peers = input.shareInventoryToPeers ? 1 : 0;
    }
    if (input.sortOrder !== undefined) {
      updateData.sort_order = Number.isFinite(Number(input.sortOrder))
        ? Math.floor(Number(input.sortOrder))
        : 0;
    }

    const safeKeys = Object.keys(updateData).filter((k) => ALLOWED_UPDATE_COLUMNS.has(k));
    if (safeKeys.length === 0) {
      const existing = await this.findById(id);
      if (!existing) throw new NotFoundError('门店不存在');
      return existing;
    }

    const filtered = Object.fromEntries(safeKeys.map((k) => [k, updateData[k]]));
    filtered.updated_at = this.now();
    const { clause, values } = buildSetClause(filtered);

    try {
      const result = await this.db
        .prepare(`UPDATE stores SET ${clause} WHERE id = ?`)
        .bind(...values, id)
        .run();
      if (!hasChanges(result)) {
        const existing = await this.findById(id);
        if (!existing) throw new NotFoundError('门店不存在');
      }
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError('门店名称或门店编码已存在');
      }
      throw err;
    }

    return this.findById(id);
  }

  async hasDependencies(id) {
    const queryOptionalDep = async (stmt) => {
      try {
        return await stmt.first();
      } catch (err) {
        if (isMissingTableError(err)) return null;
        throw err;
      }
    };

    const [orderRow, memberRow, inventoryRow, transferRow, ledgerRow] = await Promise.all([
      this.db.prepare('SELECT 1 FROM orders WHERE store_id = ? LIMIT 1').bind(id).first(),
      this.db
        .prepare(
          `SELECT 1 FROM user_role_assignments WHERE scope_type = 'store' AND scope_id = ? LIMIT 1`
        )
        .bind(id)
        .first(),
      queryOptionalDep(
        this.db
          .prepare('SELECT 1 FROM store_inventory_balances WHERE store_id = ? LIMIT 1')
          .bind(id)
      ),
      queryOptionalDep(
        this.db
          .prepare(
            'SELECT 1 FROM store_inventory_transfers WHERE from_store_id = ? OR to_store_id = ? LIMIT 1'
          )
          .bind(id, id)
      ),
      queryOptionalDep(
        this.db
          .prepare('SELECT 1 FROM store_inventory_ledger WHERE store_id = ? LIMIT 1')
          .bind(id)
      ),
    ]);
    return {
      hasOrders: Boolean(orderRow),
      hasMembers: Boolean(memberRow),
      hasInventory: Boolean(inventoryRow) || Boolean(ledgerRow),
      hasTransfers: Boolean(transferRow),
    };
  }

  async delete(id) {
    const deps = await this.hasDependencies(id);
    if (deps.hasOrders || deps.hasMembers || deps.hasInventory || deps.hasTransfers) {
      throw new ConflictError('该门店仍有关联成员、订单、库存或调拨记录，无法删除，请改为停用');
    }
    const timestamp = this.now();
    try {
      const statements = [
        this.db
          .prepare('UPDATE users SET store = NULL, updated_at = ? WHERE primary_store_id = ?')
          .bind(timestamp, id),
        this.db
          .prepare(
            'UPDATE salespersons SET store = NULL, updated_at = ? WHERE store_id = ? AND store IS NOT NULL'
          )
          .bind(timestamp, id),
        this.db.prepare('DELETE FROM stores WHERE id = ?').bind(id),
      ];
      let deleteResult;
      if (typeof this.db.batch === 'function') {
        const batchResults = await this.db.batch(statements);
        deleteResult = batchResults?.[2];
      } else {
        deleteResult = await statements[2].run();
      }
      if (!hasChanges(deleteResult)) {
        throw new NotFoundError('门店不存在');
      }
      return true;
    } catch (err) {
      if (err instanceof NotFoundError || err instanceof ConflictError) throw err;
      if (isForeignKeyError(err)) {
        throw new ConflictError('该门店仍存在业务关联记录，无法删除，请改为停用');
      }
      throw err;
    }
  }
}
