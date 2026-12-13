/**
 * 订单行状态投影工具（薄重导出）
 *
 * 单一真源已收敛至 `shared/utils/order-state-machine.js`。
 *
 * @module api/utils/order-projection
 */
export {
  deriveFulfillmentStatus,
  projectOrderLineStatus,
} from '../../../shared/utils/order-state-machine.js';
