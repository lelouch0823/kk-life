/**
 * 公共常量定义
 * @module utils/constants
 */

// 应用名称 (用于页面标题等)
export const APP_NAME: string = 'B1OCK Index';

// 图片文件扩展名
export const IMAGE_EXTENSIONS: string[] = [
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
];

// 可压缩文件扩展名
export const COMPRESSIBLE_EXTENSIONS: string[] = ['js', 'css', 'html', 'json', 'xml', 'svg'];

// 静态资源扩展名
export const STATIC_EXTENSIONS: string[] = [
  'js',
  'css',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'woff',
  'woff2',
  'ttf',
  'eot',
  'ico',
];

// API 路径前缀
export const API_PREFIX: string = '/api/manage';

// API 端点
export const API = {
  // 文件夹
  FOLDERS: `${API_PREFIX}/folders`,
  FOLDER_BY_ID: (id: string | number) => `${API_PREFIX}/folders/${id}`,
  FOLDER_UPLOAD: (id: string | number) => `${API_PREFIX}/folders/${id}/upload`,

  // 文件管理
  FILES: `${API_PREFIX}/files`,

  // 分享
  SHARES: `${API_PREFIX}/shares`,

  // 空间
  SPACES: `${API_PREFIX}/spaces`,
  SPACE_BY_ID: (id: string | number) => `${API_PREFIX}/spaces/${id}`,
  SPACE_FILES: (id: string | number) => `${API_PREFIX}/spaces/${id}/files`,
  SPACE_STATS: (id: string | number) => `${API_PREFIX}/spaces/${id}/stats`,
  SPACE_SUBSPACES: (id: string | number) => `${API_PREFIX}/spaces/${id}/subspaces`,
  SPACE_BY_PRODUCT: (productId: string | number) => `${API_PREFIX}/spaces/product/${productId}`,

  // 公开访问
  PUBLIC_GALLERY: (token: string) => `/api/gallery/${token}`,
  PUBLIC_SPACE: (token: string) => `/api/space/${token}`,

  // 销售员与统一成员/门店管理
  SALESPERSONS: `${API_PREFIX}/salespersons`,
  MEMBERS: `${API_PREFIX}/members`,
  MEMBER_BY_ID: (id: string | number) => `${API_PREFIX}/members/${id}`,
  MEMBER_SESSIONS: (id: string | number) => `${API_PREFIX}/members/${id}/sessions`,
  MEMBER_SESSION_REVOKE: (id: string | number, sid: string | number) =>
    `${API_PREFIX}/members/${id}/sessions/${sid}`,
  MEMBER_FORCE_LOGOUT: (id: string | number) => `${API_PREFIX}/members/${id}/force-logout`,
  MEMBER_TRANSFER_OWNERSHIP: (id: string | number) =>
    `${API_PREFIX}/members/${id}/transfer-ownership`,
  STORES: `${API_PREFIX}/stores`,
  STORE_BY_ID: (id: string | number) => `${API_PREFIX}/stores/${id}`,
  STORE_TRANSFER_PEERS: `${API_PREFIX}/stores/transfer-peers`,
  STORE_VARIANTS_SEARCH: `${API_PREFIX}/stores/variants/search`,
  STORE_INVENTORY_POLICY: `${API_PREFIX}/stores/inventory/policy`,
  STORE_INVENTORY_VISIBILITY: `${API_PREFIX}/stores/inventory/visibility`,
  STORE_INVENTORY: (id: string | number) => `${API_PREFIX}/stores/${id}/inventory`,
  STORE_TRANSFERS: `${API_PREFIX}/store-transfers`,
  STORE_TRANSFER_ACTION: (id: string | number, action: string) =>
    `${API_PREFIX}/store-transfers/${id}/${action}`,

  // 统计
  STATS: `${API_PREFIX}/stats`,

  // 文件操作
  MOVE: `${API_PREFIX}/move`,
  MANAGE_UPLOAD: `${API_PREFIX}/upload`,
  CHECK_HASH: `${API_PREFIX}/files/check-hash`, // 原始文件 hash 预检查
  INSTANT_UPLOAD: `${API_PREFIX}/files/instant-upload`, // R2（审查 F-2）：秒传服务端认领建行

  // 回收站
  TRASH: `${API_PREFIX}/trash`,
  TRASH_RESTORE: `${API_PREFIX}/trash/restore`,
  TRASH_DELETE: `${API_PREFIX}/trash/delete`, // Permanent delete specific items
  TRASH_EMPTY: `${API_PREFIX}/trash/empty`,

  // 认证（全站统一身份与会话管理）
  LOGIN: '/api/v1/auth/login',
  AUTH_REFRESH: '/api/v1/auth/refresh',
  LOGOUT: '/api/v1/auth/logout',
  AUTH_LOGOUT_ALL: '/api/v1/auth/logout-all',
  AUTH_CHANGE_PASSWORD: '/api/v1/auth/change-password',
  AUTH_SESSIONS: '/api/v1/auth/sessions',
  AUTH_SESSION_REVOKE: (sid: string | number) => `/api/v1/auth/sessions/${sid}`,
  USER: '/api/v1/auth/me',
  PERMISSIONS: '/api/v1/permissions',
  PERMISSIONS_USER: '/api/v1/permissions/user',
  PERMISSIONS_CHECK: '/api/v1/permissions/check',

  // 销售端 API（无 URL Token，有状态双令牌 HttpOnly Cookie 鉴权）
  SALES_AUTH: '/api/sales/auth/me',
  SALES_LOGIN: '/api/sales/auth/login',
  SALES_REFRESH: '/api/sales/auth/refresh',
  SALES_LOGOUT: '/api/sales/auth/logout',
  SALES_LOGOUT_ALL: '/api/sales/auth/logout-all',
  SALES_SESSIONS: '/api/sales/auth/sessions',
  SALES_SESSION_REVOKE: (sid: string) => `/api/sales/auth/sessions/${sid}`,
  SALES_ORDER_LIST: '/api/sales/orders',
  SALES_ORDER_CREATE: '/api/sales/orders',
  SALES_ORDER_DETAIL: (id: string | number) => `/api/sales/orders/${id}`,
  SALES_ORDER_COMMENT: (id: string | number) => `/api/sales/orders/${id}/comment`,
  SALES_ORDER_READ: (id: string | number) => `/api/sales/orders/${id}/read`,
  SALES_ORDER_PRECHECK: '/api/sales/orders/precheck',
  SALES_UPLOAD: '/api/sales/upload',
  SALES_STATS: '/api/sales/stats',
  SALES_AI_STREAM: '/api/sales/ai/stream',
  SALES_AI_CHAT: '/api/sales/ai/chat',
  SALES_SPACES: '/api/sales/spaces',
  SALES_SPACE_DETAIL: (id: string | number) => `/api/sales/spaces/${id}`,
  SALES_PRODUCTS: '/api/sales/products',
  SALES_PRODUCT_CATALOG_INDEX: '/api/sales/products/catalog-index',
  SALES_PRODUCT_SUGGEST: '/api/sales/products/suggest',
  SALES_PRODUCT_VISUAL_SEARCH: '/api/sales/products/visual-search',
  SALES_PRODUCT_VISUAL_SEARCH_STATUS: '/api/sales/products/visual-search/status',
  SALES_PRODUCT_DETAIL: (id: string | number) => `/api/sales/products/${id}`,
  SALES_FAVORITES: '/api/sales/favorites',
  SALES_FAVORITES_SUMMARY: '/api/sales/favorites/summary',
  SALES_FAVORITE_BY_PRODUCT: (productId: string | number) => `/api/sales/favorites/${productId}`,

  // 管理端订单 API
  MANAGE_ORDERS: `/api/manage/orders`,
  MANAGE_ORDER_BY_ID: (id: string | number) => `/api/manage/orders/${id}`,
  MANAGE_ORDER_UPDATE: (id: string | number) => `/api/manage/orders/${id}`,
  MANAGE_ORDER_STATUS: (id: string | number) => `/api/manage/orders/${id}/status`,
  MANAGE_ORDER_DELIVERY_CONFIRM: (id: string | number) =>
    `/api/manage/orders/${id}/delivery-confirmation`,
  MANAGE_ORDER_COMMENT: (id: string | number) => `/api/manage/orders/${id}/comment`,
  MANAGE_ORDER_LINE_RESERVE: (id: string | number, lineId: string | number) =>
    `/api/manage/orders/${id}/lines/${lineId}/reserve`,
  MANAGE_ORDER_LINE_RELEASE: (id: string | number, lineId: string | number) =>
    `/api/manage/orders/${id}/lines/${lineId}/release`,
  MANAGE_ORDER_LINE_SHIP: (id: string | number, lineId: string | number) =>
    `/api/manage/orders/${id}/lines/${lineId}/ship`,
  MANAGE_ORDER_LINE_UNSHIP: (id: string | number, lineId: string | number) =>
    `/api/manage/orders/${id}/lines/${lineId}/unship`,
  MANAGE_ORDER_LINE_RETURN: (id: string | number, lineId: string | number) =>
    `/api/manage/orders/${id}/lines/${lineId}/return`,
  MANAGE_ORDER_EXPORT: `${API_PREFIX}/orders/export`,
  MANAGE_DASHBOARD_STATS: '/api/manage/orders/stats',
  MANAGE_DASHBOARD_OVERVIEW: '/api/manage/dashboard/overview',
  MANAGE_ORDER_BATCH: `${API_PREFIX}/orders/batch`,
  MANAGE_ORDER_PRECHECK: (id: string | number) => `/api/manage/orders/${id}/precheck`,
  MANAGE_PREORDER_TRIAGE: '/api/manage/preorder-triage',
  MANAGE_PREORDER_TRIAGE_CONFIRM: (resultId: string | number) =>
    `/api/manage/preorder-triage/${resultId}/confirm`,
  MANAGE_PREORDER_TRIAGE_SOURCING: (resultId: string | number) =>
    `/api/manage/preorder-triage/${resultId}/confirm-sourcing`,
  MANAGE_PREORDER_TRIAGE_RERUN: (resultId: string | number) =>
    `/api/manage/preorder-triage/${resultId}/rerun`,
  MANAGE_PROCUREMENT_ADVICE: '/api/manage/procurement-advice',
  MANAGE_PROCUREMENT_INTEL_SOURCES: '/api/manage/procurement-advice/sources',

  // 订单付款记录 API
  MANAGE_ORDER_PAYMENTS: (id: string | number) => `/api/manage/orders/${id}/payments`,
  MANAGE_ORDER_REFUNDS: (id: string | number) => `/api/manage/orders/${id}/refunds`,
  MANAGE_ORDER_PAYMENT_DELETE: (id: string | number, paymentId: string) =>
    `/api/manage/orders/${id}/payments/${paymentId}`,

  // 应收账款 API
  MANAGE_RECEIVABLES: '/api/manage/receivables',

  MANAGE_CUSTOMERS: '/api/manage/customers',
  MANAGE_CUSTOMER: '/api/manage/customers',
  MANAGE_CUSTOMER_ORDERS: (id: string | number) => `/api/manage/customers/${id}/orders`,
  MANAGE_CUSTOMER_STATS: (id: string | number) => `/api/manage/customers/${id}/stats`,
  MANAGE_CUSTOMER_TAGS: (id: string | number) => `/api/manage/customers/${id}/tags`,
  MANAGE_CUSTOMER_TAG: (id: string | number, tagName: string) =>
    `/api/manage/customers/${id}/tags/${encodeURIComponent(tagName)}`,
  MANAGE_CUSTOMER_ALL_TAGS: '/api/manage/customers/tags',
  MANAGE_CUSTOMER_COMMUNICATIONS: (id: string | number) =>
    `/api/manage/customers/${id}/communications`,
  MANAGE_CUSTOMER_COMMUNICATION: (id: string | number, commId: string) =>
    `/api/manage/customers/${id}/communications/${commId}`,
  MANAGE_CUSTOMER_BATCH_TAGS: '/api/manage/customers/batch/tags',
  MANAGE_CUSTOMER_BATCH_EXPORT: '/api/manage/customers/batch/export',
  MANAGE_CUSTOMER_EXPORT: '/api/manage/customers/export',
  MANAGE_CUSTOMER_IMPORT_CONFIRM: '/api/manage/customers/import/confirm',

  // 商品管理
  MANAGE_PRODUCTS: `${API_PREFIX}/products`,
  MANAGE_PRODUCT_BY_ID: (id: string | number) => `${API_PREFIX}/products/${id}`,
  MANAGE_PRODUCT_BATCH_STATUS: `${API_PREFIX}/products/batch/status`,

  // 分类管理
  MANAGE_CATEGORIES: `${API_PREFIX}/categories`,
  MANAGE_CATEGORY_BY_ID: (id: string) => `${API_PREFIX}/categories/${id}`,
  MANAGE_CATEGORY_PRODUCTS: (id: string) => `${API_PREFIX}/categories/${id}/products`,

  // 订货总览
  MANAGE_GOODS_OVERVIEW: `${API_PREFIX}/goods-overview`,
  MANAGE_GOODS_OVERVIEW_SUMMARY: `${API_PREFIX}/goods-overview/summary`,
  MANAGE_GOODS_OVERVIEW_EXPORT: `${API_PREFIX}/goods-overview/export`,

  // 采购单管理
  MANAGE_PURCHASE_ORDERS: `${API_PREFIX}/purchase-orders`,
  MANAGE_PURCHASE_ORDER_BY_ID: (id: string | number) => `${API_PREFIX}/purchase-orders/${id}`,
  MANAGE_PURCHASE_ORDER_STATUS: (id: string | number) =>
    `${API_PREFIX}/purchase-orders/${id}/status`,
  MANAGE_PURCHASE_ORDER_ITEMS: (id: string | number) => `${API_PREFIX}/purchase-orders/${id}/items`,
  MANAGE_PURCHASE_ORDER_ITEM: (id: string | number, itemId: string | number) =>
    `${API_PREFIX}/purchase-orders/${id}/items/${itemId}`,
  MANAGE_PURCHASE_ORDER_RECEIPTS: (id: string | number) =>
    `${API_PREFIX}/purchase-orders/${id}/receipts`,
  MANAGE_PURCHASE_ORDER_RECEIPT_REVERSAL: (id: string | number, receiptId: string | number) =>
    `${API_PREFIX}/purchase-orders/${id}/receipts/${receiptId}/reversal`,
  MANAGE_PURCHASE_ORDER_SHORTAGE_CLOSURES: (id: string | number) =>
    `${API_PREFIX}/purchase-orders/${id}/shortage-closures`,
  MANAGE_PURCHASE_ORDER_ALLOCATE: (id: string | number) =>
    `${API_PREFIX}/purchase-orders/${id}/allocate`,
  MANAGE_PURCHASE_ORDER_FROM_ORDERS: `${API_PREFIX}/purchase-orders/from-orders`,
  MANAGE_PURCHASE_ORDER_SUGGESTIONS: `${API_PREFIX}/purchase-orders/suggestions`,
  MANAGE_PURCHASE_ORDER_STATS: `${API_PREFIX}/purchase-orders/stats`,

  // 库存预警看板
  MANAGE_INVENTORY_DASHBOARD: `${API_PREFIX}/inventory-dashboard`,

  // 库存盘点
  MANAGE_STOCKTAKES: `${API_PREFIX}/stocktakes`,
  MANAGE_STOCKTAKE_BY_ID: (id: string) => `${API_PREFIX}/stocktakes/${id}`,
  MANAGE_STOCKTAKE_ITEMS: (id: string) => `${API_PREFIX}/stocktakes/${id}/items`,
  MANAGE_STOCKTAKE_ADJUST: (id: string) => `${API_PREFIX}/stocktakes/${id}/adjust`,
  MANAGE_STOCKTAKE_CANCEL: (id: string) => `${API_PREFIX}/stocktakes/${id}/cancel`,

  MANAGE_OUTBOX: `${API_PREFIX}/outbox`,
  MANAGE_OUTBOX_BY_ID: (id: string | number) => `${API_PREFIX}/outbox/${id}`,
  MANAGE_AUDIT_REPLAY_DRY_RUN: `${API_PREFIX}/audit-replay/dry-run`,
  MANAGE_AUDIT_REPLAY_EXECUTE: `${API_PREFIX}/audit-replay/execute`,

  NOTIFICATIONS: '/api/manage/notifications',
  NOTIFICATIONS_READ: (id: string | number) => `/api/manage/notifications/${id}/read`,
  AI: {
    CHAT: '/api/manage/ai/chat',
    STREAM: '/api/manage/ai/stream',
    REPORT: '/api/manage/ai/report',
  } as const,

  // 功能开关
  FEATURE_FLAGS: `${API_PREFIX}/feature-flags`,
  FEATURE_FLAG_BY_KEY: (key: string) => `${API_PREFIX}/feature-flags/${key}`,

  // 销售端通知 API
  SALES_NOTIFICATIONS: '/api/sales/notifications',
  SALES_NOTIFICATIONS_READ: (id: string | number) => `/api/sales/notifications/${id}/read`,

  // 销售人员管理 API
  SALESPERSON_BY_ID: (id: string | number) => `${API_PREFIX}/salespersons/${id}`,
  SALESPERSON_RESET_TOKEN: (id: string | number) => `${API_PREFIX}/salespersons/${id}/reset-token`,
  SALESPERSON_RANKING: `${API_PREFIX}/salespersons/ranking`,

  // 其他
  TURNSTILE_VERIFY: '/api/turnstile/verify',
} as const;

// 前端路由 (用于跳转和生成分享链接)
export const ROUTES = {
  GALLERY: (token: string) => `/gallery/${token}`,
  SPACE: (token: string) => `/space/${token}`,
  FILE: (id: string | number) => `/file/${id}`,
  SALES_PORTAL: '/sales',
  ADMIN: '/admin',
} as const;

// 分页默认值
export const DEFAULT_PAGE_SIZE: number = 20;
export const SALES_ORDER_PAGE_SIZE: number = 20;
export const DASHBOARD_LIMIT: number = 10;
// 上传限制
export const MAX_UPLOAD_SIZE: number = 100 * 1024 * 1024; // 100MB (Cloudflare Workers Limit)
