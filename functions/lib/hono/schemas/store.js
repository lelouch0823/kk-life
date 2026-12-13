import { z } from 'zod';

export const CreateStoreSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1, '门店编码不能为空')
    .max(32, '门店编码最长 32 位')
    .regex(/^[A-Za-z0-9_-]+$/, '门店编码仅支持字母、数字、下划线或短横线'),
  name: z.string().trim().min(1, '门店名称不能为空').max(80, '门店名称最长 80 字'),
  region: z.string().trim().max(80).nullable().optional(),
  address: z.string().trim().max(200).nullable().optional(),
  phone: z.string().trim().max(32).nullable().optional(),
  isActive: z.boolean().optional(),
  hasLocalInventory: z.boolean().optional(),
  allowCrossStoreInventoryView: z.boolean().nullable().optional(),
  shareInventoryToPeers: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
});

export const UpdateStoreSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1, '门店编码不能为空')
    .max(32, '门店编码最长 32 位')
    .regex(/^[A-Za-z0-9_-]+$/, '门店编码仅支持字母、数字、下划线或短横线')
    .optional(),
  name: z.string().trim().min(1, '门店名称不能为空').max(80, '门店名称最长 80 字').optional(),
  region: z.string().trim().max(80).nullable().optional(),
  address: z.string().trim().max(200).nullable().optional(),
  phone: z.string().trim().max(32).nullable().optional(),
  isActive: z.boolean().optional(),
  hasLocalInventory: z.boolean().optional(),
  allowCrossStoreInventoryView: z.boolean().nullable().optional(),
  shareInventoryToPeers: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
});

export const AdjustStoreInventorySchema = z.object({
  variantId: z.string().trim().min(1, '商品规格 ID 不能为空'),
  mode: z.enum(['set', 'delta']).default('set'),
  quantity: z.coerce.number().int().min(-999999).max(999999),
  note: z.string().trim().max(200).optional(),
});

export const UpdateCrossStoreVisibilitySchema = z.object({
  visibilityMode: z.enum(['off', 'availability_only', 'exact_quantity']),
});

export const CreateStoreTransferSchema = z
  .object({
    fromStoreId: z.string().trim().min(1, '请选择调出门店'),
    toStoreId: z.string().trim().min(1, '请选择调入门店'),
    variantId: z.string().trim().min(1, '请选择商品规格'),
    quantity: z.coerce.number().int().min(1, '调拨数量至少为 1').max(99999),
    note: z.string().trim().max(300).nullable().optional(),
  })
  .refine((data) => data.fromStoreId !== data.toStoreId, {
    message: '调出门店与调入门店不能相同',
    path: ['toStoreId'],
  });

export const CancelStoreTransferSchema = z
  .object({
    reason: z.string().trim().max(300).nullable().optional(),
  })
  .optional();
