function normalizeComparable(value = '') {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function buildCandidateResult(candidates = [], rawValue = '') {
  return {
    kind: 'candidates',
    rawValue,
    candidates,
  };
}

function pickVariantOptionValue(optionsValues = {}, aliases = []) {
  const entries = Object.entries(optionsValues || {});
  for (const alias of aliases) {
    const target = normalizeComparable(alias);
    const found = entries.find(([key]) => normalizeComparable(key) === target);
    if (found && String(found[1] || '').trim()) {
      return String(found[1]).trim();
    }
  }
  return '';
}

export async function resolveOrderProductSlot(rawValue, slots = {}, { productRepo } = {}) {
  const existing = String(rawValue || '').trim();
  if (existing) return existing;

  const productName = String(slots.productName || '').trim();
  if (!productName || !productRepo?.search) return rawValue;

  const result = await productRepo.search({
    search: productName,
    page: 1,
    limit: 5,
    status: 'active',
  });
  const items = Array.isArray(result?.items) ? result.items : [];
  if (items.length === 1) return items[0].id;
  if (items.length > 1) {
    return buildCandidateResult(
      items.map((item) => ({
        value: item.id,
        label: item.name || item.spu || item.id,
        description: [item.brand, item.spu].filter(Boolean).join(' / '),
      })),
      productName
    );
  }
  return rawValue;
}

export async function resolveOrderVariantSlot(rawValue, slots = {}, { variantRepo } = {}) {
  const existing = String(rawValue || '').trim();
  if (existing) return existing;

  const productId = String(slots.productId || '').trim();
  if (!productId || !variantRepo?.findByProductId) return rawValue;

  const color = String(slots.color || '').trim();
  const size = String(slots.size || '').trim();
  const sku = String(slots.sku || '').trim();
  if (!color && !size && !sku) return rawValue;

  const variants = await variantRepo.findByProductId(productId);
  const activeVariants = (variants || []).filter(
    (variant) => String(variant.status || '').toLowerCase() === 'active'
  );
  const matched = activeVariants.filter((variant) => {
    if (sku && normalizeComparable(variant.sku) !== normalizeComparable(sku)) return false;
    const variantColor = pickVariantOptionValue(variant.options_values, ['color', '颜色', '顏色']);
    const variantSize = pickVariantOptionValue(variant.options_values, ['size', '尺码', '尺碼']);
    if (color && normalizeComparable(variantColor) !== normalizeComparable(color)) return false;
    if (size && normalizeComparable(variantSize) !== normalizeComparable(size)) return false;
    return true;
  });

  if (matched.length === 1) return matched[0].id;
  if (matched.length > 1) {
    return buildCandidateResult(
      matched.map((variant) => ({
        value: variant.id,
        label: variant.sku || variant.id,
        description: [variantColorSummary(variant), variant.sku].filter(Boolean).join(' / '),
      })),
      `${color} ${size}`.trim()
    );
  }
  return rawValue;
}

export async function resolvePurchaseOrderItemsSlot(items, { variantRepo } = {}) {
  if (!Array.isArray(items) || !variantRepo?.searchForAI) return items;
  const resolved = [];

  for (const item of items) {
    if (item?.product_id && item?.variant_id) {
      resolved.push(item);
      continue;
    }

    const query = String(item?.variant_query || '').trim();
    if (!query) {
      resolved.push(item);
      continue;
    }

    const search = await variantRepo.searchForAI({ search: query, limit: 5 });
    if (Array.isArray(search?.items) && search.items.length === 1) {
      const matched = search.items[0];
      resolved.push({
        ...item,
        product_id: matched.product_id,
        variant_id: matched.id,
        unit_cost: item.unit_cost ?? matched.cost_price ?? 0,
      });
      continue;
    }

    if (Array.isArray(search?.items) && search.items.length > 1) {
      const remainingItems = items.slice(resolved.length + 1);
      return buildCandidateResult(
        search.items.map((matched) => ({
          value: [
            ...resolved,
            {
              ...item,
              product_id: matched.product_id,
              variant_id: matched.id,
              unit_cost: item.unit_cost ?? matched.cost_price ?? 0,
            },
            ...remainingItems,
          ],
          label: [
            matched.product?.name || matched.product_name || query,
            matched.variantLabel || matched.sku || matched.id,
          ]
            .filter(Boolean)
            .join(' / '),
          description: [matched.product?.brand || matched.product_brand, matched.sku]
            .filter(Boolean)
            .join(' / '),
        })),
        query
      );
    }

    resolved.push(item);
  }

  return resolved;
}

function variantColorSummary(variant = {}) {
  const color = pickVariantOptionValue(variant.options_values, ['color', '颜色', '顏色']);
  const size = pickVariantOptionValue(variant.options_values, ['size', '尺码', '尺碼']);
  return [color, size].filter(Boolean).join(' / ');
}

export async function resolveSalespersonSlot(
  rawValue,
  _slots = {},
  { salespersonRepo, storeIds = null } = {}
) {
  const query = String(rawValue || '').trim();
  if (!query || !salespersonRepo?.list) return rawValue;

  const result = await salespersonRepo.list({
    page: 1,
    limit: 10,
    search: query,
    ...(Array.isArray(storeIds) ? { storeIds } : {}),
  });
  const items = Array.isArray(result?.results) ? result.results : [];
  if (items.length === 1) return items[0].id;
  if (items.length > 1) {
    return buildCandidateResult(
      items.map((item) => ({
        value: item.id,
        label: item.name || item.id,
        description: item.store || item.phone || '',
      })),
      query
    );
  }
  return rawValue;
}

/**
 * 将采购单 from_orders 模式下的订单号（如 ORD-20260401-XXXX）或 UUID 解析为真实的活跃订单 ID，
 * 自动过滤归档订单（archived_at IS NULL）并强制遵守门店数据范围（storeIds）。
 *
 * @param {string[]|any} orderIds
 * @param {{ db?: Object, storeIds?: string[]|null }} [deps]
 * @returns {Promise<string[]|any>}
 */
export async function resolvePurchaseOrderOrderIdsSlot(
  orderIds,
  { db = null, storeIds = null } = {}
) {
  if (!Array.isArray(orderIds) || orderIds.length === 0) return orderIds;
  if (!db || typeof db.prepare !== 'function') return orderIds;

  const normalizedTokens = Array.from(
    new Set(orderIds.map((item) => String(item || '').trim()).filter(Boolean))
  ).slice(0, 90);
  if (normalizedTokens.length === 0) return [];

  if (Array.isArray(storeIds) && storeIds.length === 0) {
    return [];
  }

  const scopedStores = Array.isArray(storeIds)
    ? storeIds.map((id) => String(id || '').trim()).filter(Boolean)
    : null;
  const storeClause =
    scopedStores && scopedStores.length > 0
      ? ' AND store_id IN (SELECT value FROM json_each(?))'
      : '';
  const storeJson = scopedStores && scopedStores.length > 0 ? JSON.stringify(scopedStores) : null;

  const resolvedIds = [];
  const storeParamCount = storeJson ? 2 : 0;
  // 动态计算单批 token 上限，确保 (id IN + order_no IN + 2x store json_each) 总绑定参数 <= 90（低于 D1 100 上限）
  const maxTokenPerChunk = Math.max(1, Math.floor((90 - storeParamCount) / 3));
  const matchedByToken = new Map();

  for (let i = 0; i < normalizedTokens.length; i += maxTokenPerChunk) {
    const chunk = normalizedTokens.slice(i, i + maxTokenPerChunk);
    const idPlaceholders = chunk.map(() => '?').join(', ');
    const upperTokens = chunk.map((token) => token.toUpperCase());
    const orderNoPlaceholders = [...chunk, ...upperTokens].map(() => '?').join(', ');
    const { results = [] } = await db
      .prepare(
        `SELECT id, order_no FROM orders
         WHERE archived_at IS NULL AND id IN (${idPlaceholders})${storeClause}
         UNION
         SELECT id, order_no FROM orders
         WHERE archived_at IS NULL AND order_no IN (${orderNoPlaceholders})${storeClause}`
      )
      .bind(
        ...chunk,
        ...(storeJson ? [storeJson] : []),
        ...chunk,
        ...upperTokens,
        ...(storeJson ? [storeJson] : [])
      )
      .all();

    const byId = new Map();
    const byOrderNoUpper = new Map();
    for (const row of results || []) {
      if (!row?.id) continue;
      byId.set(row.id, row.id);
      if (row.order_no) {
        byOrderNoUpper.set(String(row.order_no).toUpperCase(), row.id);
      }
    }
    for (const token of chunk) {
      const hit = byId.get(token) || byOrderNoUpper.get(token.toUpperCase()) || null;
      if (hit) {
        matchedByToken.set(token, hit);
      }
    }
  }

  for (const token of normalizedTokens) {
    const hit = matchedByToken.get(token);
    if (hit) {
      resolvedIds.push(hit);
    }
  }

  return Array.from(new Set(resolvedIds));
}

const ORDER_TARGET_STATUS_LABELS = Object.freeze({
  待处理: 'pending',
  待确认: 'confirmed',
  已确认: 'confirmed',
  确认订单: 'confirmed',
  生产中: 'production',
  生产: 'production',
  运输中: 'shipping',
  发货: 'shipping',
  已发货: 'shipping',
  已到货: 'arrived',
  到货: 'arrived',
  已完成: 'fulfilled',
  完成: 'fulfilled',
  已履约: 'fulfilled',
  驳回: 'rejected',
  已拒绝: 'rejected',
});

const PO_TARGET_STATUS_LABELS = Object.freeze({
  已下单: 'ordered',
  下单: 'ordered',
  已下单采购: 'ordered',
  运输中: 'shipping',
  发货中: 'shipping',
  已发货: 'shipping',
  已到货: 'arrived',
  到货: 'arrived',
  已入库: 'arrived',
  已完成: 'completed',
  完成: 'completed',
  已取消: 'cancelled',
});

const COMM_TYPE_LABELS = Object.freeze({
  备注: 'note',
  电话: 'call',
  电话沟通: 'call',
  邮件: 'email',
  邮箱: 'email',
  会议: 'meeting',
  面谈: 'meeting',
  微信: 'wechat',
  其他: 'other',
});

export function mapOrderTargetStatusSlot(rawValue) {
  const text = String(rawValue || '').trim();
  if (!text) return rawValue;
  return ORDER_TARGET_STATUS_LABELS[text] || text.toLowerCase();
}

export function mapPurchaseOrderTargetStatusSlot(rawValue) {
  const text = String(rawValue || '').trim();
  if (!text) return rawValue;
  return PO_TARGET_STATUS_LABELS[text] || text.toLowerCase();
}

export function mapCommunicationTypeSlot(rawValue) {
  const text = String(rawValue || '').trim();
  if (!text) return rawValue;
  return COMM_TYPE_LABELS[text] || text.toLowerCase();
}

function isExactUuidLike(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    String(value || '').trim()
  );
}

