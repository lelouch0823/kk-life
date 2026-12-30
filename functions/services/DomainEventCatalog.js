/**
 * DomainEventCatalog — 领域事件单一真源目录
 *
 * 统一声明每个领域事件的版本、消费队列映射及受影响的统计投影范围（projectionScopes），
 * 供 DomainOutboxPublisher、OutboxReplayService、read-model-refresher 与 cache-consumer 共享，
 * 消除多处手工事件白名单漂移。
 */

const MANAGE_STATS_AND_DASHBOARD_PROJECTIONS = Object.freeze([
  'manage.stats',
  'manage.dashboard.overview',
]);
const DASHBOARD_ONLY_PROJECTIONS = Object.freeze(['manage.dashboard.overview']);

export const DOMAIN_EVENT_CATALOG = {
  order_created_by_admin: {
    version: 1,
    consumers: ['cache', 'notification', 'webhook'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_created_by_sales: {
    version: 1,
    consumers: ['cache', 'notification', 'webhook', 'emailNotify'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_updated_by_admin: {
    version: 1,
    consumers: ['cache', 'notification'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_updated_by_sales: {
    version: 1,
    consumers: ['cache', 'notification'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_status_changed_by_admin: {
    version: 1,
    consumers: ['cache', 'notification', 'emailNotify'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_status_changed_by_sales: {
    version: 1,
    consumers: ['cache', 'notification'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_comment_created_by_admin: {
    version: 1,
    consumers: ['cache', 'notification'],
  },
  order_comment_created_by_sales: {
    version: 1,
    consumers: ['cache', 'notification'],
  },
  order_deleted_by_admin: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_pending_reminder_due: {
    version: 1,
    consumers: ['notification'],
  },
  order_deadline_reminder_due: {
    version: 1,
    consumers: ['notification'],
  },
  order_read_by_admin: {
    version: 1,
    consumers: ['cache'],
  },
  order_read_by_sales: {
    version: 1,
    consumers: ['cache'],
  },
  order_line_fulfillment_updated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  preorder_visual_triage_requested: {
    version: 1,
    consumers: ['preorderVisualTriage'],
  },
  order_delivery_confirmed: {
    version: 1,
    consumers: ['cache', 'notification', 'emailNotify'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_return_created: {
    version: 1,
    consumers: ['cache', 'notification'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_return_restocked: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  purchase_order_created: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  purchase_order_created_from_orders: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  purchase_order_updated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  purchase_order_status_changed: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  purchase_order_item_created: {
    version: 1,
    consumers: ['cache'],
  },
  purchase_order_item_updated: {
    version: 1,
    consumers: ['cache'],
  },
  purchase_order_item_deleted: {
    version: 1,
    consumers: ['cache'],
  },
  purchase_order_cost_allocated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  purchase_receipt_recorded: {
    version: 1,
    consumers: ['cache', 'notification', 'webhook'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  inventory_received: {
    version: 1,
    consumers: ['audit', 'cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  stocktake_adjusted: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_procurement_progressed: {
    version: 1,
    consumers: ['cache', 'notification', 'webhook'],
  },
  order_procurement_shortage_closed: {
    version: 1,
    consumers: ['cache', 'notification', 'webhook'],
  },
  purchase_receipt_reversed: {
    version: 1,
    consumers: ['cache', 'notification', 'webhook'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  inventory_receipt_reversed: {
    version: 1,
    consumers: ['audit', 'cache', 'webhook'],
    projectionScopes: DASHBOARD_ONLY_PROJECTIONS,
  },
  order_procurement_reversed: {
    version: 1,
    consumers: ['cache', 'notification', 'webhook'],
  },
  customer_created: {
    version: 1,
    consumers: ['cache'],
  },
  customer_updated: {
    version: 1,
    consumers: ['cache'],
  },
  customer_deleted: {
    version: 1,
    consumers: ['cache'],
  },
  salesperson_created: {
    version: 1,
    consumers: ['cache'],
  },
  salesperson_updated: {
    version: 1,
    consumers: ['cache'],
  },
  salesperson_deleted: {
    version: 1,
    consumers: ['cache'],
  },
  salesperson_token_reset: {
    version: 1,
    consumers: ['cache'],
  },
  admin_notification_created: {
    version: 1,
    consumers: ['notification'],
  },
  notification_read_by_admin: {
    version: 1,
    consumers: ['cache'],
  },
  notification_read_by_sales: {
    version: 1,
    consumers: ['cache'],
  },
  tag_created: {
    version: 1,
    consumers: ['cache'],
  },
  tag_assigned_to_file: {
    version: 1,
    consumers: ['cache'],
  },
  tag_unassigned_from_file: {
    version: 1,
    consumers: ['cache'],
  },
  folder_created: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  folder_updated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  folder_deleted: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  file_created: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  file_updated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  file_deleted: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  file_batch_deleted: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  file_batch_moved: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  folder_share_updated: {
    version: 1,
    consumers: ['cache'],
  },
  file_uploaded: {
    version: 1,
    consumers: ['cache', 'webhook'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_folder_created: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_folder_updated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_folder_deleted: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_folder_share_updated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_file_created: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_file_updated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_file_deleted: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_file_batch_deleted: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  v1_file_batch_moved: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  space_created: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  space_updated: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  space_deleted: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  space_file_added: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  space_file_removed: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  space_file_reordered: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  space_subspace_created: {
    version: 1,
    consumers: ['cache'],
    projectionScopes: MANAGE_STATS_AND_DASHBOARD_PROJECTIONS,
  },
  product_created: {
    version: 1,
    consumers: ['cache', 'visualIndex'],
  },
  product_updated: {
    version: 1,
    consumers: ['cache', 'visualIndex'],
  },
  product_replaced: {
    version: 1,
    consumers: ['cache', 'visualIndex'],
  },
  product_archived: {
    version: 1,
    consumers: ['cache', 'visualIndex'],
  },
  product_batch_imported: {
    version: 1,
    consumers: ['cache', 'visualIndex'],
  },
  product_batch_active: {
    version: 1,
    consumers: ['cache', 'visualIndex'],
  },
  product_batch_archived: {
    version: 1,
    consumers: ['cache', 'visualIndex'],
  },
  product_dimension_created: {
    version: 1,
    consumers: ['cache'],
  },
  product_dimension_updated: {
    version: 1,
    consumers: ['cache'],
  },
  product_dimension_archived: {
    version: 1,
    consumers: ['cache'],
  },
  product_dimension_value_created: {
    version: 1,
    consumers: ['cache'],
  },
  product_dimension_value_archived: {
    version: 1,
    consumers: ['cache'],
  },
  product_dimension_value_restored: {
    version: 1,
    consumers: ['cache'],
  },
  // 变体图写入 variant_images 而非 products.images（visualIndex 仅索引 products.images），
  // 移除空转的 visualIndex 消费者映射，保留商品与销售端缓存失效。
  product_variant_image_created: {
    version: 1,
    consumers: ['cache'],
  },
  product_variant_image_sorted: {
    version: 1,
    consumers: ['cache'],
  },
  product_variant_image_primary_changed: {
    version: 1,
    consumers: ['cache'],
  },
  product_variant_image_deleted: {
    version: 1,
    consumers: ['cache'],
  },
};

export { toSafeEventActor, sanitizeDomainEventPayload } from './_shared/event-payload-sanitizer.js';

export function getDomainEventDefinition(eventType) {
  const normalizedEventType = String(eventType || '').trim();
  const definition = DOMAIN_EVENT_CATALOG[normalizedEventType];

  if (!definition) {
    throw new Error(`unknown domain event: ${normalizedEventType}`);
  }

  return definition;
}

export function getEventProjectionScopes(eventType) {
  const normalizedEventType = String(eventType || '').trim();
  const definition = DOMAIN_EVENT_CATALOG[normalizedEventType];
  return Array.isArray(definition?.projectionScopes) ? definition.projectionScopes : [];
}
