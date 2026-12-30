/**
 * 销售端专属只读 AI 工具集（6 个，独立注册表，绝不混入管理端 AI_TOOLS / registry.js）
 *
 * 安全铁律：
 * 1. 任何订单查询硬编码绑定上下文 salesperson.id（绝不读取 args.salespersonId 或客户端传入他人 ID）；
 * 2. 商品仅返回在售可售零售视图字段（SQL 层不查询 cost_price 等采购成本列）；
 * 3. 门店现货一律走 StoreInventoryService.resolveVisibleStoreInventory 策略裁剪，不泄露他店精确库存；
 * 4. 出口统一经 stripSecretsRecursive + stripCostFieldsRecursive（恒定 canViewCost = false，永不放宽）。
 */
import { z } from 'zod';
import { buildVariantDisplayName } from '../../lib/utils/variant-meta.js';
import { parseJsonObject } from '../../api/utils/json.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../../api/utils/like.js';
import { getChinaDayStart } from '../../api/utils/date.js';
import { normalizeOrderStatusFilterToken } from '../../api/utils/constants.js';
import {
  buildActiveSellableProductClause,
  isProductInNonSellableCategory,
} from '../../services/SalesCatalogPolicy.js';
import { isNonSellableBoutiqueCategory } from '../../../shared/utils/category-taxonomy.js';
import { VisualSearchService } from '../../services/visual-search/VisualSearchService.js';
import { StoreInventoryService } from '../../services/StoreInventoryService.js';
import { OrderRepository } from '../../repositories/OrderRepository.js';
import { OrderTimelineRepository } from '../../repositories/OrderTimelineRepository.js';
import { OrderStatsRepository } from '../../repositories/OrderStatsRepository.js';
import { ProductRepository } from '../../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../../repositories/ProductVariantRepository.js';
import { LogisticsService } from '../../services/LogisticsService.js';
import { listOrderShipmentHistory } from '../../repositories/order/history-queries.js';
import { stripCostFieldsRecursive, stripSecretsRecursive } from './_shared.js';
import { loadVisualSearchImageBytes, resolveVisualSearchMaxBytes } from './_visual-image.js';

const ShortText = (max = 120) => z.string().trim().max(max).optional();

function safePageLimit(rawPage, rawLimit, defaultLimit = 10) {
  const page = Math.min(50, Math.max(1, Math.trunc(Number(rawPage) || 1)));
  const limit = Math.min(20, Math.max(1, Math.trunc(Number(rawLimit) || defaultLimit)));
  return { page, limit };
}

