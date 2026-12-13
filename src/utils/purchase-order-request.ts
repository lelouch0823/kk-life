import { MAX_PURCHASE_ORDER_QUANTITY } from '@/utils/purchase-order-constraints';

export const D1_PO_BATCH_LINKED_LIMIT = 4;
export const D1_PO_BATCH_STOCK_LIMIT = 6;

export function appendPurchaseOrderCacheBust(
  url: string,
  {
    forceRefresh = false,
    now = () => Date.now(),
  }: { forceRefresh?: boolean; now?: () => number } = {}
): string {
  if (!forceRefresh) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}_ts=${now()}`;
}

export function createPurchaseOrderIdempotencyKey(): string {
  return (
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

export function buildPurchaseOrderIdempotentJsonHeaders(
  {
    idempotencyKey,
    createId = createPurchaseOrderIdempotencyKey,
  }: { idempotencyKey?: string; createId?: () => string } = {}
): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Idempotency-Key': idempotencyKey || createId(),
  };
}

/**
 * 统一解析采购单媒体 URL，防止对已带 `/file/` 或绝对 URL 的地址二次拼接 `/file//file/...` 破图
 */
export function resolvePurchaseOrderMediaUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('/file/') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:')
  ) {
    return trimmed;
  }
  return `/file/${trimmed.replace(/^\/+/, '')}`;
}

/** 从建议单中提取关联的订单 ID 列表（去重） */
export function getSuggestionOrderIds(suggestion: Record<string, unknown> = {}): string[] {
  const orderIds = Array.isArray(suggestion.order_ids) ? suggestion.order_ids : [];
  return [
    ...new Set(orderIds.filter((id): id is string => typeof id === 'string' && id.length > 0)),
  ];
}

// ── 采购单创建流程工具函数 ──

export interface PurchaseOrderItem {
  product_id?: string | null;
  variant_id?: string | null;
  pre_order_id?: string | null;
  order_line_id?: string | null;
  product_name?: string;
  quantity?: number | string;
  unit_cost?: number | string;
  required_quantity?: number | null;
  brand?: string;
}

/** 计算创建流程中所有条目的总数量 */
export function getTotalCreateQty(items: PurchaseOrderItem[] = []): number {
  return items.reduce((sum, item) => {
    const qty = Number(item.quantity ?? 0);
    return sum + (Number.isFinite(qty) && qty > 0 ? qty : 0);
  }, 0);
}

/** 筛选出缺货条目（需求量 > 已分配量） */
export function getShortageItems(items: PurchaseOrderItem[] = []): PurchaseOrderItem[] {
  return items.filter(
    (item) =>
      Boolean(item.required_quantity) &&
      Number(item.quantity || 0) < Number(item.required_quantity || 0)
  );
}

/** 根据 pickerTarget 获取创建流程的源条目 */
export function getCreateFlowSourceItems({
  pickerTarget,
  detailItems = [],
  poItems = [],
}: {
  pickerTarget?: string;
  detailItems?: PurchaseOrderItem[];
  poItems?: PurchaseOrderItem[];
} = {}): PurchaseOrderItem[] {
  return pickerTarget === 'detail' ? detailItems : poItems;
}

/** 提取已有预订单 ID（用于排除） */
export function getExcludeOrderIds(items: PurchaseOrderItem[] = []): string[] {
  return items.filter((item) => item.pre_order_id).map((item) => item.pre_order_id as string);
}

/** 提取已选变体 ID（用于选择器去重） */
export function getSelectedVariantIdsForPicker(items: PurchaseOrderItem[] = []): string[] {
  return [
    ...new Set(
      items
        .filter((item) => !item.pre_order_id && item.variant_id)
        .map((item) => item.variant_id as string)
    ),
  ];
}

/** 提取已有品牌列表 */
export function getExistingBrands(items: PurchaseOrderItem[] = []): string[] {
  return [...new Set(items.map((item) => item.brand).filter(Boolean))] as string[];
}

/**
 * 归一数字字段：AppInput 即使带 numeric 也可能在非法中间态保留字符串，
 * 提交载荷必须保证数值合法（后端 z.number() 校验）
 */
