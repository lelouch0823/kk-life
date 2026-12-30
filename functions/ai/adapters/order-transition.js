export const orderTransitionActionAdapter = {
  entityType: 'order_transition',
  actionType: 'transition_order_status',
  targetModule: 'orders',
  auditTargetType: 'order',
  requiredPermission: 'orders:manage',
  requiredSlots: ['orderId', 'targetStatus'],
  optionalSlots: ['note'],
  fieldLabels: {
    orderId: '订单',
    targetStatus: '目标状态',
    note: '备注原因',
  },
  allowedSlotFields: ['orderId', 'targetStatus', 'note'],
  previewTitle: '订单状态流转预览',
};
