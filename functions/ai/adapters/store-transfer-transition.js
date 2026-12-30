export const STORE_TRANSFER_TRANSITION_ACTIONS = Object.freeze([
  'approve',
  'dispatch',
  'receive',
  'cancel',
]);

export const STORE_TRANSFER_TRANSITION_TARGET_STATUS = Object.freeze({
  approve: 'approved',
  dispatch: 'in_transit',
  receive: 'received',
  cancel: 'cancelled',
});

const STORE_TRANSFER_ACTION_LABELS = Object.freeze({
  approve: '审批通过',
  dispatch: '确认发货（调出）',
  receive: '确认签收（调入）',
  cancel: '取消调拨单',
});

const STORE_TRANSFER_ACTION_ALIASES = Object.freeze({
  approve: 'approve',
  approved: 'approve',
  审批: 'approve',
  批准: 'approve',
  审批通过: 'approve',
  通过: 'approve',
  通过审批: 'approve',
  dispatch: 'dispatch',
  发货: 'dispatch',
  确认发货: 'dispatch',
  调出: 'dispatch',
  确认调出: 'dispatch',
  发货扣减: 'dispatch',
  receive: 'receive',
  签收: 'receive',
  确认签收: 'receive',
  收货: 'receive',
  确认收货: 'receive',
  入库: 'receive',
  cancel: 'cancel',
  cancelled: 'cancel',
  取消: 'cancel',
  取消调拨: 'cancel',
  撤销: 'cancel',
  作废: 'cancel',
});

export function mapStoreTransferActionSlot(rawValue) {
  const text = String(rawValue || '').trim();
  if (!text) return rawValue;
  const normalized =
    STORE_TRANSFER_ACTION_ALIASES[text] || STORE_TRANSFER_ACTION_ALIASES[text.toLowerCase()];
  return normalized || text.toLowerCase();
}

export function getStoreTransferActionLabel(action) {
  return STORE_TRANSFER_ACTION_LABELS[action] || String(action || '');
}

export const storeTransferTransitionActionAdapter = {
  entityType: 'store_transfer_transition',
  actionType: 'transition_store_transfer',
  targetModule: 'stores',
  auditTargetType: 'store_transfer',
  requiredPermission: 'orders:manage',
  extraPermissions: ['stores:read'],
  requiredSlots: ['transferId', 'action'],
  optionalSlots: ['cancelReason'],
  fieldLabels: {
    transferId: '调拨单（ID 或调拨单号 TRF-...）',
    action: '流转操作（审批通过 / 发货 / 签收 / 取消）',
    cancelReason: '取消原因（可选）',
  },
  allowedSlotFields: ['transferId', 'action', 'cancelReason'],
  previewTitle: '门店调拨流转确认预览',
};
