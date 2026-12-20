import { describe, expect, it } from 'vitest';
import { CACHE_SCOPES } from '../../../_shared/cache-generation.js';
import {
  getDashboardCacheUrls,
  getGoodsOverviewCacheUrls,
  getManageAlbumCacheUrls,
  getManageOrderCacheUrls,
  getManageStatsCacheUrls,
  getManageNotificationCacheUrls,
  getManageShareCacheUrls,
  getManageSalespersonCacheUrls,
  getManageSpaceCacheUrls,
  getManageTagCacheUrls,
  getManageTrashCacheUrls,
  getOrderAndSalespersonCacheUrls,
  getOrderNotificationCacheUrls,
  getOrderAnalyticsCacheUrls,
  getPurchaseOrderCacheUrls,
  getSalesNotificationCacheUrls,
  getSalesOrderCacheUrls,
  getSalesProductCacheUrls,
  getSalesSpaceCacheUrls,
  getSalesStatsCacheUrls,
} from '../../_shared/cache-urls.js';

const createContext = (url) => ({ req: { url } });

describe('route cache scope helpers (strongly-typed CACHE_SCOPES, zero /api/sales/:token/* leakage)', () => {
  it('returns strongly-typed manage notification, share, tag, trash, and album scopes', () => {
    const c = createContext('https://example.com/api/manage/notifications');
    expect(getManageNotificationCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_NOTIFICATIONS]);
    expect(getManageShareCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_SHARES]);
    expect(getManageTagCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_TAGS]);
    expect(getManageTrashCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_TRASH]);
    expect(getManageAlbumCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_ALBUMS]);
  });

  it('returns strongly-typed sales scopes without ever embedding salesperson access_token', () => {
    const c = createContext('https://example.com/api/sales/orders');
    const secretToken = 'super-secret-salesperson-token';

    const notificationScopes = getSalesNotificationCacheUrls(c, secretToken);
    const orderScopes = getSalesOrderCacheUrls(c, { salesTokens: [secretToken] });
    const statsScopes = getSalesStatsCacheUrls(c, { salesTokens: [secretToken] });
    const productScopes = getSalesProductCacheUrls(c, { salesTokens: [secretToken], productId: 'prod-1' });
    const spaceScopes = getSalesSpaceCacheUrls(c, { salesTokens: [secretToken], spaceId: 'sp-1' });

    expect(notificationScopes).toEqual([CACHE_SCOPES.SALES_NOTIFICATIONS]);
    expect(orderScopes).toEqual([CACHE_SCOPES.SALES_ORDERS]);
    expect(statsScopes).toEqual([CACHE_SCOPES.SALES_STATS]);
    expect(productScopes).toEqual([CACHE_SCOPES.SALES_PRODUCTS]);
    expect(spaceScopes).toEqual([CACHE_SCOPES.SALES_SPACES]);

    const combined = [
      ...notificationScopes,
      ...orderScopes,
      ...statsScopes,
      ...productScopes,
      ...spaceScopes,
    ].join(',');
    expect(combined).not.toContain(secretToken);
  });

  it('returns strongly-typed purchase order, dashboard, stats, and analytics scopes', () => {
    const c = createContext('https://example.com/api/manage/purchase-orders');
    expect(getPurchaseOrderCacheUrls(c, 'po-1')).toEqual([CACHE_SCOPES.MANAGE_PURCHASE_ORDERS]);
    expect(getDashboardCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_DASHBOARD]);
    expect(getManageStatsCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_STATS]);
    expect(getGoodsOverviewCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_GOODS_OVERVIEW]);
    expect(getManageOrderCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_ORDERS]);
    expect(getManageSalespersonCacheUrls(c)).toEqual([CACHE_SCOPES.MANAGE_SALESPERSONS]);
    expect(getManageSpaceCacheUrls(c, { spaceId: 'sp-1', parentId: 'p-1', productIds: ['prod-1'] })).toEqual([
      CACHE_SCOPES.MANAGE_SPACES,
    ]);

    expect(getOrderAnalyticsCacheUrls(c)).toEqual(
      expect.arrayContaining([
        CACHE_SCOPES.MANAGE_ORDERS,
        CACHE_SCOPES.MANAGE_DASHBOARD,
        CACHE_SCOPES.MANAGE_GOODS_OVERVIEW,
        CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
        CACHE_SCOPES.MANAGE_PURCHASE_ORDERS,
      ])
    );
  });

  it('combines order, salesperson, and notification scopes without leaking tokens', () => {
    const c = createContext('https://example.com/api/manage/orders');
    const orderAndSales = getOrderAndSalespersonCacheUrls(c, { salesTokens: ['secret-token-a'] });
    expect(orderAndSales).toEqual(
      expect.arrayContaining([
        CACHE_SCOPES.MANAGE_ORDERS,
        CACHE_SCOPES.MANAGE_DASHBOARD,
        CACHE_SCOPES.MANAGE_SALESPERSONS,
        CACHE_SCOPES.SALES_ORDERS,
        CACHE_SCOPES.SALES_STATS,
      ])
    );
    expect(orderAndSales.join(',')).not.toContain('secret-token-a');

    const notificationScopes = getOrderNotificationCacheUrls(c, { salesTokens: ['secret-token-a'] });
    expect(notificationScopes).toEqual([
      CACHE_SCOPES.MANAGE_NOTIFICATIONS,
      CACHE_SCOPES.SALES_NOTIFICATIONS,
    ]);
    expect(notificationScopes.join(',')).not.toContain('secret-token-a');
  });
});
