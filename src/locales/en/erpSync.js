export default {
  erpSync: {
    title: 'ERP Data Sync',
    connections: 'Connections',
    addConnection: 'Add Connection',
    editConnection: 'Edit Connection',
    deleteConnection: 'Delete Connection',
    deleteConfirm: 'Are you sure to delete this ERP connection? Sync mapping data will be lost.',
    name: 'Connection Name',
    adapterType: 'Adapter Type',
    baseUrl: 'API URL',
    authType: 'Authentication',
    syncDirection: 'Sync Direction',
    enabled: 'Enabled',
    disabled: 'Disabled',
    lastSyncAt: 'Last Sync',
    lastError: 'Last Error',

    adapter: {
      generic: 'Generic REST',
      rest: 'REST API',
      kingdee: 'Kingdee',
      yonyou: 'Yonyou',
      sap: 'SAP',
    },

    auth: {
      api_key: 'API Key',
      oauth2: 'OAuth2.0',
      basic: 'Basic Auth',
    },

    direction: {
      push: 'Push Only',
      pull: 'Pull Only',
      bidirectional: 'Bidirectional',
    },

    syncStatus: {
      success: 'Success',
      partial: 'Partial',
      failed: 'Failed',
      never: 'Never',
    },

    actions: {
      edit: 'Edit connection',
      viewLogs: 'View sync logs',
      delete: 'Delete connection',
      test: 'Test Connection',
      testSuccess: 'Connection test passed',
      testFailed: 'Connection test failed',
      sync: 'Sync Now',
      syncSuccess: 'Sync completed',
      syncFailed: 'Sync failed',
    },

    logs: {
      title: 'Sync Logs',
      entityType: 'Entity Type',
      direction: 'Direction',
      action: 'Action',
      status: 'Status',
      entityId: 'Local ID',
      error: 'Error',
      createdAt: 'Time',
      noData: 'No sync logs',
    },

    entity: {
      product: 'Product',
      customer: 'Customer',
      order: 'Order',
    },

    action: {
      create: 'Create',
      update: 'Update',
      delete: 'Delete',
    },

    logStatus: {
      pending: 'Pending',
      success: 'Success',
      failed: 'Failed',
      conflict: 'Conflict',
    },

    stats: {
      total: 'Total',
      success: 'Success',
      failed: 'Failed',
      pending: 'Pending',
    },

    form: {
      nameRequired: 'Connection name is required',
      baseUrlRequired: 'Base URL is required',
      namePlaceholder: 'Enter connection name',
      baseUrlPlaceholder: 'https://erp.example.com/api',
      apiKeyPlaceholder: 'Enter API Key',
      usernamePlaceholder: 'Username',
      passwordPlaceholder: 'Password',
      clientIdPlaceholder: 'Enter Client ID',
      clientSecretPlaceholder: 'Enter Client Secret',
      tokenUrlPlaceholder: 'https://erp.example.com/oauth/token (optional)',
      keepCredentialsHint: 'Leave credential fields blank while editing to keep existing stored secrets.',
      unsupportedCapabilityHint:
        'Currently only Generic REST + API Key / Basic Auth + Push Only are supported; switch to supported options before saving.',
      save: 'Save',
      cancel: 'Cancel',
    },

    optionComingSoon: '{label} (Coming soon)',
    empty: 'No ERP connections',
    permissionDenied: 'Permission Denied for ERP Sync',
    permissionDeniedDesc: 'This feature is restricted to system administrators (requires admin:full).',
  },
};
