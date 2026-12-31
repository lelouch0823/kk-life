/**
 * 跨前后端共享采购单数量约束与数值归一化工具
 * 严格保持纯净，仅允许依赖 shared/utils/ 内纯逻辑模块。
 */
import { toNonNegativeInt, toNumber } from './number.js';

function normalizePositiveInt(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function modInverseBigInt(a, m) {
  let t = 0n;
  let newT = 1n;
  let r = m;
  let newR = ((a % m) + m) % m;
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r !== 1n) return null;
  return ((t % m) + m) % m;
}

/**
 * 精确计算满足 `qty >= max(requestedQty, moq)`、`(qty - moq) % orderStep === 0`、`qty % packSize === 0`
 * 的最小整数解（扩展欧几里得 CRT 求解，O(log n) 无搜索窗口截断）。
 * 当约束组本身不存在任何整数解时返回 `null`（调用方不得把未对齐原值伪装成合法建议量）。
 */
export function getSuggestedOrderQuantity(requestedQty, constraints = {}) {
  const moq = normalizePositiveInt(constraints.moq, 1);
  const orderStep = normalizePositiveInt(constraints.orderStep, 1);
  const packSize = normalizePositiveInt(constraints.packSize, 1);
  const start = BigInt(Math.max(normalizePositiveInt(requestedQty, 1), moq));

  // 解 x = moq + k * orderStep 且 x % packSize === 0 → k * a ≡ -c (mod m)
  const a = BigInt(orderStep);
  const m = BigInt(packSize);
  const c = BigInt(moq);
  const g = gcdBigInt(a, m);
  if (c % g !== 0n) return null;

  const l = (a / g) * m;
  const m1 = m / g;
  const inv = m1 === 1n ? 1n : modInverseBigInt(a / g, m1);
  if (inv === null) return null;
  const rhs = (((-c / g) % m1) + m1) % m1;
  const k0 = (rhs * inv) % m1;
  const x0 = (((c + k0 * a) % l) + l) % l;
  const delta = (((x0 - start) % l) + l) % l;
  const result = start + delta;
  return result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : null;
}

export function validateOrderQuantity(quantity, constraints = {}) {
  const moq = normalizePositiveInt(constraints.moq, 1);
  const orderStep = normalizePositiveInt(constraints.orderStep, 1);
  const packSize = normalizePositiveInt(constraints.packSize, 1);
  const qty = normalizePositiveInt(quantity, 1);

  const valid = qty >= moq && (qty - moq) % orderStep === 0 && qty % packSize === 0;
  if (valid) return { valid: true, reason: '', suggestedQuantity: qty, feasible: true };

  const suggestedQuantity = getSuggestedOrderQuantity(qty, { moq, orderStep, packSize });
  return {
    valid: false,
    reason: '数量不满足 MOQ/步长/箱规 约束',
    suggestedQuantity,
    feasible: suggestedQuantity !== null,
  };
}

/** 将值转为有限数字，非有限时返回 fallback */
export function normalizeDecimal(value, fallback = 0) {
  return toNumber(value, fallback);
}

/** 将值转为有限数字或 null（空值返回 null） */
export function normalizeNullableDecimal(value) {
  if (value === '' || value === null || value === undefined) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/** 将值转为非负整数（收货数量专用） */
export function normalizeReceiptQty(value) {
  return toNonNegativeInt(value || 0);
}
