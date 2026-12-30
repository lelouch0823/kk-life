/**
 * 实体类型定义
 * 用于 Repository 层的数据模型
 */

// ==================== 标签 (Tag) ====================

/** 标签实体 */
export interface Tag {
  id: string;
  name: string;
  color: string | null;
  created_at: number;
}

/** 创建标签参数 */
export interface CreateTagData {
  id: string;
  name: string;
  color?: string;
  createdAt: number;
}

/** 标签分配参数 */
export interface AssignTagData {
  fileId: string;
  tagId: string;
  createdAt: number;
}

/** 标签搜索建议 */
export interface TagSuggestion {
  id: string;
  name: string;
  color: string | null;
}

// ==================== 客户 (Customer) ====================

/** 客户实体（与 customers 表真实列可空性对齐） */
export interface Customer {
  id: string;
  name: string;
  phone: string | null;
  company: string | null;
  email: string | null;
  address: string | null;
  tags: string[];
  remark: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  primary_store_id?: string | null;
}

/** 客户数据库原始行（customers 表，与 migrations/0001..0123 一致） */
export interface CustomerRow {
  id: string;
  name: string;
  company: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  tags: string | null;
  remark: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  primary_store_id: string | null;
}

/** 创建客户参数 */
export interface CreateCustomerData {
  name: string;
  phone?: string;
  company?: string;
  email?: string;
  address?: string;
  tags?: string[];
  remark?: string;
  createdBy?: string;
}

/** 更新客户参数 */
export interface UpdateCustomerData {
  name?: string;
  phone?: string;
  company?: string;
  email?: string;
  address?: string;
  tags?: string[];
  remark?: string;
}

/** 客户搜索建议 */
export interface CustomerSuggestion {
  id: string;
  name: string;
  phone: string | null;
  company: string | null;
}

/** 客户订单统计 */
export interface CustomerOrderStats {
  orderCount: number;
  firstOrderAt: number | null;
  lastOrderAt: number | null;
  recencyDays: number | null;
}

/** RFM 分段类型 */
export type RfmSegment = 'new' | 'vip' | 'active' | 'at-risk' | 'lost';

/** RFM 分段结果 */
export interface RfmSegmentData {
  orderCount: number;
  firstOrderAt: number | null;
  lastOrderAt: number | null;
  recencyDays: number | null;
  segment: RfmSegment;
}

/** 客户标签（对应 customer_tags 表真实列） */
export interface CustomerTag {
  id: number;
  customer_id: string;
  tag_name: string;
  created_at: number;
}

/** 沟通记录类型（与 0087 CHECK 约束一致） */
export type CommunicationType = 'note' | 'call' | 'email' | 'meeting' | 'wechat' | 'other';

/** 沟通记录数据库原始行（customer_communications 表） */
export interface CustomerCommunicationRow {
  id: string;
  customer_id: string;
  type: CommunicationType;
  content: string;
  created_at: number;
  created_by: string | null;
  store_id: string | null;
}

/** 沟通记录 */
export interface Communication {
  id: string;
  customer_id: string;
  type: CommunicationType;
  content: string;
  created_at: number;
  created_by: string | null;
  store_id?: string | null;
}

/** 常用商品 */
export interface FavoriteProduct {
  productId: string;
  productName: string;
  orderCount: number;
}

// ==================== 系统设置 (Settings) ====================

/** 系统设置行（SystemSettings 表，updatedAt 在 DB 中可空） */
export interface SettingRow {
  key: string;
  value: string;
  category: string;
  description: string | null;
  updatedAt: number | null;
}

/** 创建/更新设置参数 */
export interface UpsertSettingData {
  value: string;
  category?: string;
  description?: string;
}

// ==================== 门店、统一用户身份与 Scoped RBAC (0118..0119) ====================

/** 门店实体（stores 表，与 migrations/0118 一致） */
export interface StoreRow {
  id: string;
  code: string;
  name: string;
  region: string | null;
  address: string | null;
  phone: string | null;
  is_active: number;
  has_local_inventory: number;
  allow_cross_store_inventory_view: number | null;
  share_inventory_to_peers: number;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

/** 支持的全部角色枚举 */
export type MemberRole =
  | 'admin'
  | 'manager'
  | 'buyer'
  | 'store_manager'
  | 'sales'
  | 'viewer'
  | 'auditor'
  | 'user';

/** 统一用户实体（数据库原始行，与 migrations/0001..0124 一致） */
export interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  name: string | null;
  email: string | null;
  role: MemberRole | string | null;
  permissions: string | null;
  created_at: number;
  updated_at: number | null;
  token_version: number;
  phone: string | null;
  primary_store_id: string | null;
  store: string | null;
  is_active: number;
  must_change_password: number;
  wechat_openid: string | null;
  last_login_at: number | null;
  last_login_ip: string | null;
  last_login_device: string | null;
  is_owner: number;
}

/** Scoped RBAC 角色作用域授权行（user_role_assignments 表） */
export interface UserRoleAssignmentRow {
  id: string;
  user_id: string;
  role: MemberRole;
  scope_type: 'global' | 'store';
  scope_id: string;
  granted_by: string | null;
  created_at: number;
}

/** 全站统一有状态会话实体（user_sessions 表，Refresh 哈希 + 家族轮换） */
export interface UserSessionRow {
  id: string;
  family_id: string;
  user_id: string;
  refresh_token_hash: string;
  token_version: number;
  client_surface: string;
  device_label: string | null;
  user_agent: string | null;
  ip_address: string | null;
  expires_at: number;
  rotated_at: number | null;
  revoked_at: number | null;
  revoke_reason: string | null;
  last_used_at: number;
  created_at: number;
  replaced_by_session_id: string | null;
}

