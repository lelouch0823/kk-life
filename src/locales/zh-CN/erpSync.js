export default {
  erpSync: {
    title: 'ERP 数据同步',
    connections: '连接管理',
    addConnection: '添加连接',
    editConnection: '编辑连接',
    deleteConnection: '删除连接',
    deleteConfirm: '确定删除此 ERP 连接？删除后同步映射数据将丢失。',
    name: '连接名称',
    adapterType: '适配器类型',
    baseUrl: 'API 地址',
    authType: '认证方式',
    syncDirection: '同步方向',
    enabled: '启用状态',
    disabled: '已禁用',
    lastSyncAt: '最近同步',
    lastError: '最近错误',

    adapter: {
      generic: '通用 REST',
      rest: 'REST API',
      kingdee: '金蝶',
      yonyou: '用友',
      sap: 'SAP',
    },

    auth: {
      api_key: 'API Key',
      oauth2: 'OAuth2.0',
      basic: 'Basic Auth',
    },

    direction: {
      push: '仅推送',
      pull: '仅拉取',
      bidirectional: '双向同步',
    },

    syncStatus: {
      success: '成功',
      partial: '部分成功',
      failed: '失败',
      never: '未同步',
    },

    actions: {
      edit: '编辑连接',
      viewLogs: '查看同步日志',
      delete: '删除连接',
      test: '测试连接',
      testSuccess: '连接测试成功',
      testFailed: '连接测试失败',
      sync: '立即同步',
      syncSuccess: '同步完成',
      syncFailed: '同步失败',
    },

    logs: {
      title: '同步日志',
      entityType: '实体类型',
      direction: '方向',
      action: '操作',
      status: '状态',
      entityId: '本地 ID',
      error: '错误信息',
      createdAt: '时间',
      noData: '暂无同步日志',
    },

    entity: {
      product: '商品',
      customer: '客户',
      order: '订单',
    },

    action: {
      create: '创建',
      update: '更新',
      delete: '删除',
    },

    logStatus: {
      pending: '待处理',
      success: '成功',
      failed: '失败',
      conflict: '冲突',
    },

    stats: {
      total: '总记录',
      success: '成功',
      failed: '失败',
      pending: '待处理',
    },

    form: {
      nameRequired: '请输入连接名称',
      baseUrlRequired: '请输入 Base URL',
      namePlaceholder: '输入连接名称',
      baseUrlPlaceholder: 'https://erp.example.com/api',
      apiKeyPlaceholder: '输入 API Key',
      usernamePlaceholder: '用户名',
      passwordPlaceholder: '密码',
      clientIdPlaceholder: '输入 Client ID',
      clientSecretPlaceholder: '输入 Client Secret',
      tokenUrlPlaceholder: 'https://erp.example.com/oauth/token（选填）',
      keepCredentialsHint: '编辑模式下留空凭据字段将保持原有已保存密钥不变。',
      unsupportedCapabilityHint:
        '当前后端仅支持「通用 REST」+「API Key / Basic Auth」+「仅推送」；如需保存修改，请切换为已支持选项。',
      save: '保存',
      cancel: '取消',
    },

    optionComingSoon: '{label}（即将支持）',
    empty: '暂无 ERP 连接',
    permissionDenied: '无权访问 ERP 同步',
    permissionDeniedDesc: '该功能仅对系统管理员开放（需要 admin:full 权限）。',
  },
};
