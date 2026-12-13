/**
 * 采购单领域 DTO 类型定义（与后端 D1 / Hono snake_case 契约严格对齐）
 * @module composables/purchase-order/purchase-order-types
 */

/** 采购单列表项 */
export interface PurchaseOrder {
  id: string;
  po_no: string;
  status: string;
  display_status?: string;
  remark?: string | null;
  currency?: string;
  allocation_method?: 'by_quantity' | 'by_value' | string;
  estimated_shipping_cost?: number;
  estimated_tariff_cost?: number;
  actual_shipping_cost?: number | null;
  actual_tariff_cost?: number | null;
  item_count?: number;
  ordered_qty?: number;
  received_qty?: number;
  cancelled_qty?: number;
  outstanding_qty?: number;
  total_goods_cost?: number;
  receipt_count?: number;
  last_received_at?: number | null;
  created_at?: number;
  updated_at?: number;
  completed_at?: number | null;
  [key: string]: unknown;
}

/** 采购单明细项 */
export interface PurchaseOrderItem {
  id: string;
  po_id: string;
  product_id: string | null;
  variant_id: string | null;
  pre_order_id?: string | null;
  order_line_id?: string | null;
  snapshot_name?: string | null;
  snapshot_sku?: string | null;
  snapshot_specs?: string | Record<string, unknown> | null;
  snapshot_image?: string | null;
  snapshot_brand?: string | null;
  product_name?: string;
  product_sku?: string;
  product_brand?: string;
  product_images?: string[];
  product_specifications?: Record<string, unknown>;
  variant_sku?: string;
  variant_options?: Record<string, unknown>;
  quantity: number;
  unit_cost?: number;
  allocated_freight?: number | null;
  allocated_tariff?: number | null;
  received_qty?: number;
  cancelled_qty?: number;
  outstanding_qty?: number;
  display_status?: string;
  receipt_count?: number;
  last_received_at?: number | null;
  customer_order_no?: string | null;
  moq?: number | null;
  pack_size?: number | null;
  order_step?: number | null;
  created_at?: number;
  [key: string]: unknown;
}

/** 采购单收货记录 */
export interface PurchaseReceipt {
  id: string;
  purchase_order_id: string;
  purchase_order_item_id: string;
  order_line_id?: string | null;
  product_id: string | null;
  variant_id: string | null;
  product_name?: string;
  product_sku?: string;
  variant_sku?: string;
  variant_options?: Record<string, unknown>;
  received_qty: number;
  reversed_qty?: number;
  reversal_count?: number;
  last_reversed_at?: number | null;
  available_reversal_qty?: number;
  is_reversed?: boolean;
  note?: string | null;
  received_at?: number;
  created_at?: number;
  [key: string]: unknown;
}

/** 采购单详情（含明细和收货记录） */
export interface PurchaseOrderDetail extends PurchaseOrder {
  items: PurchaseOrderItem[];
  receipts: PurchaseReceipt[];
  [key: string]: unknown;
}

/** 采购单统计数据 */
export interface PurchaseOrderStats {
  total?: number;
  draft_count?: number;
  ordered_count?: number;
  shipping_count?: number;
  arrived_count?: number;
  completed_count?: number;
  cancelled_count?: number;
  ordered_qty?: number;
  received_qty?: number;
  cancelled_qty?: number;
  outstanding_qty?: number;
  [key: string]: unknown;
}

/** 采购单智能建议 */
export interface PurchaseOrderSuggestion {
  product_id: string;
  variant_id?: string | null;
  product_name?: string;
  sku?: string;
  brand?: string;
  variant_options?: Record<string, unknown>;
  shortage?: number;
  demand?: number;
  available_quantity?: number;
  stock_quantity?: number;
  cost_price?: number;
  variant_cost_price?: number;
  suggested_purchase_price?: number;
  last_purchase_price?: number | null;
  price_delta?: number | null;
  order_ids?: string[];
  [key: string]: unknown;
}

/** 状态颜色配置 */
export interface StatusStyleConfig {
  label: string;
  color: string;
  bg: string;
}

/** 添加明细载荷（与后端 AddPurchaseOrderItemsSchema 对齐） */
export interface AddItemsPayload {
  product_id?: string | null;
  variant_id?: string | null;
  pre_order_id?: string | null;
  order_line_id?: string | null;
  quantity?: number;
  unit_cost?: number;
  [key: string]: unknown;
}

/** 收货登记载荷（与后端 PurchaseOrderReceiptSchema 对齐） */
export interface RecordReceiptsPayload {
  items: { purchase_order_item_id: string; received_qty: number; note?: string }[];
  [key: string]: unknown;
}

/** 缺口关闭载荷（与后端 ShortageClosureSchema 对齐） */
export interface CloseShortagesPayload {
  items: { purchase_order_item_id: string; close_qty: number }[];
  [key: string]: unknown;
}

/** 创建/刷新视图结果 */
export interface CreateResult {
  detailLoaded: boolean;
  listLoaded: boolean;
  statsLoaded: boolean;
}
