import { Hono } from 'hono';
import { checkPermission, requirePermission } from '../../middleware/auth.js';
import { SearchRepository } from '../../../../repositories/SearchRepository.js';
import { MSG } from '../../../../_shared/utils.js';
import { resolveRequestStoreFilter } from './orders/authz-helpers.js';

const searchRoute = new Hono();

// GET /api/manage/search - 跨实体搜索（按权限裁剪域并按门店作用域隔离订单与客户）
searchRoute.get(
  '/',
  async (c, next) => {
    const scope = c.req.query('scope') || 'files';
    if (scope === 'products') {
      return requirePermission('products:read')(c, next);
    }
    if (scope === 'orders') {
      return requirePermission('orders:read')(c, next);
    }
    if (scope === 'customers') {
      return requirePermission('orders:manage')(c, next);
    }
    if (scope === 'all') {
      const user = c.get('user');
      if (!user) {
        return c.json({ success: false, error: MSG.AUTH.REQUIRED }, 401);
      }
      const [canFiles, canProducts, canOrders, canCustomers] = await Promise.all([
        checkPermission(c, user, 'files:read'),
        checkPermission(c, user, 'products:read'),
        checkPermission(c, user, 'orders:read'),
        checkPermission(c, user, 'orders:manage'),
      ]);
      if (!canFiles && !canProducts && !canOrders && !canCustomers) {
        return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
      }
      c.set('searchDomainPermissions', {
        files: canFiles,
        products: canProducts,
        orders: canOrders,
        customers: canCustomers,
      });
      return next();
    }
    return requirePermission('files:read')(c, next);
  },
  async (c) => {
    const query = c.req.query('q');
    const scope = c.req.query('scope') || 'files';

    if (!query || query.trim() === '') {
      return c.json({ success: true, data: [] });
    }

    const db = c.env.DB;
    const searchRepo = new SearchRepository(db);
    const domainPerms = c.get('searchDomainPermissions') || {};
    const needsOrderScope =
      scope === 'orders' ||
      scope === 'customers' ||
      (scope === 'all' && (Boolean(domainPerms.orders) || Boolean(domainPerms.customers)));
    const storeIds = needsOrderScope ? resolveRequestStoreFilter(c) : null;
    const scopeOpt = storeIds !== null ? { storeIds } : undefined;
    let results = [];
    if (scope === 'all') {
      results = await searchRepo.searchAll(query, {
        ...(scopeOpt || {}),
        includeFiles: Boolean(domainPerms.files),
        includeProducts: Boolean(domainPerms.products),
        includeOrders: Boolean(domainPerms.orders),
        includeCustomers: Boolean(domainPerms.customers),
      });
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

    return c.json({
      success: true,
      data: results,
    });
  }
);

export default searchRoute;