export function normalizePoNumericValue(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 解析非负有限数字（用于单价、运费、关税等金额字段） */
export function parseNonNegativeAmount(
  value: unknown,
  { allowEmpty = true, defaultValue = 0 }: { allowEmpty?: boolean; defaultValue?: number } = {}
): { valid: boolean; value: number | null } {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return allowEmpty ? { valid: true, value: defaultValue } : { valid: false, value: null };
  }
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return { valid: false, value: null };
  }
  return { valid: true, value: numeric };
}

/** 解析采购数量（严格正整数 1..99999，拒绝小数/负数/0/超上限） */
export function parseStrictPurchaseQuantity(
  value: unknown,
  { allowEmpty = false, defaultValue = 1 }: { allowEmpty?: boolean; defaultValue?: number } = {}
): { valid: boolean; value: number | null } {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return allowEmpty ? { valid: true, value: defaultValue } : { valid: false, value: null };
  }
  const numeric = typeof value === 'number' ? value : Number(value);
  if (
    !Number.isFinite(numeric) ||
    !Number.isInteger(numeric) ||
    numeric < 1 ||
    numeric > MAX_PURCHASE_ORDER_QUANTITY
  ) {
    return { valid: false, value: null };
  }
  return { valid: true, value: numeric };
}

/**
 * 构建创建采购单的提交载荷：
 * - 严格拒绝小数、0、负数、超 99999 的数量及负数/非法 unit_cost，避免脏数透传撞后端 Zod 400
 */
export function buildCreatePurchaseItemsPayload(
  items: PurchaseOrderItem[] = []
): Record<string, unknown>[] {
  return items.map((item) => {
    const qtyCheck = parseStrictPurchaseQuantity(item.quantity, {
      allowEmpty: true,
      defaultValue: 1,
    });
    if (!qtyCheck.valid || qtyCheck.value === null) {
      throw new Error(
        `Invalid quantity for ${item.product_name || item.variant_id || 'item'}: must be an integer between 1 and ${MAX_PURCHASE_ORDER_QUANTITY}`
      );
    }

    const costCheck = parseNonNegativeAmount(item.unit_cost, {
      allowEmpty: true,
      defaultValue: 0,
    });
    if (!costCheck.valid || costCheck.value === null) {
      throw new Error(
        `Invalid unit_cost for ${item.product_name || item.variant_id || 'item'}: must be a non-negative number`
      );
    }

    const payload: Record<string, unknown> = {
      product_id: item.product_id,
      variant_id: item.variant_id,
      pre_order_id: item.pre_order_id || null,
      quantity: qtyCheck.value,
      unit_cost: costCheck.value,
    };

    if (item.order_line_id) {
      payload.order_line_id = item.order_line_id;
    }

    return payload;
  });
}

/**
 * 按 D1 单次 batch <= 100 语句安全预算将收货/缺口关闭明细动态分块：
 * - 关联预订单行（含 order_line + order 投影及 outbox 写入）单批建议 <= 4 行
 * - 纯补货行单批建议 <= 6 行
 * - 混合场景按权重累加 <= 1.0 自动切分，每批至少包含 1 行
 */
export function chunkPurchaseOrderWriteItems<
  T extends { pre_order_id?: string | null; customer_order_no?: string | null },
>(
  items: T[] = [],
  {
    linkedLimit = D1_PO_BATCH_LINKED_LIMIT,
    stockLimit = D1_PO_BATCH_STOCK_LIMIT,
  }: { linkedLimit?: number; stockLimit?: number } = {}
): T[][] {
  if (!Array.isArray(items) || items.length === 0) return [];

  const safeLinkedLimit = Math.max(1, Math.floor(linkedLimit));
  const safeStockLimit = Math.max(1, Math.floor(stockLimit));
  const chunks: T[][] = [];
  let currentChunk: T[] = [];
  let currentBudget = 0;

  for (const item of items) {
    const isLinkedOrder = Boolean(item?.pre_order_id || item?.customer_order_no);
    const itemCost = isLinkedOrder ? 1 / safeLinkedLimit : 1 / safeStockLimit;

    if (currentChunk.length > 0 && currentBudget + itemCost > 1 + 1e-9) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentBudget = 0;
    }

    currentChunk.push(item);
    currentBudget += itemCost;
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}