/** 商品分类实体（数据库原始行，与 migrations/0085..0111 一致，同父级下 name 唯一） */
export interface CategoryRow {
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  created_at: number;
}

/** 批量设置参数 */
export interface BatchSettingData {
  key: string;
  value: string;
  category?: string;
  description?: string;
}

/** 分组设置结果 */
export type GroupedSettings = Record<string, Record<string, string>>;

// ==================== 商品 (Product) ====================

/** 商品状态（由 product_projection.active_variant_count 派生，products 表本身不含 status 列） */
export type ProductStatus = 'active' | 'archived';

/** 商品货币 */
export type ProductCurrency = 'CNY' | 'USD' | 'EUR' | 'GBP' | 'JPY';

/** 商品实体（数据库原始行，与 migrations/0043..0117 一致） */
export interface ProductRow {
  id: string;
  name: string;
  spu: string | null;
  product_code: string | null;
  slug: string | null;
  category: string | null;
  brand: string | null;
  series: string | null;
  currency: string | null;
  description: string | null;
  images: string | null;
  specifications: string | null;
  options: string | null;
  created_at: number;
  updated_at: number;
}

/** 商品实体（解析与投影聚合后） */
export interface Product extends Omit<ProductRow, 'images' | 'specifications' | 'options'> {
  images: string[];
  specifications: Record<string, unknown>;
  options: unknown[];
  status?: ProductStatus;
  price?: number;
  cost_price?: number;
  stock_quantity?: number;
  available_quantity?: number;
  alert_threshold?: number;
}

/** 创建商品参数 */
export interface CreateProductData {
  name: string;
  spu?: string;
  slug?: string;
  category?: string;
  brand?: string;
  series?: string;
  currency?: string;
  description?: string;
  images?: string[];
  specifications?: Record<string, unknown>;
  options?: unknown[];
  status?: ProductStatus;
}

/** 更新商品参数 */
export interface UpdateProductData {
  name?: string;
  spu?: string;
  slug?: string;
  category?: string;
  brand?: string;
  series?: string;
  currency?: string;
  description?: string;
  images?: string[];
  specifications?: Record<string, unknown>;
  options?: unknown[];
  status?: ProductStatus;
}

