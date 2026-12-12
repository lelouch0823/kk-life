/**
 * Re-export from services/_shared/ — canonical location.
 * 保留此文件以兼容路由层的相对导入。
 */
export {
  scheduleCategoryCacheInvalidation,
  scheduleProductCacheInvalidation,
} from '../../../../../services/_shared/cache-invalidation.js';
