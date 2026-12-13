/**
 * 跨前后端共享库存供需与采购缺口计算真源
 * 严格保持纯净，严禁导入 functions/ 或 src/。
 *
 * B1 库存单一写入者恒等式：
 * - available = MAX(on_hand - reserved, 0)
 * - grossShortage = MAX(total_demand - on_hand, 0)（严禁用 available 与 total_demand 相减造成需求双扣）
 * - netShortage = MAX(total_demand - on_hand - in_transit_qty, 0)
 */

import { toNonNegativeInt } from './number.js';

/**
 * 计算毛缺口（需求 vs 现货在手量）
 *
 * @param {number|string|null|undefined} totalDemand
 * @param {number|string|null|undefined} onHand
 * @returns {number}
 */
export function computeGrossShortage(totalDemand, onHand) {
  return Math.max(toNonNegativeInt(totalDemand) - toNonNegativeInt(onHand), 0);
}

/**
 * 计算净缺口（扣除现货与已在途待收采购量）
 *
 * @param {number|string|null|undefined} totalDemand
 * @param {number|string|null|undefined} onHand
 * @param {number|string|null|undefined} [inTransitQty=0]
 * @returns {number}
 */
export function computeNetShortage(totalDemand, onHand, inTransitQty = 0) {
  return Math.max(
    toNonNegativeInt(totalDemand) - toNonNegativeInt(onHand) - toNonNegativeInt(inTransitQty),
    0
  );
}

/**
 * 统一推导变体库存与供需缺口快照。
 *
 * @param {{
 *   onHand?: number|string|null,
 *   reserved?: number|string|null,
 *   totalDemand?: number|string|null,
 *   inTransitQty?: number|string|null,
 * }} [input]
 * @returns {{
 *   onHand: number,
 *   reserved: number,
 *   available: number,
 *   totalDemand: number,
 *   inTransitQty: number,
 *   grossShortage: number,
 *   netShortage: number,
 *   shortage: number,
 * }}
 */
export function computeInventoryGap({
  onHand = 0,
  reserved = 0,
  totalDemand = 0,
  inTransitQty = 0,
} = {}) {
  const safeOnHand = toNonNegativeInt(onHand);
  const safeReserved = toNonNegativeInt(reserved);
  const safeTotalDemand = toNonNegativeInt(totalDemand);
  const safeInTransitQty = toNonNegativeInt(inTransitQty);
  const available = Math.max(safeOnHand - safeReserved, 0);
  const grossShortage = Math.max(safeTotalDemand - safeOnHand, 0);
  const netShortage = Math.max(safeTotalDemand - safeOnHand - safeInTransitQty, 0);

  return {
    onHand: safeOnHand,
    reserved: safeReserved,
    available,
    totalDemand: safeTotalDemand,
    inTransitQty: safeInTransitQty,
    grossShortage,
    netShortage,
    shortage: netShortage,
  };
}
