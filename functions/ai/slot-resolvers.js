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
