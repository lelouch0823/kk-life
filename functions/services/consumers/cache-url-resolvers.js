/**
 * 缓存 URL 解析器
 * 根据事件类型解析需要失效的缓存 URL
 * @module services/consumers/cache-url-resolvers
 */

import { CACHE_SCOPES } from '../../lib/hono/_shared/cache-generation.js';
import {
  getInventoryDashboardCacheUrls,
  getManageCustomerCacheUrls,
  getManageNotificationCacheUrls,
  getManageOrderCacheUrls,
  getManageSalespersonCacheUrls,
  getManageShareCacheUrls,
  getManageSpaceCacheUrls,
  getManageTagCacheUrls,
  getManageFileCacheUrls,
  getManageFileDetailCacheUrls,
  getManageFolderCacheUrls,
  getManageFolderDetailCacheUrls,
  getOrderAndSalespersonCacheUrls,
  getOrderNotificationCacheUrls,
  getOrderAnalyticsCacheUrls,
  getPurchaseOrderCacheUrls,
  getSalesNotificationCacheUrls,
  getSalesOrderCacheUrls,
  getSalesProductCacheUrls,
  getSalesSpaceCacheUrls,
  getStocktakeCacheUrls,
} from '../_shared/cache-urls.js';
import { getProductCacheUrls } from '../../lib/hono/middleware/cache.js';
import {
  getV1FileCacheUrls,
  getV1FolderCacheUrls,
  getV1FolderDetailCacheUrls,
} from '../_shared/v1-cache-urls.js';
import {
  asArray,
  getMemoizedAllSalespersonAccessTokens,
  getMemoizedSalespersonAccessTokens,
  resolvePurchaseOrderId,
  resolveSalespersonId,
} from './_shared.js';
import {
  findAffectedSpaceBindingsByProductIds,
  isInventoryAvailabilityCacheEvent,
  isManageFileCacheEvent,
  isManageFolderCacheEvent,
  isProductCacheEvent,
  isSalespersonCacheEvent,
  isSpaceCacheEvent,
  isTagCacheEvent,
  isV1FileCacheEvent,
  isV1FolderCacheEvent,
  resolveInventoryAffectedProductIds,
} from './_cache-helpers.js';

// ─── 缓存 URL 收集 ───────────────────────────────────────

export async function collectProductSurfaceCacheUrls({
  db,
  ctx,
  salesTokens = [],
  productIds = [],
}) {
  const normalizedProductIds = [...new Set((productIds || []).filter(Boolean))];
  if (normalizedProductIds.length === 0) return [];

  const affectedSpaces = await findAffectedSpaceBindingsByProductIds(db, normalizedProductIds);
  const urls = new Set([
    ...getProductCacheUrls(ctx),
    ...getSalesProductCacheUrls(ctx, { salesTokens }),
    ...getManageSpaceCacheUrls(ctx, { productIds: normalizedProductIds }),
    ...getSalesSpaceCacheUrls(ctx, { salesTokens }),
    ...getInventoryDashboardCacheUrls(ctx),
    CACHE_SCOPES.MANAGE_PRODUCTS,
    CACHE_SCOPES.SALES_PRODUCTS,
    CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
  ]);

  for (const productId of normalizedProductIds) {
    for (const url of getSalesProductCacheUrls(ctx, { salesTokens, productId })) {
      urls.add(url);
    }
  }

  for (const spaceId of affectedSpaces.spaceIds) {
    for (const url of getManageSpaceCacheUrls(ctx, { spaceId })) urls.add(url);
    for (const url of getSalesSpaceCacheUrls(ctx, { salesTokens, spaceId })) urls.add(url);
  }

  for (const parentId of affectedSpaces.parentIds) {
    for (const url of getManageSpaceCacheUrls(ctx, { parentId })) urls.add(url);
    for (const url of getSalesSpaceCacheUrls(ctx, { salesTokens, spaceId: parentId }))
      urls.add(url);
  }

  return [...urls];
}

// ─── 事件类型解析器 ──────────────────────────────────────

export function resolveCustomerUrls({ ctx }) {
  return getManageCustomerCacheUrls(ctx);
}

export function resolveSalespersonUrls({ ctx }) {
  return [...getManageSalespersonCacheUrls(ctx), ...getManageOrderCacheUrls(ctx)];
}

export function resolveAdminNotificationUrls({ ctx }) {
  return getManageNotificationCacheUrls(ctx);
}

