export const storeTransferActionAdapter = {
  entityType: 'store_transfer',
  actionType: 'create_store_transfer',
  targetModule: 'stores',
  auditTargetType: 'store_transfer',
  requiredPermission: 'orders:manage',
  extraPermissions: ['stores:read'],
  requiredSlots: ['fromStoreId', 'toStoreId', 'variantId', 'quantity'],
  optionalSlots: ['note'],
  fieldLabels: {
    fromStoreId: '调出门店',
    toStoreId: '调入门店',
    variantId: '商品变体',
    quantity: '调拨数量',
    note: '调拨备注',
  },
  allowedSlotFields: ['fromStoreId', 'toStoreId', 'variantId', 'quantity', 'note'],
  previewTitle: '门店调拨单发起预览',
};
