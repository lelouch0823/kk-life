import { z } from 'zod';

/** 采购单各批量明细数组的统一上限（防止无界数组放大为超长请求 / 无界 D1 batch） */
export const PO_ITEMS_MAX = 500;

/** 与 D1 purchase_orders.allocation_method CHECK 约束严格对齐的分摊方式枚举 */
export const ALLOCATION_METHODS = Object.freeze(['by_quantity', 'by_value']);
export const AllocationMethodEnum = z.enum(ALLOCATION_METHODS);

/** 与 D1 purchase_orders.status CHECK 约束严格对齐的采购单目标状态枚举 */
export const PURCHASE_ORDER_TARGET_STATUSES = Object.freeze([
  'ordered',
  'shipping',
  'arrived',
  'completed',
  'cancelled',
]);
export const PURCHASE_ORDER_ALL_STATUSES = Object.freeze([
  'draft',
  ...PURCHASE_ORDER_TARGET_STATUSES,
]);

/**
 * 采购单明细项 Schema（创建/添加共用）
 */
const PurchaseOrderItemSchema = z
  .object({
    product_id: z.string().min(1, 'product_id 必填'),
    variant_id: z.string().min(1, 'variant_id 必填'),
    pre_order_id: z.string().nullable().optional(),
    order_line_id: z.string().nullable().optional(),
    quantity: z.number().int().positive().max(99999).optional(),
    unit_cost: z.number().nonnegative().optional(),
  })
  .strict();

/**
 * 创建采购单 Schema (POST /)
 */
export const CreatePurchaseOrderSchema = z
  .object({
    remark: z.string().max(1000).optional(),
    currency: z.string().max(10).optional(),
    allocation_method: AllocationMethodEnum.optional(),
    estimated_shipping_cost: z.number().nonnegative().optional(),
    estimated_tariff_cost: z.number().nonnegative().optional(),
    items: z.array(PurchaseOrderItemSchema).max(PO_ITEMS_MAX).optional(),
  })
  .strict();

/**
 * 更新采购单 Schema (PUT /:id)
 *
 * F2：remark / actual_*_cost 允许显式 null（清空语义——成本弹窗把
 * "未填写"表达为 null，旧 optional() 不收 null 会 400）。null 与
 * undefined 语义不同：null = 置空，undefined = 不修改。
 */
export const UpdatePurchaseOrderSchema = z
  .object({
    remark: z.string().max(1000).nullable().optional(),
    currency: z.string().max(10).optional(),
    allocation_method: AllocationMethodEnum.optional(),
    estimated_shipping_cost: z.number().nonnegative().optional(),
    estimated_tariff_cost: z.number().nonnegative().optional(),
    actual_shipping_cost: z.number().nonnegative().nullable().optional(),
    actual_tariff_cost: z.number().nonnegative().nullable().optional(),
    // F12：乐观并发控制（语义同订单 PATCH）
    expectedUpdatedAt: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

/**
 * 变更采购单状态 Schema (PATCH /:id/status)
 */
export const UpdatePurchaseOrderStatusSchema = z
  .object({
    status: z.enum(PURCHASE_ORDER_TARGET_STATUSES),
  })
  .strict();

/**
 * 收货明细项 Schema
 */
const ReceiptItemSchema = z
  .object({
    purchase_order_item_id: z.string().min(1, 'purchase_order_item_id 必填'),
    received_qty: z.number().int().positive().max(99999),
    note: z.string().max(500).nullable().optional(),
  })
  .strict();

/**
 * 采购收货 Schema (POST /:id/receipts)
 */
export const PurchaseOrderReceiptSchema = z
  .object({
    items: z.array(ReceiptItemSchema).min(1, '至少一条收货明细').max(PO_ITEMS_MAX),
  })
  .strict();

/**
 * 冲销收货 Schema (POST /:id/receipts/:receiptId/reversal)
 */
export const PurchaseOrderReceiptReversalSchema = z
  .object({
    reason: z.string().max(500).optional(),
  })
  .strict();

/**
 * 关闭待收明细项 Schema
 */
const ShortageClosureItemSchema = z
  .object({
    purchase_order_item_id: z.string().min(1, 'purchase_order_item_id 必填'),
    close_qty: z.number().int().positive().max(99999),
  })
  .strict();

/**
 * 关闭待收 Schema (POST /:id/shortage-closures)
 */
export const ShortageClosureSchema = z
  .object({
    items: z.array(ShortageClosureItemSchema).min(1, '至少一条关闭明细').max(PO_ITEMS_MAX),
  })
  .strict();

/**
 * 从预订单创建采购单 Schema (POST /from-orders)
 * 注: order_ids 允许空字符串和 null，由路由层过滤后校验
 */
export const CreateFromOrdersSchema = z
  .object({
    order_ids: z
      .array(z.union([z.string(), z.null()]))
      .min(1, '请至少选择一个预订单')
      .max(PO_ITEMS_MAX),
    remark: z.string().max(1000).optional(),
    allocation_method: AllocationMethodEnum.optional(),
    estimated_shipping_cost: z.number().nonnegative().optional(),
    estimated_tariff_cost: z.number().nonnegative().optional(),
  })
  .strict();

/**
 * 添加采购单明细 Schema (POST /:id/items)
 */
export const AddPurchaseOrderItemsSchema = z
  .object({
    items: z.array(PurchaseOrderItemSchema).min(1, '请提供至少一条明细项').max(PO_ITEMS_MAX),
  })
  .strict();

/**
 * 更新采购单明细 Schema (PATCH /:id/items/:itemId)
 */
export const UpdatePurchaseOrderItemSchema = z
  .object({
    quantity: z.number().int().positive().max(99999).optional(),
    unit_cost: z.number().nonnegative().optional(),
  })
  .strict();