/**
 * 将订单 ID 或订单号（ORD-...）解析为真实活跃订单 ID，强制按门店作用域过滤
 */
export async function resolveOrderReferenceSlot(rawValue, { orderRepo, storeIds = null } = {}) {
  const query = String(rawValue || '').trim();
  if (!query || !orderRepo?.listForAdmin) return rawValue;

  if (isExactUuidLike(query) && typeof orderRepo.findActiveById === 'function') {
    const hit = await orderRepo.findActiveById(query);
    if (hit && (!Array.isArray(storeIds) || storeIds.includes(hit.storeId || hit.store_id))) {
      return hit.id;
    }
  }

  const res = await orderRepo.listForAdmin({
    search: query,
    page: 1,
    limit: 10,
    ...(Array.isArray(storeIds) ? { storeIds } : {}),
  });
  const items = Array.isArray(res?.items) ? res.items : [];
  const exact = items.filter(
    (item) =>
      String(item?.orderNo || item?.order_no || '').toUpperCase() === query.toUpperCase() ||
      String(item?.id || '') === query
  );
  if (exact.length === 1) return exact[0].id;
  if (items.length === 1) return items[0].id;
  if (items.length > 1) {
    return buildCandidateResult(
      items.slice(0, 5).map((item) => ({
        value: item.id,
        label: item.orderNo || item.order_no || item.id,
        description: [item.status, item.customerName || item.customer_name]
          .filter(Boolean)
          .join(' / '),
      })),
      query
    );
  }
  return '';
}

