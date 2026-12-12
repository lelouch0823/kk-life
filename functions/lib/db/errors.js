/**
 * D1/SQLite 错误判断工具
 *
 * 统一处理 D1 常见错误类型，避免各 Repository 重复实现。
 *
 * @module lib/db/errors
 */

function normalizeErrorMessage(error) {
  if (error && typeof error === 'object' && 'message' in error && error.message !== undefined) {
    return String(error.message).toLowerCase();
  }
  return String(error || '').toLowerCase();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 判断是否为 UNIQUE 约束冲突错误
 * @param {unknown} error - 捕获的异常
 * @returns {boolean}
 */
export function isUniqueConstraintError(error) {
  return normalizeErrorMessage(error).includes('unique constraint failed');
}

/**
 * 判断是否为缺少列错误（schema 迁移期间的容错）
 * 使用标识符边界正则匹配，避免如 id 误命中 order_id。
 * @param {unknown} error - 捕获的异常
 * @param {string[]} columns - 要检查的列名列表，空数组表示匹配任意列
 * @returns {boolean}
 */
export function isMissingColumnError(error, columns = []) {
  const msg = normalizeErrorMessage(error);
  const marker = 'no such column';
  const markerIndex = msg.indexOf(marker);
  if (markerIndex === -1) return false;
  if (!columns || columns.length === 0) return true;

  const detail = msg.slice(markerIndex + marker.length);
  return columns.some((column) => {
    const normalized = String(column || '')
      .trim()
      .toLowerCase();
    if (!normalized) return false;
    const pattern = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(normalized)}(?:[^a-z0-9_]|$)`);
    return pattern.test(detail);
  });
}

/**
 * 判断是否为外键约束错误
 * @param {unknown} error - 捕获的异常
 * @returns {boolean}
 */
export function isForeignKeyError(error) {
  return normalizeErrorMessage(error).includes('foreign key');
}

/**
 * 判断是否为 NOT NULL 约束错误
 * @param {unknown} error - 捕获的异常
 * @returns {boolean}
 */
export function isNotNullError(error) {
  return normalizeErrorMessage(error).includes('not null');
}

/**
 * 判断是否为 batch 内前序写入断言失败（changes() != 1 触发 json_extract('not-json')）
 * @param {unknown} error - 捕获的异常
 * @returns {boolean}
 */
export function isPreviousWriteAssertionError(error) {
  return normalizeErrorMessage(error).includes('malformed json');
}

/**
 * 判断是否为 CHECK 约束冲突错误
 * @param {unknown} error - 捕获的异常
 * @returns {boolean}
 */
export function isCheckConstraintError(error) {
  return normalizeErrorMessage(error).includes('check constraint failed');
}

/**
 * 判断是否为 SQLite/D1 锁忙错误
 * @param {unknown} error - 捕获的异常
 * @returns {boolean}
 */
export function isBusyError(error) {
  const msg = normalizeErrorMessage(error);
  return (
    msg.includes('sqlite_busy') ||
    msg.includes('database is locked') ||
    msg.includes('database is busy')
  );
}

/**
 * 判断是否为 Cloudflare D1 配额超限错误（如免费版每日行写入/行读取上限）
 * @param {unknown} error - 捕获的异常
 * @returns {boolean}
 */
export function isD1QuotaExceededError(error) {
  const msg = normalizeErrorMessage(error);
  return (
    msg.includes("exceeded d1's free tier") ||
    msg.includes('daily row write limit') ||
    msg.includes('daily row read limit') ||
    (msg.includes('d1_error') && msg.includes('quota'))
  );
}
