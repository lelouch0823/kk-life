export default {
  oauth: {
    title: 'OAuth2.0 Authorization',
    apps: 'App Management',
    addApp: 'Register App',
    editApp: 'Edit App',
    deleteApp: 'Delete App',
    deleteConfirm: 'Are you sure to delete this OAuth app? All associated tokens will be revoked.',
    name: 'App Name',
    description: 'Description',
    clientId: 'Client ID',
    redirectUris: 'Redirect URIs',
    scopes: 'Scopes',
    enabled: 'Enabled',
    disabled: 'Disabled',

    actions: {
      regenerateSecret: 'Regenerate Secret',
      regenerateSecretConfirm: 'Regenerate secret? The old secret will be invalidated immediately.',
      secretRegenerated: 'Secret regenerated. Please save it now.',
      revokeTokens: 'Revoke All Tokens',
      revokeTokensConfirm: 'Revoke all active tokens for this app?',
      tokensRevoked: 'All tokens revoked',
      viewTokens: 'View Tokens',
    },

    tokens: {
      title: 'Active Tokens',
      tokenId: 'Token ID',
      status: 'Status',
      statusActive: 'Active',
      statusExpired: 'Expired',
      statusRevoked: 'Revoked',
      scopes: 'Scopes',
      expiresAt: 'Expires At',
      createdAt: 'Created',
      noData: 'No active tokens',
    },

    form: {
      namePlaceholder: 'Enter app name',
      descriptionPlaceholder: 'Enter description (optional)',
      save: 'Save',
      cancel: 'Cancel',
      done: 'Done',
      nameRequired: 'Please enter the app name',
      redirectUrisRequired: 'Please add at least one redirect URI',
      removeUri: 'Remove redirect URI',
    },

    permissionDenied: 'OAuth App Permission Denied',
    permissionDeniedDesc:
      'Your account does not have permission to manage OAuth applications. Contact an administrator.',
    empty: 'No OAuth apps',
    secretWarning: 'Please save the secret now. It will not be shown again.',
  },
};
