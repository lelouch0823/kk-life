/**
 * 共享工具模块 Barrel File
 * 集中导出后端实际通过 barrel 消费的共享工具，移除 Pages 专属 success/error 及零引用导出。
 *
 * 注意：Pages 文件式路由若需 response.js 工具请直接从 `api/utils/response.js` 导入；
 * Hono 路由一律使用 `c.json(...)` 与抛出 `AppError` 子类。
 *
 * @module _shared/utils
 */

// 消息常量
export { MSG } from '../api/utils/messages.js';

// 日期工具
export { DateUtils, getChinaDayStart, getChinaDateStr } from '../api/utils/date.js';

// ID 与密码学工具
export {
  generateId,
  generateShareToken,
  generatePrefixedId,
  hashPassword,
  verifyPassword,
  performDummyPasswordVerify,
  passwordHashNeedsMigration,
  generateHmacSignature,
  now,
  timestampToIso,
  sha256Hex,
  generateOrderNo,
} from '../api/utils/id.js';

// URL 生成工具
export { getShareUrl, getFileUrl } from '../api/utils/url.js';

// 认证工具
export {
  generateJWT,
  verifyJWT,
  ADMIN_AUTH_COOKIE,
  extractRequestToken,
  extractAdminAuthToken,
  verifyTurnstile,
  timingSafeCompare,
  isAdminUserContext,
  verifyApiKey,
} from '../api/utils/auth.js';

// 后端常量
export {
  CORS_MAX_AGE,
  ORDER_STATUSES,
  ORDER_FILTER_STATUSES,
  ORDER_DELIVERY_STATUSES,
  ORDER_PROCUREMENT_STATUSES,
  expandOrderStatusFilter,
  normalizeOrderStatusFilter,
  normalizeOrderDeliveryStatusFilter,
  normalizeOrderProcurementStatus,
} from '../api/utils/constants.js';

// 文件工具
export { storeFile } from '../api/utils/file-utils.js';