export async function resolveSalesNotificationUrls({ db, ctx, payload, state }) {
  const salesTokens = await getMemoizedSalespersonAccessTokens(
    db,
    [resolveSalespersonId(payload)].filter(Boolean),
    state
  );
  return getSalesNotificationCacheUrls(ctx, salesTokens[0]);
}

export async function resolveProcurementUrls({ db, ctx, event, payload, state }) {
  const salesTokens = await getMemoizedAllSalespersonAccessTokens(db, state);
  const purchaseOrderId = resolvePurchaseOrderId(event, payload);
  return [
    ...new Set([
      ...getPurchaseOrderCacheUrls(ctx, purchaseOrderId),
      ...getOrderAndSalespersonCacheUrls(ctx, { salesTokens }),
      ...getOrderNotificationCacheUrls(ctx, { salesTokens }),
    ]),
  ];
}

export function resolveTagUrls({ ctx }) {
  return getManageTagCacheUrls(ctx);
}

export function resolveManageFolderUrls({ ctx, payload }) {
  const parentIds = asArray(payload.parent_ids || payload.folder_ids || payload.folder_id);
  return [
    ...new Set([...getManageFolderCacheUrls(ctx, parentIds), ...getManageShareCacheUrls(ctx)]),
  ];
}

export function resolveManageFileUrls({ ctx, baseUrl, payload }) {
  // file_uploaded 的载荷是嵌套结构 { file: { id, folder_id, ... } }，
  // 其余文件事件是扁平的 { file_id, folder_ids } —— 两种形态都归一化支持
  const nestedFile = payload.file || null;
  const fileId = payload.file_id || nestedFile?.id || null;
  const folderIds = asArray(
    payload.folder_ids || payload.folder_id || nestedFile?.folder_id || nestedFile?.folderId
  );
  const urls = new Set([
    ...getManageFileCacheUrls(ctx),
    ...getManageFolderDetailCacheUrls(ctx, folderIds),
  ]);
  if (fileId) urls.add(`${baseUrl}/api/manage/files/${fileId}`);
  return [...urls];
}

export function resolveAdminOrderUrls({ ctx }) {
  return getManageOrderCacheUrls(ctx);
}

export async function resolveSalesOrderUrls({ db, ctx, payload, state }) {
  const salesTokens = await getMemoizedSalespersonAccessTokens(
    db,
    [resolveSalespersonId(payload)].filter(Boolean),
    state
  );
  return getSalesOrderCacheUrls(ctx, { salesTokens });
}

export function resolveV1FolderUrls({ ctx, payload }) {
  const parentIds = asArray(payload.parent_ids || payload.folder_ids || payload.folder_id);
  return [
    ...new Set([
      ...getV1FolderCacheUrls(ctx, parentIds),
      ...getManageFolderCacheUrls(ctx, parentIds),
      ...getManageShareCacheUrls(ctx),
    ]),
  ];
}

export function resolveV1FileUrls({ ctx, baseUrl, payload }) {
  const fileIds = payload.file_id ? [payload.file_id] : [];
  const folderIds = asArray(payload.folder_ids || payload.folder_id);
  const urls = new Set([
    ...getV1FileCacheUrls(ctx),
    ...getManageFileCacheUrls(ctx),
    ...getV1FolderDetailCacheUrls(ctx, folderIds),
    ...getManageFolderDetailCacheUrls(ctx, folderIds),
    ...getManageFileDetailCacheUrls(ctx, fileIds),
  ]);
  if (payload.file_id) urls.add(`${baseUrl}/api/v1/files/${payload.file_id}`);
  return [...urls];
}

export async function resolveSpaceUrls({ db, ctx, event, payload, state }) {
  const salesTokens = await getMemoizedAllSalespersonAccessTokens(db, state);
  const spaceId = payload.space_id || event.aggregate_id || null;
  return [
    ...new Set([
      ...getManageSpaceCacheUrls(ctx, {
        spaceId,
        parentId: payload.parent_id || null,
        productIds: asArray(payload.product_ids || payload.product_id),
      }),
      ...getSalesSpaceCacheUrls(ctx, { salesTokens, spaceId }),
    ]),
  ];
}

