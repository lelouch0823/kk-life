/**
 * 商品、变体、分类与价格规则域 AI 只读工具定义
 * @module ai/tools/products
 */
import { z } from 'zod';
import { buildVariantDisplayName } from '../../lib/utils/variant-meta.js';
import {
  LimitSchema,
  PageSchema,
  OptionalShortString,
  RequiredIdSchema,
  EmptyArgsSchema,
  getRepo,
  normalizeEntityStatus,
  parseLimit,
  parsePage,
  unavailable,
  withPagingMeta,
} from './_shared.js';

const ALLOWED_PRICE_TYPES = new Set(['retail', 'wholesale', 'vip']);

export const productsTools = [
  {
    name: 'searchProducts',
    domain: 'products',
    permission: 'products:read',
    globalOnly: false,
    description:
      '搜索商品列表（支持按商品名称、SKU、分类、品牌搜索与分页；成本字段按权限自动剥离）。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '搜索关键字（如商品名称、SKU等）' },
        category: { type: 'string', description: '商品分类' },
        brand: { type: 'string', description: '品牌' },
        status: { type: 'string', description: '状态 (如 active, inactive)' },
        limit: { type: 'number', description: '每页返回的记录数，默认 10，最大 20' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
      },
    },
    argSchema: z
      .object({
        search: OptionalShortString,
        category: OptionalShortString,
        brand: OptionalShortString,
        status: z.string().trim().max(40).optional(),
        limit: LimitSchema,
        page: PageSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const productRepo = getRepo(ctx, 'productRepo');
      if (!productRepo?.search) return unavailable('Product search is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const normalizedStatus = normalizeEntityStatus(args.status);
      const res = await productRepo.search(
        {
          search: args.search,
          category: args.category,
          brand: args.brand,
          status: normalizedStatus,
          limit,
          page,
        },
        { includeFilters: false }
      );
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: {
          status: normalizedStatus,
          search: args.search || '',
          category: args.category || '',
          brand: args.brand || '',
        },
      });
    },
  },
  {
    name: 'searchVariants',
    domain: 'products',
    permission: 'products:read',
    globalOnly: false,
    description:
      '搜索商品变体列表（支持按商品名称、SPU、SKU、变体编码、条码、供应商SKU、品牌、分类等条件搜索与分页）。',
    parameters: {
      type: 'object',
      properties: {
        search: {
          type: 'string',
          description: '搜索关键字（如商品名、SPU、SKU、变体编码、条码）',
        },
        productId: { type: 'string', description: '限定某个商品ID下的变体' },
        brand: { type: 'string', description: '品牌筛选' },
        category: { type: 'string', description: '分类筛选' },
        status: { type: 'string', description: '变体状态（如 active, archived）' },
        limit: { type: 'number', description: '每页返回的记录数，默认 10，最大 20' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
      },
    },
    argSchema: z
      .object({
        search: OptionalShortString,
        brand: OptionalShortString,
        category: OptionalShortString,
        status: z.string().trim().max(40).optional(),
        productId: z.string().trim().max(120).optional(),
        limit: LimitSchema,
        page: PageSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const variantRepo = getRepo(ctx, 'variantRepo');
      if (!variantRepo?.searchForAI) return unavailable('Variant search is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await variantRepo.searchForAI({
        search: args.search,
        brand: args.brand,
        category: args.category,
        status: args.status,
        productId: args.productId,
        limit,
        page,
      });
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: {
          status: args.status || 'active',
          search: args.search || '',
          productId: args.productId || null,
          category: args.category || '',
          brand: args.brand || '',
        },
      });
    },
  },
  {
    name: 'getProductDetail',
    domain: 'products',
    permission: 'products:read',
    globalOnly: false,
    description: '根据商品ID获取指定商品详情数据（含在售变体规格组合）。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '商品ID (UUID)' } },
      required: ['id'],
    },
    argSchema: z.object({ id: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const productRepo = getRepo(ctx, 'productRepo');
      const variantRepo = getRepo(ctx, 'variantRepo');
      if (!productRepo?.findById) return unavailable('Product detail is unavailable');
      const dt = await productRepo.findById(args.id);
      if (!dt) return unavailable('Product not found');
      const variants = variantRepo?.findByProductId
        ? await variantRepo.findByProductId(args.id)
        : [];
      return {
        ...dt,
        variants: (variants || [])
          .filter((variant) => normalizeEntityStatus(variant?.status) === 'active')
          .map((variant) => ({
            ...variant,
            variantLabel: buildVariantDisplayName(variant.options_values || {}),
          })),
      };
    },
  },
  {
    name: 'getVariantDetail',
    domain: 'products',
    permission: 'products:read',
    globalOnly: false,
    description: '根据变体ID获取指定变体详情（包含所属商品快照、规格组合、库存与编码信息）。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '变体ID (UUID)' } },
      required: ['id'],
    },
    argSchema: z.object({ id: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const variantRepo = getRepo(ctx, 'variantRepo');
      const productRepo = getRepo(ctx, 'productRepo');
      if (!variantRepo?.findById) return unavailable('Variant detail is unavailable');
      const variant = await variantRepo.findById(args.id);
      if (!variant) return unavailable('Variant not found');

      const product =
        productRepo?.findById && variant.product_id
          ? await productRepo.findById(variant.product_id)
          : null;

      return {
        ...variant,
        variantLabel: buildVariantDisplayName(variant.options_values || {}),
        product: product
          ? {
              id: product.id,
              name: product.name,
              brand: product.brand || '',
              spu: product.spu || '',
            }
          : null,
      };
    },
  },
  {
    name: 'getCategoryTree',
    domain: 'products',
    permission: 'products:read',
    globalOnly: false,
    description: '获取商品分类树（含层级关系与去重后的在售商品计数）。',
    parameters: { type: 'object', properties: {} },
    argSchema: EmptyArgsSchema,
    async execute(_args, ctx) {
      const categoryRepo = getRepo(ctx, 'categoryRepo');
      if (!categoryRepo?.getTreeWithCounts) return unavailable('Category tree is unavailable');
      const tree = await categoryRepo.getTreeWithCounts();
      return { categories: Array.isArray(tree) ? tree : [] };
    },
  },
  {
    name: 'getProductPriceRules',
    domain: 'products',
    permission: 'products:read',
    globalOnly: false,
    description:
      '根据商品ID获取该商品各变体的多级售价规则（仅 retail 零售、wholesale 批发、vip 会员售价，不含成本字段）。',
    parameters: {
      type: 'object',
      properties: { productId: { type: 'string', description: '商品ID (UUID)' } },
      required: ['productId'],
    },
    argSchema: z.object({ productId: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const productRepo = getRepo(ctx, 'productRepo');
      const priceRuleRepo = getRepo(ctx, 'priceRuleRepo');
      if (!productRepo?.findById || !priceRuleRepo?.findByProductId) {
        return unavailable('Price rules repository is unavailable');
      }
      const product = await productRepo.findById(args.productId);
      if (!product) return unavailable('Product not found');

      const mapResult = await priceRuleRepo.findByProductId(args.productId);
      const entries =
        mapResult instanceof Map ? [...mapResult.entries()] : Object.entries(mapResult || {});
      const rules = [];
      for (const [variantId, list] of entries) {
        for (const row of Array.isArray(list) ? list : []) {
          const priceType = String(row?.price_type ?? row?.priceType ?? '').trim();
          if (!ALLOWED_PRICE_TYPES.has(priceType)) continue;
          rules.push({
            variantId: String(row.variant_id || variantId),
            priceType,
            price: Number(row.price || 0),
            validFrom: row.valid_from ?? row.validFrom ?? null,
            validTo: row.valid_to ?? row.validTo ?? null,
          });
        }
      }
      const capped = rules.slice(0, 300);
      return {
        productId: args.productId,
        productName: product.name || '',
        totalRules: rules.length,
        truncated: rules.length > capped.length,
        rules: capped,
      };
    },
  },
];
