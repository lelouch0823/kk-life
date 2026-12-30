import { customerActionAdapter } from './adapters/customer.js';
import { orderActionAdapter } from './adapters/order.js';
import { productActionAdapter } from './adapters/product.js';
import { purchaseOrderActionAdapter } from './adapters/purchase-order.js';
import { salespersonActionAdapter } from './adapters/salesperson.js';
import { customerCommunicationActionAdapter } from './adapters/customer-communication.js';
import { orderTransitionActionAdapter } from './adapters/order-transition.js';
import { purchaseOrderTransitionActionAdapter } from './adapters/purchase-order-transition.js';
import { storeTransferActionAdapter } from './adapters/store-transfer.js';
import { storeTransferTransitionActionAdapter } from './adapters/store-transfer-transition.js';

const adapters = [
  customerActionAdapter,
  orderActionAdapter,
  productActionAdapter,
  purchaseOrderActionAdapter,
  salespersonActionAdapter,
  customerCommunicationActionAdapter,
  orderTransitionActionAdapter,
  purchaseOrderTransitionActionAdapter,
  storeTransferActionAdapter,
  storeTransferTransitionActionAdapter,
];

const adaptersByEntity = new Map(adapters.map((adapter) => [adapter.entityType, adapter]));
const adaptersByActionType = new Map(adapters.map((adapter) => [adapter.actionType, adapter]));

export function getActionAdapter(entityType) {
  return adaptersByEntity.get(String(entityType || '').trim()) || null;
}

export function getActionAdapterByActionType(actionType) {
  return adaptersByActionType.get(String(actionType || '').trim()) || null;
}

export function listActionAdapters() {
  return [...adapters];
}
