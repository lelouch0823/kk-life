/**
 * 跨前后端共享财务金额原语（整数“分”核算真源）
 * 严格保持纯净，严禁导入 functions/ 或 src/。
 */

export const MAX_MONEY_AMOUNT = 99_999_999.99;

function normalizeZero(value) {
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

/**
 * 将金额转换为整数分（规避 IEEE-754 浮点误差，如 0.1 + 0.2、1.005 * 100）。
 * 非法或非有限输入返回 fallback（默认 0）。
 *
 * @param {number|string|null|undefined} amount
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function toCents(amount, fallback = 0) {
  if (amount === null || amount === undefined || amount === '') {
    return normalizeZero(Math.trunc(Number.isFinite(fallback) ? fallback : 0));
  }

  const numeric = typeof amount === 'number' ? amount : Number(String(amount).trim());
  if (!Number.isFinite(numeric)) {
    return normalizeZero(Math.trunc(Number.isFinite(fallback) ? fallback : 0));
  }

  // 对标准十进制字符串/数字进行精确小数位缩放，规避 1.005 * 100 = 100.49999999999999
  const sign = numeric < 0 ? -1 : 1;
  const scaled = Math.round((Math.abs(numeric) + Number.EPSILON) * 100);
  return normalizeZero(sign * scaled);
}

/**
 * 将整数分转换为元（两位小数，归一化 -0 -> 0）。
 *
 * @param {number|string|null|undefined} cents
 * @returns {number}
 */
export function fromCents(cents) {
  const numeric = Number(cents);
  if (!Number.isFinite(numeric)) return 0;
  return normalizeZero(Math.trunc(numeric) / 100);
}

/**
 * 按分粒度四舍五入金额。
 *
 * @param {number|string|null|undefined} amount
 * @returns {number}
 */
export function roundMoney(amount) {
  return fromCents(toCents(amount, 0));
}

/**
 * 整数分精确求和。
 *
 * @param {...(number|string|null|undefined)} amounts
 * @returns {number}
 */
export function addMoney(...amounts) {
  let totalCents = 0;
  for (const amount of amounts) {
    totalCents += toCents(amount, 0);
  }
  return fromCents(totalCents);
}

/**
 * 整数分精确相减（a - b）。
 *
 * @param {number|string|null|undefined} a
 * @param {number|string|null|undefined} b
 * @returns {number}
 */
export function subtractMoney(a, b) {
  return fromCents(toCents(a, 0) - toCents(b, 0));
}

/**
 * 单价 × 数量精确核算（按分粒度舍入）。
 *
 * @param {number|string|null|undefined} unitPrice
 * @param {number|string|null|undefined} qty
 * @returns {number}
 */
export function multiplyMoney(unitPrice, qty) {
  const numericQty = Number(qty);
  if (!Number.isFinite(numericQty)) return 0;
  const unitCents = toCents(unitPrice, 0);
  const rawCents = unitCents * numericQty;
  const sign = rawCents < 0 ? -1 : 1;
  return fromCents(sign * Math.round(Math.abs(rawCents) + Number.EPSILON));
}

/**
 * 校验数值是否为合法分粒度金额（防止 1e20 等超大值因浮点精度溢出绕过两位小数校验）。
 *
 * @param {unknown} value
 * @param {{ allowZero?: boolean, allowNegative?: boolean, max?: number }} [options]
 * @returns {boolean}
 */
export function isValidMoneyAmount(
  value,
  { allowZero = false, allowNegative = false, max = MAX_MONEY_AMOUNT } = {}
) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (!allowNegative && value < 0) return false;
  if (!allowZero && value === 0) return false;
  if (Math.abs(value) > max) return false;
  const scaled = value * 100;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
}