export async function resolveProductUrls({ db, ctx, event, payload, state }) {
  const salesTokens = await getMemoizedAllSalespersonAccessTokens(db, state);
  const productIds = asArray(payload.product_ids || payload.product_id || event.aggregate_id);
  const urls = new Set([
    ...getProductCacheUrls(ctx),
    ...getSalesProductCacheUrls(ctx, { salesTokens }),
    ...getInventoryDashboardCacheUrls(ctx),
    CACHE_SCOPES.MANAGE_PRODUCTS,
    CACHE_SCOPES.SALES_PRODUCTS,
    CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
  ]);
  for (const url of await collectProductSurfaceCacheUrls({ db, ctx, salesTokens, productIds })) {
    urls.add(url);
  }
  return [...urls];
}

export async function resolveInventoryUrls({ db, ctx, event, payload, state }) {
  const salesTokens = await getMemoizedAllSalespersonAccessTokens(db, state);
  const purchaseOrderId = resolvePurchaseOrderId(event, payload);
  const productIds = await resolveInventoryAffectedProductIds(db, payload);
  const urls = new Set([
    ...getPurchaseOrderCacheUrls(ctx, purchaseOrderId),
    ...getOrderAnalyticsCacheUrls(ctx),
    ...getInventoryDashboardCacheUrls(ctx),
    ...getProductCacheUrls(ctx),
    ...getSalesProductCacheUrls(ctx, { salesTokens }),
    CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
    CACHE_SCOPES.MANAGE_PRODUCTS,
    CACHE_SCOPES.SALES_PRODUCTS,
    ...(event?.event_type === 'stocktake_adjusted'
      ? [...getStocktakeCacheUrls(ctx), CACHE_SCOPES.MANAGE_STOCKTAKES]
      : []),
  ]);
  for (const url of await collectProductSurfaceCacheUrls({ db, ctx, salesTokens, productIds })) {
    urls.add(url);
  }
  return [...urls];
}

export async function resolvePurchaseOrderCostSurfaceUrls({ db, ctx, event, payload, state }) {
  const purchaseOrderId = resolvePurchaseOrderId(event, payload);
  const urls = new Set([
    ...getPurchaseOrderCacheUrls(ctx, purchaseOrderId),
    ...getOrderAnalyticsCacheUrls(ctx),
    ...getInventoryDashboardCacheUrls(ctx),
    CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
  ]);

  let productIds = asArray(payload.product_ids || payload.product_id);
  if (productIds.length === 0 && purchaseOrderId && typeof db?.prepare === 'function') {
    const { results = [] } = await db
      .prepare(
        'SELECT DISTINCT product_id FROM purchase_order_items WHERE po_id = ? AND product_id IS NOT NULL LIMIT 500'
      )
      .bind(purchaseOrderId)
      .all();
    productIds = results.map((row) => row?.product_id).filter(Boolean);
  }

  if (productIds.length > 0) {
    const salesTokens = await getMemoizedAllSalespersonAccessTokens(db, state);
    for (const url of await collectProductSurfaceCacheUrls({
      db,
      ctx,
      salesTokens,
      productIds,
    })) {
      urls.add(url);
    }
  }

  return [...urls];
}

// ─── 解析器注册表 ─────────────────────────────────────────

export const CACHE_URL_RESOLVERS = [
  [
    (et) => ['customer_created', 'customer_updated', 'customer_deleted'].includes(et),
    resolveCustomerUrls,
  ],
  [(et) => isSalespersonCacheEvent(et), resolveSalespersonUrls],
  [(et) => et === 'notification_read_by_admin', resolveAdminNotificationUrls],
  [(et) => et === 'notification_read_by_sales', resolveSalesNotificationUrls],
  [(et) => String(et || '').startsWith('order_procurement_'), resolveProcurementUrls],
  [
    (et) =>
      et === 'purchase_order_cost_allocated' ||
      et === 'purchase_order_status_changed' ||
      et === 'purchase_order_updated',
    resolvePurchaseOrderCostSurfaceUrls,
  ],
  [(et) => isTagCacheEvent(et), resolveTagUrls],
  [(et) => isManageFolderCacheEvent(et), resolveManageFolderUrls],
  [(et) => isManageFileCacheEvent(et), resolveManageFileUrls],
  [(et) => et === 'order_read_by_admin', resolveAdminOrderUrls],
  [(et) => et === 'order_read_by_sales', resolveSalesOrderUrls],
  [(et) => isV1FolderCacheEvent(et), resolveV1FolderUrls],
  [(et) => isV1FileCacheEvent(et), resolveV1FileUrls],
  [(et) => isSpaceCacheEvent(et), resolveSpaceUrls],
  [(et) => isProductCacheEvent(et), resolveProductUrls],
  [(et) => isInventoryAvailabilityCacheEvent(et), resolveInventoryUrls],
];
