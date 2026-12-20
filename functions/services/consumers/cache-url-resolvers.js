/**
 * 缓存 Scope 解析器（强类型 CACHE_SCOPES 单一真源）
 * 根据领域事件类型直接解析需要失效的 `CACHE_SCOPES` 常量集，彻底移除废弃 `/api/sales/:token/*`
 * 与全表查询 `salespersons.access_token` 逻辑。
 * @module services/consumers/cache-url-resolvers
 */

import { CACHE_SCOPES } from '../../lib/hono/_shared/cache-generation.js';
import {
  getInventoryDashboardCacheUrls,
  getManageCustomerCacheUrls,
  getManageFileCacheUrls,
  getManageFolderCacheUrls,
  getManageFolderDetailCacheUrls,
  getManageNotificationCacheUrls,
  getManageOrderCacheUrls,
  getManageSalespersonCacheUrls,
  getManageShareCacheUrls,
  getManageSpaceCacheUrls,
  getManageTagCacheUrls,
  getManageTrashCacheUrls,
  getOrderAnalyticsCacheUrls,
  getOrderAndSalespersonCacheUrls,
  getOrderNotificationCacheUrls,
  getPurchaseOrderCacheUrls,
  getSalesNotificationCacheUrls,
  getSalesOrderCacheUrls,
  getSalesProductCacheUrls,
  getSalesSpaceCacheUrls,
  getStocktakeCacheUrls,
} from '../_shared/cache-urls.js';
import { asArray, resolvePurchaseOrderId } from './_shared.js';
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

const SOFT_DELETE_FILE_EVENTS = new Set([
  'file_deleted',
  'file_batch_deleted',
  'v1_file_deleted',
  'v1_file_batch_deleted',
]);
const SOFT_DELETE_FOLDER_EVENTS = new Set(['folder_deleted', 'v1_folder_deleted']);

// ─── 商品影响面缓存 Scope 收集 ────────────────────────────────

export async function collectProductSurfaceCacheUrls({ db, productIds = [] } = {}) {
  const normalizedProductIds = [...new Set((productIds || []).filter(Boolean))];
  if (normalizedProductIds.length === 0) return [];

  const affectedSpaces = await findAffectedSpaceBindingsByProductIds(db, normalizedProductIds);
  const scopes = new Set([
    CACHE_SCOPES.MANAGE_PRODUCTS,
    ...getSalesProductCacheUrls(),
    ...getInventoryDashboardCacheUrls(),
  ]);

  if (affectedSpaces.spaceIds.length > 0 || affectedSpaces.parentIds.length > 0) {
    for (const scope of getManageSpaceCacheUrls()) scopes.add(scope);
    for (const scope of getSalesSpaceCacheUrls()) scopes.add(scope);
  }

  return [...scopes];
}

// ─── 事件类型解析器 ───────────────────────────────────────────

export function resolveCustomerUrls() {
  return getManageCustomerCacheUrls();
}

export function resolveSalespersonUrls() {
  return [...new Set([...getManageSalespersonCacheUrls(), ...getManageOrderCacheUrls()])];
}

export function resolveAdminNotificationUrls() {
  return getManageNotificationCacheUrls();
}

export function resolveSalesNotificationUrls() {
  return getSalesNotificationCacheUrls();
}

export function resolveProcurementUrls() {
  return [
    ...new Set([
      ...getPurchaseOrderCacheUrls(),
      ...getOrderAndSalespersonCacheUrls(),
      ...getOrderNotificationCacheUrls(),
    ]),
  ];
}

export function resolveTagUrls() {
  return getManageTagCacheUrls();
}

export function resolveManageFolderUrls({ event } = {}) {
  const scopes = [...getManageFolderCacheUrls(), ...getManageShareCacheUrls()];
  if (SOFT_DELETE_FOLDER_EVENTS.has(event?.event_type)) {
    scopes.push(...getManageTrashCacheUrls());
  }
  return [...new Set(scopes)];
}

