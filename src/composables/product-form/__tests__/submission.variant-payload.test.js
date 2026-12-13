import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildVariantSubmissionPayload } from '../submission';

/**
 * 后端契约镜像（functions/lib/hono/schemas/product.js）
 * ProductVariantSchema / VariantImageSchema 均为 .strict()
 */
const VariantImageSchema = z
  .object({
    image_id: z.string().min(1),
    is_primary: z.union([z.number(), z.boolean()]).optional(),
  })
  .strict();

const ProductVariantSchema = z
  .object({
    id: z.string().optional(),
    sku: z.string().optional(),
    price: z.number().nonnegative(),
    cost_price: z.number().nonnegative(),
    stock_quantity: z.number().int().nonnegative().optional(),
    alert_threshold: z.number().int().nonnegative().optional(),
    status: z.enum(['active', 'archived']).optional(),
    options_values: z.record(z.string(), z.string()).optional(),
    image_id: z.string().nullable().optional(),
    images: z.array(VariantImageSchema).optional(),
    barcode: z.string().nullable().optional(),
    supplier_sku: z.string().nullable().optional(),
  })
  .strict();

/** GET /:id 返回的真实变体形状（含富化字段与完整 images 仓库行） */
function makeEnrichedVariant() {
  return {
    id: 'v-1',
    product_id: 'p-1', // 富化：repo 行携带
    variant_signature: 'sig', // 富化
    created_at: 1700000000, // repo 行
    updated_at: 1700000001, // repo 行
    on_hand: 5, // 富化
    reserved: 1, // 富化
    available_quantity: 4, // 富化
    primaryImage: 'img-2', // 富化
    replenishment_quantity: 0, // 富化
    replenishment_po_count: 0, // 富化
    sku: 'SKU-1',
    price: 12.5,
    cost_price: 8,
    stock_quantity: 5,
    alert_threshold: 10,
    status: 'active',
    options_values: { 尺寸: '大号' },
    image_id: 'img-2',
    images: [
      // GET 返回的完整 variant_images 仓库行
      { id: 'img-2', image_id: 'img-2', variant_id: 'v-1', is_primary: 1, sort_order: 0, created_at: 1 },
      { id: 'img-3', image_id: 'img-3', variant_id: 'v-1', is_primary: 0, sort_order: 1, created_at: 2 },
    ],
    barcode: '6900001',
    supplier_sku: 'SUP-1',
    _clientKey: 'local-key',
    _incomplete: false,
  };
}

describe('buildVariantSubmissionPayload（P0 回归：编辑保存 strict schema 400）', () => {
  it('剥离 GET /:id 富化字段，载荷必须通过后端 strict zod schema', () => {
    const payload = buildVariantSubmissionPayload(makeEnrichedVariant(), {
      stripStockQuantity: true,
    });

    // 后端契约直接校验：多余键必须为 0
    const parsed = ProductVariantSchema.safeParse(payload);
    expect(parsed.success).toBe(true);

    // 富化字段不得出现在载荷中
    for (const banned of [
      'product_id',
      'variant_signature',
      'created_at',
      'updated_at',
      'on_hand',
      'reserved',
      'available_quantity',
      'primaryImage',
      'replenishment_quantity',
      'replenishment_po_count',
      '_clientKey',
      '_incomplete',
    ]) {
      expect(payload).not.toHaveProperty(banned);
    }
  });

  it('images 归一为 { image_id, is_primary }（VIMM/GET 两种来源都收敛）', () => {
    const payload = buildVariantSubmissionPayload(makeEnrichedVariant(), {
      stripStockQuantity: true,
    });

    expect(payload.images).toEqual([
      { image_id: 'img-2', is_primary: 1 },
      { image_id: 'img-3', is_primary: 0 },
    ]);
  });

  it('编辑已有变体剥离 stock_quantity，新建保留', () => {
    const variant = makeEnrichedVariant();

    const editPayload = buildVariantSubmissionPayload(variant, { stripStockQuantity: true });
    expect(editPayload).not.toHaveProperty('stock_quantity');

    const createPayload = buildVariantSubmissionPayload(variant, { stripStockQuantity: false });
    expect(createPayload.stock_quantity).toBe(5);
  });

  it('新建商品经 VIMM 绑图后的 images 形状（P1 回归：create 路径 400）', () => {
    // VariantImageManagerModal 写入 variant.images 的形状
    const vimmVariant = {
      sku: 'NEW-SKU',
      price: 3,
      cost_price: 1,
      stock_quantity: 2,
      status: 'active',
      options_values: { 尺寸: '小号' },
      image_id: null,
      images: [{ image_id: 'img-9', id: 'img-9', is_primary: 1, sort_order: 0 }],
    };

    const payload = buildVariantSubmissionPayload(vimmVariant, { stripStockQuantity: false });
    const parsed = ProductVariantSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    expect(payload.images).toEqual([{ image_id: 'img-9', is_primary: 1 }]);
    expect(payload.image_id).toBe('img-9');
  });

  it('显式空 images 数组保留 [] 并置空 image_id，空 options_values 不产生空键', () => {
    const payload = buildVariantSubmissionPayload(
      {
        sku: 'S',
        price: 1,
        cost_price: 1,
        status: 'active',
        image_id: 'img-old',
        options_values: {},
        images: [],
      },
      { stripStockQuantity: false }
    );
    expect(payload.images).toEqual([]);
    expect(payload.image_id).toBeNull();
    expect(payload).not.toHaveProperty('options_values');
    expect(ProductVariantSchema.safeParse(payload).success).toBe(true);
  });

  it('未提供 images 字段时不发送 images 键并保留 image_id', () => {
    const payload = buildVariantSubmissionPayload(
      {
        sku: 'S',
        price: 1,
        cost_price: 1,
        status: 'active',
        image_id: 'img-keep',
        options_values: {},
      },
      { stripStockQuantity: false }
    );
    expect(payload).not.toHaveProperty('images');
    expect(payload.image_id).toBe('img-keep');
    expect(payload).not.toHaveProperty('options_values');
    expect(ProductVariantSchema.safeParse(payload).success).toBe(true);
  });
});
