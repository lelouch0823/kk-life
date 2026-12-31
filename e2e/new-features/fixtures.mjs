/**
 * 新功能本地自动化验证的确定性 fixtures（账号 / 固定 ID / 日期辅助）
 * 种子脚本 `seed-local.mjs` 与 API / UI 测试共享，确保双端断言一致。
 */

export const USERS = {
  admin: {
    id: 'seed-user-admin',
    username: 'seed-admin',
    password: 'Admin@123456',
    name: '种子管理员',
    role: 'admin',
    assignment: { role: 'admin', scopeType: 'global', scopeId: '*' },
  },
  buyer: {
    id: 'seed-user-buyer',
    username: 'seed-buyer',
    password: 'Buyer@123456',
    name: '种子买手',
    role: 'buyer',
    assignment: { role: 'buyer', scopeType: 'global', scopeId: '*' },
  },
  managerSz: {
    id: 'seed-user-manager-sz',
    username: 'seed-manager-sz',
    password: 'Manager@123456',
    name: '深圳店长',
    role: 'store_manager',
    storeId: 'seed-store-sz',
    assignment: { role: 'store_manager', scopeType: 'store', scopeId: 'seed-store-sz' },
  },
  viewer: {
    id: 'seed-user-viewer',
    username: 'seed-viewer',
    password: 'Viewer@123456',
    name: '只读观察员',
    role: 'viewer',
    assignment: { role: 'viewer', scopeType: 'global', scopeId: '*' },
  },
  salesSz: {
    id: 'seed-user-sales-sz',
    username: 'seed-sales-sz',
    password: 'Sales@123456',
    name: '深圳销售',
    role: 'sales',
    storeId: 'seed-store-sz',
    salespersonId: 'seed-sp-sales-sz',
    assignment: { role: 'sales', scopeType: 'store', scopeId: 'seed-store-sz' },
  },
  salesBj: {
    id: 'seed-user-sales-bj',
    username: 'seed-sales-bj',
    password: 'Sales@123456',
    name: '北京销售',
    role: 'sales',
    storeId: 'seed-store-bj',
    salespersonId: 'seed-sp-sales-bj',
    assignment: { role: 'sales', scopeType: 'store', scopeId: 'seed-store-bj' },
  },
  // 门店店长角色 + 直授 products:manage：验证非全局作用域访问采购意见卡必须显式传授权 storeId
  limitedBuyer: {
    id: 'seed-user-limited-buyer',
    username: 'seed-limited-buyer',
    password: 'Limited@123456',
    name: '门店商品专员',
    role: 'store_manager',
    storeId: 'seed-store-sz',
    directPermissions: ['products:manage'],
    assignment: { role: 'store_manager', scopeType: 'store', scopeId: 'seed-store-sz' },
  },
};

export const STORES = {
  sz: {
    id: 'seed-store-sz',
    code: 'SEED-SZ',
    name: '深圳万象城店',
    allowCrossStore: 1,
    shared: 1,
    active: 1,
    localInventory: 1,
  },
  bj: {
    id: 'seed-store-bj',
    code: 'SEED-BJ',
    name: '北京朝阳店',
    allowCrossStore: 0,
    shared: 1,
    active: 1,
    localInventory: 1,
  },
  sh: {
    id: 'seed-store-sh',
    code: 'SEED-SH',
    name: '上海静安店',
    allowCrossStore: null,
    shared: 0,
    active: 1,
    localInventory: 1,
  },
  off: {
    id: 'seed-store-off',
    code: 'SEED-OFF',
    name: '停用测试店',
    allowCrossStore: 1,
    shared: 1,
    active: 0,
    localInventory: 1,
  },
};

