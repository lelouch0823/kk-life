/**
 * @fileoverview 后端常量定义
 * 统一管理魔法数值，避免硬编码
 */
import {
  ORDER_ALL_STATUSES,
  ORDER_CANONICAL_STATUSES,
  ORDER_RESERVATION_ACTIVE_STATUSES as SHARED_ORDER_RESERVATION_ACTIVE_STATUSES,
  ORDER_STATUS_ALIASES,
  normalizeOrderStatus,
} from '../../../shared/utils/order-state-machine.js';

// 时间单位常量（毫秒）
export const MS_PER_SECOND = 1000;
export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;

// 时间单位常量（秒）
export const SECONDS_PER_DAY = 86_400;
export const SECONDS_PER_WEEK = 604_800;

// CORS 配置
export const CORS_MAX_AGE = 86400;

// D1 数据库操作限制
// D1 的 SQL IN 子句和 batch 操作的最大条目数
export const D1_MAX_IN_CLAUSE_SIZE = 100;
export const D1_MAX_BATCH_SIZE = 100;
export const D1_CHUNK_SIZE = 100;

// 分页默认值
export const DEFAULT_PAGE_LIMIT = 20;
export const LARGE_PAGE_LIMIT = 50;

// 缓存 TTL（秒）— 语义化分层
export const CACHE_TTL_REALTIME = 15; // 高频变化数据（通知、回收站）
export const CACHE_TTL_SHORT = 20; // 中频变化数据（仪表盘、采购单）
export const CACHE_TTL_MEDIUM = 30; // 低频变化数据（列表、分类、开关）
export const CACHE_TTL_LONG = 60; // 统计数据
export const CACHE_TTL_STATIC = 120; // 低频统计数据（设置、上传趋势）

// JWT/Cookie 过期时间（7 天）
export const JWT_EXPIRY_SECONDS = 7 * SECONDS_PER_DAY;

// 限流默认参数
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX_REQUESTS = 100;

// 订单状态列表（派生自 shared/utils/order-state-machine.js 单一真源）
export const ORDER_STATUSES = [...ORDER_ALL_STATUSES];

export const ORDER_FILTER_STATUSES = [...ORDER_CANONICAL_STATUSES];

// 预留活跃状态：订单处于这些状态时，inventory_balances.reserved 持有该
// 订单的订单级需求预留（DemandService 进入 +qty / 离开 -qty）。硬删除、
// 归档等旁路操作必须先经 void 流转释放预留，否则预留成为无法回收的死账
//（审查 B8）。单一真源：派生自 shared/utils/order-state-machine.js
export const ORDER_RESERVATION_ACTIVE_STATUSES = SHARED_ORDER_RESERVATION_ACTIVE_STATUSES;

export const ORDER_DELIVERY_STATUSES = [
  'not_shipped',
  'in_transit',
  'delivered',
  'partially_returned',
  'returned',
];

// 订单列表进度状态选项
export const ORDER_PROCUREMENT_STATUSES = [
  'unprocured',
  'planned',
  'ordered',
  'partially_procured',
  'fully_procured',
  'partially_received',
  'arrived',
  'ready',
  'partially_shipped',
  'completed',
  'cancelled',
];

const ORDER_PROCUREMENT_STATUS_ALIASES = Object.freeze({
  none: 'unprocured',
  partially_arrived: 'partially_received',
});

const ORDER_PROCUREMENT_STATUS_EXPANSIONS = Object.freeze({
  unprocured: ['unprocured', 'none'],
  partially_received: ['partially_received', 'partially_arrived'],
});

export function normalizeOrderProcurementStatus(status) {
  if (!status) return null;
  const normalized = ORDER_PROCUREMENT_STATUS_ALIASES[status] || status;
  return ORDER_PROCUREMENT_STATUSES.includes(normalized) ? normalized : null;
}

export function expandOrderProcurementStatusFilter(status) {
  const normalized = normalizeOrderProcurementStatus(status);
  if (!normalized) return [];
  return ORDER_PROCUREMENT_STATUS_EXPANSIONS[normalized] || [normalized];
}

export function normalizeOrderStatusFilter(status) {
  if (!status) return null;
  const canonical = normalizeOrderStatus(status);
  return ORDER_FILTER_STATUSES.includes(canonical) ? canonical : null;
}

export const ORDER_STATUS_GROUP_FILTERS = Object.freeze({
  in_progress: Object.freeze(['confirmed', 'production', 'shipping']),
  completed: Object.freeze(['fulfilled', 'delivered']),
});

export function normalizeOrderStatusFilterToken(status) {
  const raw = String(status || '')
    .trim()
    .toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ORDER_STATUS_GROUP_FILTERS, raw)) return raw;
  return normalizeOrderStatusFilter(status);
}

export function expandOrderStatusFilter(status) {
  const raw = String(status || '')
    .trim()
    .toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ORDER_STATUS_GROUP_FILTERS, raw)) {
    return [...ORDER_STATUS_GROUP_FILTERS[raw]];
  }
  const normalized = normalizeOrderStatusFilter(status);
  if (!normalized) return [];
  const aliases = Object.entries(ORDER_STATUS_ALIASES)
    .filter(([, target]) => target === normalized)
    .map(([alias]) => alias);
  return [normalized, ...aliases];
}

export function normalizeOrderDeliveryStatusFilter(status) {
  if (!status) return null;
  const normalized = String(status).trim().toLowerCase();
  return ORDER_DELIVERY_STATUSES.includes(normalized) ? normalized : null;
}
