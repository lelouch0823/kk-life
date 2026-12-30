/**
 * 海外买手店动态采购意见卡请求 Zod Schema
 *
 * 注意：更新 Schema 不使用 default()，确保部分更新省略的字段绝不覆写数据库已有值。
 */

import { z } from 'zod';

const OptionalNullableId = (max = 128) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().min(1).max(max).nullable().optional()
  );

const OptionalNullableText = (max) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().max(max).nullable().optional()
  );

export const ProcurementAdviceQuerySchema = z
  .object({
    productId: z.string().trim().min(1).max(128).optional(),
    variantId: z.string().trim().min(1).max(128).optional(),
    storeId: z.string().trim().min(1).max(80).nullable().optional(),
    refresh: z.string().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.productId && !data.variantId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['variantId'],
        message: 'productId 或 variantId 至少提供一个',
      });
    }
  });

export const ProcurementIntelSourceListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  isEnabled: z.coerce.number().int().min(0).max(1).optional(),
  productId: z.string().trim().min(1).max(128).optional(),
  language: z.enum(['en', 'ja', 'fr']).optional(),
});

export const ProcurementIntelSourceCreateSchema = z
  .object({
    productId: OptionalNullableId(128),
    brand: OptionalNullableText(120),
    name: z.string().trim().min(1, '关注源名称必填').max(120),
    url: z.string().trim().min(1, '关注源 URL 必填').max(2048),
    language: z.enum(['en', 'ja', 'fr']).optional().default('en'),
    isEnabled: z.coerce.number().int().min(0).max(1).optional().default(1),
    sortOrder: z.coerce.number().int().min(-10000).max(10000).optional().default(0),
    notes: OptionalNullableText(500),
  })
  .strict();

export const ProcurementIntelSourceUpdateSchema = z
  .object({
    productId: OptionalNullableId(128),
    brand: OptionalNullableText(120),
    name: z.string().trim().min(1).max(120).optional(),
    url: z.string().trim().min(1).max(2048).optional(),
    language: z.enum(['en', 'ja', 'fr']).optional(),
    isEnabled: z.coerce.number().int().min(0).max(1).optional(),
    sortOrder: z.coerce.number().int().min(-10000).max(10000).optional(),
    notes: OptionalNullableText(500),
  })
  .strict();
