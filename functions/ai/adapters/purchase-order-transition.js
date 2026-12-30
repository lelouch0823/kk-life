export const purchaseOrderTransitionActionAdapter = {
  entityType: 'purchase_order_transition',
  actionType: 'transition_purchase_order_status',
  targetModule: 'purchaseOrders',
  auditTargetType: 'purchase_order',
  requiredPermission: 'products:manage',
  requiredSlots: ['purchaseOrderId', 'targetStatus'],
  optionalSlots: [],
  fieldLabels: {
    purchaseOrderId: '采购单',
    targetStatus: '目标状态',
  },
  allowedSlotFields: ['purchaseOrderId', 'targetStatus'],
  previewTitle: '采购单状态流转预览',
};
