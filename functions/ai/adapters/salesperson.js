export const salespersonActionAdapter = {
  entityType: 'salesperson',
  actionType: 'create_salesperson',
  targetModule: 'salespersons',
  requiredPermission: 'users:write',
  requiredSlots: ['name', 'password'],
  optionalSlots: ['store', 'phone'],
  sensitiveSlots: ['password'],
  fieldLabels: {
    name: '销售员姓名',
    password: '初始密码',
    store: '门店',
    phone: '手机号',
  },
};
