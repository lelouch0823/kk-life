import { Hono } from 'hono';
import { ProductRepository } from '../../../../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../../../../repositories/ProductVariantRepository.js';
import { ProductDimensionRepository } from '../../../../repositories/ProductDimensionRepository.js';
import { chunkArray } from '../../../../lib/db/batch.js';
import { parseJsonArray } from '../../../../api/utils/json.js';
import { NotFoundError } from '../../errors.js';
import { withCache } from '../../middleware/cache.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { loadVariantReplenishmentMap } from '../_shared/variant-replenishment.js';

const app = new Hono();
const VARIANT_IMAGES_CHUNK_SIZE = 90;

async function loadVariantImagesMap(db, variantIds = []) {
  const normalizedIds = [...new Set((variantIds || []).filter(Boolean))];
  const map = new Map();
  if (normalizedIds.length === 0) return map;

  for (const idChunk of chunkArray(normalizedIds, VARIANT_IMAGES_CHUNK_SIZE)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `SELECT * FROM variant_images
         WHERE variant_id IN (${placeholders})
         ORDER BY is_primary DESC, sort_order ASC, created_at ASC`
      )
      .bind(...idChunk)
      .all();
    for (const row of results || []) {
      const variantId = row?.variant_id;
      if (!variantId) continue;
      if (!map.has(variantId)) map.set(variantId, []);
      map.get(variantId).push(row);
    }
  }

  return map;
}

// 销售端商品详情白名单：内部采购/成本/补货运营字段（cost_price、
// suggested_purchase_price、alert_threshold、supplier_sku 等）不应对销售端暴露，
// 小程序端也从不消费这些字段（字段清单对齐 minisales normalize/product.ts）
const SALES_PRODUCT_FIELDS = [
  'id',
  'name',
  'sku',
  'spu',
  'brand',
  'series',
  'category',
  'images',
  'status',
  'specifications',
];
const SALES_VARIANT_FIELDS = [
  'id',
  'product_id',
  'sku',
  'status',
  'options_values',
  'image_id',
  'stock_quantity',
];

function pickSalesFields(source = {}, fields = []) {
  const result = {};
  for (const field of fields) {
    if (source[field] !== undefined) {
      result[field] = source[field];
    }
  }
  return result;
}

function isSellableSalesVariant(variant = {}) {
  if (variant?.status !== 'active') return false;
  const availableQuantity = Number(
    variant?.available_quantity ??
      variant?.available ??
      variant?.stock_quantity ??
      variant?.stockQuantity ??
      0
  );
  return availableQuantity > 0;
}

// H16: 删除局部 onError，由全局 errorHandler 统一处理（含 traceId、Sentry、审计）

/**
 * GET / - 销售端商品列表（只返回可售商品）
 */
app.get(
  '/',
  withCache(20, { condition: (c) => !String(c.req.query('search') || '').trim() }),
  async (c) => {
  const { env } = c;
  const { page, limit } = parsePagination(c, { limit: 12 });
  const search = c.req.query('search') || '';

  const repo = new ProductRepository(env.DB);
  const result = await repo.search(
    {
      search: String(search || '').trim(),
      status: 'active',
      hasStock: 'in_stock',
      page,
      limit,
    },
    { includeFilters: false }
  );

  const items = (result.items || []).map((item) => {
    const images = parseJsonArray(item.images, []);
    return {
      id: item.id,
      name: item.name,
      brand: item.brand || '',
      series: item.series || '',
      spu: item.spu || '',
      images,
      primaryImage: Array.isArray(images) && images.length > 0 ? images[0] : null,
    };
  });

  const resolvedTotal = Number(result.total || 0);
  return c.json({
    success: true,
    data: items,
    pagination: {
      page: result.page ?? page,
      limit: result.limit ?? limit,
      total: resolvedTotal,
      totalPages: Math.ceil(resolvedTotal / (result.limit ?? limit)),
    },
  });
  }
);

/**
 * GET /:id - 销售端商品详情（含可选变体）
 */
app.get('/:id', withCache(30), async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  const repo = new ProductRepository(env.DB);
  const product = await repo.findById(id);
  if (!product || product.status !== 'active') {
    throw new NotFoundError('Product not found');
  }

  const variantRepo = new ProductVariantRepository(env.DB);
  const dimensionRepo = new ProductDimensionRepository(env.DB);

  const variants = (await variantRepo.findByProductId(id)).filter((variant) =>
    isSellableSalesVariant(variant)
  );
  const variantIds = variants.map((variant) => variant.id);
  const [replenishmentMap, variantImagesMap, rawDimensions] = await Promise.all([
    loadVariantReplenishmentMap(env.DB, variantIds),
    loadVariantImagesMap(env.DB, variantIds),
    dimensionRepo.listByProduct(id),
  ]);
  const dimensions = rawDimensions
    .filter((dimension) => dimension?.status !== 'archived')
    .map((dimension) => ({
      ...dimension,
      values: (dimension.values || []).filter((value) => value?.status !== 'archived'),
    }));
  const dimensionMap = Object.fromEntries(
    dimensions.map((dimension) => [dimension.id, dimension.name])
  );

  const safeProduct = pickSalesFields(product, SALES_PRODUCT_FIELDS);
  safeProduct.variants = variants.map((variant) => {
    const images = variantImagesMap.get(variant.id) || [];
    const primary = images.find((img) => Number(img.is_primary) === 1) || images[0] || null;
    const replenishment = replenishmentMap.get(variant.id) || {
      replenishment_quantity: 0,
      replenishment_po_count: 0,
    };
    return {
      ...pickSalesFields(variant, SALES_VARIANT_FIELDS),
      images,
      primaryImage: primary?.image_id || variant.image_id || null,
      replenishment_quantity: replenishment.replenishment_quantity,
      replenishment_po_count: replenishment.replenishment_po_count,
      available_quantity: Number(
        variant.available_quantity ?? variant.available ?? variant.stock_quantity ?? 0
      ),
    };
  });
  safeProduct.dimensions = dimensions;
  safeProduct.dimension_map = dimensionMap;

  return c.json({ success: true, data: safeProduct });
});

export default app;
