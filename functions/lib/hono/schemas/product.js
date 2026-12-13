import { z } from 'zod';

const NormalizedSpuSchema = z.preprocess((value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return value.trim();
  return value;
}, z.string().max(120));

/**
 * 变体图片 Schema（变体内嵌套）
 */
const VariantImageSchema = z
  .object({
    image_id: z.string().min(1),
    is_primary: z.union([z.number(), z.boolean()]).optional(),
  })
  .strict();

/**
 * 变体上游查货款号组 Schema（系统款号 × 供应商款号）
 */
export const VariantUpstreamCodeSchema = z
  .object({
    id: z.string().optional(),
    system_code: z.string().trim().min(1, '系统款号必填').max(120),
    supplier_code: z.string().trim().max(120).nullable().optional(),
    supplier_name: z.string().trim().max(200).nullable().optional(),
    year: z.union([z.string(), z.number()]).nullable().optional(),
    currency: z.string().trim().max(10).nullable().optional(),
    purchase_price: z.number().nonnegative().nullable().optional(),
    standard_price: z.number().nonnegative().nullable().optional(),
    is_primary: z.union([z.boolean(), z.number()]).optional(),
    sort_order: z.number().int().optional(),
    status: z.enum(['active', 'archived']).optional(),
    remark: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

/**
 * 商品变体 Schema（创建/更新共用）
 * 注: sku 和 stock_quantity 在 schema 层允许省略，
 * 由下游 validateProductPayload 按场景校验是否必填。
 */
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
    images: z.array(VariantImageSchema).max(49).optional(),
    barcode: z.string().nullable().optional(),
    supplier_sku: z.string().nullable().optional(),
    upstream_codes: z.array(VariantUpstreamCodeSchema).max(50).optional(),
  })
  .strict();

/**
 * 规格维度值 Schema（嵌套在维度内）
 * 支持字符串简写和完整对象形式
 */
const DimensionValueSchema = z.union([
  z.string(),
  z
    .object({
      id: z.string().optional(),
      value: z.string().min(1),
      status: z.enum(['active', 'archived']).optional(),
      meta: z.unknown().optional(),
    })
    .strict(),
]);

/**
 * 规格维度 Schema（创建/更新商品时嵌套）
 * 支持通过 id 匹配已有维度进行更新
 */
const DimensionSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().min(1),
    status: z.enum(['active', 'archived']).optional(),
    sort_order: z.number().int().optional(),
    values: z.array(DimensionValueSchema).max(100).optional(),
  })
  .strict();

/**
 * 创建商品 Schema (POST /)
 */
export const CreateProductSchema = z
  .object({
    name: z.string().min(1, '商品名称必填'),
    spu: NormalizedSpuSchema.optional(),
    slug: z.string().optional(),
    category: z.string().optional(),
    brand: z.string().optional(),
    series: z.string().optional(),
    currency: z.string().optional(),
    description: z.string().optional(),
    images: z.array(z.string()).max(100).optional(),
    specifications: z.record(z.string(), z.unknown()).optional(),
    options: z.array(z.unknown()).max(50).optional(),
    variants: z.array(ProductVariantSchema).min(1, '至少需要一个变体').max(200),
    dimensions: z.array(DimensionSchema).max(20).optional(),
  })
  .strict();

/**
 * 更新商品 Schema (PATCH /:id, PUT /:id)
 * 所有字段可选，由下游 fullReplace 参数控制全量/增量语义
 */
export const UpdateProductSchema = z
  .object({
    name: z.string().min(1).optional(),
    spu: NormalizedSpuSchema.optional(),
    slug: z.string().optional(),
    category: z.string().optional(),
    brand: z.string().optional(),
    series: z.string().optional(),
    currency: z.string().optional(),
    description: z.string().optional(),
    images: z.array(z.string()).max(100).optional(),
    specifications: z.record(z.string(), z.unknown()).optional(),
    options: z.array(z.unknown()).max(50).optional(),
    variants: z.array(ProductVariantSchema).max(200).optional(),
    dimensions: z.array(DimensionSchema).max(20).optional(),
  })
  .strict();

/**
 * 更新商品状态 Schema (PATCH /:id/status)
 */
export const UpdateProductStatusSchema = z
  .object({
    status: z.enum(['active', 'archived']),
  })
  .strict();

/**
 * 创建规格维度 Schema (POST /:id/dimensions)
 */