function parseImages(rawImages) {
  let list = rawImages;
  if (typeof rawImages === 'string') {
    try {
      list = JSON.parse(rawImages);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.filter((item) => typeof item === 'string' && item.trim()).map((s) => s.trim());
}

function getDb(ctx) {
  return ctx.db || ctx.env?.DB || ctx.repos?.db || null;
}

function getRepo(ctx, key, Ctor) {
  if (ctx.repos?.[key]) return ctx.repos[key];
  const db = getDb(ctx);
  return Ctor && db ? new Ctor(db) : null;
}

async function buildRetailPriceMap(db, productIds) {
  const ids = [...new Set((productIds || []).filter(Boolean))].slice(0, 50);
  const map = new Map();
  if (ids.length === 0 || !db?.prepare) return map;
  const { results = [] } = await db
    .prepare(
      `SELECT product_id,
              MIN(COALESCE(price, 0)) AS min_price,
              MAX(COALESCE(price, 0)) AS max_price,
              COUNT(*) AS variant_count
       FROM product_variants
       WHERE status = 'active' AND product_id IN (SELECT value FROM json_each(?))
       GROUP BY product_id`
    )
    .bind(JSON.stringify(ids))
    .all();
  for (const row of results) {
    map.set(row.product_id, {
      min: Number(row.min_price || 0),
      max: Number(row.max_price || 0),
      count: Number(row.variant_count || 0),
    });
  }
  return map;
}

function getSalesViewerStoreIds(salesperson) {
  if (Array.isArray(salesperson?.salesStoreIds) && salesperson.salesStoreIds.length > 0) {
    return [...new Set(salesperson.salesStoreIds.filter(Boolean).map(String))];
  }
  if (salesperson?.storeId) return [String(salesperson.storeId)];
  return [];
}

export const SALES_TOOL_DEFINITIONS = [
  {
    name: 'salesSearchProducts',
    description:
      '搜索在售可售商品（支持关键字、品牌、分类、是否有货筛选与分页）。仅返回零售视图字段：品名/SPU/品牌/分类/主图/零售价区间/在售变体数/是否有货，不含任何成本或后台字段。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '关键字（品名、SPU、品牌、分类等）' },
        brand: { type: 'string', description: '可选品牌精确筛选' },
        category: { type: 'string', description: '可选分类名称筛选' },
        hasStock: { type: 'boolean', description: 'true 时仅返回总现货大于 0 的商品' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        search: ShortText(100),
        brand: ShortText(80),
        category: ShortText(80),
        hasStock: z.boolean().optional(),
        page: z.number().int().min(1).max(50).optional(),
        limit: z.number().int().min(1).max(20).optional(),
      })
      .passthrough(),
    async execute(args, ctx) {
      const db = getDb(ctx);
      if (!db?.prepare) return { error: true, message: '商品查询服务暂不可用' };
      const { page, limit } = safePageLimit(args.page, args.limit, 10);
      const offset = (page - 1) * limit;

      const { clause: sellableClause, params: sellableParams } =
        await buildActiveSellableProductClause(db, 'p', 'pp');
      const conditions = [sellableClause];
      const params = [...sellableParams];

      if (args.brand) {
        conditions.push('p.brand = ?');
        params.push(args.brand);
      }
      if (args.category) {
        conditions.push('p.category = ?');
        params.push(args.category);
      }
      if (args.search) {
        const like = buildContainsPattern(args.search);
        conditions.push(
          `(p.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.category LIKE ? ${LIKE_ESCAPE_CLAUSE})`
        );
        params.push(like, like, like, like);
      }
      if (args.hasStock === true) {
        conditions.push('COALESCE(pp.total_available, pp.total_stock, 0) > 0');
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;
      const fromClause = 'FROM products p LEFT JOIN product_projection pp ON pp.product_id = p.id';

      const [countRow, { results = [] } = {}] = await Promise.all([
        db
          .prepare(`SELECT COUNT(*) AS total ${fromClause} ${whereClause}`)
          .bind(...params)
          .first(),
        db
          .prepare(
            `SELECT p.id, p.name, p.spu, p.brand, p.category, p.images,
                    COALESCE(pp.total_available, pp.total_stock, 0) AS total_available
             ${fromClause}
             ${whereClause}
             ORDER BY p.updated_at DESC, p.id DESC
             LIMIT ? OFFSET ?`
          )
          .bind(...params, limit, offset)
          .all(),
      ]);

      const priceMap = await buildRetailPriceMap(
        db,
        results.map((r) => r.id)
      );
      const items = results.map((row) => {
        const priceInfo = priceMap.get(row.id) || { min: 0, max: 0, count: 0 };
        const images = parseImages(row.images);
        return {
          id: row.id,
          name: row.name || '',
          spu: row.spu || '',
          brand: row.brand || '',
          category: row.category || '',
          primaryImage: images[0] || null,
          retailPriceMin: priceInfo.min,
          retailPriceMax: priceInfo.max,
          activeVariantCount: priceInfo.count,
          inStock: Number(row.total_available || 0) > 0,
        };
      });

      return {
        items,
        total: Number(countRow?.total || 0),
        page,
        limit,
        hasMore: page * limit < Number(countRow?.total || 0),
      };
    },
  },
  {
    name: 'salesGetProductDetail',
    description:
      '查看在售商品详情、规格变体列表与门店可用库存状态（严格按跨店库存可见性策略裁剪，不泄露他店精确库存，不含成本字段）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '商品ID (UUID)' },
        storeId: { type: 'string', description: '可选视角门店ID（仅限本人所属门店）' },
      },
      required: ['id'],
    },
    argSchema: z
      .object({
        id: z.string().trim().min(1).max(120),
        storeId: ShortText(120),
      })
      .passthrough(),
    async execute(args, ctx) {
      const db = getDb(ctx);
      const salesperson = ctx.salesperson;
      const productRepo = getRepo(ctx, 'productRepo', ProductRepository);
      const variantRepo = getRepo(ctx, 'variantRepo', ProductVariantRepository);
      if (!db || !productRepo || !variantRepo) {
        return { error: true, message: '商品详情服务暂不可用' };
      }

      const product = await productRepo.findById(args.id);
      const nonSellable = product
        ? await isProductInNonSellableCategory(db, args.id, product.category)
        : true;
      if (!product || product.status !== 'active' || nonSellable) {
        return { error: true, message: '商品不存在或已下架' };
      }

      const rawVariants = await variantRepo.findByProductId(args.id);
      const activeVariants = (Array.isArray(rawVariants) ? rawVariants : [])
        .filter((v) => v?.status === 'active')
        .slice(0, 50);
      const variantIds = activeVariants.map((v) => v.id);

      const viewerStoreIds = getSalesViewerStoreIds(salesperson);
      const safeActiveStoreId =
        args.storeId && viewerStoreIds.includes(String(args.storeId))
          ? String(args.storeId)
          : salesperson?.storeId || viewerStoreIds[0] || null;
      const safeScope =
        ctx.dataScope && ctx.dataScope.mode
          ? ctx.dataScope
          : viewerStoreIds.length > 0
            ? { mode: 'stores', storeIds: viewerStoreIds }
            : { mode: 'none' };

      const storeInventoryService =
        ctx.repos?.storeInventoryService || new StoreInventoryService(db);
      const visibilityMap =
        typeof storeInventoryService.resolveVisibleStoreInventory === 'function'
          ? await storeInventoryService
              .resolveVisibleStoreInventory(variantIds, {
                scope: safeScope,
                viewerStoreIds,
                activeStoreId: safeActiveStoreId,
                strictActiveStore: false,
              })
              .catch(() => ({}))
          : {};

      const priceMap = await buildRetailPriceMap(db, [product.id]);
      const productPrice = priceMap.get(product.id) || { min: 0, max: 0, count: 0 };

      const variants = activeVariants.map((v) => {
        const vis = visibilityMap?.[v.id] || {
          visibilityMode: 'off',
          ownStores: [],
          peerStores: [],
        };
        const mode = vis.visibilityMode || 'off';
        const ownStores = (Array.isArray(vis.ownStores) ? vis.ownStores : []).map((s) => ({
          storeId: s.storeId,
          storeName: s.storeName || s.storeNameSnapshot || null,
          inStock: Boolean(s.inStock),
          onHand: Number(s.onHand || 0),
        }));
        // 二次白名单投影：peerStores 仅在 exact_quantity 模式下透传 onHand，双保险防泄露
        const peerStores = (Array.isArray(vis.peerStores) ? vis.peerStores : []).map((s) => ({
          storeId: s.storeId,
          storeName: s.storeName || null,
          inStock: Boolean(s.inStock),
          ...(mode === 'exact_quantity' && typeof s.onHand === 'number'
            ? { onHand: s.onHand }
            : {}),
        }));
        const optionsValues =
          v.options_values && typeof v.options_values === 'object'
            ? v.options_values
            : parseJsonObject(v.options_values, {});

        return {
          id: v.id,
          sku: v.sku || '',
          variantLabel: buildVariantDisplayName(optionsValues) || v.sku || '',
          retailPrice: Number(v.price || 0),
          visibilityMode: mode,
          ownStores,
          peerStores,
          inStock: ownStores.some((s) => s.inStock) || peerStores.some((s) => s.inStock),
        };
      });

      return {
        product: {
          id: product.id,
          name: product.name || '',
          spu: product.spu || '',
          brand: product.brand || '',
          category: product.category || '',
          description: product.description ? String(product.description).slice(0, 300) : null,
          images: parseImages(product.images).slice(0, 5),
          retailPriceMin: productPrice.min,
          retailPriceMax: productPrice.max,
        },
        variantCount: activeVariants.length,
        variants,
      };
    },
  },
  {
    name: 'salesVisualSearchProducts',
    description:
      '以图搜款：根据客户照片/图片检索库内在售相似商品（不传 imageUrl 时自动使用本轮上传的最新图片）。返回商品ID便于引导用户查看详情，不含任何成本字段。',
    parameters: {
      type: 'object',
      properties: {
        imageUrl: {
          type: 'string',
          description: '可选 https 图片或 data:image base64；留空自动用本轮图片',
        },
        limit: { type: 'number', description: '返回数量，默认 5，最大 20' },
        brand: { type: 'string', description: '可选品牌筛选' },
        category: { type: 'string', description: '可选分类筛选' },
      },
    },
    argSchema: z
      .object({
        imageUrl: z.string().trim().max(6_000_000).optional(),
        limit: z.number().int().min(1).max(20).optional(),
        brand: ShortText(80),
        category: ShortText(80),
      })
      .passthrough(),
    async execute(args, ctx) {
      const env = ctx.env || ctx.c?.env || {};
      const db = getDb(ctx);
      const maxBytes = resolveVisualSearchMaxBytes(env);
      const rawImageUrl = String(
        args.imageUrl || (Array.isArray(ctx.imageUrls) ? ctx.imageUrls[0] : '') || ''
      ).trim();

      const { imageBytes, message: imageErrorMessage } = await loadVisualSearchImageBytes(
        rawImageUrl,
        maxBytes
      );
      if (!imageBytes) {
        return { error: true, message: imageErrorMessage || '图片解析失败，请重新上传。' };
      }

      const service =
        ctx.repos?.visualSearchService ||
        (db || env?.DB ? new VisualSearchService(env?.DB ? env : { ...env, DB: db }) : null);
      if (!service) return { error: true, message: '以图搜款服务暂不可用' };

      let executionCtx = null;
      try {
        executionCtx = ctx.c?.executionCtx || null;
      } catch {
        executionCtx = null;
      }
      const limit = Math.min(20, Math.max(1, Math.trunc(Number(args.limit) || 5)));
      const searchResult = await service.searchByImage({
        imageBytes,
        filters: {
          stockState: 'all',
          brands: args.brand ? [args.brand] : [],
          categories: args.category ? [args.category] : [],
          seriesList: [],
          status: 'active',
        },
        limit,
        executionCtx,
      });

      const matches = (Array.isArray(searchResult?.matches) ? searchResult.matches : [])
        .map(({ productRow = {}, visualMatch } = {}) => ({ productRow, visualMatch }))
        .filter(({ productRow }) => !isNonSellableBoutiqueCategory(productRow.category))
        .slice(0, limit);

      const items = matches.map(({ productRow, visualMatch }) => {
        const images = parseImages(productRow.images);
        return {
          id: productRow.id,
          name: productRow.name || '',
          spu: productRow.spu || '',
          brand: productRow.brand || '',
          category: productRow.category || '',
          primaryImage: images[0] || null,
          similarity:
            visualMatch && typeof visualMatch === 'object'
              ? (visualMatch.score ?? visualMatch.similarity ?? null)
              : (visualMatch ?? null),
        };
      });

      return {
        items,
        total: items.length,
        hint:
          items.length > 0
            ? '可使用返回的 id 调用 salesGetProductDetail 查看尺码与库存。'
            : '库内暂未找到相似在售商品。',
      };
    },
  },
  {
    name: 'salesSearchMyOrders',
    description:
      '按状态、关键字、页码搜索当前登录销售员本人的订单（服务端强制绑定本人身份，绝不返回他人订单或已归档订单）。',
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          description:
            '可选状态或分组：pending(待审核)、in_progress(跟进中，含已确认/生产中/运输中)、arrived(已到货)、completed(已完成)、rejected(已驳回)，以及单状态 confirmed / production / shipping / fulfilled',
        },
        search: { type: 'string', description: '可选订单号/品名/款号关键字' },
        page: { type: 'number', description: '页码，默认 1' },
        limit: { type: 'number', description: '每页数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        status: ShortText(40),
        search: ShortText(100),
        page: z.number().int().min(1).max(50).optional(),
        limit: z.number().int().min(1).max(20).optional(),
      })
      .passthrough(),
    async execute(args, ctx) {
      const salespersonId = String(ctx.salesperson?.id || '').trim();
      if (!salespersonId) return { error: true, message: '销售员身份缺失，无法查询订单' };
      const orderRepo = getRepo(ctx, 'orderRepo', OrderRepository);
      if (!orderRepo?.listBySalesperson) {
        return { error: true, message: '订单查询服务暂不可用' };
      }

      let normalizedStatus = null;
      if (args.status) {
        normalizedStatus = normalizeOrderStatusFilterToken(args.status);
        if (!normalizedStatus) {
          return {
            error: true,
            message:
              '不支持的订单状态筛选，请使用 pending / in_progress / confirmed / production / shipping / arrived / completed / fulfilled / rejected 之一。',
          };
        }
      }
      const { page, limit } = safePageLimit(args.page, args.limit, 10);
      const res = await orderRepo.listBySalesperson(salespersonId, {
        status: normalizedStatus || undefined,
        search: args.search || '',
        page,
        limit,
      });

      return {
        items: (res?.items || []).map((o) => ({
          id: o.id,
          orderNo: o.orderNo || '',
          productName: o.productName || '',
          brand: o.brand || '',
          sku: o.sku || '',
          status: o.status || '',
          quantity: Number(o.quantity || 1),
          mainImage: o.mainImage || null,
          createdAt: o.createdAt || null,
          updatedAt: o.updatedAt || null,
        })),
        total: Number(res?.total || 0),
        page: Number(res?.page || page),
        limit: Number(res?.limit || limit),
        totalPages: Number(res?.totalPages || 0),
      };
    },
  },
  {
    name: 'salesGetMyOrderDetail',
    description:
      '查看当前登录销售员本人单笔订单详情、近期操作时间线与物流轨迹。他人订单或已归档订单一律视为不存在。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '订单ID (UUID)' } },
      required: ['id'],
    },
    argSchema: z.object({ id: z.string().trim().min(1).max(120) }).passthrough(),
    async execute(args, ctx) {
      const salespersonId = String(ctx.salesperson?.id || '').trim();
      const db = getDb(ctx);
      if (!salespersonId || !db) return { error: true, message: '订单不存在' };
      const orderRepo = getRepo(ctx, 'orderRepo', OrderRepository);
      if (!orderRepo?.findByIdAndSalesperson) {
        return { error: true, message: '订单查询服务暂不可用' };
      }

      // SQL 层硬绑 salesperson_id 与 archived_at IS NULL：他人单/归档单统一返回 null → 不存在，杜绝越权探测
      const order = await orderRepo.findByIdAndSalesperson(args.id, salespersonId);
      if (!order || order.archivedAt || order.archived_at) {
        return { error: true, message: '订单不存在' };
      }

      const orderTimelineRepo = ctx.repos?.orderTimelineRepo || new OrderTimelineRepository(db);
      const logisticsService = ctx.repos?.logisticsService || new LogisticsService(db);

      const [timeline, shipments] = await Promise.all([
        orderTimelineRepo?.getTimeline
          ? orderTimelineRepo.getTimeline(order.id, { limit: 10 }).catch(() => [])
          : Promise.resolve([]),
        listOrderShipmentHistory(db, order.id, { limit: 10 }).catch(() => []),
      ]);

      const currentData =
        order.currentData && typeof order.currentData === 'object' ? order.currentData : {};
      const trackingNo = String(order.trackingNo || currentData.trackingNo || '').trim();
      const carrier = String(order.carrier || currentData.carrier || 'express').trim() || 'express';
      let logistics = {
        trackingNo,
        carrier,
        status: trackingNo ? 'unknown' : 'not_shipped',
        events: [],
      };
      if (trackingNo) {
        try {
          const tracking = await logisticsService.queryTracking(trackingNo, carrier);
          logistics = {
            trackingNo,
            carrier: tracking?.carrier || carrier,
            status: tracking?.status || 'unknown',
            isMock: tracking?.isMock === true,
            events: (Array.isArray(tracking?.events) ? tracking.events : [])
              .slice(0, 20)
              .map((ev) => ({
                status: ev?.status || null,
                statusText: ev?.statusText || null,
                description: ev?.description ? String(ev.description).slice(0, 200) : null,
                location: ev?.location || null,
                timestamp: ev?.timestamp || null,
              })),
          };
        } catch {
          logistics = {
            trackingNo,
            carrier,
            status: 'query_unavailable',
            events: [],
          };
        }
      }

      const SAFE_TIMELINE_VALUE_FIELDS = new Set([
        'status',
        'trackingNo',
        'carrier',
        'procurement_status',
      ]);

      return {
        order: {
          id: order.id,
          orderNo: order.orderNo || '',
          status: order.status || '',
          procurementStatus: order.procurementStatus || '',
          fulfillmentStatus: order.fulfillmentStatus || '',
          deliveryStatus: order.deliveryStatus || '',
          quantity: Number(order.quantity || 1),
          storeName: order.storeNameSnapshot || null,
          mainImage: order.mainImage || null,
          customer: order.customer
            ? {
                name: order.customer.name || '',
                company: order.customer.company || null,
              }
            : null,
          lines: (Array.isArray(order.lines) ? order.lines : []).slice(0, 30).map((l) => ({
            id: l.id,
            productId: l.productId || null,
            variantId: l.variantId || null,
            name: l.snapshotName || '',
            orderedQuantity: Number(l.orderedQuantity || 0),
            shippedQuantity: Number(l.shippedQuantity || 0),
            receivedQuantity: Number(l.receivedQuantity || 0),
            cancelledQuantity: Number(l.cancelledQuantity || 0),
            displayStatus: l.displayStatus || null,
          })),
          createdAt: order.createdAt || null,
          updatedAt: order.updatedAt || null,
          deliveredAt: order.deliveredAt || null,
        },
        logistics,
        shipments: (Array.isArray(shipments) ? shipments : []).slice(0, 10).map((s) => ({
          actionType: s.actionType || 'shipped',
          quantity: Number(s.quantity || 0),
          lineLabel: s.lineLabel || '',
          createdAt: s.createdAt || null,
        })),
        timeline: (Array.isArray(timeline) ? timeline : []).slice(0, 10).map((t) => ({
          actionType: t.actionType || '',
          actorType: t.actorType || '',
          fieldName: t.fieldName || null,
          newValue:
            t.fieldName && SAFE_TIMELINE_VALUE_FIELDS.has(t.fieldName)
              ? String(t.newValue || '').slice(0, 80)
              : null,
          comment: t.comment ? String(t.comment).slice(0, 160) : null,
          createdAt: t.createdAt || null,
        })),
      };
    },
  },
  {
    name: 'salesGetMyOrderStats',
    description:
      '查询当前登录销售员本人的订单统计（总单数、本月单数、各状态分组数量与最近可跟进订单）。强制只统计本人数据。',
    parameters: { type: 'object', properties: {} },
    argSchema: z.object({}).passthrough(),
    async execute(args, ctx) {
      const salespersonId = String(ctx.salesperson?.id || '').trim();
      if (!salespersonId) return { error: true, message: '销售员身份缺失，无法统计订单' };
      const db = getDb(ctx);
      const orderStatsRepo =
        ctx.repos?.orderStatsRepo || (db ? new OrderStatsRepository(db) : null);
      if (!orderStatsRepo) return { error: true, message: '订单统计服务暂不可用' };

      const todayStart = getChinaDayStart();
      const monthStart = todayStart - 29 * 24 * 60 * 60 * 1000;
      const [full, pulse] = await Promise.all([
        orderStatsRepo.getSalesFullStats(salespersonId, monthStart),
        typeof orderStatsRepo.getSalesOrderPulse === 'function'
          ? orderStatsRepo.getSalesOrderPulse(salespersonId)
          : Promise.resolve(null),
      ]);

      const breakdown = pulse?.statusBreakdown || {
        pending: Number(full?.pending || 0),
        inProgress: 0,
        arrived: 0,
        completed: Number(full?.completed || 0),
        rejected: 0,
      };

      return {
        totalOrders: Number(full?.total || 0),
        monthOrders: Number(full?.month || 0),
        completedOrders: Number(full?.completed || 0),
        pendingOrders: breakdown.pending,
        statusBreakdown: breakdown,
        statusCounts: pulse?.statusCounts || {},
        latestActionableOrder: pulse?.latestActionableOrder || null,
      };
    },
  },
];

