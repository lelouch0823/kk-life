/**
 * 预订单双阶段智能预审请求 Zod Schema
 *
 * 安全约束：客户端只允许传入业务选择（storeId / deadline / quantity / variantId / productId / 分页筛选），
 * 严禁传入 moq、orderStep、packSize、leadTimeDays、costPrice、supplierName 等由服务端权威计算的字段。
 */

import { z } from 'zod';

const OptionalIdSchema = z.string().trim().max(128).nullable().optional();

export const PreorderPrecheckLineSchema = z.object({
  key: z.string().trim().max(128).optional(),
  lineId: z.string().trim().max(128).optional(),
  productId: OptionalIdSchema,
  variantId: OptionalIdSchema,
  quantity: z.coerce.number().int().min(1).max(99999).optional().default(1),
  deadline: z.string().trim().max(50).optional(),
});

export const PreorderPrecheckRequestSchema = z
  .object({
    storeId: z.string().trim().max(80).nullable().optional(),
    deadline: z.string().trim().max(50).optional().default(''),
    quantity: z.coerce.number().int().min(1).max(99999).optional(),
    variantId: OptionalIdSchema,
    productId: OptionalIdSchema,
    lines: z.array(PreorderPrecheckLineSchema).max(100).optional(),
  })
  .strict();

export const PreorderTriageListQuerySchema = z.object({
  orderId: z.string().trim().max(128).nullable().optional(),
  status: z.enum(['pending', 'ready', 'linked', 'sourcing_confirmed']).nullable().optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

export const PreorderTriageConfirmSchema = z
  .object({
    variantId: z.string().trim().min(1).max(128),
    productId: z.string().trim().min(1).max(128).nullable().optional(),
    note: z.string().trim().max(500).optional().default(''),
  })
  .strict();

export const PreorderTriageSourcingSchema = z
  .object({
    note: z.string().trim().max(500).optional().default(''),
  })
  .strict();

export const PreorderTriageRerunSchema = z
  .object({
    note: z.string().trim().max(500).optional().default(''),
  })
  .strict();
