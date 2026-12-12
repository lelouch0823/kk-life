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