export const IDS = {
  // 商品与变体
  prodBasic: 'seed-prod-basic',
  varBasicS: 'seed-var-basic-s',
  varBasicM: 'seed-var-basic-m',
  varBasicArchived: 'seed-var-basic-archived',
  prodInfeasible: 'seed-prod-infeasible',
  varInfeasible: 'seed-var-infeasible',
  prodArchivedOnly: 'seed-prod-archived-only',
  varArchivedActive: 'seed-var-archived-active',
  varArchivedHidden: 'seed-var-archived-hidden',
  prodCandA: 'seed-prod-cand-a',
  varCandAS: 'seed-var-cand-a-s',
  varCandAM: 'seed-var-cand-a-m',
  prodCandB: 'seed-prod-cand-b',
  varCandBS: 'seed-var-cand-b-s',
  varCandBM: 'seed-var-cand-b-m',
  prodCandC: 'seed-prod-cand-c',
  varCandCS: 'seed-var-cand-c-s',
  varCandD: 'seed-var-cand-d-s',
  // 文件
  fileVision1: 'seed-file-vision-1',
  fileVision2: 'seed-file-vision-2',
  fileVision3: 'seed-file-vision-3',
  fileVision4: 'seed-file-vision-4',
  fileMulti1: 'seed-file-multi-1',
  fileMulti2: 'seed-file-multi-2',
  fileCapped: 'seed-file-capped-1',
  fileCandA: 'seed-file-cand-a',
  fileCandB: 'seed-file-cand-b',
  fileCandC: 'seed-file-cand-c',
  // 采购单
  poDoneOld: 'seed-po-done-old',
  poDoneRecent: 'seed-po-done-recent',
  poShipping: 'seed-po-shipping',
  poUiDraft: 'seed-po-ui-draft',
  poUiOrdered: 'seed-po-ui-ordered',
  // 订单
  orderVisionHigh: 'seed-order-vision-high',
  orderVisionSourcing: 'seed-order-vision-sourcing',
  orderVisionRerun: 'seed-order-vision-rerun',
  orderVisionPending: 'seed-order-vision-pending',
  orderVisionCapped: 'seed-order-vision-capped',
  orderVisionMulti: 'seed-order-vision-multi',
  orderBjScope: 'seed-order-bj-scope',
  orderMergeBj: 'seed-order-merge-bj',
  orderMergeSz: 'seed-order-merge-sz',
  orderHistorySz: 'seed-order-history-sz',
  orderHistoryBj: 'seed-order-history-bj',
  orderDemandConfirmed: 'seed-order-demand-confirmed',
  // 预审结果
  triageHigh: 'seed-triage-high',
  triageAltVariant: 'seed-triage-alt-variant',
  triageSourcing: 'seed-triage-sourcing',
  triageRerun: 'seed-triage-rerun',
  triagePending: 'seed-triage-pending',
  triageCapped: 'seed-triage-capped',
  triageMulti1: 'seed-triage-multi-1',
  triageMulti2: 'seed-triage-multi-2',
  triageBjScope: 'seed-triage-bj-scope',
  triageLinkedHistory: 'seed-triage-linked-history',
  // 关注源
  srcBasic: 'seed-src-basic',
};

export const FIELD_KEYS = {
  crossStoreVisibility: 'inventory.cross_store_visibility_mode',
  leadTimeDays: 'procurement.default_lead_time_days',
};

export function cnDateOffset(days, baseMs = Date.now()) {
  const shifted = new Date(baseMs + 8 * 3600 * 1000 + days * 86400 * 1000);
  return shifted.toISOString().slice(0, 10);
}

export const API = {
  adminLogin: '/api/v1/auth/login',
  salesLogin: '/api/sales/auth/login',
  salesPrecheck: '/api/sales/orders/precheck',
  managePrecheck: (id) => `/api/manage/orders/${id}/precheck`,
  manageTriage: '/api/manage/preorder-triage',
  manageTriageConfirm: (id) => `/api/manage/preorder-triage/${id}/confirm`,
  manageTriageSourcing: (id) => `/api/manage/preorder-triage/${id}/confirm-sourcing`,
  manageTriageRerun: (id) => `/api/manage/preorder-triage/${id}/rerun`,
  advice: '/api/manage/procurement-advice',
  adviceSources: '/api/manage/procurement-advice/sources',
  cronOutbox: '/api/cron/outbox',
};
