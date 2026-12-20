/**
 * 声明式缓存失效目标（强类型 CACHE_SCOPES 单一真源）
 * ====================================================
 *
 * 彻底废除历史 `/api/sales/:token/*` URL 反推与全表拉取 `salespersons.access_token` 逻辑：
 * - 杜绝销售员私钥 `access_token` 泄漏进 KV Key 名称；
 * - 消除 N 倍串行 KV 写放大与 `generationMemo` 逐出污染；
 * - 所有函数直接返回强类型、去重后的 `CACHE_SCOPES` 常量数组，不依赖真实请求 origin。
 */

import { CACHE_SCOPES } from '../../lib/hono/_shared/cache-generation.js';

const dedupe = (scopes = []) => [...new Set((scopes || []).filter(Boolean))];

export function getManageFileCacheUrls() {
  return [CACHE_SCOPES.MANAGE_FILES];
}

export function getManageFileDetailCacheUrls(_c, fileIds = []) {
  const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).filter(Boolean);
  return ids.length > 0 ? [CACHE_SCOPES.MANAGE_FILES] : [];
}

export function getManageFolderCacheUrls() {
  return [CACHE_SCOPES.MANAGE_FOLDERS];
}

export function getManageTrashCacheUrls() {
  return [CACHE_SCOPES.MANAGE_TRASH];
}

export function getManageFolderDetailCacheUrls(_c, parentIds = []) {
  const ids = (Array.isArray(parentIds) ? parentIds : [parentIds]).filter(
    (parentId) => Boolean(parentId) && parentId !== 'root'
  );
  return ids.length > 0 ? [CACHE_SCOPES.MANAGE_FOLDERS] : [];
}

export function getManageNotificationCacheUrls() {
  return [CACHE_SCOPES.MANAGE_NOTIFICATIONS];
}

export function getManageCustomerCacheUrls() {
  return [CACHE_SCOPES.MANAGE_CUSTOMERS];
}

export function getManageShareCacheUrls() {
  return [CACHE_SCOPES.MANAGE_SHARES];
}

export function getManageTagCacheUrls() {
  return [CACHE_SCOPES.MANAGE_TAGS];
}

export function getManageAlbumCacheUrls() {
  return [CACHE_SCOPES.MANAGE_ALBUMS];
}

export function getSalesNotificationCacheUrls() {
  return [CACHE_SCOPES.SALES_NOTIFICATIONS];
}

export function getSalesOrderCacheUrls() {
  return [CACHE_SCOPES.SALES_ORDERS];
}

export function getSalesStatsCacheUrls() {
  return [CACHE_SCOPES.SALES_STATS];
}

export function getSalesProductCacheUrls() {
  return [CACHE_SCOPES.SALES_PRODUCTS];
}

export function getSalesSpaceCacheUrls() {
  return [CACHE_SCOPES.SALES_SPACES];
}

export function getDashboardCacheUrls() {
  return [CACHE_SCOPES.MANAGE_DASHBOARD];
}

export function getManageStatsCacheUrls() {
  return [CACHE_SCOPES.MANAGE_STATS];
}

export function getGoodsOverviewCacheUrls() {
  return [CACHE_SCOPES.MANAGE_GOODS_OVERVIEW];
}

export function getInventoryDashboardCacheUrls() {
  return [CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD];
}

export function getStocktakeCacheUrls() {
  return [CACHE_SCOPES.MANAGE_STOCKTAKES];
}

export function getPurchaseOrderCacheUrls() {
  return [CACHE_SCOPES.MANAGE_PURCHASE_ORDERS];
}

export function getManageOrderCacheUrls() {
  return [CACHE_SCOPES.MANAGE_ORDERS];
}

export function getManageSalespersonCacheUrls() {
  return [CACHE_SCOPES.MANAGE_SALESPERSONS];
}

export function getOrderNotificationCacheUrls() {
  return dedupe([
    ...getManageNotificationCacheUrls(),
    ...getSalesNotificationCacheUrls(),
  ]);
}

export function getManageSpaceCacheUrls() {
  return [CACHE_SCOPES.MANAGE_SPACES];
}

export function getOrderAnalyticsCacheUrls() {
  return dedupe([
    ...getManageOrderCacheUrls(),
    ...getDashboardCacheUrls(),
    ...getGoodsOverviewCacheUrls(),
    ...getInventoryDashboardCacheUrls(),
    ...getPurchaseOrderCacheUrls(),
  ]);
}

export function getOrderAndSalespersonCacheUrls() {
  return dedupe([
    ...getOrderAnalyticsCacheUrls(),
    ...getManageSalespersonCacheUrls(),
    ...getSalesOrderCacheUrls(),
    ...getSalesStatsCacheUrls(),
  ]);
}
