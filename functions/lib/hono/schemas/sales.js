import { z } from 'zod';

export const SalesLoginSchema = z.object({
  username: z.string().trim().min(1, '请输入手机号或账号'),
  password: z.string().min(1, '请输入密码'),
  turnstileToken: z.string().optional(),
});

export const WechatLoginSchema = z.object({
  code: z.string().min(1, '缺少微信登录 code'),
});

export const BindWechatSchema = z.object({
  code: z.string().min(1, '缺少 code'),
});

const SalesUnitPriceSchema = z.coerce
  .number()
  .min(0)
  .max(99999999)
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, {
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
  deadline: z.string().optional().default(''),
  quantity: z.coerce.number().int().min(1, '数量至少为1').max(99999).default(1),
  unitPrice: SalesUnitPriceSchema,
  productId: z.string().nullable().optional(),
  variantId: z.string().nullable().optional(),
  stockSnapshot: SalesStockSnapshotSchema,
});

export const CreateOrderSchema = z
  .object({
    name: z.string().optional().default(''),
    brand: z.string().optional().default(''),
    category: z.string().optional().default(''),
    series: z.string().optional().default(''),
    sku: z.string().optional().default(''),
    size: z.string().optional().default(''),
    color: z.string().optional().default(''),
    material: z.string().optional().default(''),
    remark: z.string().optional().default(''),
    deadline: z.string().optional().default(''),
    quantity: z.coerce.number().int().min(1, '数量至少为1').max(99999).optional().default(1),
    // R2（F2）：手工单（未绑定商品）的单价快照；绑定变体时业务层强制省略
    unitPrice: SalesUnitPriceSchema,
    fileIds: z.array(z.string()).optional().default([]),
    storeId: z.string().trim().max(80).nullable().optional(),
    productId: z.string().nullable().optional(),
    variantId: z.string().nullable().optional(),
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
  comment: z.string().min(1, '内容必填'),
});

/** 销售端修改订单请求体 */
export const UpdateSalesOrderSchema = z
  .object({
    reason: z.string().min(1).max(500),
    productId: z.string().nullable().optional(),
    variantId: z.string().nullable().optional(),
    fileIds: z.array(z.string()).max(50).optional(),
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
        deadline: z.string().optional(),
        quantity: z.number().int().positive().max(99999).optional(),
        // R2（F2）：手工单单价快照（仅未绑定商品的单可改，业务层强制）
        unitPrice: z.coerce
          .number()
          .min(0)
          .max(99999999)
          .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, {
            message: '单价最多两位小数',
          })
          .nullable()
          .optional(),
        image: z.string().optional(),
        image_url: z.string().optional(),
        // 允许 lines 通过验证，由 handler 检查并返回自定义错误
        lines: z.any().optional(),
      })
      .optional(),
  })
  .strict();