export function resolveManageFileUrls({ event, payload = {} } = {}) {
  const nestedFile = payload.file || null;
  const folderIds = asArray(
    payload.folder_ids || payload.folder_id || nestedFile?.folder_id || nestedFile?.folderId
  );
  const scopes = [
    ...getManageFileCacheUrls(),
    ...getManageFolderDetailCacheUrls(null, folderIds),
  ];
  if (SOFT_DELETE_FILE_EVENTS.has(event?.event_type)) {
    scopes.push(...getManageTrashCacheUrls());
  }
  return [...new Set(scopes)];
}

export function resolveAdminOrderUrls() {
  return getManageOrderCacheUrls();
}

export function resolveSalesOrderUrls() {
  return getSalesOrderCacheUrls();
}

export function resolveV1FolderUrls({ event } = {}) {
  const scopes = [
    CACHE_SCOPES.V1_FOLDERS,
    ...getManageFolderCacheUrls(),
    ...getManageShareCacheUrls(),
  ];
  if (SOFT_DELETE_FOLDER_EVENTS.has(event?.event_type)) {
    scopes.push(...getManageTrashCacheUrls());
  }
  return [...new Set(scopes)];
}

export function resolveV1FileUrls({ event, payload = {} } = {}) {
  const folderIds = asArray(payload.folder_ids || payload.folder_id);
  const scopes = [
    CACHE_SCOPES.V1_FILES,
    ...getManageFileCacheUrls(),
    ...(folderIds.filter((id) => id && id !== 'root').length > 0
      ? [CACHE_SCOPES.V1_FOLDERS, CACHE_SCOPES.MANAGE_FOLDERS]
      : []),
  ];
  if (SOFT_DELETE_FILE_EVENTS.has(event?.event_type)) {
    scopes.push(...getManageTrashCacheUrls());
  }
  return [...new Set(scopes)];
}

export function resolveSpaceUrls() {
  return [...new Set([...getManageSpaceCacheUrls(), ...getSalesSpaceCacheUrls()])];
}

export async function resolveProductUrls({ db, event, payload = {} } = {}) {
  const productIds = asArray(payload.product_ids || payload.product_id || event?.aggregate_id);
  const scopes = new Set([
    CACHE_SCOPES.MANAGE_PRODUCTS,
    ...getSalesProductCacheUrls(),
    ...getInventoryDashboardCacheUrls(),
  ]);
  for (const scope of await collectProductSurfaceCacheUrls({ db, productIds })) {
    scopes.add(scope);
  }
  return [...scopes];
}

export async function resolveInventoryUrls({ db, event, payload = {} } = {}) {
  const productIds = await resolveInventoryAffectedProductIds(db, payload);
  const scopes = new Set([
    ...getPurchaseOrderCacheUrls(),
    ...getOrderAnalyticsCacheUrls(),
    ...getInventoryDashboardCacheUrls(),
    CACHE_SCOPES.MANAGE_PRODUCTS,
    ...getSalesProductCacheUrls(),
    ...(event?.event_type === 'stocktake_adjusted' ? getStocktakeCacheUrls() : []),
  ]);
  for (const scope of await collectProductSurfaceCacheUrls({ db, productIds })) {
    scopes.add(scope);
  }
  return [...scopes];
}

export async function resolvePurchaseOrderCostSurfaceUrls({ db, event, payload = {} } = {}) {
  const purchaseOrderId = resolvePurchaseOrderId(event, payload);
  const scopes = new Set([
    ...getPurchaseOrderCacheUrls(),
    ...getOrderAnalyticsCacheUrls(),
    ...getInventoryDashboardCacheUrls(),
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
    for (const scope of await collectProductSurfaceCacheUrls({ db, productIds })) {
      scopes.add(scope);
    }
  }

  return [...scopes];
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
