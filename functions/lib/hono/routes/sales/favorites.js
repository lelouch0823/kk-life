import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { SalesFavoriteRepository } from '../../../../repositories/SalesFavoriteRepository.js';
import { AddFavoriteSchema } from '../../schemas/sales-favorites.js';
import { BadRequestError } from '../../errors.js';
import { noStoreMiddleware } from '../../middleware/no-store.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { buildSalesProductCards } from './_shared/product-card-builder.js';
import { buildSalesAuditActor } from './_shared/audit-actor.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'sales-favorites',
    action: 'sales.favorite.add',
    severity: 'normal',
    targetType: 'product',
  },
  {
    method: 'DELETE',
    path: '/:productId',
    domain: 'sales-favorites',
    action: 'sales.favorite.remove',
    severity: 'normal',
    targetType: 'product',
  },
]);

/**
 * GET /summary - 全站收藏轻量摘要（总数与已收藏商品 ID 列表）
 */
app.get('/summary', noStoreMiddleware(), async (c) => {
  const salesperson = c.get('salesperson');
  const repo = new SalesFavoriteRepository(c.env.DB);
  const summary = await repo.getSummary(salesperson.id);
  return c.json({
    success: true,
    data: summary,
  });
});

/**
 * GET / - 分页查询当前销售员的收藏商品列表（支持关键词筛选）
 */
app.get('/', noStoreMiddleware(), async (c) => {
  const salesperson = c.get('salesperson');
  const { page, limit } = parsePagination(c, { limit: 20 });
  const search = String(c.req.query('search') || '').trim();

  const repo = new SalesFavoriteRepository(c.env.DB);
  const result = await repo.listFavorites(salesperson.id, {
    search,
    page,
    limit,
  });

  const cards = await buildSalesProductCards(c.env.DB, result.items, { search });
  const items = cards.map((card, index) => ({
    ...card,
    favorite: result.items[index]?.favoriteMeta || null,
  }));

  return c.json({
    success: true,
    data: items,
    pagination: {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
    },
  });
});

/**
 * POST / - 收藏商品
 */
app.post('/', zValidator('json', AddFavoriteSchema), async (c) => {
  const salesperson = c.get('salesperson');
  const body = c.req.valid('json');
  const repo = new SalesFavoriteRepository(c.env.DB);
  const saved = await repo.addFavorite(salesperson.id, body);

  scheduleAuditEvent(c, {
    domain: 'sales-favorites',
    action: 'sales.favorite.add',
    severity: 'normal',
    targetType: 'product',
    targetId: saved.productId,
    summary: `销售员 ${salesperson.name || salesperson.id} 收藏商品 ${saved.productName || saved.productId}`,
    metadata: { productId: saved.productId },
    ...buildSalesAuditActor(c, salesperson),
  });

  return c.json({ success: true, data: saved }, saved.created ? 201 : 200);
});

/**
 * DELETE /:productId - 取消收藏商品
 */
app.delete('/:productId', async (c) => {
  const salesperson = c.get('salesperson');
  const productId = String(c.req.param('productId') || '').trim();
  if (!productId || productId.length > 128) {
    throw new BadRequestError('商品 ID 无效');
  }
  const repo = new SalesFavoriteRepository(c.env.DB);
  const removed = await repo.removeFavorite(salesperson.id, productId);

  scheduleAuditEvent(c, {
    domain: 'sales-favorites',
    action: 'sales.favorite.remove',
    severity: 'normal',
    targetType: 'product',
    targetId: productId,
    summary: `销售员 ${salesperson.name || salesperson.id} 取消收藏商品 ${productId}`,
    metadata: { productId, removed: removed.removed },
    ...buildSalesAuditActor(c, salesperson),
  });

  return c.json({ success: true, data: removed });
});

export default app;
