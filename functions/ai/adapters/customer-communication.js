export const customerCommunicationActionAdapter = {
  entityType: 'customer_communication',
  actionType: 'add_customer_communication',
  targetModule: 'customers',
  auditTargetType: 'customer',
  requiredPermission: 'orders:manage',
  requiredSlots: ['customerId', 'content'],
  optionalSlots: ['type', 'storeId'],
  fieldLabels: {
    customerId: '客户',
    content: '沟通内容',
    type: '沟通方式',
    storeId: '归属门店',
  },
  allowedSlotFields: ['customerId', 'type', 'content', 'storeId'],
  previewTitle: '客户沟通记录新增预览',
};
