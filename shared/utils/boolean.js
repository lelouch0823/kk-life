/**
 * 跨前后端共享布尔标志解析器（单一真源）
 * 严格保持纯净，严禁导入 functions/ 或 src/。
 */

const TRUTHY_STRINGS = new Set(['true', '1', 'yes', 'on']);
const FALSY_STRINGS = new Set(['false', '0', 'no', 'off']);

/**
 * 解析布尔配置值/开关值（避免 Boolean('false') === true 陷阱）。
 *
 * @param {unknown} value
 * @param {boolean} [defaultValue=false]
 * @returns {boolean}
 */
export function parseBooleanFlag(value, defaultValue = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return Boolean(defaultValue);
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (TRUTHY_STRINGS.has(normalized)) return true;
    if (FALSY_STRINGS.has(normalized)) return false;
    return Boolean(defaultValue);
  }
  return Boolean(defaultValue);
}