/**
 * 将采购单 ID 或采购单号（PO-...）解析为真实采购单 ID
 */
export async function resolvePurchaseOrderReferenceSlot(rawValue, { purchaseOrderRepo } = {}) {
  const query = String(rawValue || '').trim();
  if (!query || !purchaseOrderRepo) return rawValue;
  if (purchaseOrderRepo.findById && isExactUuidLike(query)) {
    const direct = await purchaseOrderRepo.findById(query);
    if (direct?.id) return direct.id;
  }
  if (typeof purchaseOrderRepo.list !== 'function') return rawValue;

  const res = await purchaseOrderRepo.list({ search: query, page: 1, limit: 10 });
  const items = Array.isArray(res?.items) ? res.items : [];
  const exact = items.filter(
    (item) =>
      String(item?.po_no || item?.poNo || '').toUpperCase() === query.toUpperCase() ||
      String(item?.id || '') === query
  );
  if (exact.length === 1) return exact[0].id;
  if (items.length === 1) return items[0].id;
  if (items.length > 1) {
    return buildCandidateResult(
      items.slice(0, 5).map((item) => ({
        value: item.id,
        label: item.po_no || item.poNo || item.id,
        description: String(item.status || ''),
      })),
      query
    );
  }
  return '';
}

/**
 * 将客户 ID 或精确客户姓名解析为客户 ID（按门店/创建人作用域隔离）
 */
