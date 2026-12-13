/**
 * 订单行状态投影服务（薄重导出）
 *
 * 单一真源已收敛至 `shared/utils/order-state-machine.js`。
 */
export {
  deriveFulfillmentStatus,
  projectOrderLineStatus,
} from '../../shared/utils/order-state-machine.js';
