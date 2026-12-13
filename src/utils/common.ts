/**
 * 通用工具函数
 */
import { DateUtils } from './date';

/**
 * 获取今天（北京时间 UTC+8）的日期字符串 (YYYY-MM-DD)
 * 与 DateUtils.getBeijingDateStr 统一口径，避免北京时间 00:00–07:59 期间 UTC 退一天。
 * @returns e.g. "2023-10-27"
 */
export function getTodayISOString(): string {
  return DateUtils.getBeijingDateStr();
}

/**
 * 生成随机 ID (用于本地临时数据)
 * @param prefix - ID 前缀
 */
export function generateRandomId(prefix: string = 'local'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}