/** 商品搜索过滤器 */
export interface ProductFilters {
  status?: ProductStatus;
  category?: string;
  brand?: string;
  search?: string;
  hasStock?: 'in_stock' | 'out_of_stock';
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

/** 商品搜索结果 */
export interface ProductSearchResult {
  items: Product[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  filters: {
    brands: string[];
    categories: string[];
  };
}

/** 商品搜索建议 */
export interface ProductSuggestion {
  id: string;
  name: string;
  brand: string;
  spu: string;
}

/** 批量创建结果 */
export interface BatchCreateResult {
  success: boolean;
  count: number;
  errors: Array<{ spu?: string; error: string }>;
}

/** 更新结果元数据 */
export interface UpdateResultMeta {
  success: boolean;
  changes: number;
  error?: string;
}

// ==================== 商品规格 (ProductVariant) ====================

/** 商品规格状态 */
export type VariantStatus = 'active' | 'archived';

/** 变体上游查货编码映射状态 */
export type VariantUpstreamCodeStatus = 'active' | 'archived';

/** 变体上游查货编码映射行（与 migrations/0109 一致） */
export interface VariantUpstreamCodeRow {
  id: string;
  product_id: string;
  variant_id: string;
  system_code: string;
  supplier_code: string | null;
  system_code_norm: string;
  supplier_code_norm: string | null;
  supplier_name: string | null;
  year: string | null;
  currency: string | null;
  purchase_price: number | null;
  standard_price: number | null;
  is_primary: number;
  sort_order: number;
  status: VariantUpstreamCodeStatus;
  remark: string | null;
  created_at: number;
  updated_at: number;
}

/** 创建/同步变体上游查货编码参数 */
export interface VariantUpstreamCodeInput {
  id?: string;
  system_code: string;
  supplier_code?: string | null;
  supplier_name?: string | null;
  year?: string | null;
  currency?: string | null;
  purchase_price?: number | null;
  standard_price?: number | null;
  is_primary?: boolean | number;
  sort_order?: number;
  status?: VariantUpstreamCodeStatus;
  remark?: string | null;
}

/** 商品规格行（数据库原始行，与 migrations/0037..0117 一致） */
export interface ProductVariantRow {
  id: string;
  product_id: string;
  sku: string;
  variant_code: string | null;
  price: number | null;
  cost_price: number | null;
  stock_quantity: number | null;
  alert_threshold: number | null;
  moq: number;
  pack_size: number;
  order_step: number;
  suggested_purchase_price: number;
  options_values: string | null;
  variant_signature: string | null;
  image_id: string | null;
  status: VariantStatus | null;
  barcode: string | null;
  supplier_sku: string | null;
  created_at: number;
  updated_at: number;
}

/** 商品规格（含库存信息） */
export interface ProductVariant extends Omit<ProductVariantRow, 'options_values'> {
  options_values: Record<string, unknown>;
  on_hand?: number;
  reserved?: number;
  available_quantity?: number;
  upstream_codes?: VariantUpstreamCodeRow[];
}

/** 创建商品规格参数 */
export interface CreateVariantData {
  id?: string;
  sku?: string;
  price?: number;
  cost_price?: number | null;
  stock_quantity?: number;
  alert_threshold?: number;
  options_values?: Record<string, unknown>;
  image_id?: string | null;
  status?: VariantStatus;
  barcode?: string | null;
  supplier_sku?: string | null;
  upstream_codes?: VariantUpstreamCodeInput[];
}

/** 商品规格搜索过滤器 (AI) */
export interface VariantAISearchFilters {
  status?: VariantStatus;
  productId?: string;
  brand?: string;
  category?: string;
  search?: string;
  limit?: number;
}

/** 商品规格审计事件 */
export interface VariantAuditEvent {
  variant_id: string;
  product_id: string;
  action: 'variant_created' | 'variant_updated' | 'variant_archived';
  changes: {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
  };
}

/** 同步规格计划 */
export interface SyncVariantPlan {
  id?: string;
  sku?: string;
  price?: number;
  cost_price?: number | null;
  stock_quantity?: number;
  alert_threshold?: number;
  options_values?: Record<string, unknown>;
  image_id?: string | null;
  status?: VariantStatus;
  barcode?: string | null;
  supplier_sku?: string | null;
  upstream_codes?: VariantUpstreamCodeInput[];
}

/** 同步规格结果（带统计扩展） */
export interface SyncVariantResult extends Array<Record<string, unknown>> {
  createdCount?: number;
  updatedCount?: number;
  archivedCount?: number;
  reactivatedCount?: number;
  deletedCount?: number;
}

/** 批量同步导入计划 */
export interface BulkSyncImportPlan {
  itemKey?: string;
  productId: string;
  variantsToSync: SyncVariantPlan[];
  existingVariants?: Record<string, unknown>[];
  fallbackStats?: {
    createdCount?: number;
    updatedCount?: number;
    archivedCount?: number;
    reactivatedCount?: number;
  };
}

/** 批量同步导入结果 */
export interface BulkSyncResult {
  successes: Array<{
    itemKey?: string;
    productId: string;
    stats: {
      createdCount: number;
      updatedCount: number;
      archivedCount: number;
      reactivatedCount: number;
    };
    variants: SyncVariantResult;
  }>;
  failures: Array<{
    itemKey?: string;
    productId: string | null;
    error: unknown;
  }>;
}

/** 批量创建商品规格结果 */
export interface VariantCreateBatchResult {
  id: string;
  sku: string;
  variant_code: string;
  product_id: string;
  stock_quantity: number;
  on_hand: number;
  reserved: number;
  available_quantity: number;
  options_values: Record<string, unknown>;
  created_at: number;
  updated_at: number;
  [key: string]: unknown;
}

// ==================== 销售人员 (Salesperson) ====================

/** 销售人员实体（外键锚点与单向投影表，与 migrations/0009..0118 一致） */
export interface SalespersonRow {
  id: string;
  name: string;
  store: string | null;
  phone: string | null;
  access_token: string;
  password_hash: string;
  plain_password: string | null;
  is_active: number | null;
  wechat_openid: string | null;
  last_login_at: number | null;
  last_login_ip: string | null;
  last_login_device: string | null;
  token_version: number;
  user_id: string | null;
  store_id: string | null;
  created_at: number;
  updated_at: number;
}

/** 销售端有状态会话实体（Refresh 哈希 + 家族轮换） */
export interface SalesSessionRow {
  id: string;
  family_id: string;
  salesperson_id: string;
  refresh_token_hash: string;
  token_version: number;
  device_label: string | null;
  user_agent: string | null;
  ip_address: string | null;
  expires_at: number;
  rotated_at: number | null;
  revoked_at: number | null;
  revoke_reason: string | null;
  last_used_at: number;
  created_at: number;
  replaced_by_session_id: string | null;
}

/** 创建销售人员参数 */
export interface CreateSalespersonData {
  name: string;
  store?: string;
  phone?: string;
  password: string;
}

/** 更新销售人员参数 */
export interface UpdateSalespersonData {
  name?: string;
  store?: string;
  phone?: string;
  password?: string;
  isActive?: boolean;
}

/** 销售人员排行榜项 */
export interface SalespersonRankingItem {
  id: string;
  name: string;
  store: string | null;
  order_count: number;
  avg_monthly: number;
}

/** 销售人员列表分页参数 */
export interface SalespersonListParams {
  page?: number;
  limit?: number;
  search?: string;
}

// ==================== 通知 (Notification) ====================

/** 通知类型 */
export type NotificationType = 'system' | 'order' | 'deadline' | string;

/** 通知接收方 */
export type NotificationReceiver = 'admin' | 'sales';

/** 通知实体（数据库行，与 notifications 表真实列可空性对齐） */
export interface NotificationRow {
  id: string;
  type: NotificationType;
  title: string;
  content: string | null;
  link: string | null;
  is_read: number | null;
  receiver: NotificationReceiver | null;
  salesperson_id: string | null;
  order_id: string | null;
  metadata: string | null;
  source_consumer: string | null;
  source_event_id: string | null;
  dedupe_key: string | null;
  created_at: number;
}

/** 创建通知参数 */
export interface CreateNotificationData {
  type: NotificationType;
  title: string;
  content?: string;
  link?: string;
  receiver: NotificationReceiver;
  salespersonId?: string | null;
  orderId?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** 领域事件通知参数 */
export interface DomainEventNotificationData extends CreateNotificationData {
  sourceConsumer: string;
  sourceEventId?: string;
  dedupeKey: string;
}

/** 通知映射后结果 */
export interface NotificationItem {
  id: string;
  type: NotificationType;
  title: string;
  content: string;
  link: string;
  is_read: number;
  receiver: NotificationReceiver;
  orderId: string | null;
  metadata: Record<string, unknown> | null;
  created_at: number;
}

/** 通知列表结果 */
export interface NotificationListResult {
  list: NotificationItem[];
  unreadCount: number;
}

/** 通知轮询结果 */
export interface NotificationPollResult {
  unreadCount: number;
  latestId: string | null;
  newNotifications: NotificationItem[];
}

/** 创建通知结果 */
export interface CreateNotificationResult {
  id: string;
}

/** 领域事件通知结果 */
export interface DomainEventResult {
  id: string;
  created: boolean;
}

// ==================== 共享空间 (Space) ====================

/** 共享空间分享模式 */
export type SpaceShareMode = 'none' | 'all' | 'selected';

/** 共享空间实体 */
export interface SpaceRow {
  id: string;
  parent_id: string | null;
  name: string;
  description: string | null;
  is_public: number | null;
  password: string | null;
  share_token: string | null;
  expires_at: number | null;
  template: string | null;
  template_data: string | null;
  share_mode: SpaceShareMode | null;
  product_id: string | null;
  variant_id: string | null;
  cover_file_id: string | null;
  view_count: number | null;
  download_count: number | null;
  sort_order: number | null;
  created_at: number;
  updated_at: number;
}

/** 创建空间参数 */
export interface CreateSpaceData {
  id: string;
  name: string;
  description?: string | null;
  isPublic: boolean;
  password?: string | null;
  shareToken?: string | null;
  expiresAt?: number | null;
  template?: string | null;
  templateData?: string | null;
  shareMode?: SpaceShareMode;
  productId?: string | null;
  variantId?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 创建子空间参数 */
export interface CreateSubspaceData extends CreateSpaceData {
  parentId: string;
}

/** 空间统计信息 */
export interface SpaceStats {
  viewCount: number;
  downloadCount: number;
  fileCount: number;
  totalSize: number;
  trendData: Array<{ date: string; count: number }>;
}

/** 空间及其文件 */
export interface SpaceWithFiles {
  space: Record<string, unknown>;
  files: Record<string, unknown>[];
}

// ==================== 以图搜图实体类型 ====================

export type VisualEmbeddingStatus = 'pending' | 'ready' | 'failed' | 'deleted';

/** 商品图像量化向量明细 */
export interface ProductImageEmbedding {
  file_id: string;
  product_id: string;
  is_primary: number;
  content_hash: string;
  model_id: string;
  dimensions: number;
  vector_int8: Uint8Array | ArrayBuffer | null;
  status: VisualEmbeddingStatus;
  error_message: string | null;
  retry_count: number;
  updated_at: number;
  leased_by: string | null;
  lease_until: number | null;
}

/** R2 二进制检索快照元数据 */
export interface VisualSearchSnapshot {
  snapshot_id: string;
  r2_key: string;
  model_id: string;
  dimensions: number;
  vector_count: number;
  byte_size: number;
  is_active: number;
  created_at: number;
  content_fingerprint: string | null;
}

/** 以图搜图配额防超额账本 */
export interface VisualSearchQuota {
  quota_key: string;
  scope: 'online' | 'backfill' | 'total';
  used_calls: number;
  used_neurons_est: number;
  warned_80pct: number;
  updated_at: number;
}

// ==================== 订单、履约与收付款 (Orders & Payments, 0001..0117) ====================

export interface OrderRow {
  id: string;
  order_no: string;
  salesperson_id: string;
  customer_id: string | null;
  product_id: string | null;
  variant_id: string | null;
  quantity: number | null;
  original_data: string;
  current_data: string;
  status: string | null;
  procurement_status: string;
  fulfillment_status: string;
  delivery_status: string;
  delivered_at: number | null;
  delivered_by: string | null;
  delivery_note: string;
  main_image_id: string | null;
  has_new_feedback: number | null;
  unread_by_admin: number | null;
  unread_by_sales: number | null;
  created_at: number;
  updated_at: number;
  summary_name: string | null;
  summary_brand: string | null;
  summary_sku: string | null;
  deadline_date: string | null;
  archived_at: number | null;
  archived_by: string | null;
  store_id: string | null;
  store_name_snapshot: string | null;
}

export interface OrderLineRow {
  id: string;
  order_id: string;
  product_id: string | null;
  variant_id: string | null;
  snapshot_name: string;
  snapshot_sku: string | null;
  snapshot_specs: string | null;
  snapshot_image: string | null;
  ordered_qty: number;
  procured_qty: number;
  received_qty: number;
  reserved_qty: number;
  shipped_qty: number;
  cancelled_qty: number;
  display_status: string;
  created_at: number;
  updated_at: number;
  unit_price: number | null;
}

export interface OrderReturnRow {
  id: string;
  order_id: string;
  order_line_id: string;
  variant_id: string | null;
  quantity: number;
  status: string;
  reason: string | null;
  note: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface OrderShipmentRow {
  id: string;
  order_id: string;
  order_line_id: string;
  variant_id: string | null;
  action_type: string;
  quantity: number;
  note: string;
  created_by: string | null;
  created_at: number;
}

export interface OrderSummaryProjectionRow {
  order_id: string;
  snapshot_name: string | null;
  display_status: string | null;
  ordered_qty: number;
  procured_qty: number;
  received_qty: number;
  shipped_qty: number;
  returned_qty: number;
  cancelled_qty: number;
  effective_delivery_status: string;
  updated_at: number;
}

export interface OrderPayloadRow {
  order_id: string;
  original_data: string;
  current_data: string;
  created_at: number;
  updated_at: number;
}

export type PaymentType = 'payment' | 'refund';
export type PaymentMethod = 'cash' | 'bank' | 'wechat' | 'alipay' | 'other';

export interface PaymentRow {
  id: string;
  order_id: string;
  amount: number;
  type: PaymentType;
  method: PaymentMethod;
  reference_no: string | null;
  notes: string | null;
  received_at: number;
  created_by: string | null;
}

// ==================== 采购、库存与盘点 (Procurement, Inventory & Stocktake) ====================

export interface PurchaseOrderRow {
  id: string;
  po_no: string;
  status: string | null;
  estimated_shipping_cost: number | null;
  estimated_tariff_cost: number | null;
  actual_shipping_cost: number | null;
  actual_tariff_cost: number | null;
  currency: string | null;
  allocation_method: string | null;
  remark: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  cost_allocation_version: number;
}

export interface PurchaseOrderItemRow {
  id: string;
  po_id: string;
  product_id: string;
  pre_order_id: string | null;
  quantity: number | null;
  unit_cost: number | null;
  allocated_freight: number | null;
  allocated_tariff: number | null;
  created_at: number;
  variant_id: string | null;
  received_qty: number;
  cancelled_qty: number;
  display_status: string;
  snapshot_name: string | null;
  snapshot_sku: string | null;
  snapshot_specs: string | null;
  snapshot_image: string | null;
  order_line_id: string | null;
  settled_landed_cost: number | null;
}

export interface PurchaseReceiptRow {
  id: string;
  purchase_order_id: string;
  purchase_order_item_id: string | null;
  product_id: string | null;
  variant_id: string | null;
  receipt_no: string | null;
  received_qty: number;
  note: string | null;
  received_at: number;
  created_at: number;
  updated_at: number;
  order_line_id: string | null;
}

export interface InventoryBalanceRow {
  variant_id: string;
  on_hand: number;
  reserved: number;
  available: number;
  updated_at: number;
}

export interface InventoryEventRow {
  id: string;
  variant_id: string | null;
  order_line_id: string | null;
  purchase_receipt_id: string | null;
  event_type: string;
  quantity_delta: number;
  source_type: string | null;
  source_id: string | null;
  metadata: string | null;
  occurred_at: number;
  created_at: number;
}

export interface InventoryLedgerRow {
  id: string;
  variant_id: string;
  event_type: string;
  quantity_delta: number;
  reference_type: string | null;
  reference_id: string | null;
  occurred_at: number;
  metadata: string | null;
  created_at: number;
}

export interface StocktakeRow {
  id: string;
  status: string;
  notes: string | null;
  created_at: number;
  completed_at: number | null;
  created_by: string | null;
  adjusting_at: number | null;
}

export type StocktakeItemResolutionStatus = 'pending' | 'adjusted' | 'skipped_missing_variant' | string;

export interface StocktakeItemRow {
  id: string;
  stocktake_id: string;
  variant_id: string;
  system_qty: number;
  actual_qty: number | null;
  difference: number | null;
  notes: string | null;
  adjusted_at: number | null;
  counted_at: number | null;
  resolution_status: StocktakeItemResolutionStatus;
}

// ==================== 文件、目录、CAS、相册与变体图 (Files & Storage) ====================

export interface FileRow {
  id: string;
  folder_id: string | null;
  name: string;
  original_name: string | null;
  size: number | null;
  mime_type: string | null;
  storage_key: string;
  created_at: number;
  is_public: number | null;
  created_by: string | null;
  updated_at: number | null;
  width: number | null;
  height: number | null;
  blurhash: string | null;
  content_hash: string | null;
  original_hash: string | null;
  status: string | null;
  is_deleted: number | null;
  deleted_at: number | null;
}

export interface FolderRow {
  id: string;
  parent_id: string | null;
  name: string;
  description: string | null;
  share_token: string | null;
  is_public: number | null;
  password: string | null;
  created_at: number;
  updated_at: number;
  share_expires_at: number | null;
  created_by: string | null;
  is_system: number | null;
  is_deleted: number | null;
  deleted_at: number | null;
}

export interface BlobRow {
  content_hash: string;
  size: number;
  mime_type: string | null;
  ref_count: number | null;
  created_at: number;
  gc_eligible_at: number | null;
  storage_key: string | null;
  gc_state: 'active' | 'pending_gc' | 'deleting' | string;
  gc_lease_until: number | null;
  gc_token: string | null;
}

export interface AlbumRow {
  id: string;
  name: string;
  description: string | null;
  share_token: string | null;
  is_public: number | null;
  cover_file_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface VariantImageRow {
  id: string;
  variant_id: string;
  image_id: string;
  sort_order: number;
  is_primary: number;
  created_at: number;
  updated_at: number;
}

export interface PriceRuleRow {
  id: string;
  variant_id: string;
  price_type: string;
  price: number;
  valid_from: number | null;
  valid_to: number | null;
  created_at: number;
  updated_at: number;
}

// ==================== OAuth2、Outbox、幂等、审计、Webhook 与 ERP ====================

export interface OAuthClientRow {
  id: string;
  client_id: string;
  client_secret: string;
  name: string;
  description: string | null;
  redirect_uris: string;
  grant_types: string;
  scopes: string;
  enabled: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface OAuthTokenRow {
  id: string;
  access_token: string;
  refresh_token: string | null;
  client_id: string;
  user_id: string;
  scopes: string;
  expires_at: number;
  refresh_expires_at: number | null;
  revoked: number;
  created_at: number;
  revoked_at: number | null;
  family_id: string | null;
}

export interface OAuthAuthorizationCodeRow {
  id: string;
  code: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  scopes: string;
  expires_at: number;
  used: number;
  created_at: number;
}

export interface DomainOutboxRow {
  id: string;
  command_id: string;
  sequence_in_command: number;
  event_type: string;
  event_version: number;
  aggregate_type: string;
  aggregate_id: string;
  correlation_id: string;
  causation_id: string | null;
  idempotency_key: string;
  payload_json: string;
  occurred_at: number;
  created_at: number;
}

export interface OutboxConsumerJobRow {
  id: string;
  consumer_name: string;
  event_id: string;
  status: string;
  attempt_count: number;
  available_at: number;
  leased_by: string | null;
  leased_until: number | null;
  last_error: string | null;
  processed_at: number | null;
  created_at: number;
  updated_at: number;
  lease_epoch: number;
}

export interface CommandIdempotencyRow {
  id: string;
  command_type: string;
  scope_key: string;
  idempotency_key: string;
  command_id: string;
  request_fingerprint: string;
  response_json: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface EmailDeliveryLogRow {
  event_id: string;
  recipient: string | null;
  status: string;
  created_at: number;
  leased_until: number | null;
  attempt_count: number;
  last_error: string | null;
  updated_at: number | null;
}

export interface AuditLogRow {
  id: string;
  user_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  payload: string | null;
  ip_address: string | null;
  created_at: number;
  actor_type: string | null;
  actor_id: string | null;
  actor_name: string | null;
  actor_role: string | null;
  source_app: string | null;
  request_id: string | null;
  trace_id: string | null;
  domain: string | null;
  result: string | null;
  severity: string | null;
  target_label: string | null;
  summary: string | null;
  changes_json: string | null;
  metadata_json: string | null;
  user_agent: string | null;
}

export interface WebhookRow {
  id: string;
  url: string;
  events: string | null;
  secret: string | null;
  headers: string | null;
  enabled: number | null;
  created_by: string | null;
  created_at: number;
  updated_by: string | null;
  updated_at: number | null;
}

export interface WebhookLogRow {
  id: string;
  webhook_id: string;
  event: string;
  payload: string | null;
  status_code: number | null;
  response: string | null;
  duration_ms: number | null;
  success: number | null;
  created_at: number;
  event_id: string | null;
  delivery_key: string | null;
  attempt_number: number | null;
  classification: string | null;
  next_retry_at: number | null;
}

export interface ErpConnectionRow {
  id: string;
  name: string;
  adapter_type: string;
  base_url: string;
  auth_type: string;
  credentials: string;
  config: string;
  sync_direction: string;
  enabled: number;
  last_sync_at: number | null;
  last_sync_status: string | null;
  last_error: string | null;
  created_by: string | null;
  created_at: number;
  updated_by: string | null;
  updated_at: number;
}

export interface ErpEntityMappingRow {
  id: string;
  connection_id: string;
  entity_type: string;
  local_id: string;
  erp_id: string;
  erp_code: string | null;
  last_synced_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface ErpSyncLogRow {
  id: string;
  connection_id: string;
  entity_type: string;
  entity_id: string | null;
  erp_id: string | null;
  direction: string;
  action: string;
  status: string;
  request_payload: string | null;
  response_payload: string | null;
  error_message: string | null;
  retry_count: number;
  created_at: number;
  completed_at: number | null;
}

export interface ProcurementIntelSourceRow {
  id: string;
  product_id: string | null;
  brand: string | null;
  name: string;
  url: string;
  language: string;
  is_enabled: number;
  sort_order: number;
  notes: string | null;
  created_at: number;
  updated_at: number;
}

export interface StoreInventoryBalanceRow {
  store_id: string;
  variant_id: string;
  on_hand: number;
  updated_at: number;
}

export interface PreorderVisualTriageResultRow {
  id: string;
  order_id: string;
  order_line_id: string;
  image_file_id: string | null;
  content_hash: string;
  confidence_tier: string;
  recommended_action: string;
  top_score: number;
  candidates_json: string;
  clues_json: string;
  status: string;
  trigger_event_id: string | null;
  run_seq: number;
  attempt_count: number;
  error_message: string | null;
  reviewed_by: string | null;
  reviewed_at: number | null;
  review_note: string | null;
  resolved_product_id: string | null;
  resolved_variant_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface StoreInventoryTransferRow {
  id: string;
  transfer_no: string;
  from_store_id: string;
  to_store_id: string;
  variant_id: string;
  quantity: number;
  status: 'requested' | 'approved' | 'in_transit' | 'received' | 'cancelled';
  note: string | null;
  requested_by: string | null;
  approved_by: string | null;
  dispatched_by: string | null;
  received_by: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  created_at: number;
  updated_at: number;
  dispatched_at: number | null;
  received_at: number | null;
  cancelled_at: number | null;
}

export interface SalesFavoriteRow {
  id: string;
  salesperson_id: string;
  product_id: string;
  created_at: number;
  updated_at: number;
}

// ==================== 核心扩展表与 0123 SOTA 加固表 ====================

export interface ApiKeyRow {
  id: string;
  key_value: string;
  name: string | null;
  permissions: string | null;
  created_at: number;
  expires_at: number | null;
  disabled: number | null;
  key_hash: string | null;
  scope_type: 'global' | 'store' | string;
  scope_id: string;
}

export interface LoginLockoutRow {
  lock_key: string;
  attempts: number;
  window_expires_at: number;
  locked_until: number;
  updated_at: number;
}

export type StoreInventoryLedgerEventType =
  | 'manual_set'
  | 'manual_delta'
  | 'transfer_dispatch'
  | 'transfer_receive'
  | 'transfer_cancel_restock';

export interface StoreInventoryLedgerRow {
  id: string;
  store_id: string;
  variant_id: string;
  event_type: StoreInventoryLedgerEventType;
  quantity_delta: number;
  balance_after: number;
  reference_type: string | null;
  reference_id: string | null;
  actor_id: string | null;
  note: string | null;
  created_at: number;
}

export type WebhookDeliveryStatus =
  | 'pending'
  | 'in_flight'
  | 'retry_wait'
  | 'delivered'
  | 'terminal_failed'
  | 'dead_letter';

export interface WebhookDeliveryRow {
  event_id: string;
  webhook_id: string;
  delivery_key: string;
  status: WebhookDeliveryStatus;
  attempt_count: number;
  leased_by: string | null;
  leased_until: number | null;
  next_retry_at: number | null;
  last_status_code: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface WebhookEventSubscriptionRow {
  webhook_id: string;
  event_type: string;
  created_at: number;
}

export interface AiActionSessionRow {
  id: string;
  user_id: string;
  action_type: string;
  entity_type: string;
  status: string;
  slots_json: string;
  preview_json: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
  version: number;
  lease_until: number | null;
  idempotency_key: string | null;
  actor_scope_hash: string | null;
  effect_status: 'none' | 'pending' | 'completed' | string;
}

export type AiRateLimitBucketType = 'rpm' | 'tpd' | 'image_rpm';

export interface AiRateLimitBucketRow {
  identity: string;
  bucket_type: AiRateLimitBucketType;
  bucket_key: string;
  used: number;
  expires_at: number;
  updated_at: number;
}

export interface OrderLineAllocationRow {
  id: string;
  order_line_id: string;
  variant_id: string | null;
  inventory_event_id: string | null;
  allocated_qty: number;
  released_qty: number;
  status: string;
  allocated_at: number;
  released_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface OrderTimelineRow {
  id: string;
  order_id: string;
  action_type: string;
  actor_type: string;
  actor_id: string | null;
  actor_name: string | null;
  field_name: string | null;
  old_value: string | null;
  new_value: string | null;
  reason: string | null;
  comment: string | null;
  created_at: number;
}

export interface ProductProjectionRow {
  product_id: string;
  min_price: number | null;
  min_cost_price: number | null;
  total_stock: number | null;
  total_available: number | null;
  min_alert_threshold: number | null;
  active_variant_count: number | null;
  updated_at: number;
  is_boutique_vm: number;
  recommended_weight: number;
}

export interface PurchaseReceiptReversalRow {
  id: string;
  original_receipt_id: string;
  purchase_order_id: string;
  purchase_order_item_id: string | null;
  reversal_qty: number;
  reason: string | null;
  command_id: string;
  correlation_id: string;
  created_at: number;
}

export interface OutboxRuntimeStateRow {
  scope: string;
  lease_token: string;
  leased_by: string;
  leased_until: number;
  last_started_at: number;
  last_finished_at: number | null;
  last_claimed_count: number;
  last_published_count: number;
  last_failed_count: number;
  last_backlog_count: number | null;
  last_round_count: number;
  updated_at: number;
}

export interface OutboxReplayRunRow {
  id: string;
  scope_type: string;
  scope_id: string;
  consumer_name: string | null;
  dry_run: number;
  status: string;
  requested_by: string | null;
  summary_json: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface SystemStatsProjectionRow {
  scope: string;
  payload_json: string;
  updated_at: number;
}

export interface VariantDemandProjectionRow {
  variant_id: string;
  confirmed_qty: number;
  production_qty: number;
  shipping_qty: number;
  arrived_qty: number;
  total_demand: number;
  order_count: number;
  order_ids: string | null;
  updated_at: number;
}

export interface VariantSnapshotProjectionRow {
  variant_id: string;
  product_id: string | null;
  snapshot_name: string | null;
  snapshot_sku: string | null;
  snapshot_brand: string | null;
  snapshot_category: string | null;
  current_brand: string | null;
  original_brand: string | null;
  current_category: string | null;
  original_category: string | null;
  snapshot_specs: string | null;
  snapshot_image: string | null;
  updated_at: number;
}

// ==================== 关联表、观测表、维度表与 0129 台账表 (0001..0130 全表覆盖) ====================

export interface AiRequestSpanRow {
  id: string;
  request_id: string;
  span_type: string;
  status: string | null;
  detail: string | null;
  duration_ms: number | null;
  created_at: number;
}

export interface AiRequestTraceRow {
  request_id: string;
  trace_id: string;
  user_id: string | null;
  route_type: string | null;
  model: string | null;
  retry_count: number | null;
  tool_rounds: number | null;
  quota_decision: string | null;
  safety_decision: string | null;
  final_status: string | null;
  cancellation_reason: string | null;
  created_at: number;
}

export interface AiRequestUsageDailyRow {
  usage_date: string;
  user_id: string;
  request_count: number | null;
  estimated_tokens: number | null;
}

export interface AlbumFileRow {
  album_id: string;
  file_id: string;
  sort_order: number | null;
}

export interface ErpWebhookEventRow {
  id: string;
  connection_id: string;
  event_key: string;
  created_at: number;
}

export interface FileTagRow {
  file_id: string;
  tag_id: string;
  created_at: number;
}

export interface OrderFileRow {
  id: string;
  order_id: string;
  file_id: string;
  section: string | null;
  sort_order: number | null;
  added_at: number;
}

export interface OrderLineReservationRow {
  order_line_id: string;
  order_id: string;
  variant_id: string;
  held_qty: number;
  version: number;
  updated_at: number;
}

export interface ProductCategoryRow {
  product_id: string;
  category_id: string;
}

export interface ProductDimensionRow {
  id: string;
  product_id: string;
  name: string;
  status: 'active' | 'archived' | string;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

export interface ProductDimensionValueRow {
  id: string;
  dimension_id: string;
  value: string;
  status: 'active' | 'archived' | string;
  sort_order: number;
  created_at: number;
  updated_at: number;
  meta: string | null;
}

export interface ProductDimensionAliasRow {
  id: string;
  dimension_id: string;
  from_name: string;
  to_name: string;
  created_at: number;
}

export interface PurchaseOrderCostAllocationRow {
  id: string;
  purchase_order_id: string;
  po_item_id: string;
  variant_id: string;
  target_version: number;
  prev_landed_cost: number;
  next_landed_cost: number;
  applied_at: number | null;
  created_at: number;
}

export interface SpaceAccessLogRow {
  id: string;
  space_id: string;
  ip_address: string | null;
  user_agent: string | null;
  referrer: string | null;
  accessed_at: number;
}

export interface SpaceFileRow {
  id: string;
  space_id: string;
  file_id: string;
  section: string | null;
  sort_order: number | null;
  added_at: number;
}

export interface SpaceSalespersonShareRow {
  space_id: string;
  salesperson_id: string;
  shared_at: number;
}

export interface StorageMirrorRow {
  file_id: string;
  provider: string;
  provider_file_id: string | null;
  status: 'pending' | 'synced' | 'failed' | string | null;
  error: string | null;
  synced_at: number | null;
}

export interface VariantAuditLogRow {
  id: string;
  variant_id: string;
  product_id: string;
  actor_type: string;
  actor_id: string | null;
  action: string;
  changes_json: string;
  created_at: number;
}

/**
 * 全库现役基表 -> Row 接口单一真源映射表（受 init-database-bootstrap-consistency 自动化门禁强制校验）
 * 新增、修改或删除迁移表时必须同步维护本映射与对应 Row 接口。
 */
export interface DatabaseTableRowMap {
  SystemSettings: SettingRow;
  ai_action_sessions: AiActionSessionRow;
  ai_rate_limit_buckets: AiRateLimitBucketRow;
  ai_request_spans: AiRequestSpanRow;
  ai_request_traces: AiRequestTraceRow;
  ai_request_usage_daily: AiRequestUsageDailyRow;
  album_files: AlbumFileRow;
  albums: AlbumRow;
  api_keys: ApiKeyRow;
  audit_logs: AuditLogRow;
  blobs: BlobRow;
  categories: CategoryRow;
  command_idempotency: CommandIdempotencyRow;
  customer_communications: CustomerCommunicationRow;
  customer_tags: CustomerTag;
  customers: CustomerRow;
  domain_outbox: DomainOutboxRow;
  email_delivery_logs: EmailDeliveryLogRow;
  erp_connections: ErpConnectionRow;
  erp_entity_mappings: ErpEntityMappingRow;
  erp_sync_logs: ErpSyncLogRow;
  erp_webhook_events: ErpWebhookEventRow;
  file_tags: FileTagRow;
  files: FileRow;
  folders: FolderRow;
  inventory_balances: InventoryBalanceRow;
  inventory_events: InventoryEventRow;
  inventory_ledger: InventoryLedgerRow;
  login_lockouts: LoginLockoutRow;
  notifications: NotificationRow;
  oauth_authorization_codes: OAuthAuthorizationCodeRow;
  oauth_clients: OAuthClientRow;
  oauth_tokens: OAuthTokenRow;
  order_files: OrderFileRow;
  order_line_allocations: OrderLineAllocationRow;
  order_line_reservations: OrderLineReservationRow;
  order_lines: OrderLineRow;
  order_payloads: OrderPayloadRow;
  order_returns: OrderReturnRow;
  order_shipments: OrderShipmentRow;
  order_summary_projection: OrderSummaryProjectionRow;
  order_timeline: OrderTimelineRow;
  orders: OrderRow;
  outbox_consumer_jobs: OutboxConsumerJobRow;
  outbox_replay_runs: OutboxReplayRunRow;
  outbox_runtime_state: OutboxRuntimeStateRow;
  payments: PaymentRow;
  preorder_visual_triage_results: PreorderVisualTriageResultRow;
  procurement_intel_sources: ProcurementIntelSourceRow;
  price_rules: PriceRuleRow;
  product_categories: ProductCategoryRow;
  product_dimension_aliases: ProductDimensionAliasRow;
  product_dimension_values: ProductDimensionValueRow;
  product_dimensions: ProductDimensionRow;
  product_image_embeddings: ProductImageEmbedding;
  product_projection: ProductProjectionRow;
  product_variants: ProductVariantRow;
  products: ProductRow;
  purchase_order_cost_allocations: PurchaseOrderCostAllocationRow;
  purchase_order_items: PurchaseOrderItemRow;
  purchase_orders: PurchaseOrderRow;
  purchase_receipt_reversals: PurchaseReceiptReversalRow;
  purchase_receipts: PurchaseReceiptRow;
  sales_favorites: SalesFavoriteRow;
  sales_sessions: SalesSessionRow;
  salespersons: SalespersonRow;
  space_access_logs: SpaceAccessLogRow;
  space_files: SpaceFileRow;
  space_salesperson_shares: SpaceSalespersonShareRow;
  spaces: SpaceRow;
  stocktake_items: StocktakeItemRow;
  stocktakes: StocktakeRow;
  storage_mirrors: StorageMirrorRow;
  store_inventory_balances: StoreInventoryBalanceRow;
  store_inventory_ledger: StoreInventoryLedgerRow;
  store_inventory_transfers: StoreInventoryTransferRow;
  stores: StoreRow;
  system_stats_projection: SystemStatsProjectionRow;
  tags: Tag;
  user_role_assignments: UserRoleAssignmentRow;
  user_sessions: UserSessionRow;
  users: UserRow;
  variant_audit_logs: VariantAuditLogRow;
  variant_demand_projection: VariantDemandProjectionRow;
  variant_images: VariantImageRow;
  variant_snapshot_projection: VariantSnapshotProjectionRow;
  variant_upstream_codes: VariantUpstreamCodeRow;
  visual_search_quota: VisualSearchQuota;
  visual_search_snapshots: VisualSearchSnapshot;
  webhook_deliveries: WebhookDeliveryRow;
  webhook_event_subscriptions: WebhookEventSubscriptionRow;
  webhook_logs: WebhookLogRow;
  webhooks: WebhookRow;
}

// ==================== 通用工具类型 ====================

/** Set 子句构建结果 */
export interface SetClauseResult {
  clause: string;
  values: unknown[];
}

/** 更新参数构建结果 */
export interface UpdateParamsResult {
  clause: string | null;
  values: unknown[] | null;
  error: string | null;
}

/** 批量执行结果项 */
export interface BatchResultItem {
  success: boolean;
  meta?: D1Meta;
}

/** D1Meta 重新导出（兼容性） */
import type { D1Meta } from './database.js';
