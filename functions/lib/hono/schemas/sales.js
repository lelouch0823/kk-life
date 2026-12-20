import { z } from 'zod';
import { moneyAmountSchema } from './_primitives.js';

export const SalesLoginSchema = z.object({
  username: z.string().trim().min(1, '请输入手机号或账号').max(128, '账号长度无效'),
  password: z.string().min(1, '请输入密码').max(256, '密码长度超出上限'),
  turnstileToken: z.string().max(4096).optional(),
});

export const WechatLoginSchema = z.object({
  code: z.string().trim().min(1, '缺少微信登录 code').max(512, '微信登录 code 无效'),
});

export const BindWechatSchema = z.object({
  code: z.string().trim().min(1, '缺少 code').max(512, 'code 长度无效'),
});

const SalesUnitPriceSchema = moneyAmountSchema({
  allowZero: true,
  coerce: true,
  message: '单价最多两位小数',
})
  .nullable()
  .optional();

const SalesStockSnapshotSchema = z.coerce
  .number()
  .int()
  .min(0)
  .max(9999999)
  .nullable()
  .optional();

/** 销售端多商品预订单明细行 */
export const SalesOrderLineSchema = z.object({
  name: z.string().trim().min(1, '产品名称必填').max(200),
  brand: z.string().max(100).optional().default(''),
  category: z.string().max(100).optional().default(''),
  series: z.string().max(100).optional().default(''),
  sku: z.string().max(100).optional().default(''),
  size: z.string().max(50).optional().default(''),
  color: z.string().max(50).optional().default(''),
  material: z.string().max(100).optional().default(''),
  remark: z.string().max(1000).optional().default(''),
  deadline: z.string().max(50).optional().default(''),
  quantity: z.coerce.number().int().min(1, '数量至少为1').max(99999).default(1),
  unitPrice: SalesUnitPriceSchema,
  productId: z.string().max(128).nullable().optional(),
  variantId: z.string().max(128).nullable().optional(),
  stockSnapshot: SalesStockSnapshotSchema,
});

export const CreateOrderSchema = z
  .object({
    name: z.string().max(200).optional().default(''),
    brand: z.string().max(100).optional().default(''),
    category: z.string().max(100).optional().default(''),
    series: z.string().max(100).optional().default(''),
    sku: z.string().max(100).optional().default(''),
    size: z.string().max(50).optional().default(''),
    color: z.string().max(50).optional().default(''),
    material: z.string().max(100).optional().default(''),
    remark: z.string().max(1000).optional().default(''),
    deadline: z.string().max(50).optional().default(''),
    quantity: z.coerce.number().int().min(1, '数量至少为1').max(99999).optional().default(1),
    // R2（F2）：手工单（未绑定商品）的单价快照；绑定变体时业务层强制省略
    unitPrice: SalesUnitPriceSchema,
    fileIds: z.array(z.string().trim().min(1).max(128)).max(50).optional().default([]),
    storeId: z.string().trim().max(80).nullable().optional(),
    productId: z.string().max(128).nullable().optional(),
    variantId: z.string().max(128).nullable().optional(),
    stockSnapshot: SalesStockSnapshotSchema,
    lines: z
      .array(SalesOrderLineSchema)
      .min(1, '至少包含一项预订商品')
      .max(50, '单次最多提交50项预订商品')
      .optional(),
  })
  .superRefine((data, ctx) => {
    const hasLines = Array.isArray(data.lines) && data.lines.length > 0;
    if (!hasLines && !String(data.name || '').trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: '产品名称必填',
      });
    }
  });

export const AddCommentSchema = z.object({
  comment: z.string().trim().min(1, '内容必填').max(2000, '留言内容不能超过2000字'),
});

/** 销售端修改订单请求体 */
export const UpdateSalesOrderSchema = z
  .object({
    reason: z.string().trim().min(1, '请填写修改原因').max(500),
    expectedUpdatedAt: z.coerce.number().int().nonnegative().nullable().optional(),
    productId: z.string().max(128).nullable().optional(),
    variantId: z.string().max(128).nullable().optional(),
    fileIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
    updates: z
      .object({
        name: z.string().max(200).optional(),
        brand: z.string().max(100).optional(),
        category: z.string().max(100).optional(),
        series: z.string().max(100).optional(),
        sku: z.string().max(100).optional(),
        size: z.string().max(50).optional(),
        color: z.string().max(50).optional(),
        material: z.string().max(100).optional(),
        remark: z.string().max(1000).optional(),
        deadline: z.string().max(50).optional(),
        quantity: z.number().int().positive().max(99999).optional(),
        // R2（F2）：手工单单价快照（仅未绑定商品的单可改，业务层强制）
        unitPrice: SalesUnitPriceSchema,
        image: z.string().max(512).optional(),
        image_url: z.string().max(512).optional(),
        // 允许 lines 通过验证，由 handler 检查并返回自定义错误
        lines: z.any().optional(),
      })
      .optional(),
  })
  .strict();
