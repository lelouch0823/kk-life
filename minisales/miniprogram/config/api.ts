/**
 * B1OCK Index 小程序 API 端点与环境解析真源（全量对齐现网无 :token 统一架构）
 */

export const CLIENT_SURFACE = 'miniprogram' as const;

export function resolveApiBaseUrl(): string {
  const globalCfg = (globalThis as { __MINISALES_CONFIG__?: { API_BASE_URL?: string } })
    .__MINISALES_CONFIG__;
  if (globalCfg?.API_BASE_URL) {
    return globalCfg.API_BASE_URL.replace(/\/+$/, '');
  }

  try {
    if (typeof wx !== 'undefined' && typeof wx.getAccountInfoSync === 'function') {
      const envVersion = wx.getAccountInfoSync()?.miniProgram?.envVersion;
      if (envVersion === 'release') {
        return 'https://index.kaylaart.com';
      }
      if (envVersion === 'trial') {
        return 'https://preview.kk-life-32r.pages.dev';
      }
    }
  } catch {
    // 单测或工具降级到本地
  }

  return 'http://127.0.0.1:8080';
}

export const API_ENDPOINTS = {
  // 统一认证
  authLogin: '/api/v1/auth/login',
  authWechatLogin: '/api/v1/auth/wechat-login',
  authRefresh: '/api/v1/auth/refresh',
  authLogout: '/api/v1/auth/logout',
  authLogoutAll: '/api/v1/auth/logout-all',
  authMe: '/api/v1/auth/me',
  authChangePassword: '/api/v1/auth/change-password',
  authBindWechat: '/api/v1/auth/bind-wechat',

  // 销售画像、媒体票据、统计与设备安全
  salesMe: '/api/sales/auth/me',
  salesMediaToken: '/api/sales/auth/media-token',
  salesSessions: '/api/sales/auth/sessions',
  salesSessionById: (sid: string) => `/api/sales/auth/sessions/${encodeURIComponent(sid)}`,
  salesLogout: '/api/sales/auth/logout',
  salesLogoutAll: '/api/sales/auth/logout-all',
  salesBindWechat: '/api/sales/bind-wechat',
  salesStats: '/api/sales/stats',

  // 选品图鉴、联想搜索与以图搜图
  salesProducts: '/api/sales/products',
  salesProductSuggest: '/api/sales/products/suggest',
  salesVisualSearchStatus: '/api/sales/products/visual-search/status',
  salesVisualSearch: '/api/sales/products/visual-search',
  salesProductById: (id: string) => `/api/sales/products/${encodeURIComponent(id)}`,

  // 收藏夹
  salesFavoritesSummary: '/api/sales/favorites/summary',
  salesFavorites: '/api/sales/favorites',
  salesFavoriteByProduct: (productId: string) =>
    `/api/sales/favorites/${encodeURIComponent(productId)}`,

  // 预订单与附件上传
  salesOrders: '/api/sales/orders',
  salesOrderById: (id: string) => `/api/sales/orders/${encodeURIComponent(id)}`,
  salesOrderRead: (id: string) => `/api/sales/orders/${encodeURIComponent(id)}/read`,
  salesOrderComment: (id: string) => `/api/sales/orders/${encodeURIComponent(id)}/comment`,
  salesUpload: '/api/sales/upload',

  // 通知与共享空间
  salesNotifications: '/api/sales/notifications',
  salesNotificationRead: (id: string) =>
    `/api/sales/notifications/${encodeURIComponent(id)}/read`,
  salesSpaces: '/api/sales/spaces',
  salesSpaceById: (id: string) => `/api/sales/spaces/${encodeURIComponent(id)}`,
} as const;

export const STORAGE_KEYS = {
  ACCESS_TOKEN: 'kk_mp_access_token_v2',
  REFRESH_TOKEN: 'kk_mp_refresh_token_v2',
  USER_PROFILE: 'kk_mp_user_profile_v2',
  SALES_PROFILE: 'kk_mp_sales_profile_v2',
  ACTIVE_STORE_ID: 'kk_mp_active_store_id_v2',
  LOGIN_METHOD: 'kk_mp_login_method_v2',
  WECHAT_ENABLED: 'kk_mp_wechat_enabled_v2',
  BAG_PREFIX: 'kk_mp_preorder_bag_v2:',
  BAG_DRAFT_PREFIX: 'kk_mp_bag_draft_v2:',
  FORM_DRAFT_PREFIX: 'kk_mp_order_draft_v2:',
  SEARCH_HISTORY_PREFIX: 'kk_mp_search_history_v2:',
  VIEW_MODE_PREFIX: 'kk_mp_view_mode_v2:',
} as const;

export const ROUTES = {
  CATALOG: '/pages/catalog/index',
  FAVORITES: '/pages/favorites/index',
  ORDERS: '/pages/orders/index',
  SPACES: '/pages/spaces/index',
  LOGIN: '/pages/login/index',
  CHANGE_PASSWORD: '/pages/change-password/index',
  SEARCH: '/subpackages/catalog/pages/search/index',
  PRODUCT_DETAIL: '/subpackages/catalog/pages/product-detail/index',
  ORDER_CREATE: '/subpackages/orders/pages/create/index',
  ORDER_DETAIL: '/subpackages/orders/pages/detail/index',
  STATS: '/subpackages/orders/pages/stats/index',
  SPACE_DETAIL: '/subpackages/spaces/pages/detail/index',
} as const;
