/**
 * 采购与预订单共享设置解析纯工具（叶子模块，不依赖其他业务服务）。
 */

export const PREORDER_LEAD_TIME_SETTING_KEY = 'procurement.default_lead_time_days';
export const DEFAULT_LEAD_TIME_DAYS = 7;
export const LEAD_TIME_MIN_DAYS = 1;
export const LEAD_TIME_MAX_DAYS = 365;

/**
 * 仅「表不存在」属于可降级结构缺失；`no such column` 属于代码或 Schema 漂移错误，必须向上抛出。
 */
export function isMissingTableError(error) {
  return String(error?.message || '')
    .toLowerCase()
    .includes('no such table');
}

/**
 * 解析 SystemSettings 中的正整数配置（兼容 JSON {"value":120}、{"value":"120"} 或纯数字字符串）。
 */
export function parseSettingPositiveInt(raw, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  let value = raw;
  if (value && typeof value === 'object' && 'value' in value) {
    value = value.value;
  } else if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      value = parsed && typeof parsed === 'object' ? parsed.value : undefined;
    } catch {
      value = undefined;
    }
  }
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