export const CreateDimensionSchema = z
  .object({
    name: z.string().min(1, '维度名称必填'),
    sort_order: z.number().int().optional(),
  })
  .strict();

/**
 * 更新规格维度 Schema (PATCH /:id/dimensions/:dimensionId)
 */
export const UpdateDimensionSchema = z
  .object({
    name: z.string().min(1).optional(),
    sort_order: z.number().int().optional(),
  })
  .strict();

/**
 * 归档规格维度 Schema (PATCH /:id/dimensions/:dimensionId/archive)
 */
export const ArchiveDimensionSchema = z
  .object({
    mode: z.enum(['archive_variants', 'merge_keep']).optional(),
  })
  .strict();

/**
 * 创建规格值 Schema (POST /:id/dimensions/:dimensionId/values)
 */
export const CreateDimensionValueSchema = z
  .object({
    value: z.string().min(1, '规格值必填'),
    sort_order: z.number().int().optional(),
    meta: z.unknown().optional(),
  })
  .strict();

/**
 * 影响预览 Schema (POST /:id/dimensions/impact)
 */
export const DimensionImpactPreviewSchema = z
  .object({
    action: z.enum(['archive_dimension', 'archive_value']),
    dimensionId: z.string().optional(),
    valueId: z.string().optional(),
  })
  .strict();

/**
 * 添加变体图片 Schema (POST /:id/variants/:variantId/images)
 */
export const AddVariantImageSchema = z
  .object({
    imageId: z.string().min(1, 'imageId 必填'),
    isPrimary: z.union([z.boolean(), z.string()]).optional(),
  })
  .strict();

/**
 * 变体图片排序 Schema (PATCH /:id/variants/:variantId/images/sort)
 */
export const SortVariantImagesSchema = z
  .object({
    imageIds: z.array(z.string().min(1)).min(1, 'imageIds 不能为空').max(49),
  })
  .strict();

/**
 * 价格类型枚举
 */
export const PriceTypeEnum = z.enum(['retail', 'wholesale', 'vip']);

/**
 * 批量变更商品规格状态 Schema (POST /batch/status)
 */
export const BatchVariantStatusSchema = z
  .object({
    variantIds: z.array(z.string().min(1)).min(1, '请选择至少一个商品规格').max(1000),
    status: z.enum(['active', 'archived'], { message: '状态值无效，仅支持 active 或 archived' }),
  })
  .strict();

/**
 * 批量变更商品状态 Schema (POST /batch/product-status)
 */
export const BatchProductStatusSchema = z
  .object({
    productIds: z.array(z.string().min(1)).min(1, '请选择至少一个商品').max(500),
    status: z.enum(['active', 'archived'], { message: '状态值无效，仅支持 active 或 archived' }),
  })
  .strict();

/**
 * 批量变更商品分类 Schema (POST /batch/category)
 */
export const BatchProductCategorySchema = z
  .object({
    productIds: z.array(z.string().min(1)).min(1, '请选择至少一个商品').max(500),
    categoryId: z.string().min(1).nullable(),
  })
  .strict();

/**
 * 批量导入商品 Schema (POST /batch)
 */
export const BatchImportProductSchema = z
  .object({
    // ProductCatalogService.batchImport 实际消费 items + import_mode；
    // 显式定义真实契约并移除 passthrough，避免未知字段穿透验证边界
    items: z.array(z.record(z.string(), z.unknown())).min(1).max(500),
    // 不加 default：导入模式的兜底归一化由服务层 normalizeImportMode 负责，
    // schema 保持校验后的 body 与原始请求一致（幂等指纹依赖这一稳定性）
    import_mode: z.enum(['safe_merge', 'replace']).optional(),
  })
  .strict();

const PriceRuleItemSchema = z
  .object({
    variantId: z.string().min(1, 'variantId 必填'),
    priceType: PriceTypeEnum,
    price: z.number().nonnegative('价格不能为负'),
    validFrom: z.number().int().nullable().optional(),
    validTo: z.number().int().nullable().optional(),
  })
  .strict()
  .refine(
    (rule) =>
      rule.validFrom == null || rule.validTo == null || rule.validFrom <= rule.validTo,
    {
      message: 'validFrom 不能晚于 validTo',
      path: ['validTo'],
    }
  );

/**
 * 批量更新价格规则 Schema (POST /:id/prices)
 */
export const UpsertPriceRulesSchema = z
  .object({
    rules: z.array(PriceRuleItemSchema).min(1, '至少需要一条价格规则').max(100),
  })
  .strict();
