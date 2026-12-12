import { Hono } from 'hono';
import { requirePermission } from '../../middleware/auth.js';
import { SearchRepository } from '../../../../repositories/SearchRepository.js';
import { resolveRequestStoreFilter } from './orders/authz-helpers.js';

const searchRoute = new Hono();

// GET /api/manage/search - 跨实体搜索（按门店作用域隔离订单与客户）
searchRoute.get(
  '/',
  async (c, next) => {
    const scope = c.req.query('scope') || 'files';
    const permission =
      scope === 'orders' || scope === 'customers' || scope === 'all'
        ? 'orders:manage'
        : 'files:read';
    return requirePermission(permission)(c, next);
  },
  async (c) => {
    const query = c.req.query('q');
    const scope = c.req.query('scope') || 'files';

    if (!query || query.trim() === '') {
      return c.json({ success: true, data: [] });
    }

    const db = c.env.DB;
    const searchRepo = new SearchRepository(db);
    const storeIds =
      scope === 'orders' || scope === 'customers' || scope === 'all'
        ? resolveRequestStoreFilter(c)
        : null;
    const scopeOpt = storeIds !== null ? { storeIds } : undefined;
    let results = [];

    try {
      if (scope === 'all') {
        results = await searchRepo.searchAll(query, scopeOpt);
      } else if (scope === 'products') {
        results = await searchRepo.searchProducts(query);
      } else if (scope === 'orders') {
        results = await searchRepo.searchOrders(query, scopeOpt);
      } else if (scope === 'customers') {
        results = await searchRepo.searchCustomers(query, scopeOpt);
      } else {
        // 默认搜索文件（向后兼容）
        results = await searchRepo.searchFiles(query);
      }
    } catch (err) {
      console.error('[search] 搜索失败:', err);
    }

    return c.json({
      success: true,
      data: results,
    });
  }
);

export default searchRoute;
