import { z } from 'zod';
import { ORDER_ALL_STATUSES } from '../../../../shared/utils/order-state-machine.js';
import { moneyAmountSchema } from './_primitives.js';

/** 与 D1 orders.status CHECK 约束严格对齐的订单状态枚举 */
export const ORDER_STATUS_VALUES = Object.freeze([...ORDER_ALL_STATUSES]);
export const OrderStatusEnum = z.enum(ORDER_STATUS_VALUES);

const NormalizedOrderStatusSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
  OrderStatusEnum
);

const OrderUnitPriceSchema = moneyAmountSchema({
  allowZero: true,
  coerce: true,
  message: '单价最多两位小数',
})
  .nullable()
  .optional();

// 订单行 schema（创建专用，不接受客户端指定主键 id）
export const OrderLineSchema = z
  .object({
    name: z.string().max(200).optional(),
    productName: z.string().max(200).optional(),
    brand: z.string().max(200).optional(),
    category: z.string().max(200).optional(),
    series: z.string().max(200).optional(),
    sku: z.string().max(200).optional(),
    size: z.string().max(200).optional(),
    color: z.string().max(200).optional(),
    material: z.string().max(200).optional(),
    remark: z.string().max(1000).optional(),
    deadline: z.string().max(100).optional(),
    quantity: z.number().int().positive().max(99999).optional(),
    orderedQuantity: z.number().int().positive().max(99999).optional(),
    productId: z.string().nullable().optional(),
    variantId: z.string().nullable().optional(),
    // R2（F2）：手工行（未绑定变体）的单价快照，两位小数；绑定变体的行
    // 必须省略（价格以变体售价为准，业务层强制）
    unitPrice: OrderUnitPriceSchema,
    unit_price: OrderUnitPriceSchema,
  })
  .strict();

// 订单更新专用行 schema：允许回传本订单已有行 id 以便保留预审关联（服务端仍会二次校验归属）
export const OrderUpdateLineSchema = OrderLineSchema.extend({
  id: z.string().trim().min(1).max(100).optional(),
  mainImageId: z.string().trim().max(500).nullable().optional(),
});

// 创建订单（管理端）
export const CreateAdminOrderSchema = z
  .object({
    salespersonId: z.string().min(1, 'salespersonId 必填'),
    name: z.string().max(200).optional(),
    productName: z.string().max(200).optional(),
    brand: z.string().max(200).optional(),
    category: z.string().max(200).optional(),
    series: z.string().max(200).optional(),
    sku: z.string().max(200).optional(),
    size: z.string().max(200).optional(),
    color: z.string().max(200).optional(),
    material: z.string().max(200).optional(),
    remark: z.string().max(1000).optional(),
    deadline: z.string().max(100).optional(),
    quantity: z.number().int().positive().max(99999).optional(),
    unitPrice: OrderUnitPriceSchema,
    productId: z.string().nullable().optional(),
    variantId: z.string().nullable().optional(),
    customerId: z.string().nullable().optional(),
    status: NormalizedOrderStatusSchema.optional(),
    fileIds: z.array(z.string()).max(100).optional(),
    lines: z.array(OrderLineSchema).min(1).max(80).optional(),
  })
  .strict();

// 批量操作订单（管理端，上限与单批原子事务容量对齐）
export const BatchCreateOrderSchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(25),
    action: z.string().min(1),
    value: z.unknown().optional(),
    reason: z.string().max(500).optional(),
    force: z.boolean().optional(),
  })
  .strict();

const UpdateOrderFieldsShape = {
  status: NormalizedOrderStatusSchema.optional(),
  name: z.string().max(200).optional(),
  productName: z.string().max(200).optional(),
  brand: z.string().max(200).optional(),
  category: z.string().max(200).optional(),
  series: z.string().max(200).optional(),
  sku: z.string().max(200).optional(),
  size: z.string().max(200).optional(),
  color: z.string().max(200).optional(),
  material: z.string().max(200).optional(),
  remark: z.string().max(1000).optional(),
  deadline: z.string().max(100).optional(),
  quantity: z.number().int().positive().max(99999).optional(),
  unitPrice: OrderUnitPriceSchema,
  lines: z.array(OrderUpdateLineSchema).min(1).max(80).optional(),
  salespersonId: z.string().min(1).max(100).optional(),
  customerId: z.string().max(100).nullable().optional(),
  trackingNo: z.string().max(200).optional(),
  carrier: z.string().max(100).optional(),
  image: z.string().max(500).optional(),
  image_url: z.string().max(500).optional(),
  stockSnapshot: z.number().int().nonnegative().max(9999999).nullable().optional(),
};

/** 强类型订单可编辑字段 Schema（取代危险的 z.record(z.unknown())） */
export const UpdateOrderFieldsSchema = z.object(UpdateOrderFieldsShape).strict();

// 更新订单（管理端 PATCH /:id）：同时兼容 `{ updates: {...}, reason, ... }` 包装形态与顶层直传
export const UpdateAdminOrderSchema = z
  .object({
    ...UpdateOrderFieldsShape,
    updates: UpdateOrderFieldsSchema.optional(),
    reason: z.string().max(500).optional(),
    fileIds: z.array(z.string()).max(50).optional(),
    productId: z.string().nullable().optional(),
    variantId: z.string().nullable().optional(),
    force: z.boolean().optional(),
    // F12：乐观并发控制——调用方回传读取时的 updated_at，不匹配则 409，
    // 防止两个管理员同时编辑同一订单互相静默覆盖（last-write-wins）
    expectedUpdatedAt: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();

// 更新订单状态（管理端 PATCH /:id/status）
export const UpdateOrderStatusSchema = z
  .object({
    status: NormalizedOrderStatusSchema,
    note: z.string().max(500).optional(),
    force: z.boolean().optional(),
  })
  .strict();

// 替换订单（管理端 PUT /:id，复用创建 schema）
export const ReplaceAdminOrderSchema = CreateAdminOrderSchema;

// 添加订单评论（管理端 POST /:id/comment）
export const AddOrderCommentSchema = z
  .object({
    comment: z.string().min(1, '评论内容必填').max(2000),
  })
  .strict();

// 订单行操作（reserve/release/ship/unship/return）
export const OrderLineCommandSchema = z
  .object({
    quantity: z.number().int().positive().max(99999).optional(),
    qty: z.number().int().positive().max(99999).optional(),
    amount: z.number().int().positive().max(99999).optional(),
    reason: z.string().max(500).optional(),
    note: z.string().max(500).optional(),
  })
  .strict();

// 送货确认（管理端 POST /:id/delivery-confirmation）
export const DeliveryConfirmationSchema = z
  .object({
    note: z.string().max(500).optional(),
  })
  .strict();

// 更新物流信息（管理端 PATCH /:id/logistics）
export const LogisticsUpdateSchema = z
  .object({
    trackingNo: z.string().max(200).optional().default(''),
    carrier: z.string().max(100).optional().default('express'),
  })
  .strict();
