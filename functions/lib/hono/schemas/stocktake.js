import { z } from 'zod';

/** 创建盘点单 */
export const CreateStocktakeSchema = z
  .object({
    notes: z.string().max(500).optional().nullable(),
    category: z.string().trim().min(1).max(120).optional().nullable(),
    productIds: z.array(z.string().trim().min(1)).max(500).optional(),
    variantIds: z.array(z.string().trim().min(1)).max(2000).optional(),
  })
  .strict();

/** 更新盘点单（备注） */
export const UpdateStocktakeSchema = z
  .object({
    notes: z.string().max(500).optional().nullable(),
  })
  .strict();

/** 更新盘点明细（与 D1 stocktake_items.actual_qty CHECK(actual_qty >= 0) 严格对齐） */
export const UpdateItemsSchema = z.object({
  items: z
    .array(
      z.object({
        itemId: z.string().min(1),
        actualQty: z.number().int().min(0, '实盘数量不能为负数').max(999999),
        notes: z.string().max(200).optional(),
      })
    )
    .min(1)
    .max(500),
});