export async function resolveCustomerReferenceSlot(
  rawValue,
  { customerRepo, storeIds = null, actorIdentifiers = [] } = {}
) {
  const query = String(rawValue || '').trim();
  if (!query || !customerRepo?.list) return rawValue;
  if (isExactUuidLike(query)) return query;

  const res = await customerRepo.list({
    search: query,
    page: 1,
    limit: 10,
    ...(Array.isArray(storeIds) ? { storeIds, createdByIdentifiers: actorIdentifiers } : {}),
  });
  const items = Array.isArray(res?.results)
    ? res.results
    : Array.isArray(res?.items)
      ? res.items
      : [];
  const exact = items.filter((item) => String(item?.name || '').trim() === query);
  if (exact.length === 1) return exact[0].id;
  if (items.length === 1) return items[0].id;
  if (items.length > 1) {
    return buildCandidateResult(
      items.slice(0, 5).map((item) => ({
        value: item.id,
        label: item.name || item.id,
        description: [item.company, item.phone].filter(Boolean).join(' / '),
      })),
      query
    );
  }
  return '';
}

/**
 * 将门店名称/编码/ID 解析为门店 ID（优先匹配调用方作用域内门店，不拒绝合法的跨店调拨对端门店名解析为 ID）
 */
export async function resolveStoreReferenceSlot(rawValue, { storeRepo } = {}) {
  const query = String(rawValue || '').trim();
  if (!query || !storeRepo) return rawValue;
  if (isExactUuidLike(query) || storeRepo.findById) {
    if (typeof storeRepo.findById === 'function') {
      const direct = await storeRepo.findById(query);
      if (direct?.id) return direct.id;
    }
  }
  if (typeof storeRepo.list !== 'function') return rawValue;
  const res = await storeRepo.list({ search: query, page: 1, limit: 10, isActive: true });
  const items = Array.isArray(res?.results) ? res.results : [];
  const exact = items.filter(
    (item) => String(item?.name || '').trim() === query || String(item?.code || '').trim() === query
  );
  if (exact.length === 1) return exact[0].id;
  if (items.length === 1) return items[0].id;
  if (items.length > 1) {
    return buildCandidateResult(
      items.slice(0, 5).map((item) => ({
        value: item.id,
        label: item.name || item.code || item.id,
        description: item.code || item.region || '',
      })),
      query
    );
  }
  return '';
}

/**
 * 将 SKU / 变体编码 / 商品关键词解析为活跃变体 ID
 */
export async function resolveTransferVariantSlot(rawValue, { variantRepo } = {}) {
  const query = String(rawValue || '').trim();
  if (!query || !variantRepo?.searchForAI) return rawValue;
  if (isExactUuidLike(query)) return query;

  const res = await variantRepo.searchForAI({ search: query, status: 'active', limit: 5 });
  const items = Array.isArray(res?.items) ? res.items : [];
  const exactSku = items.filter(
    (item) => String(item?.sku || '').toUpperCase() === query.toUpperCase()
  );
  if (exactSku.length === 1) return exactSku[0].id;
  if (items.length === 1) return items[0].id;
  if (items.length > 1) {
    return buildCandidateResult(
      items.slice(0, 5).map((item) => ({
        value: item.id,
        label: `${item.product?.name || item.product_name || ''} · ${item.sku || item.id}`.trim(),
        description: item.variantLabel || item.sku || '',
      })),
      query
    );
  }
  return '';
}

/**
 * 将调拨单 ID 或调拨单号（TRF-...）解析为调拨单 ID（按门店作用域限定检索范围，防跨店枚举）
 */
export async function resolveStoreTransferReferenceSlot(
  rawValue,
  { storeInventoryService, scope = null } = {}
) {
  const query = String(rawValue || '').trim();
  if (!query || !storeInventoryService) return rawValue;

  if (typeof storeInventoryService.getTransferById === 'function') {
    const direct = await storeInventoryService.getTransferById(query);
    if (direct?.id) return direct.id;
  }

  if (typeof storeInventoryService.searchTransfersByNo === 'function') {
    const matches = await storeInventoryService.searchTransfersByNo(query, {
      scope,
      limit: 5,
    });
    const items = Array.isArray(matches) ? matches.filter(Boolean) : [];
    const exact = items.filter(
      (item) => String(item.transferNo || '').toUpperCase() === query.toUpperCase()
    );
    if (exact.length === 1) return exact[0].id;
    if (items.length === 1) return items[0].id;
    if (items.length > 1) {
      return buildCandidateResult(
        items.slice(0, 5).map((item) => ({
          value: item.id,
          label: item.transferNo || item.id,
          description: `${item.fromStoreName || item.fromStoreId || ''} → ${item.toStoreName || item.toStoreId || ''} · ${item.status || ''}`,
        })),
        query
      );
    }
  }
  return rawValue;
}
