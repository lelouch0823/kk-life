import { z } from 'zod';

export const AddFavoriteSchema = z.object({
  productId: z
    .string()
    .transform((v) => v.trim())
    .refine((v) => v.length >= 1, { message: '商品 ID 不能为空' })
    .refine((v) => v.length <= 128, { message: '商品 ID 长度无效' }),
});