export const SALES_TOOLS = Object.freeze(
  SALES_TOOL_DEFINITIONS.map((def) => ({
    type: 'function',
    function: {
      name: def.name,
      description: def.description,
      parameters: def.parameters || { type: 'object', properties: {} },
    },
  }))
);

export const SALES_TOOL_NAMES = Object.freeze(SALES_TOOL_DEFINITIONS.map((def) => def.name));
const SALES_TOOL_NAME_SET = new Set(SALES_TOOL_NAMES);
const SALES_DEF_MAP = new Map(SALES_TOOL_DEFINITIONS.map((def) => [def.name, def]));

/**
 * 销售端 AI 工具执行网关（Fail-Closed，物理隔离管理端工具与写提案）
 */
export async function executeSalesAITool(name, args, context = {}) {
  const toolName = String(name || '').trim();
  if (!SALES_TOOL_NAME_SET.has(toolName)) {
    return { error: true, message: '该工具不存在或未对销售端开放' };
  }

  const salesperson = context.salesperson;
  const salespersonId = String(salesperson?.id || '').trim();
  if (!salesperson || typeof salesperson !== 'object' || !salespersonId) {
    return { error: true, message: '销售员身份校验失败，无法执行查询' };
  }

  const def = SALES_DEF_MAP.get(toolName);
  const parsed = def.argSchema.safeParse(args && typeof args === 'object' ? args : {});
  if (!parsed.success) {
    return { error: true, message: '工具参数格式无效' };
  }

  // 强制规范化身份上下文：始终用已认证 salesperson 对象，剥离任何伪造字段干扰
  const safeContext = {
    ...context,
    salesperson: {
      ...salesperson,
      id: salespersonId,
    },
    imageUrls: Array.isArray(context.imageUrls) ? context.imageUrls : [],
    canViewCost: false,
  };

  try {
    const rawResult = await def.execute(parsed.data, safeContext);
    // 恒定 canViewCost = false：无条件剥离成本与密钥字段
    const noSecrets = stripSecretsRecursive(rawResult);
    return stripCostFieldsRecursive(noSecrets);
  } catch (err) {
    const status = Number(err?.statusCode ?? err?.status ?? 0);
    if (status >= 400 && status < 500) {
      return { error: true, message: String(err?.message || '请求被拒绝').slice(0, 200) };
    }
    return { error: true, message: '查询失败，请稍后重试' };
  }
}
