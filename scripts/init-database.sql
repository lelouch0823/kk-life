-- ===========================================================================
-- kk-life 数据库初始化脚本 (与 migrations/0001..0130 终态 100% 对齐)
-- 权威真源：migrations/ 目录；本文件与 0001..0130 真实终态严格同步
-- 包含：95 张表（91 张基表 + 4 张 FTS5 虚表）、1 个视图、268 个显式索引、51 个触发器
-- ===========================================================================

PRAGMA foreign_keys = ON;

-- ===========================================================================
-- 1. 核心业务与系统表 (91 tables)
-- ===========================================================================

CREATE TABLE IF NOT EXISTS ai_action_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  action_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  status TEXT NOT NULL,
  slots_json TEXT NOT NULL DEFAULT '{}',
  preview_json TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  lease_until INTEGER,
  idempotency_key TEXT,
  actor_scope_hash TEXT,
  effect_status TEXT NOT NULL DEFAULT 'none'
);

CREATE TABLE IF NOT EXISTS ai_request_spans (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  span_type TEXT NOT NULL,
  status TEXT,
  detail TEXT,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_request_traces (
  request_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  user_id TEXT,
  route_type TEXT,
  model TEXT,
  retry_count INTEGER DEFAULT 0,
  tool_rounds INTEGER DEFAULT 0,
  quota_decision TEXT,
  safety_decision TEXT,
  final_status TEXT,
  cancellation_reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_request_usage_daily (
  usage_date TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_count INTEGER DEFAULT 0,
  estimated_tokens INTEGER DEFAULT 0,
  PRIMARY KEY (usage_date, user_id)
);

CREATE TABLE IF NOT EXISTS album_files (
  album_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,
  PRIMARY KEY (album_id, file_id),
  FOREIGN KEY (album_id) REFERENCES albums(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS albums (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  share_token TEXT UNIQUE,
  is_public INTEGER DEFAULT 0,
  cover_file_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (cover_file_id) REFERENCES files(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    key_value TEXT NOT NULL UNIQUE, -- Renamed from 'key' to avoid keyword conflict
    name TEXT,
    permissions TEXT, -- JSON array string
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    disabled INTEGER DEFAULT 0,
    key_hash TEXT,
    scope_type TEXT NOT NULL DEFAULT 'global',
    scope_id TEXT NOT NULL DEFAULT '*'
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    action TEXT NOT NULL, -- e.g., 'files:delete', 'order:create'
    target_type TEXT NOT NULL, -- e.g., 'file', 'order', 'user'
    target_id TEXT,
    payload TEXT, -- JSON string of changes
    ip_address TEXT,
    created_at INTEGER NOT NULL
, actor_type TEXT, actor_id TEXT, actor_name TEXT, actor_role TEXT, source_app TEXT, request_id TEXT, trace_id TEXT, domain TEXT, result TEXT DEFAULT 'success', severity TEXT DEFAULT 'normal', target_label TEXT, summary TEXT, changes_json TEXT, metadata_json TEXT, user_agent TEXT);

CREATE TABLE IF NOT EXISTS blobs (
    content_hash TEXT PRIMARY KEY,  -- SHA-256, also R2 key
    size INTEGER NOT NULL,
    mime_type TEXT,
    ref_count INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    gc_eligible_at INTEGER,
    storage_key TEXT,
    gc_state TEXT NOT NULL DEFAULT 'active',
    gc_lease_until INTEGER,
    gc_token TEXT
);

CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    name TEXT NOT NULL,
    parent_id TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    FOREIGN KEY (parent_id) REFERENCES categories(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS command_idempotency (
  id TEXT PRIMARY KEY,
  command_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  command_id TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  response_json TEXT,
  status TEXT NOT NULL CHECK(status IN (
    'in_flight',
    'committed',
    'failed'
  )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS customer_communications (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    customer_id TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'note' CHECK(type IN ('note','call','email','meeting','wechat','other')),
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    created_by TEXT,
    store_id TEXT,
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS customer_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id TEXT NOT NULL,
    tag_name TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
    UNIQUE(customer_id, tag_name)
);

CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    company TEXT,
    phone TEXT,
    email TEXT,
    address TEXT,
    tags TEXT,                   -- JSON array: ["VIP", "Potential"]
    remark TEXT,
    created_by TEXT,             -- Salesperson ID
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    primary_store_id TEXT
);

CREATE TABLE IF NOT EXISTS domain_outbox (
  id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL,
  sequence_in_command INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  causation_id TEXT,
  idempotency_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS email_delivery_logs (
  event_id TEXT PRIMARY KEY,
  recipient TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  leased_until INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  last_error TEXT,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS erp_connections (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  name TEXT NOT NULL,
  adapter_type TEXT NOT NULL CHECK(adapter_type IN ('generic','kingdee','yonyou','sap')),
  base_url TEXT NOT NULL,                   -- ERP 系统 API 地址
  auth_type TEXT NOT NULL DEFAULT 'api_key' CHECK(auth_type IN ('api_key','oauth2','basic')),
  credentials TEXT NOT NULL DEFAULT '{}',   -- 加密存储的凭据 JSON
  config TEXT NOT NULL DEFAULT '{}',        -- 适配器特定配置 JSON
  sync_direction TEXT NOT NULL DEFAULT 'bidirectional' CHECK(sync_direction IN ('push','pull','bidirectional')),
  enabled INTEGER NOT NULL DEFAULT 1,
  last_sync_at INTEGER,
  last_sync_status TEXT CHECK(last_sync_status IN ('success','partial','failed')),
  last_error TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_by TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE TABLE IF NOT EXISTS erp_entity_mappings (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  connection_id TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('product','customer','order')),
  local_id TEXT NOT NULL,
  erp_id TEXT NOT NULL,
  erp_code TEXT,                            -- ERP 编码 (如物料编码)
  last_synced_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  FOREIGN KEY (connection_id) REFERENCES erp_connections(id) ON DELETE CASCADE,
  UNIQUE(connection_id, entity_type, local_id),
  UNIQUE(connection_id, entity_type, erp_id)
);

CREATE TABLE IF NOT EXISTS erp_sync_logs (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  connection_id TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('product','customer','order')),
  entity_id TEXT,                           -- 本地实体 ID
  erp_id TEXT,                              -- 远程 ERP 实体 ID
  direction TEXT NOT NULL CHECK(direction IN ('push','pull')),
  action TEXT NOT NULL CHECK(action IN ('create','update','delete')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','success','failed','conflict')),
  request_payload TEXT,
  response_payload TEXT,
  error_message TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  completed_at INTEGER,
  FOREIGN KEY (connection_id) REFERENCES erp_connections(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS erp_webhook_events (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (connection_id) REFERENCES erp_connections(id) ON DELETE CASCADE,
    UNIQUE (connection_id, event_key)
);

CREATE TABLE IF NOT EXISTS file_tags (
    file_id TEXT NOT NULL,
    tag_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (file_id, tag_id),
    FOREIGN KEY(file_id) REFERENCES files(id) ON DELETE CASCADE,
    FOREIGN KEY(tag_id) REFERENCES tags(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  folder_id TEXT,
  name TEXT NOT NULL,
  original_name TEXT,
  size INTEGER DEFAULT 0,
  mime_type TEXT,
  storage_key TEXT NOT NULL,
  created_at INTEGER NOT NULL, is_public INTEGER DEFAULT 0, created_by TEXT, updated_at INTEGER, width INTEGER, height INTEGER, blurhash TEXT, content_hash TEXT, original_hash TEXT, status TEXT DEFAULT 'normal' 
    CHECK(status IN ('normal', 'blocked', 'whitelisted', 'liked')), is_deleted INTEGER DEFAULT 0, deleted_at INTEGER,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  share_token TEXT UNIQUE,
  is_public INTEGER DEFAULT 0,
  password TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, share_expires_at INTEGER, created_by TEXT, is_system INTEGER DEFAULT 0, is_deleted INTEGER DEFAULT 0, deleted_at INTEGER,
  FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS inventory_balances (
  variant_id TEXT PRIMARY KEY,
  on_hand INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0,
  available INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  CHECK (on_hand >= 0 AND reserved >= 0),
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS inventory_events (
  id TEXT PRIMARY KEY,
  variant_id TEXT,
  order_line_id TEXT,
  purchase_receipt_id TEXT,
  event_type TEXT NOT NULL CHECK(event_type IN (
    'purchase_ordered',
    'purchase_received',
    'purchase_arrival',
    'inventory_allocated_to_order_line',
    'inventory_deallocated_from_order_line',
    'inventory_reserved',
    'reservation_hold',
    'inventory_released',
    'reservation_release',
    'order_shipment',
    'order_unshipment',
    'order_return_restock',
    'order_line_cancelled',
    'inventory_adjusted_reversal',
    'manual_adjustment'
  )),
  quantity_delta INTEGER NOT NULL,
  source_type TEXT,
  source_id TEXT,
  metadata TEXT,
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL,
  FOREIGN KEY (order_line_id) REFERENCES order_lines(id) ON DELETE SET NULL,
  FOREIGN KEY (purchase_receipt_id) REFERENCES purchase_receipts(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS inventory_ledger (
  id TEXT PRIMARY KEY,
  variant_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  quantity_delta INTEGER NOT NULL,
  reference_type TEXT,
  reference_id TEXT,
  occurred_at INTEGER NOT NULL,
  metadata TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,                    -- UUID
    type TEXT NOT NULL CHECK(type IN (
        'system',       -- 系统通知
        'order',        -- 订单相关
        'deadline'      -- 期限提醒
    )),
    title TEXT NOT NULL,                    -- 标题
    content TEXT,                           -- 内容
    link TEXT,                              -- 跳转链接 (可选)
    is_read INTEGER DEFAULT 0,              -- 是否已读 (0=未读, 1=已读)
    metadata TEXT,                          -- 扩展数据 (JSON)
    created_at INTEGER NOT NULL             -- 创建时间
, receiver TEXT DEFAULT 'admin'
  CHECK(receiver IN ('admin', 'sales')), salesperson_id TEXT, order_id TEXT, source_consumer TEXT, source_event_id TEXT, dedupe_key TEXT);

CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  client_id TEXT NOT NULL UNIQUE,
  client_secret TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  redirect_uris TEXT NOT NULL DEFAULT '[]',  -- JSON 数组
  grant_types TEXT NOT NULL DEFAULT '["authorization_code"]', -- JSON 数组
  scopes TEXT NOT NULL DEFAULT '["read"]',   -- JSON 数组
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
  access_token TEXT NOT NULL UNIQUE,
  refresh_token TEXT,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER NOT NULL,
  refresh_expires_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  revoked_at INTEGER,
  family_id TEXT,
  FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS order_files (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    section TEXT DEFAULT 'product',         -- product | attachment
    sort_order INTEGER DEFAULT 0,
    added_at INTEGER NOT NULL,
    
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
    FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
    UNIQUE(order_id, file_id)
);

CREATE TABLE IF NOT EXISTS order_line_allocations (
  id TEXT PRIMARY KEY,
  order_line_id TEXT NOT NULL,
  variant_id TEXT,
  inventory_event_id TEXT,
  allocated_qty INTEGER NOT NULL DEFAULT 0,
  released_qty INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'released', 'cancelled')),
  allocated_at INTEGER NOT NULL,
  released_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (order_line_id) REFERENCES order_lines(id) ON DELETE CASCADE,
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL,
  FOREIGN KEY (inventory_event_id) REFERENCES inventory_events(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS order_line_reservations (
  order_line_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  held_qty INTEGER NOT NULL DEFAULT 0 CHECK (held_qty >= 0),
  version INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (order_line_id) REFERENCES order_lines(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS order_lines (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  product_id TEXT,
  variant_id TEXT,
  snapshot_name TEXT NOT NULL,
  snapshot_sku TEXT,
  snapshot_specs TEXT,
  snapshot_image TEXT,
  ordered_qty INTEGER NOT NULL DEFAULT 0,
  procured_qty INTEGER NOT NULL DEFAULT 0,
  received_qty INTEGER NOT NULL DEFAULT 0,
  reserved_qty INTEGER NOT NULL DEFAULT 0,
  shipped_qty INTEGER NOT NULL DEFAULT 0,
  cancelled_qty INTEGER NOT NULL DEFAULT 0,
  display_status TEXT NOT NULL DEFAULT 'unprocured' CHECK(display_status IN (
    'unprocured',
    'partially_procured',
    'fully_procured',
    'partially_received',
    'ready',
    'partially_shipped',
    'completed',
    'cancelled'
  )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, unit_price REAL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS order_payloads (
  order_id TEXT PRIMARY KEY,
  original_data TEXT NOT NULL,
  current_data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS order_returns (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    order_line_id TEXT NOT NULL,
    variant_id TEXT,
    quantity INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN (
        'requested',
        'received',
        'restocked',
        'cancelled'
    )),
    reason TEXT DEFAULT '',
    note TEXT DEFAULT '',
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
    FOREIGN KEY (order_line_id) REFERENCES order_lines(id) ON DELETE CASCADE,
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS order_shipments (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    order_line_id TEXT NOT NULL,
    variant_id TEXT,
    action_type TEXT NOT NULL CHECK(action_type IN ('shipped', 'unshipped')),
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
    FOREIGN KEY (order_line_id) REFERENCES order_lines(id) ON DELETE CASCADE,
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS order_summary_projection (
  order_id TEXT PRIMARY KEY,
  snapshot_name TEXT,
  display_status TEXT,
  ordered_qty INTEGER NOT NULL DEFAULT 0,
  procured_qty INTEGER NOT NULL DEFAULT 0,
  received_qty INTEGER NOT NULL DEFAULT 0,
  shipped_qty INTEGER NOT NULL DEFAULT 0,
  returned_qty INTEGER NOT NULL DEFAULT 0,
  cancelled_qty INTEGER NOT NULL DEFAULT 0,
  effective_delivery_status TEXT NOT NULL DEFAULT 'not_shipped',
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS order_timeline (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    
    -- 动作类型
    action_type TEXT NOT NULL CHECK(action_type IN (
        'created',          -- 创建订单
        'field_updated',    -- 字段修正
        'status_changed',   -- 状态变更
        'comment'           -- 留言
    )),
    
    -- 操作人
    actor_type TEXT NOT NULL CHECK(actor_type IN ('salesperson', 'admin')),
    actor_id TEXT,                          -- 关联 salespersons.id 或 users.id
    actor_name TEXT,                        -- 冗余存储姓名，避免关联查询
    
    -- 变更内容
    field_name TEXT,                        -- 修改的字段名 (如 'material')
    old_value TEXT,                         -- 修改前的值
    new_value TEXT,                         -- 修改后的值
    reason TEXT,                            -- 编辑理由 (管理员修改时必填)
    comment TEXT,                           -- 留言内容
    
    created_at INTEGER NOT NULL,
    
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    order_no TEXT UNIQUE NOT NULL,
    salesperson_id TEXT NOT NULL,
    customer_id TEXT,
    product_id TEXT,
    variant_id TEXT,
    quantity INTEGER DEFAULT 1,
    original_data TEXT NOT NULL,
    current_data TEXT NOT NULL,
    status TEXT DEFAULT 'pending' CHECK(status IN (
        'pending',
        'confirmed',
        'rejected',
        'production',
        'shipping',
        'arrived',
        'fulfilled',
        'delivered',
        'void'
    )),
    procurement_status TEXT NOT NULL DEFAULT 'none' CHECK(procurement_status IN (
        'none',
        'planned',
        'ordered',
        'partially_arrived',
        'arrived'
    )),
    fulfillment_status TEXT NOT NULL DEFAULT 'unfulfilled' CHECK(fulfillment_status IN (
        'unfulfilled',
        'partially_fulfilled',
        'fulfilled'
    )),
    delivery_status TEXT NOT NULL DEFAULT 'not_shipped' CHECK(delivery_status IN (
        'not_shipped',
        'in_transit',
        'delivered',
        'partially_returned',
        'returned'
    )),
    delivered_at INTEGER,
    delivered_by TEXT,
    delivery_note TEXT NOT NULL DEFAULT '',
    main_image_id TEXT,
    has_new_feedback INTEGER DEFAULT 0,
    unread_by_admin INTEGER DEFAULT 1,
    unread_by_sales INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, summary_name TEXT, summary_brand TEXT, summary_sku TEXT, deadline_date TEXT, archived_at INTEGER, archived_by TEXT, store_id TEXT REFERENCES stores(id) ON DELETE SET NULL, store_name_snapshot TEXT,
    FOREIGN KEY (salesperson_id) REFERENCES salespersons(id) ON DELETE RESTRICT,
    FOREIGN KEY (customer_id) REFERENCES customers(id),
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL,
    FOREIGN KEY (main_image_id) REFERENCES files(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS outbox_consumer_jobs (
  id TEXT PRIMARY KEY,
  consumer_name TEXT NOT NULL,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'pending',
    'processing',
    'published',
    'failed'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL,
  leased_by TEXT,
  leased_until INTEGER,
  last_error TEXT,
  processed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (event_id) REFERENCES domain_outbox(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS outbox_replay_runs (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  consumer_name TEXT,
  dry_run INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  requested_by TEXT,
  summary_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE TABLE IF NOT EXISTS outbox_runtime_state (
  scope TEXT PRIMARY KEY,
  lease_token TEXT NOT NULL,
  leased_by TEXT NOT NULL,
  leased_until INTEGER NOT NULL,
  last_started_at INTEGER NOT NULL,
  last_finished_at INTEGER,
  last_claimed_count INTEGER NOT NULL DEFAULT 0,
  last_published_count INTEGER NOT NULL DEFAULT 0,
  last_failed_count INTEGER NOT NULL DEFAULT 0,
  last_backlog_count INTEGER,
  last_round_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    order_id TEXT NOT NULL,
    amount REAL NOT NULL CHECK(amount != 0),
    type TEXT NOT NULL DEFAULT 'payment' CHECK(type IN ('payment','refund')),
    method TEXT NOT NULL DEFAULT 'cash' CHECK(method IN ('cash','bank','wechat','alipay','other')),
    reference_no TEXT,
    notes TEXT,
    received_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    created_by TEXT,
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS price_rules (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    variant_id TEXT NOT NULL,
    price_type TEXT NOT NULL DEFAULT 'retail' CHECK(price_type IN ('retail','wholesale','vip')),
    price REAL NOT NULL CHECK(price >= 0),
    valid_from INTEGER,  -- 毫秒时间戳，NULL 表示无开始限制
    valid_to INTEGER,    -- 毫秒时间戳，NULL 表示无结束限制
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS product_categories (
    product_id TEXT NOT NULL,
    category_id TEXT NOT NULL,
    PRIMARY KEY (product_id, category_id),
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
    FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS product_dimension_aliases (
    id TEXT PRIMARY KEY,
    dimension_id TEXT NOT NULL REFERENCES product_dimensions(id) ON DELETE CASCADE,
    from_name TEXT NOT NULL,
    to_name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS product_dimension_values (
    id TEXT PRIMARY KEY,
    dimension_id TEXT NOT NULL REFERENCES product_dimensions(id) ON DELETE CASCADE,
    value TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
, meta TEXT);

CREATE TABLE IF NOT EXISTS product_dimensions (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS product_projection (
    product_id TEXT PRIMARY KEY,
    min_price REAL DEFAULT 0,
    min_cost_price REAL DEFAULT 0,
    total_stock INTEGER DEFAULT 0,
    total_available INTEGER DEFAULT 0,
    min_alert_threshold INTEGER DEFAULT 10,
    active_variant_count INTEGER DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    is_boutique_vm INTEGER NOT NULL DEFAULT 0,
    recommended_weight INTEGER NOT NULL DEFAULT 30,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS product_variants (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    sku TEXT UNIQUE NOT NULL,
    price REAL DEFAULT 0,
    cost_price REAL,
    stock_quantity INTEGER DEFAULT 0,
    options_values TEXT DEFAULT '{}', -- JSON: {"Color": "Red", "Size": "S"}
    image_id TEXT, -- specific variant image
    status TEXT DEFAULT 'active' CHECK(status IN ('active', 'archived')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
, variant_code TEXT, alert_threshold INTEGER DEFAULT 10, moq INTEGER NOT NULL DEFAULT 1, pack_size INTEGER NOT NULL DEFAULT 1, order_step INTEGER NOT NULL DEFAULT 1, suggested_purchase_price REAL NOT NULL DEFAULT 0, barcode TEXT, supplier_sku TEXT, variant_signature TEXT);

CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    spu TEXT UNIQUE,
    product_code TEXT,
    slug TEXT,
    category TEXT,
    brand TEXT,
    series TEXT,
    description TEXT,
    images TEXT DEFAULT '[]',
    specifications TEXT DEFAULT '{}',
    options TEXT DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
, currency TEXT DEFAULT 'CNY');

CREATE TABLE IF NOT EXISTS purchase_order_cost_allocations (
  id TEXT PRIMARY KEY,
  purchase_order_id TEXT NOT NULL,
  po_item_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  target_version INTEGER NOT NULL,
  prev_landed_cost REAL NOT NULL,
  next_landed_cost REAL NOT NULL,
  applied_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(po_item_id, target_version),
  FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id) ON DELETE CASCADE,
  FOREIGN KEY (po_item_id) REFERENCES purchase_order_items(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
    id TEXT PRIMARY KEY,                        -- UUID
    po_id TEXT NOT NULL,                        -- 所属采购单
    product_id TEXT NOT NULL,                   -- 关联商品
    pre_order_id TEXT,                     -- 关联的客户订单 (NULL = 补公共库存)

    quantity INTEGER DEFAULT 1,                 -- 采购数量
    unit_cost REAL DEFAULT 0,                   -- 单件入货成本 (海外原价)
    allocated_freight REAL DEFAULT 0,           -- 分摊后的单件运费
    allocated_tariff REAL DEFAULT 0,            -- 分摊后的单件关税

    created_at INTEGER NOT NULL, variant_id TEXT REFERENCES product_variants(id) ON DELETE SET NULL, received_qty INTEGER NOT NULL DEFAULT 0, cancelled_qty INTEGER NOT NULL DEFAULT 0, display_status TEXT NOT NULL DEFAULT 'open' CHECK(display_status IN (
  'open',
  'partially_received',
  'received',
  'cancelled'
)), snapshot_name TEXT, snapshot_sku TEXT, snapshot_specs TEXT, snapshot_image TEXT, order_line_id TEXT REFERENCES order_lines(id) ON DELETE SET NULL, settled_landed_cost REAL,

    FOREIGN KEY (po_id) REFERENCES purchase_orders(id) ON DELETE CASCADE,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
    FOREIGN KEY (pre_order_id) REFERENCES orders(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS purchase_orders (
    id TEXT PRIMARY KEY,                        -- UUID
    po_no TEXT UNIQUE NOT NULL,                 -- 采购单号 (如 PO-20260224-001)

    -- 状态枚举
    status TEXT DEFAULT 'draft' CHECK(status IN (
        'draft',        -- 草稿 (选品中)
        'ordered',      -- 已向海外下单
        'shipping',     -- 国际物流在途
        'arrived',      -- 已入库 / 待结算
        'completed',    -- 财务已结算分摊
        'cancelled'     -- 已取消
    )),

    -- 成本汇总 (结算阶段填写)
    estimated_shipping_cost REAL DEFAULT 0,     -- 预估运费 (下单时可选填)
    estimated_tariff_cost REAL DEFAULT 0,       -- 预估关税 (下单时可选填)
    actual_shipping_cost REAL,                  -- 实际运费 (到货/结算时填写)
    actual_tariff_cost REAL,                    -- 实际关税 (到货/结算时填写)
    currency TEXT DEFAULT 'CNY',                -- 结算币种
    allocation_method TEXT DEFAULT 'by_quantity' CHECK(allocation_method IN (
        'by_quantity',  -- 按件数平均分摊
        'by_value'      -- 按商品价值比例分摊
    )),

    remark TEXT,                                -- 备注

    -- 时间戳
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,                       -- 结算完成时间
    cost_allocation_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS purchase_receipt_reversals (
  id TEXT PRIMARY KEY,
  original_receipt_id TEXT NOT NULL,
  purchase_order_id TEXT NOT NULL,
  purchase_order_item_id TEXT,
  reversal_qty INTEGER NOT NULL,
  reason TEXT,
  command_id TEXT NOT NULL UNIQUE,
  correlation_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (original_receipt_id) REFERENCES purchase_receipts(id)
);

CREATE TABLE IF NOT EXISTS purchase_receipts (
  id TEXT PRIMARY KEY,
  purchase_order_id TEXT NOT NULL,
  purchase_order_item_id TEXT,
  product_id TEXT,
  variant_id TEXT,
  receipt_no TEXT,
  received_qty INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  received_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, order_line_id TEXT,
  FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id) ON DELETE CASCADE,
  FOREIGN KEY (purchase_order_item_id) REFERENCES purchase_order_items(id) ON DELETE SET NULL,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS salespersons (
    id TEXT PRIMARY KEY,                    -- UUID
    name TEXT NOT NULL,                     -- 姓名
    store TEXT,                             -- 所属门店/区域
    phone TEXT,                             -- 联系电话
    access_token TEXT UNIQUE NOT NULL,      -- 专属链接后缀
    password_hash TEXT NOT NULL,            -- 加密密码
    is_active INTEGER DEFAULT 1,            -- 是否启用 (0=禁用, 1=启用)
    created_at INTEGER NOT NULL,            -- 创建时间 (毫秒时间戳)
    updated_at INTEGER NOT NULL             -- 更新时间
, wechat_openid TEXT, plain_password TEXT, last_login_at INTEGER, last_login_ip TEXT, last_login_device TEXT, token_version INTEGER NOT NULL DEFAULT 1, user_id TEXT REFERENCES users(id) ON DELETE RESTRICT, store_id TEXT REFERENCES stores(id) ON DELETE SET NULL);

CREATE TABLE IF NOT EXISTS sales_sessions (
    id TEXT PRIMARY KEY,
    family_id TEXT NOT NULL,
    salesperson_id TEXT NOT NULL,
    refresh_token_hash TEXT NOT NULL UNIQUE,
    token_version INTEGER NOT NULL DEFAULT 1,
    device_label TEXT,
    user_agent TEXT,
    ip_address TEXT,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER,
    revoke_reason TEXT,
    last_used_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    replaced_by_session_id TEXT,
    FOREIGN KEY (salesperson_id) REFERENCES salespersons(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS space_access_logs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  referrer TEXT,
  accessed_at INTEGER NOT NULL,
  FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS space_files (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  section TEXT DEFAULT 'default',    -- 所属区块（如 mainImages, attachments）
  sort_order INTEGER DEFAULT 0,      -- 文件在空间中的排序
  added_at INTEGER NOT NULL,
  FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE,
  UNIQUE(space_id, file_id)          -- 防止重复添加
);

CREATE TABLE IF NOT EXISTS space_salesperson_shares (
    space_id TEXT NOT NULL,
    salesperson_id TEXT NOT NULL,
    shared_at INTEGER NOT NULL,
    PRIMARY KEY (space_id, salesperson_id),
    FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
    FOREIGN KEY (salesperson_id) REFERENCES salespersons(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  parent_id TEXT,                    -- 父空间ID（支持嵌套）
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  template TEXT DEFAULT 'gallery',   -- 模版类型: gallery, product, portfolio, document, custom
  template_data TEXT,                -- JSON 模版数据（字段配置等）
  cover_file_id TEXT,                -- 封面文件引用
  share_token TEXT UNIQUE,
  is_public INTEGER DEFAULT 0,
  password TEXT,
  expires_at INTEGER,                -- 过期时间
  view_count INTEGER DEFAULT 0,      -- 访问统计
  download_count INTEGER DEFAULT 0,  -- 下载统计
  sort_order INTEGER DEFAULT 0,      -- 排序
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, sku TEXT GENERATED ALWAYS AS (json_extract(template_data, '$.sku')) VIRTUAL, brand TEXT GENERATED ALWAYS AS (json_extract(template_data, '$.brand')) VIRTUAL, series TEXT GENERATED ALWAYS AS (json_extract(template_data, '$.series')) VIRTUAL, price REAL GENERATED ALWAYS AS (json_extract(template_data, '$.price')) VIRTUAL, material TEXT GENERATED ALWAYS AS (json_extract(template_data, '$.material')) VIRTUAL, category TEXT GENERATED ALWAYS AS (json_extract(template_data, '$.category')) VIRTUAL, author TEXT GENERATED ALWAYS AS (json_extract(template_data, '$.author')) VIRTUAL, tags TEXT GENERATED ALWAYS AS (json_extract(template_data, '$.tags')) VIRTUAL, product_id TEXT REFERENCES products(id) ON DELETE SET NULL, variant_id TEXT REFERENCES product_variants(id) ON DELETE SET NULL, share_mode TEXT DEFAULT 'none',
  FOREIGN KEY (parent_id) REFERENCES spaces(id) ON DELETE CASCADE,
  FOREIGN KEY (cover_file_id) REFERENCES files(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS stocktake_items (
    id TEXT PRIMARY KEY,
    stocktake_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    system_qty INTEGER NOT NULL DEFAULT 0,
    actual_qty INTEGER CHECK(actual_qty >= 0),
    difference INTEGER,
    notes TEXT, adjusted_at INTEGER, counted_at INTEGER, resolution_status TEXT NOT NULL DEFAULT 'pending',
    FOREIGN KEY (stocktake_id) REFERENCES stocktakes(id) ON DELETE CASCADE,
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS stocktakes (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(8)))),
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','counting','adjusted','cancelled')),
    notes TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    completed_at INTEGER,
    created_by TEXT
, adjusting_at INTEGER);

CREATE TABLE IF NOT EXISTS storage_mirrors (
    file_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_file_id TEXT,
    status TEXT DEFAULT 'pending', -- pending, synced, failed
    error TEXT,
    synced_at INTEGER,
    PRIMARY KEY (file_id, provider),
    FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS store_inventory_balances (
    store_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    on_hand INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (store_id, variant_id),
    FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE RESTRICT,
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sales_favorites (
    id TEXT PRIMARY KEY,
    salesperson_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (salesperson_id) REFERENCES salespersons(id) ON DELETE CASCADE,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
    UNIQUE(salesperson_id, product_id)
);

CREATE TABLE IF NOT EXISTS store_inventory_transfers (
    id TEXT PRIMARY KEY,
    transfer_no TEXT NOT NULL UNIQUE,
    from_store_id TEXT NOT NULL,
    to_store_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    status TEXT NOT NULL DEFAULT 'requested' CHECK (
        status IN ('requested', 'approved', 'in_transit', 'received', 'cancelled')
    ),
    note TEXT,
    requested_by TEXT,
    approved_by TEXT,
    dispatched_by TEXT,
    received_by TEXT,
    cancelled_by TEXT,
    cancel_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    received_at INTEGER,
    cancelled_at INTEGER,
    CHECK (from_store_id != to_store_id),
    FOREIGN KEY (from_store_id) REFERENCES stores(id) ON DELETE RESTRICT,
    FOREIGN KEY (to_store_id) REFERENCES stores(id) ON DELETE RESTRICT,
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS stores (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL UNIQUE,
    region TEXT,
    address TEXT,
    phone TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    has_local_inventory INTEGER NOT NULL DEFAULT 0,
    allow_cross_store_inventory_view INTEGER,
    share_inventory_to_peers INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (is_active IN (0, 1)),
    CHECK (has_local_inventory IN (0, 1)),
    CHECK (allow_cross_store_inventory_view IS NULL OR allow_cross_store_inventory_view IN (0, 1)),
    CHECK (share_inventory_to_peers IN (0, 1))
);

CREATE TABLE IF NOT EXISTS system_stats_projection (
  scope TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS SystemSettings (
    "key" TEXT PRIMARY KEY,
    "value" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'general',
    "description" TEXT,
    "updatedAt" INTEGER DEFAULT (strftime('%s', 'now'))
);

CREATE TABLE IF NOT EXISTS tags (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    color TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_role_assignments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN (
        'admin',
        'manager',
        'buyer',
        'store_manager',
        'sales',
        'viewer',
        'auditor',
        'user'
    )),
    scope_type TEXT NOT NULL DEFAULT 'global' CHECK(scope_type IN ('global', 'store')),
    scope_id TEXT NOT NULL DEFAULT '*',
    granted_by TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, role, scope_type, scope_id),
    CHECK (
        (scope_type = 'global' AND scope_id = '*') OR
        (scope_type = 'store' AND TRIM(scope_id) != '' AND scope_id != '*')
    ),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS user_sessions (
    id TEXT PRIMARY KEY,
    family_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    refresh_token_hash TEXT NOT NULL UNIQUE,
    token_version INTEGER NOT NULL DEFAULT 1,
    client_surface TEXT NOT NULL DEFAULT 'web',
    device_label TEXT,
    user_agent TEXT,
    ip_address TEXT,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER,
    revoke_reason TEXT,
    last_used_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    replaced_by_session_id TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    name TEXT,
    email TEXT,
    role TEXT DEFAULT 'user',
    permissions TEXT, -- JSON 数组字符串
    created_at INTEGER NOT NULL,
    updated_at INTEGER,
    token_version INTEGER NOT NULL DEFAULT 1,
    phone TEXT,
    primary_store_id TEXT REFERENCES stores(id) ON DELETE SET NULL,
    store TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    wechat_openid TEXT,
    last_login_at INTEGER,
    last_login_ip TEXT,
    last_login_device TEXT,
    is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1))
);

CREATE TABLE IF NOT EXISTS variant_audit_logs (
  id TEXT PRIMARY KEY,
  variant_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  actor_type TEXT NOT NULL DEFAULT 'system',
  actor_id TEXT,
  action TEXT NOT NULL,
  changes_json TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS variant_demand_projection (
  variant_id TEXT PRIMARY KEY,
  confirmed_qty INTEGER NOT NULL DEFAULT 0,
  production_qty INTEGER NOT NULL DEFAULT 0,
  shipping_qty INTEGER NOT NULL DEFAULT 0,
  arrived_qty INTEGER NOT NULL DEFAULT 0,
  total_demand INTEGER NOT NULL DEFAULT 0,
  order_count INTEGER NOT NULL DEFAULT 0,
  order_ids TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS variant_images (
    id TEXT PRIMARY KEY,
    variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
    image_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(variant_id, image_id),
    UNIQUE(variant_id, sort_order)
);

CREATE TABLE IF NOT EXISTS variant_snapshot_projection (
  variant_id TEXT PRIMARY KEY,
  product_id TEXT,
  snapshot_name TEXT,
  snapshot_sku TEXT,
  snapshot_brand TEXT,
  snapshot_category TEXT,
  current_brand TEXT,
  original_brand TEXT,
  current_category TEXT,
  original_category TEXT,
  snapshot_specs TEXT,
  snapshot_image TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS variant_upstream_codes (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
    system_code TEXT NOT NULL,
    supplier_code TEXT,
    system_code_norm TEXT NOT NULL,
    supplier_code_norm TEXT,
    supplier_name TEXT,
    year TEXT,
    currency TEXT DEFAULT 'CNY',
    purchase_price REAL,
    standard_price REAL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
    remark TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_event_subscriptions (
  webhook_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  PRIMARY KEY (webhook_id, event_type),
  FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS webhook_logs (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL,
    event TEXT NOT NULL,
    payload TEXT, -- JSON
    status_code INTEGER,
    response TEXT,
    duration_ms INTEGER,
    success INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL, event_id TEXT, delivery_key TEXT, attempt_number INTEGER, classification TEXT, next_retry_at INTEGER,
    FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS product_image_embeddings (
    file_id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL,
    model_id TEXT NOT NULL,
    dimensions INTEGER NOT NULL DEFAULT 512,
    vector_int8 BLOB,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed', 'deleted')),
    error_message TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    leased_by TEXT,
    lease_until INTEGER,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS visual_search_quota (
    quota_key TEXT NOT NULL,
    scope TEXT NOT NULL,
    used_calls INTEGER NOT NULL DEFAULT 0,
    used_neurons_est INTEGER NOT NULL DEFAULT 0,
    warned_80pct INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (quota_key, scope)
);

CREATE TABLE IF NOT EXISTS visual_search_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    r2_key TEXT NOT NULL UNIQUE,
    model_id TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    vector_count INTEGER NOT NULL DEFAULT 0,
    byte_size INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    content_fingerprint TEXT
);

CREATE TABLE IF NOT EXISTS webhooks (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    events TEXT, -- JSON 数组字符串
    secret TEXT,
    headers TEXT, -- JSON 对象字符串
    enabled INTEGER DEFAULT 1,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_by TEXT,
    updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS login_lockouts (
  lock_key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_expires_at INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS store_inventory_ledger (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id),
  variant_id TEXT NOT NULL REFERENCES product_variants(id),
  event_type TEXT NOT NULL CHECK(event_type IN (
    'manual_set',
    'manual_delta',
    'transfer_dispatch',
    'transfer_receive',
    'transfer_cancel_restock'
  )),
  quantity_delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  reference_type TEXT,
  reference_id TEXT,
  actor_id TEXT,
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  event_id TEXT NOT NULL,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  delivery_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN (
    'pending',
    'in_flight',
    'retry_wait',
    'delivered',
    'terminal_failed',
    'dead_letter'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  leased_by TEXT,
  leased_until INTEGER,
  next_retry_at INTEGER,
  last_status_code INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, webhook_id)
);

CREATE TABLE IF NOT EXISTS ai_rate_limit_buckets (
  identity TEXT NOT NULL,
  bucket_type TEXT NOT NULL CHECK(bucket_type IN ('rpm', 'tpd', 'image_rpm')),
  bucket_key TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (identity, bucket_type, bucket_key)
);

-- ===========================================================================
-- 2. FTS5 全文检索虚表 (4 virtual tables)
-- ===========================================================================

CREATE VIRTUAL TABLE IF NOT EXISTS customers_fts USING fts5(
    name,
    phone,
    company,
    content='customers',
    content_rowid='rowid'
);

CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
    name,
    content='files',
    content_rowid='rowid'
);

CREATE VIRTUAL TABLE IF NOT EXISTS orders_fts USING fts5(
    order_no,
    summary_name,
    summary_brand,
    summary_sku,
    content='orders',
    content_rowid='rowid'
);

CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
    name,
    spu,
    description,
    series,
    content='products',
    content_rowid='rowid'
);

-- ===========================================================================
-- 3. 视图 (1 views)
-- ===========================================================================

CREATE VIEW IF NOT EXISTS customer_order_stats AS
SELECT
    c.id AS customer_id,
    COUNT(o.id) AS order_count,
    MIN(o.created_at) AS first_order_at,
    MAX(o.created_at) AS last_order_at
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id AND o.archived_at IS NULL
GROUP BY c.id;

-- ===========================================================================
-- 4. 显式索引 (209 indexes)
-- ===========================================================================

CREATE INDEX IF NOT EXISTS idx_ai_action_sessions_user_updated ON ai_action_sessions(user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_request_spans_created_at ON ai_request_spans(created_at);

CREATE INDEX IF NOT EXISTS idx_ai_request_spans_request_id ON ai_request_spans(request_id, created_at);

CREATE INDEX IF NOT EXISTS idx_ai_request_traces_created_at ON ai_request_traces(created_at);

CREATE INDEX IF NOT EXISTS idx_album_files_file ON album_files(file_id);

CREATE INDEX IF NOT EXISTS idx_albums_cover ON albums(cover_file_id);

CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);

CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_time ON audit_logs (actor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_domain_time ON audit_logs (domain, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_result_severity_time ON audit_logs (result, severity, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_target ON audit_logs(target_type, target_id);

CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id);

CREATE INDEX IF NOT EXISTS idx_blobs_gc_eligible ON blobs(gc_eligible_at) WHERE gc_eligible_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_blobs_ref_count ON blobs(ref_count);

CREATE INDEX IF NOT EXISTS idx_categories_parent ON categories(parent_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_categories_name ON categories(name);

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_parent_name ON categories(COALESCE(parent_id, ''), name);

CREATE INDEX IF NOT EXISTS idx_command_idempotency_command_id ON command_idempotency(command_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_command_idempotency_scope_key ON command_idempotency(command_type, scope_key, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_command_idempotency_status_updated_at ON command_idempotency(status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_communications_customer ON customer_communications(customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_tags_tag_name ON customer_tags(tag_name);

CREATE INDEX IF NOT EXISTS idx_customers_company ON customers(company);

CREATE INDEX IF NOT EXISTS idx_customers_created_by ON customers(created_by);

CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name);

CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);

CREATE INDEX IF NOT EXISTS idx_customers_created_id ON customers(created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_customers_name_company ON customers(name, company) WHERE company IS NOT NULL AND company != '';

CREATE INDEX IF NOT EXISTS idx_domain_outbox_aggregate_created ON domain_outbox(aggregate_type, aggregate_id, created_at);

CREATE INDEX IF NOT EXISTS idx_domain_outbox_command_sequence ON domain_outbox(command_id, sequence_in_command);

CREATE INDEX IF NOT EXISTS idx_domain_outbox_created_sequence ON domain_outbox(created_at, sequence_in_command, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_domain_outbox_idempotency_key ON domain_outbox(idempotency_key);

CREATE INDEX IF NOT EXISTS idx_erp_sync_logs_connection ON erp_sync_logs(connection_id);

CREATE INDEX IF NOT EXISTS idx_erp_sync_logs_created ON erp_sync_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_erp_sync_logs_entity ON erp_sync_logs(entity_type, entity_id);

CREATE INDEX IF NOT EXISTS idx_erp_sync_logs_status ON erp_sync_logs(status);

CREATE INDEX IF NOT EXISTS idx_erp_webhook_events_created ON erp_webhook_events(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_file_tags_tag_id ON file_tags(tag_id);

CREATE INDEX IF NOT EXISTS idx_files_content_hash ON files(content_hash);

CREATE INDEX IF NOT EXISTS idx_files_active_created ON files(created_at DESC, id DESC) WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_files_created ON files(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_files_created_by ON files(created_by);

CREATE INDEX IF NOT EXISTS idx_files_deleted_at ON files(deleted_at);

CREATE INDEX IF NOT EXISTS idx_files_folder_deleted_created ON files(folder_id, is_deleted, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_files_mime_type ON files(mime_type);

CREATE INDEX IF NOT EXISTS idx_files_original_hash_deleted ON files(original_hash, is_deleted);

CREATE INDEX IF NOT EXISTS idx_files_status ON files(status);

CREATE INDEX IF NOT EXISTS idx_files_storage_key_deleted ON files(storage_key, is_deleted);

CREATE INDEX IF NOT EXISTS idx_files_deleted_at_active ON files(is_deleted, deleted_at DESC);

CREATE INDEX IF NOT EXISTS idx_files_folder_name_active ON files(folder_id, name) WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_files_storage_key_active_order ON files(storage_key, created_at ASC, id ASC) WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_folders_created_by ON folders(created_by);

CREATE INDEX IF NOT EXISTS idx_folders_deleted_name ON folders(is_deleted, name);

CREATE INDEX IF NOT EXISTS idx_folders_parent_deleted_created ON folders(parent_id, is_deleted, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_parent_name ON folders(ifnull(parent_id, 'root'), name) WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_folders_deleted_at_active ON folders(is_deleted, deleted_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_balances_available ON inventory_balances(available DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_events_event_type_occurred_at ON inventory_events(event_type, occurred_at);

CREATE INDEX IF NOT EXISTS idx_inventory_events_occurred_at ON inventory_events(occurred_at);

CREATE INDEX IF NOT EXISTS idx_inventory_events_order_line_id ON inventory_events(order_line_id);

CREATE INDEX IF NOT EXISTS idx_inventory_events_purchase_receipt_id ON inventory_events(purchase_receipt_id);

CREATE INDEX IF NOT EXISTS idx_inventory_events_source ON inventory_events(source_type, source_id);

CREATE INDEX IF NOT EXISTS idx_inventory_events_variant_occurred_at ON inventory_events(variant_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_reference ON inventory_ledger(reference_type, reference_id);

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_variant_occurred_at ON inventory_ledger(variant_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_order ON notifications(order_id);

CREATE INDEX IF NOT EXISTS idx_notifications_read ON notifications(is_read);

CREATE INDEX IF NOT EXISTS idx_notifications_receiver_read_created ON notifications(receiver, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_receiver_sales ON notifications(receiver, salesperson_id, is_read, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_source_dedupe ON notifications(source_consumer, dedupe_key, receiver, COALESCE(salesperson_id, ''));

CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_expires ON oauth_authorization_codes(expires_at);

CREATE INDEX IF NOT EXISTS idx_oauth_authorization_codes_client_id ON oauth_authorization_codes(client_id);

CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_user_used ON oauth_authorization_codes(user_id, used);

CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens(client_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_oauth_tokens_refresh_unique ON oauth_tokens(refresh_token) WHERE refresh_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user ON oauth_tokens(user_id);

CREATE INDEX IF NOT EXISTS idx_order_files_file ON order_files(file_id);

CREATE INDEX IF NOT EXISTS idx_order_line_allocations_inventory_event_id ON order_line_allocations(inventory_event_id);

CREATE INDEX IF NOT EXISTS idx_order_line_allocations_order_line_id ON order_line_allocations(order_line_id);

CREATE INDEX IF NOT EXISTS idx_order_line_allocations_status ON order_line_allocations(status);

CREATE INDEX IF NOT EXISTS idx_order_line_allocations_variant_id ON order_line_allocations(variant_id);

CREATE INDEX IF NOT EXISTS idx_order_line_allocations_variant_active ON order_line_allocations(variant_id, order_line_id) WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_order_line_reservations_order ON order_line_reservations(order_id);

CREATE INDEX IF NOT EXISTS idx_order_line_reservations_variant_held ON order_line_reservations(variant_id, held_qty) WHERE held_qty > 0;

CREATE INDEX IF NOT EXISTS idx_order_lines_display_status ON order_lines(display_status);

CREATE INDEX IF NOT EXISTS idx_order_lines_order_created ON order_lines(order_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_order_lines_product_id ON order_lines(product_id);

CREATE INDEX IF NOT EXISTS idx_order_lines_variant_status_created ON order_lines(variant_id, display_status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_order_payloads_updated_at ON order_payloads(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_returns_created_at ON order_returns(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_returns_order_id ON order_returns(order_id);

CREATE INDEX IF NOT EXISTS idx_order_returns_order_line_id ON order_returns(order_line_id);

CREATE INDEX IF NOT EXISTS idx_order_returns_status ON order_returns(status);

CREATE INDEX IF NOT EXISTS idx_order_returns_variant_id ON order_returns(variant_id);

CREATE INDEX IF NOT EXISTS idx_order_shipments_action_type ON order_shipments(action_type);

CREATE INDEX IF NOT EXISTS idx_order_shipments_created_at ON order_shipments(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_shipments_order_id ON order_shipments(order_id);

CREATE INDEX IF NOT EXISTS idx_order_shipments_order_line_id ON order_shipments(order_line_id);

CREATE INDEX IF NOT EXISTS idx_order_shipments_variant_id ON order_shipments(variant_id);

CREATE INDEX IF NOT EXISTS idx_order_summary_projection_display_status ON order_summary_projection(display_status);

CREATE INDEX IF NOT EXISTS idx_order_summary_projection_effective_delivery_status ON order_summary_projection(effective_delivery_status);

CREATE INDEX IF NOT EXISTS idx_order_summary_projection_updated_at ON order_summary_projection(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_admin_list_sort ON orders( unread_by_admin DESC, CASE status WHEN 'pending' THEN 1 WHEN 'production' THEN 2 WHEN 'shipping' THEN 3 WHEN 'confirmed' THEN 4 WHEN 'arrived' THEN 5 WHEN 'fulfilled' THEN 6 WHEN 'delivered' THEN 6 WHEN 'rejected' THEN 7 WHEN 'void' THEN 99 ELSE 50 END, created_at DESC ) WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_archived ON orders(archived_at);

CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);

CREATE INDEX IF NOT EXISTS idx_orders_deadline_date ON orders(status, deadline_date, created_at);

CREATE INDEX IF NOT EXISTS idx_orders_delivery_status ON orders(delivery_status);

CREATE INDEX IF NOT EXISTS idx_orders_fulfillment_status ON orders(fulfillment_status);

CREATE INDEX IF NOT EXISTS idx_orders_main_image_id ON orders(main_image_id);

CREATE INDEX IF NOT EXISTS idx_orders_procurement_status ON orders(procurement_status);

CREATE INDEX IF NOT EXISTS idx_orders_product_id ON orders(product_id);

CREATE INDEX IF NOT EXISTS idx_orders_sales_list_sort ON orders( salesperson_id, unread_by_sales DESC, CASE status WHEN 'pending' THEN 1 WHEN 'production' THEN 2 WHEN 'shipping' THEN 3 WHEN 'confirmed' THEN 4 WHEN 'arrived' THEN 5 WHEN 'fulfilled' THEN 6 WHEN 'delivered' THEN 6 WHEN 'rejected' THEN 7 WHEN 'void' THEN 99 ELSE 50 END, created_at DESC ) WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_salesperson_created ON orders(salesperson_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_salesperson_status_created ON orders(salesperson_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_unread_admin ON orders(unread_by_admin, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_variant_id ON orders(variant_id);

CREATE INDEX IF NOT EXISTS idx_orders_store_all ON orders(store_id);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_claim ON outbox_consumer_jobs(consumer_name, status, available_at, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_consumer_event ON outbox_consumer_jobs(consumer_name, event_id);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_event_id ON outbox_consumer_jobs(event_id);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_lease ON outbox_consumer_jobs(consumer_name, leased_until);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_status_available ON outbox_consumer_jobs(status, available_at);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_status_processed ON outbox_consumer_jobs(status, processed_at);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_status_updated ON outbox_consumer_jobs(status, updated_at);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_processing_lease ON outbox_consumer_jobs(consumer_name, leased_until, created_at) WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_outbox_replay_runs_scope ON outbox_replay_runs(scope_type, scope_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_outbox_replay_runs_created ON outbox_replay_runs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_outbox_runtime_state_lease_until ON outbox_runtime_state(leased_until);

CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id, received_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_order_reference ON payments(order_id, reference_no) WHERE reference_no IS NOT NULL AND reference_no != '';

CREATE INDEX IF NOT EXISTS idx_po_cost_allocations_po_version_pending ON purchase_order_cost_allocations(purchase_order_id, target_version, applied_at);

CREATE INDEX IF NOT EXISTS idx_po_cost_allocations_item_applied ON purchase_order_cost_allocations(po_item_id, applied_at DESC, target_version DESC);

CREATE INDEX IF NOT EXISTS idx_po_items_po ON purchase_order_items(po_id);

CREATE INDEX IF NOT EXISTS idx_po_items_pre_order ON purchase_order_items(pre_order_id);

CREATE INDEX IF NOT EXISTS idx_po_items_product ON purchase_order_items(product_id);

CREATE INDEX IF NOT EXISTS idx_po_items_variant ON purchase_order_items(variant_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_price_rules_variant_type ON price_rules(variant_id, price_type);

CREATE INDEX IF NOT EXISTS idx_product_categories_category ON product_categories(category_id);

CREATE INDEX IF NOT EXISTS idx_product_dimension_aliases_dimension ON product_dimension_aliases(dimension_id);

CREATE INDEX IF NOT EXISTS idx_product_dimension_values_dimension_status ON product_dimension_values(dimension_id, status);

CREATE INDEX IF NOT EXISTS idx_product_dimensions_product_status ON product_dimensions(product_id, status);

CREATE INDEX IF NOT EXISTS idx_product_projection_active ON product_projection(active_variant_count);

CREATE INDEX IF NOT EXISTS idx_product_projection_available ON product_projection(total_available);

CREATE INDEX IF NOT EXISTS idx_product_projection_price ON product_projection(min_price);

CREATE INDEX IF NOT EXISTS idx_product_projection_sales_sellable ON product_projection(is_boutique_vm, active_variant_count, total_available);

CREATE INDEX IF NOT EXISTS idx_product_projection_sales_rank ON product_projection(is_boutique_vm, active_variant_count, recommended_weight DESC, total_available DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_product_variants_barcode_unique ON product_variants(barcode) WHERE barcode IS NOT NULL AND TRIM(barcode) <> '' AND status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS idx_product_variants_signature_unique ON product_variants(product_id, variant_signature) WHERE variant_signature IS NOT NULL AND TRIM(variant_signature) <> '';

CREATE INDEX IF NOT EXISTS idx_product_variants_status_product ON product_variants(status, product_id);

CREATE INDEX IF NOT EXISTS idx_product_variants_status_image ON product_variants(status, image_id) WHERE image_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_product_variants_supplier_sku ON product_variants(supplier_sku);

CREATE INDEX IF NOT EXISTS idx_products_brand ON products(brand);

CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);

CREATE INDEX IF NOT EXISTS idx_products_created_at ON products(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_products_updated_at ON products(updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_product_code ON products(product_code);

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_slug ON products(slug);

CREATE INDEX IF NOT EXISTS idx_purchase_order_items_order_line_id ON purchase_order_items(order_line_id);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_created ON purchase_orders(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_status ON purchase_orders(status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_receipt_reversals_original_receipt_unique ON purchase_receipt_reversals(original_receipt_id);

CREATE INDEX IF NOT EXISTS idx_purchase_receipts_order_line_id ON purchase_receipts(order_line_id);

CREATE INDEX IF NOT EXISTS idx_purchase_receipts_product_id ON purchase_receipts(product_id);

CREATE INDEX IF NOT EXISTS idx_purchase_receipts_purchase_order_id ON purchase_receipts(purchase_order_id, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_receipts_purchase_order_item_id ON purchase_receipts(purchase_order_item_id);

CREATE INDEX IF NOT EXISTS idx_purchase_receipts_variant_id ON purchase_receipts(variant_id);

CREATE INDEX IF NOT EXISTS idx_salespersons_active ON salespersons(is_active);
CREATE INDEX IF NOT EXISTS idx_salespersons_name_active ON salespersons(name, is_active);
CREATE INDEX IF NOT EXISTS idx_salespersons_phone_active ON salespersons(phone, is_active);
CREATE INDEX IF NOT EXISTS idx_sales_sessions_salesperson ON sales_sessions(salesperson_id, revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_sales_sessions_family ON sales_sessions(family_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_sales_sessions_expires ON sales_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sales_sessions_revoked_at ON sales_sessions(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_space_access_logs_space_time ON space_access_logs(space_id, accessed_at DESC);

CREATE INDEX IF NOT EXISTS idx_space_access_logs_time ON space_access_logs(accessed_at DESC);

CREATE INDEX IF NOT EXISTS idx_space_files_file ON space_files(file_id);

CREATE INDEX IF NOT EXISTS idx_space_files_space_section_sort ON space_files(space_id, section, sort_order);

CREATE INDEX IF NOT EXISTS idx_space_shares_salesperson ON space_salesperson_shares(salesperson_id);

CREATE INDEX IF NOT EXISTS idx_spaces_author ON spaces(author);

CREATE INDEX IF NOT EXISTS idx_spaces_brand ON spaces(brand);

CREATE INDEX IF NOT EXISTS idx_spaces_category ON spaces(category);

CREATE INDEX IF NOT EXISTS idx_spaces_cover ON spaces(cover_file_id);

CREATE INDEX IF NOT EXISTS idx_spaces_price ON spaces(price);

CREATE INDEX IF NOT EXISTS idx_spaces_product_id ON spaces(product_id);

CREATE INDEX IF NOT EXISTS idx_spaces_share_mode ON spaces(share_mode);

CREATE INDEX IF NOT EXISTS idx_spaces_sku ON spaces(sku);

CREATE INDEX IF NOT EXISTS idx_spaces_tags ON spaces(tags);

CREATE INDEX IF NOT EXISTS idx_spaces_template ON spaces(template);

CREATE INDEX IF NOT EXISTS idx_spaces_variant_id ON spaces(variant_id);

CREATE INDEX IF NOT EXISTS idx_spaces_parent_public_expires ON spaces(parent_id, is_public, expires_at);

CREATE INDEX IF NOT EXISTS idx_spaces_updated_at ON spaces(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_stocktake_items_stocktake ON stocktake_items(stocktake_id);

CREATE INDEX IF NOT EXISTS idx_stocktake_items_variant ON stocktake_items(variant_id);

CREATE INDEX IF NOT EXISTS idx_stocktakes_status ON stocktakes(status);

CREATE INDEX IF NOT EXISTS idx_stocktakes_created_id ON stocktakes(created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_system_stats_projection_updated_at ON system_stats_projection(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_timeline_action ON order_timeline(action_type);

CREATE INDEX IF NOT EXISTS idx_timeline_created ON order_timeline(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_timeline_order ON order_timeline(order_id);

CREATE INDEX IF NOT EXISTS idx_variant_audit_logs_product_time ON variant_audit_logs (product_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_variant_audit_logs_variant_time ON variant_audit_logs (variant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_variant_demand_projection_total_demand ON variant_demand_projection(total_demand DESC);

CREATE INDEX IF NOT EXISTS idx_variant_demand_projection_updated_at ON variant_demand_projection(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_variant_images_image ON variant_images(image_id);

CREATE INDEX IF NOT EXISTS idx_variant_images_primary ON variant_images(variant_id, is_primary, sort_order);

CREATE UNIQUE INDEX IF NOT EXISTS idx_variant_images_single_primary ON variant_images(variant_id) WHERE is_primary = 1;

CREATE INDEX IF NOT EXISTS idx_variant_snapshot_projection_product_id ON variant_snapshot_projection(product_id);

CREATE INDEX IF NOT EXISTS idx_variant_snapshot_projection_updated_at ON variant_snapshot_projection(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_variants_id_product ON product_variants(id, product_id);

CREATE INDEX IF NOT EXISTS idx_variants_product ON product_variants(product_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_variants_variant_code ON product_variants(variant_code);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vuc_active_system_code_unique
    ON variant_upstream_codes(system_code)
    WHERE status = 'active' AND TRIM(system_code) <> '';

CREATE INDEX IF NOT EXISTS idx_vuc_product_active_order
    ON variant_upstream_codes(product_id, status, is_primary DESC, year DESC, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_vuc_variant_active_order
    ON variant_upstream_codes(variant_id, status, is_primary DESC, year DESC, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_vuc_system_code_norm
    ON variant_upstream_codes(system_code_norm);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vuc_system_code_norm_active
    ON variant_upstream_codes(system_code_norm)
    WHERE status = 'active' AND TRIM(system_code_norm) <> '';

CREATE INDEX IF NOT EXISTS idx_vuc_supplier_code_norm
    ON variant_upstream_codes(supplier_code_norm)
    WHERE supplier_code_norm IS NOT NULL AND supplier_code_norm <> '';

CREATE INDEX IF NOT EXISTS idx_pie_product_status ON product_image_embeddings(product_id, status);

CREATE INDEX IF NOT EXISTS idx_pie_status_updated ON product_image_embeddings(status, updated_at);

CREATE INDEX IF NOT EXISTS idx_pie_content_hash_model_ready ON product_image_embeddings(content_hash, model_id, dimensions) WHERE status = 'ready' AND vector_int8 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pie_pending_priority ON product_image_embeddings(is_primary DESC, updated_at ASC) WHERE status IN ('pending', 'failed');

CREATE INDEX IF NOT EXISTS idx_vss_active ON visual_search_snapshots(is_active, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_visual_search_snapshots_single_active ON visual_search_snapshots(is_active) WHERE is_active = 1;

CREATE INDEX IF NOT EXISTS idx_webhook_event_subscriptions_event ON webhook_event_subscriptions(event_type, webhook_id);

CREATE INDEX IF NOT EXISTS idx_webhook_logs_created ON webhook_logs(created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_logs_delivery_attempt ON webhook_logs(webhook_id, delivery_key, attempt_number) WHERE delivery_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_webhook_logs_delivery_key ON webhook_logs(delivery_key, webhook_id, success, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_logs_event_id ON webhook_logs(event_id);

CREATE INDEX IF NOT EXISTS idx_webhook_logs_webhook ON webhook_logs(webhook_id);

CREATE INDEX IF NOT EXISTS idx_sales_favorites_salesperson_created ON sales_favorites(salesperson_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_favorites_product ON sales_favorites(product_id);

CREATE INDEX IF NOT EXISTS idx_store_inv_variant_onhand ON store_inventory_balances(variant_id, on_hand DESC);
CREATE INDEX IF NOT EXISTS idx_store_inv_store_updated ON store_inventory_balances(store_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_transfers_from_status ON store_inventory_transfers(from_store_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_transfers_to_status ON store_inventory_transfers(to_store_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_transfers_variant_created ON store_inventory_transfers(variant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stores_active_sort ON stores(is_active, sort_order ASC, name ASC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique ON users(phone) WHERE phone IS NOT NULL AND TRIM(phone) != '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wechat_openid_unique ON users(wechat_openid) WHERE wechat_openid IS NOT NULL AND TRIM(wechat_openid) != '';

CREATE INDEX IF NOT EXISTS idx_users_active_created ON users(is_active, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_users_primary_store ON users(primary_store_id) WHERE primary_store_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_owner ON users(is_owner) WHERE is_owner = 1;

CREATE INDEX IF NOT EXISTS idx_ura_scope_role ON user_role_assignments(scope_type, scope_id, role, user_id);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, revoked_at, expires_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_family ON user_sessions(family_id, revoked_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_revoked_at ON user_sessions(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_salespersons_user_id_unique ON salespersons(user_id) WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_salespersons_store_id ON salespersons(store_id) WHERE store_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_store_created ON orders(store_id, created_at DESC) WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_store_status_created ON orders(store_id, status, created_at DESC) WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_login_lockouts_expires ON login_lockouts(window_expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_customers_primary_store ON customers(primary_store_id);
CREATE INDEX IF NOT EXISTS idx_customer_communications_store ON customer_communications(store_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_key_hash ON api_keys(key_hash) WHERE key_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_store_inventory_ledger_store_variant_created ON store_inventory_ledger(store_id, variant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_inventory_ledger_ref ON store_inventory_ledger(reference_type, reference_id);
CREATE INDEX IF NOT EXISTS idx_blobs_gc_state_eligible ON blobs(gc_state, gc_eligible_at) WHERE gc_state != 'active';
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status_retry ON webhook_deliveries(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_delivery_key ON webhook_deliveries(webhook_id, delivery_key);
CREATE INDEX IF NOT EXISTS idx_email_delivery_logs_created_at ON email_delivery_logs(created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_action_sessions_idempotency_key ON ai_action_sessions(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_rate_limit_buckets_expires ON ai_rate_limit_buckets(expires_at);

-- ===========================================================================
-- 5. 触发器 (51 triggers)
-- ===========================================================================

CREATE TRIGGER IF NOT EXISTS customers_fts_ad AFTER DELETE ON customers BEGIN
    INSERT INTO customers_fts(customers_fts, rowid, name, phone, company)
    VALUES ('delete', old.rowid, old.name, old.phone, old.company);
END;

CREATE TRIGGER IF NOT EXISTS customers_fts_ai AFTER INSERT ON customers BEGIN
    INSERT INTO customers_fts(rowid, name, phone, company)
    VALUES (new.rowid, new.name, new.phone, new.company);
END;

CREATE TRIGGER IF NOT EXISTS customers_fts_au AFTER UPDATE ON customers BEGIN
    INSERT INTO customers_fts(customers_fts, rowid, name, phone, company)
    VALUES ('delete', old.rowid, old.name, old.phone, old.company);
    INSERT INTO customers_fts(rowid, name, phone, company)
    VALUES (new.rowid, new.name, new.phone, new.company);
END;

CREATE TRIGGER IF NOT EXISTS files_ad AFTER DELETE ON files BEGIN
  INSERT INTO files_fts(files_fts, rowid, name) VALUES('delete', old.rowid, old.name);
END;

CREATE TRIGGER IF NOT EXISTS files_ai AFTER INSERT ON files BEGIN
  INSERT INTO files_fts(rowid, name) VALUES (new.rowid, new.name);
END;

CREATE TRIGGER IF NOT EXISTS files_au AFTER UPDATE ON files BEGIN
  INSERT INTO files_fts(files_fts, rowid, name) VALUES('delete', old.rowid, old.name);
  INSERT INTO files_fts(rowid, name) VALUES (new.rowid, new.name);
END;

CREATE TRIGGER IF NOT EXISTS orders_fts_ad AFTER DELETE ON orders BEGIN
    INSERT INTO orders_fts(orders_fts, rowid, order_no, summary_name, summary_brand, summary_sku)
    VALUES ('delete', old.rowid, old.order_no, old.summary_name, old.summary_brand, old.summary_sku);
END;

CREATE TRIGGER IF NOT EXISTS orders_fts_ai AFTER INSERT ON orders BEGIN
    INSERT INTO orders_fts(rowid, order_no, summary_name, summary_brand, summary_sku)
    VALUES (new.rowid, new.order_no, new.summary_name, new.summary_brand, new.summary_sku);
END;

CREATE TRIGGER IF NOT EXISTS orders_fts_au AFTER UPDATE ON orders BEGIN
    INSERT INTO orders_fts(orders_fts, rowid, order_no, summary_name, summary_brand, summary_sku)
    VALUES ('delete', old.rowid, old.order_no, old.summary_name, old.summary_brand, old.summary_sku);
    INSERT INTO orders_fts(rowid, order_no, summary_name, summary_brand, summary_sku)
    VALUES (new.rowid, new.order_no, new.summary_name, new.summary_brand, new.summary_sku);
END;

CREATE TRIGGER IF NOT EXISTS products_fts_ad AFTER DELETE ON products BEGIN
    INSERT INTO products_fts(products_fts, rowid, name, spu, description, series)
    VALUES ('delete', old.rowid, old.name, old.spu, old.description, old.series);
END;

CREATE TRIGGER IF NOT EXISTS products_fts_ai AFTER INSERT ON products BEGIN
    INSERT INTO products_fts(rowid, name, spu, description, series)
    VALUES (new.rowid, new.name, new.spu, new.description, new.series);
END;

CREATE TRIGGER IF NOT EXISTS products_fts_au AFTER UPDATE ON products BEGIN
    INSERT INTO products_fts(products_fts, rowid, name, spu, description, series)
    VALUES ('delete', old.rowid, old.name, old.spu, old.description, old.series);
    INSERT INTO products_fts(rowid, name, spu, description, series)
    VALUES (new.rowid, new.name, new.spu, new.description, new.series);
END;

CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_ad
AFTER DELETE ON order_lines
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = OLD.order_id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = OLD.order_id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = OLD.order_id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = OLD.order_id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_ai
AFTER INSERT ON order_lines
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = NEW.order_id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = NEW.order_id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = NEW.order_id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = NEW.order_id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_au
AFTER UPDATE OF order_id, snapshot_name, ordered_qty, procured_qty, received_qty, shipped_qty, cancelled_qty, created_at, id ON order_lines
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id IN (OLD.order_id, NEW.order_id)
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id IN (OLD.order_id, NEW.order_id)
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id IN (OLD.order_id, NEW.order_id) AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id IN (OLD.order_id, NEW.order_id)
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_ad
AFTER DELETE ON order_returns
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = OLD.order_id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = OLD.order_id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = OLD.order_id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = OLD.order_id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_ai
AFTER INSERT ON order_returns
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = NEW.order_id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = NEW.order_id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = NEW.order_id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = NEW.order_id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_au
AFTER UPDATE OF order_id, quantity, status ON order_returns
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id IN (OLD.order_id, NEW.order_id)
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id IN (OLD.order_id, NEW.order_id)
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id IN (OLD.order_id, NEW.order_id) AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id IN (OLD.order_id, NEW.order_id)
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_orders_ai
AFTER INSERT ON orders
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = NEW.id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = NEW.id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = NEW.id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = NEW.id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_orders_au
AFTER UPDATE OF delivery_status, delivered_at ON orders
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = NEW.id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = NEW.id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = NEW.id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = NEW.id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_orders_variant_binding_insert
BEFORE INSERT ON orders
FOR EACH ROW
WHEN NEW.variant_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'orders.variant_id requires matching product_id')
  WHERE NEW.product_id IS NULL;

  SELECT RAISE(ABORT, 'orders.variant_id must belong to product_id')
  WHERE NOT EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv.id = NEW.variant_id
      AND pv.product_id = NEW.product_id
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_orders_variant_binding_update
BEFORE UPDATE OF product_id, variant_id ON orders
FOR EACH ROW
WHEN NEW.variant_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'orders.variant_id requires matching product_id')
  WHERE NEW.product_id IS NULL;

  SELECT RAISE(ABORT, 'orders.variant_id must belong to product_id')
  WHERE NOT EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv.id = NEW.variant_id
      AND pv.product_id = NEW.product_id
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_payments_type_amount_sign_insert
BEFORE INSERT ON payments
FOR EACH ROW
WHEN NEW.type IS NULL
  OR NEW.amount IS NULL
  OR NOT ((NEW.type = 'payment' AND NEW.amount > 0) OR (NEW.type = 'refund' AND NEW.amount < 0))
BEGIN
  SELECT RAISE(ABORT, 'payments.amount sign must match payments.type (payment > 0, refund < 0)');
END;

CREATE TRIGGER IF NOT EXISTS trg_payments_type_amount_sign_update
BEFORE UPDATE OF type, amount ON payments
FOR EACH ROW
WHEN NEW.type IS NULL
  OR NEW.amount IS NULL
  OR NOT ((NEW.type = 'payment' AND NEW.amount > 0) OR (NEW.type = 'refund' AND NEW.amount < 0))
BEGIN
  SELECT RAISE(ABORT, 'payments.amount sign must match payments.type (payment > 0, refund < 0)');
END;

CREATE TRIGGER IF NOT EXISTS trg_poi_variant_binding_insert
BEFORE INSERT ON purchase_order_items
FOR EACH ROW
WHEN NEW.variant_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'purchase_order_items.variant_id requires matching product_id')
  WHERE NEW.product_id IS NULL;

  SELECT RAISE(ABORT, 'purchase_order_items.variant_id must belong to product_id')
  WHERE NOT EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv.id = NEW.variant_id
      AND pv.product_id = NEW.product_id
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_poi_variant_binding_update
BEFORE UPDATE OF product_id, variant_id ON purchase_order_items
FOR EACH ROW
WHEN NEW.variant_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'purchase_order_items.variant_id requires matching product_id')
  WHERE NEW.product_id IS NULL;

  SELECT RAISE(ABORT, 'purchase_order_items.variant_id must belong to product_id')
  WHERE NOT EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv.id = NEW.variant_id
      AND pv.product_id = NEW.product_id
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_product_dimensions_max_active_insert
BEFORE INSERT ON product_dimensions
WHEN NEW.status = 'active'
BEGIN
  SELECT CASE
    WHEN (
      SELECT COUNT(*)
      FROM product_dimensions
      WHERE product_id = NEW.product_id AND status = 'active'
    ) >= 3
    THEN RAISE(ABORT, 'active dimensions limit reached')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_product_dimensions_max_active_update
BEFORE UPDATE OF status ON product_dimensions
WHEN NEW.status = 'active' AND OLD.status <> 'active'
BEGIN
  SELECT CASE
    WHEN (
      SELECT COUNT(*)
      FROM product_dimensions
      WHERE product_id = NEW.product_id AND status = 'active'
    ) >= 3
    THEN RAISE(ABORT, 'active dimensions limit reached')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_products_generate_product_code
AFTER INSERT ON products
FOR EACH ROW
WHEN NEW.product_code IS NULL OR TRIM(NEW.product_code) = ''
BEGIN
    UPDATE products
    SET product_code = 'P' || UPPER(SUBSTR(REPLACE(NEW.id, '-', ''), 1, 12))
    WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_spaces_variant_binding_insert
BEFORE INSERT ON spaces
FOR EACH ROW
WHEN NEW.variant_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'spaces.variant_id requires matching product_id')
  WHERE NEW.product_id IS NULL;

  SELECT RAISE(ABORT, 'spaces.variant_id must belong to product_id')
  WHERE NOT EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv.id = NEW.variant_id
      AND pv.product_id = NEW.product_id
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_spaces_variant_binding_update
BEFORE UPDATE OF product_id, variant_id ON spaces
FOR EACH ROW
WHEN NEW.variant_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'spaces.variant_id requires matching product_id')
  WHERE NEW.product_id IS NULL;

  SELECT RAISE(ABORT, 'spaces.variant_id must belong to product_id')
  WHERE NOT EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv.id = NEW.variant_id
      AND pv.product_id = NEW.product_id
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_insert_guard
BEFORE INSERT ON variant_images
FOR EACH ROW
WHEN NEW.is_primary = 1
BEGIN
  UPDATE variant_images
  SET is_primary = 0, updated_at = unixepoch() * 1000
  WHERE variant_id = NEW.variant_id
    AND is_primary = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_repair_after_delete
AFTER DELETE ON variant_images
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM variant_images vi
  WHERE vi.variant_id = OLD.variant_id
    AND vi.is_primary = 1
)
BEGIN
  UPDATE variant_images
  SET is_primary = 1, updated_at = unixepoch() * 1000
  WHERE id = (
    SELECT vi.id
    FROM variant_images vi
    WHERE vi.variant_id = OLD.variant_id
    ORDER BY vi.sort_order ASC, vi.created_at ASC, vi.id ASC
    LIMIT 1
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_repair_after_insert
AFTER INSERT ON variant_images
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM variant_images vi
  WHERE vi.variant_id = NEW.variant_id
    AND vi.is_primary = 1
)
BEGIN
  UPDATE variant_images
  SET is_primary = 1, updated_at = unixepoch() * 1000
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_repair_after_update
AFTER UPDATE OF variant_id, is_primary ON variant_images
FOR EACH ROW
WHEN OLD.variant_id <> NEW.variant_id
BEGIN
  UPDATE variant_images
  SET is_primary = 1, updated_at = unixepoch() * 1000
  WHERE id = (
    SELECT vi.id
    FROM variant_images vi
    WHERE vi.variant_id = OLD.variant_id
    ORDER BY vi.sort_order ASC, vi.created_at ASC, vi.id ASC
    LIMIT 1
  )
  AND NOT EXISTS (
    SELECT 1
    FROM variant_images vi
    WHERE vi.variant_id = OLD.variant_id
      AND vi.is_primary = 1
  );

  UPDATE variant_images
  SET is_primary = 1, updated_at = unixepoch() * 1000
  WHERE id = (
    SELECT vi.id
    FROM variant_images vi
    WHERE vi.variant_id = NEW.variant_id
    ORDER BY vi.sort_order ASC, vi.created_at ASC, vi.id ASC
    LIMIT 1
  )
  AND NOT EXISTS (
    SELECT 1
    FROM variant_images vi
    WHERE vi.variant_id = NEW.variant_id
      AND vi.is_primary = 1
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_update_guard
BEFORE UPDATE OF is_primary, variant_id ON variant_images
FOR EACH ROW
WHEN NEW.is_primary = 1
BEGIN
  UPDATE variant_images
  SET is_primary = 0, updated_at = unixepoch() * 1000
  WHERE variant_id = NEW.variant_id
    AND id <> NEW.id
    AND is_primary = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_variants_generate_variant_code
AFTER INSERT ON product_variants
FOR EACH ROW
WHEN NEW.variant_code IS NULL OR TRIM(NEW.variant_code) = ''
BEGIN
    UPDATE product_variants
    SET variant_code = 'V' || UPPER(SUBSTR(REPLACE(NEW.id, '-', ''), 1, 12))
    WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_visual_search_quota_scope_insert
BEFORE INSERT ON visual_search_quota
FOR EACH ROW
WHEN NEW.scope IS NULL OR NEW.scope NOT IN ('online', 'backfill', 'total')
BEGIN
  SELECT RAISE(ABORT, 'visual_search_quota.scope must be one of online, backfill, total');
END;

CREATE TRIGGER IF NOT EXISTS trg_visual_search_quota_scope_update
BEFORE UPDATE OF scope ON visual_search_quota
FOR EACH ROW
WHEN NEW.scope IS NULL OR NEW.scope NOT IN ('online', 'backfill', 'total')
BEGIN
  SELECT RAISE(ABORT, 'visual_search_quota.scope must be one of online, backfill, total');
END;

CREATE TRIGGER IF NOT EXISTS trg_webhook_event_subscriptions_ad
AFTER DELETE ON webhooks
BEGIN
  DELETE FROM webhook_event_subscriptions WHERE webhook_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_webhook_event_subscriptions_ai
AFTER INSERT ON webhooks
BEGIN
  DELETE FROM webhook_event_subscriptions WHERE webhook_id = NEW.id;
  INSERT OR IGNORE INTO webhook_event_subscriptions (webhook_id, event_type)
  SELECT
    NEW.id,
    je.value
  FROM json_each(CASE WHEN json_valid(NEW.events) THEN NEW.events ELSE '[]' END) je
  WHERE je.type = 'text';
END;

CREATE TRIGGER IF NOT EXISTS trg_webhook_event_subscriptions_au
AFTER UPDATE OF events ON webhooks
BEGIN
  DELETE FROM webhook_event_subscriptions WHERE webhook_id = NEW.id;
  INSERT OR IGNORE INTO webhook_event_subscriptions (webhook_id, event_type)
  SELECT
    NEW.id,
    je.value
  FROM json_each(CASE WHEN json_valid(NEW.events) THEN NEW.events ELSE '[]' END) je
  WHERE je.type = 'text';
END;

CREATE TRIGGER IF NOT EXISTS trg_stores_sync_name_to_users_and_salespersons
AFTER UPDATE OF name ON stores
FOR EACH ROW
WHEN COALESCE(OLD.name, '') != COALESCE(NEW.name, '')
BEGIN
    UPDATE users
    SET store = NEW.name,
        updated_at = COALESCE(NEW.updated_at, unixepoch() * 1000)
    WHERE primary_store_id = NEW.id;

    UPDATE salespersons
    SET store = NEW.name,
        updated_at = COALESCE(NEW.updated_at, unixepoch() * 1000)
    WHERE store_id = NEW.id
      AND COALESCE(store, '') != COALESCE(NEW.name, '');
END;

CREATE TRIGGER IF NOT EXISTS trg_users_sync_salesperson_projection
AFTER UPDATE OF username, name, primary_store_id, store, phone, is_active ON users
FOR EACH ROW
BEGIN
    UPDATE salespersons
    SET name = COALESCE(NULLIF(TRIM(NEW.name), ''), NEW.username),
        store_id = NEW.primary_store_id,
        store = NEW.store,
        phone = NEW.phone,
        is_active = CASE
            WHEN NEW.is_active = 1
                 AND EXISTS (
                     SELECT 1 FROM user_role_assignments ura
                     WHERE ura.user_id = NEW.id AND ura.role = 'sales'
                 )
              THEN 1
            ELSE 0
        END,
        updated_at = COALESCE(NEW.updated_at, unixepoch() * 1000)
    WHERE user_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_ura_sync_salesperson_active_ai
AFTER INSERT ON user_role_assignments
FOR EACH ROW
WHEN NEW.role = 'sales'
BEGIN
    UPDATE salespersons
    SET is_active = COALESCE(
            (SELECT CASE WHEN u.is_active = 1 THEN 1 ELSE 0 END FROM users u WHERE u.id = NEW.user_id),
            0
        ),
        updated_at = unixepoch() * 1000
    WHERE user_id = NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_ura_sync_salesperson_active_ad
AFTER DELETE ON user_role_assignments
FOR EACH ROW
WHEN OLD.role = 'sales'
BEGIN
    UPDATE salespersons
    SET is_active = CASE
            WHEN EXISTS (
                SELECT 1 FROM user_role_assignments ura
                WHERE ura.user_id = OLD.user_id AND ura.role = 'sales'
            )
                 AND COALESCE((SELECT u.is_active FROM users u WHERE u.id = OLD.user_id), 0) = 1
              THEN 1
            ELSE 0
        END,
        updated_at = unixepoch() * 1000
    WHERE user_id = OLD.user_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_ura_sync_salesperson_active_au
AFTER UPDATE OF user_id, role ON user_role_assignments
FOR EACH ROW
WHEN OLD.role = 'sales' OR NEW.role = 'sales'
BEGIN
    UPDATE salespersons
    SET is_active = CASE
            WHEN EXISTS (
                SELECT 1 FROM user_role_assignments ura
                WHERE ura.user_id = OLD.user_id AND ura.role = 'sales'
            )
                 AND COALESCE((SELECT u.is_active FROM users u WHERE u.id = OLD.user_id), 0) = 1
              THEN 1
            ELSE 0
        END,
        updated_at = unixepoch() * 1000
    WHERE user_id = OLD.user_id;

    UPDATE salespersons
    SET is_active = CASE
            WHEN EXISTS (
                SELECT 1 FROM user_role_assignments ura
                WHERE ura.user_id = NEW.user_id AND ura.role = 'sales'
            )
                 AND COALESCE((SELECT u.is_active FROM users u WHERE u.id = NEW.user_id), 0) = 1
              THEN 1
            ELSE 0
        END,
        updated_at = unixepoch() * 1000
    WHERE user_id = NEW.user_id
      AND NEW.user_id != OLD.user_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_files_reject_null_is_deleted_insert
BEFORE INSERT ON files
FOR EACH ROW
WHEN NEW.is_deleted IS NULL
BEGIN
  SELECT RAISE(ABORT, 'files.is_deleted cannot be NULL');
END;

CREATE TRIGGER IF NOT EXISTS trg_files_reject_null_is_deleted_update
BEFORE UPDATE OF is_deleted ON files
FOR EACH ROW
WHEN NEW.is_deleted IS NULL
BEGIN
  SELECT RAISE(ABORT, 'files.is_deleted cannot be NULL');
END;

CREATE TRIGGER IF NOT EXISTS trg_folders_reject_null_is_deleted_insert
BEFORE INSERT ON folders
FOR EACH ROW
WHEN NEW.is_deleted IS NULL
BEGIN
  SELECT RAISE(ABORT, 'folders.is_deleted cannot be NULL');
END;

CREATE TRIGGER IF NOT EXISTS trg_folders_reject_null_is_deleted_update
BEFORE UPDATE OF is_deleted ON folders
FOR EACH ROW
WHEN NEW.is_deleted IS NULL
BEGIN
  SELECT RAISE(ABORT, 'folders.is_deleted cannot be NULL');
END;

-- ===========================================================================
-- 6. 基础种子数据 (Initial Seed Data)
-- ===========================================================================

INSERT OR IGNORE INTO folders (id, parent_id, name, description, share_token, is_public, created_at, updated_at)
VALUES ('root', NULL, '根目录', '默认根目录', NULL, 0, strftime('%s', 'now') * 1000, strftime('%s', 'now') * 1000);

INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_system)
VALUES ('sys_root', NULL, '_System', 1735689600000, 1735689600000, 1);

INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_system)
VALUES ('sys_products', 'sys_root', 'Products', 1735689600000, 1735689600000, 1);

INSERT OR IGNORE INTO SystemSettings ("key", "value", "category", "description", "updatedAt")
VALUES (
    'inventory.cross_store_visibility_mode',
    'off',
    'inventory',
    '跨店库存可见性模式：off(严格隔离) | availability_only(仅显示有货门店) | exact_quantity(显示精确现货件数)',
    strftime('%s', 'now')
);

-- 标准品类树种子行（与 migrations/0112_atomic_product_categories.sql 终态 78 条保持一致）
INSERT OR IGNORE INTO categories (id, name, parent_id, sort_order) VALUES
  ('cat_tableware', '餐桌器皿', NULL, 10),
  ('cat_homedecor', '家居陈设', NULL, 20),
  ('cat_fragrance', '家居香氛', NULL, 30),
  ('cat_perfume_care', '香水洗护', NULL, 40),
  ('cat_stationery', '文具出版', NULL, 50),
  ('cat_accessories', '配饰织物', NULL, 60),
  ('cat_boutique_vm', '专柜物料与试用装', NULL, 70),
  ('cat_dev_seed', '测试与待清理商品', NULL, 90);

INSERT OR IGNORE INTO categories (id, name, parent_id, sort_order) VALUES
  -- ① 餐桌器皿 (32 个原子品类)
  ('cat_tw_dinner_plate', '餐盘', 'cat_tableware', 105),
  ('cat_tw_flat_plate', '平盘', 'cat_tableware', 110),
  ('cat_tw_dessert_plate', '甜品盘', 'cat_tableware', 115),
  ('cat_tw_soup_plate', '汤盘', 'cat_tableware', 120),
  ('cat_tw_deep_plate', '深盘', 'cat_tableware', 125),
  ('cat_tw_tray', '托盘', 'cat_tableware', 130),
  ('cat_tw_serving_platter', '服务盘', 'cat_tableware', 135),
  ('cat_tw_cutting_board', '砧板', 'cat_tableware', 138),
  ('cat_tw_footed_plate', '高足盘', 'cat_tableware', 140),
  ('cat_tw_cake_stand', '蛋糕架', 'cat_tableware', 145),
  ('cat_tw_bowl', '餐碗', 'cat_tableware', 150),
  ('cat_tw_salad_bowl', '沙拉碗', 'cat_tableware', 155),
  ('cat_tw_small_dish', '小碟', 'cat_tableware', 160),
  ('cat_tw_saucer', '杯碟', 'cat_tableware', 165),
  ('cat_tw_tea_cup', '茶杯', 'cat_tableware', 170),
  ('cat_tw_coffee_cup', '咖啡杯', 'cat_tableware', 172),
  ('cat_tw_espresso_cup', '意式浓缩杯', 'cat_tableware', 174),
  ('cat_tw_chocolate_cup', '巧克力杯', 'cat_tableware', 176),
  ('cat_tw_mugs', '马克杯', 'cat_tableware', 180),
  ('cat_tw_ring_cup', '指环杯', 'cat_tableware', 185),
  ('cat_tw_water_glass', '水杯', 'cat_tableware', 190),
  ('cat_tw_wine_glass', '高脚酒杯', 'cat_tableware', 195),
  ('cat_tw_pitcher', '水壶', 'cat_tableware', 200),
  ('cat_tw_teapot', '茶壶', 'cat_tableware', 205),
  ('cat_tw_coffee_pot', '咖啡壶', 'cat_tableware', 208),
  ('cat_tw_tureen', '汤盅', 'cat_tableware', 210),
  ('cat_tw_sauce_boat', '酱汁船', 'cat_tableware', 215),
  ('cat_tw_sugar_bowl', '糖罐', 'cat_tableware', 220),
  ('cat_tw_egg_cup', '蛋杯', 'cat_tableware', 225),
  ('cat_tw_chopstick_rest', '筷架', 'cat_tableware', 230),
  ('cat_tw_table_acc', '餐桌配件', 'cat_tableware', 235),
  ('cat_tw_cutlery', '刀叉勺', 'cat_tableware', 290),

  -- ② 家居陈设 (12 个原子品类)
  ('cat_hd_vase', '花瓶', 'cat_homedecor', 210),
  ('cat_hd_planter', '花盆', 'cat_homedecor', 215),
  ('cat_hd_lamp', '灯具', 'cat_homedecor', 220),
  ('cat_hd_candleholder', '烛台', 'cat_homedecor', 225),
  ('cat_hd_lampshade', '灯罩', 'cat_homedecor', 230),
  ('cat_hd_storage_box', '储物盒', 'cat_homedecor', 235),
  ('cat_hd_jar', '盖罐', 'cat_homedecor', 240),
  ('cat_hd_ashtray', '烟灰缸', 'cat_homedecor', 245),
  ('cat_hd_sculpture', '雕塑摆件', 'cat_homedecor', 250),
  ('cat_hd_wall_decor', '壁饰浮雕', 'cat_homedecor', 255),
  ('cat_hd_furniture', '家居家具', 'cat_homedecor', 260),
  ('cat_hd_kintsugi', '金缮孤品', 'cat_homedecor', 310),

  -- ③ 家居香氛 (7 个原子品类)
  ('cat_fr_candle', '香氛蜡烛', 'cat_fragrance', 310),
  ('cat_fr_candle_refill', '蜡烛补充装', 'cat_fragrance', 315),
  ('cat_fr_world_incense', '世界线香', 'cat_fragrance', 320),
  ('cat_fr_gift_set', '香氛礼盒', 'cat_fragrance', 325),
  ('cat_fr_incense_holder', '线香插', 'cat_fragrance', 330),
  ('cat_fr_censer', '香炉', 'cat_fragrance', 335),
  ('cat_fr_candle_acc', '蜡烛配件', 'cat_fragrance', 340),

  -- ④ 香水洗护 (5 个原子品类)
  ('cat_pc_eau_de_parfum', '香水', 'cat_perfume_care', 410),
  ('cat_pc_cologne', '古龙水', 'cat_perfume_care', 415),
  ('cat_pc_body_care', '身体洗护', 'cat_perfume_care', 420),
  ('cat_pc_soap_dish', '皂碟', 'cat_perfume_care', 425),
  ('cat_pc_home_clean', '家居清洁', 'cat_perfume_care', 450),

  -- ⑤ 文具出版 (5 个原子品类)
  ('cat_st_notebook', '笔记本', 'cat_stationery', 510),
  ('cat_st_card', '艺术贺卡', 'cat_stationery', 520),
  ('cat_st_writing', '书写笔', 'cat_stationery', 530),
  ('cat_st_eraser', '香氛橡皮', 'cat_stationery', 535),
  ('cat_st_book', '艺术画册', 'cat_stationery', 540),

  -- ⑥ 配饰织物 (4 个原子品类)
  ('cat_ac_necklace', '项链', 'cat_accessories', 610),
  ('cat_ac_bag', '包袋', 'cat_accessories', 620),
  ('cat_ac_apron', '围裙', 'cat_accessories', 630),
  ('cat_ac_tea_towel', '茶巾', 'cat_accessories', 635),

  -- 非卖隔离分类兜底
  ('cat_vm_testers', '香水与香氛试用装', 'cat_boutique_vm', 710),
  ('cat_vm_scenting', '闻香瓶与试香耗材', 'cat_boutique_vm', 720),
  ('cat_vm_props', '陈列道具与展示底座', 'cat_boutique_vm', 730),
  ('cat_vm_packaging', '礼品包装与客用物料', 'cat_boutique_vm', 740),
  ('cat_dev_local_seed', '本地开发演示商品', 'cat_dev_seed', 910);

-- 0132 预订单无标实拍图视觉归并结果表
CREATE TABLE IF NOT EXISTS preorder_visual_triage_results (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  order_line_id TEXT NOT NULL,
  image_file_id TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  confidence_tier TEXT NOT NULL DEFAULT 'low' CHECK (confidence_tier IN ('high', 'medium', 'low')),
  recommended_action TEXT NOT NULL DEFAULT 'new_sourcing' CHECK (recommended_action IN ('link_history', 'compare_candidates', 'new_sourcing')),
  top_score REAL NOT NULL DEFAULT 0,
  candidates_json TEXT NOT NULL DEFAULT '[]',
  clues_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'linked', 'sourcing_confirmed')),
  trigger_event_id TEXT,
  run_seq INTEGER NOT NULL DEFAULT 1,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  reviewed_by TEXT,
  reviewed_at INTEGER,
  review_note TEXT,
  resolved_product_id TEXT,
  resolved_variant_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (order_id, order_line_id),
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (image_file_id) REFERENCES files(id) ON DELETE SET NULL,
  FOREIGN KEY (resolved_product_id) REFERENCES products(id) ON DELETE SET NULL,
  FOREIGN KEY (resolved_variant_id) REFERENCES product_variants(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_order
  ON preorder_visual_triage_results(order_id, status);

CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_status_created
  ON preorder_visual_triage_results(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_content_hash
  ON preorder_visual_triage_results(content_hash);

CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_order_line
  ON preorder_visual_triage_results(order_line_id);

-- 0133 海外买手店动态采购意见卡白名单情报源表
CREATE TABLE IF NOT EXISTS procurement_intel_sources (
  id TEXT PRIMARY KEY,
  product_id TEXT REFERENCES products(id) ON DELETE CASCADE,
  brand TEXT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'ja', 'fr')),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_procurement_intel_sources_enabled_product
  ON procurement_intel_sources(is_enabled, product_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_procurement_intel_sources_brand_enabled
  ON procurement_intel_sources(brand, is_enabled);
