import { z } from 'zod';
import { MAX_MONEY_AMOUNT, isValidMoneyAmount } from '../../../../shared/utils/money.js';

const TRUE_QUERY_LITERALS = new Set(['true', '1']);
const FALSE_QUERY_LITERALS = new Set(['false', '0']);

function parseQueryBooleanRaw(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === '') return undefined;
    if (TRUE_QUERY_LITERALS.has(normalized)) return true;
    if (FALSE_QUERY_LITERALS.has(normalized)) return false;
  }
  return value;
}

/**
 * 严格 Query 布尔解析原语（必填布尔）：
 * - 拒绝 `z.coerce.boolean()`（会将字符串 `"false"` / `"0"` 反转为 `true`）；
 * - 仅接受 `true` / `'true'` / `'1'` -> `true` 与 `false` / `'false'` / `'0'` -> `false`；
 * - 若需兼容空串 `""` 走可选或默认值语义，请使用 `optionalQueryBooleanSchema`
 *   或 `queryBooleanWithDefault(defaultValue)`（将 `.optional()` / `.default()` 置于预处理内层）。
 */
export const queryBooleanSchema = z.preprocess(parseQueryBooleanRaw, z.boolean());

/**
 * 可选 Query 布尔原语：空串 `""`、`null`、`undefined` 统一归一为 `undefined`；
 * 非布尔非法字面量（如 `"maybe"`）仍由内层 `z.boolean()` 拒绝返回 400。
 */
export const optionalQueryBooleanSchema = z.preprocess(
  parseQueryBooleanRaw,
  z.boolean().optional()
);

/**
 * 带默认值的 Query 布尔原语：空串 `""`、`null`、`undefined` 统一回退到 `defaultValue`；
 * `"false"` / `"0"` 精确解析为 `false`，非法字面量拒绝返回 400。
 *
 * @param {boolean} [defaultValue=false]
 */
export function queryBooleanWithDefault(defaultValue = false) {
  return z.preprocess(parseQueryBooleanRaw, z.boolean().default(Boolean(defaultValue)));
}

/**
 * 财务金额 Zod 原语（分粒度精确校验，防超大 IEEE-754 浮点溢出绕过两位小数检查）。
 *
 * @param {{
 *   allowZero?: boolean,
 *   allowNegative?: boolean,
 *   max?: number,
 *   coerce?: boolean,
 *   message?: string,
 * }} [options]
 */
export function moneyAmountSchema({
  allowZero = false,
  allowNegative = false,
  max = MAX_MONEY_AMOUNT,
  coerce = false,
  message = '金额最多两位小数',
} = {}) {
  let base = coerce ? z.coerce.number() : z.number();
  base = base.finite();
  if (!allowNegative) {
    base = allowZero ? base.min(0) : base.positive();
  }
  base = base.max(max);
  return base.refine((value) => isValidMoneyAmount(value, { allowZero, allowNegative, max }), {
    message,
  });
}

/**
 * 有界字符串数组原语（防止无界数组击穿 D1 100 参数/语句上限）。
 *
 * @param {number} max
 * @param {number} [itemMax=200]
 */
export function boundedStringArray(max, itemMax = 200) {
  return z.array(z.string().min(1).max(itemMax)).max(max);
}
