// Stocktake translations
export default {
  title: 'Stocktake',
  subtitle: 'Create stocktake tasks, record actual counts, and adjust inventory',

  // Stocktake status
  status: {
    draft: 'Draft',
    counting: 'Counting',
    adjusted: 'Adjusted',
    cancelled: 'Cancelled',
  },

  // Summary
  summary: {
    total: 'Total Stocktakes',
    counting: 'In Progress',
    adjusted: 'Completed',
    diffItems: 'Diff Items',
  },

  // Table columns
  table: {
    id: 'Stocktake ID',
    status: 'Status',
    itemCount: 'Items',
    countedItems: 'Counted',
    diffItems: 'Diffs',
    createdAt: 'Created At',
    completedAt: 'Completed At',
    notes: 'Notes',
  },

  // Detail table
  detail: {
    title: 'Stocktake Details',
    product: 'Product',
    sku: 'SKU',
    variant: 'Variant',
    systemQty: 'System Qty',
    actualQty: 'Actual Qty',
    difference: 'Difference',
    notes: 'Notes',
    noItems: 'No stocktake items',
    counted: 'Counted',
    total: '{count} items total',
  },

  // Actions
  action: {
    create: 'New Stocktake',
    save: 'Save',
    startEntry: 'Start Entry',
    adjust: 'Adjust Inventory',
    cancel: 'Cancel Stocktake',
    print: 'Print Report',
    back: 'Back to List',
    confirmAdjust: 'Confirm Adjustment',
    confirmCancel: 'Confirm Cancel',
  },

  // Confirmation dialogs
  confirm: {
    adjustTitle: 'Confirm Inventory Adjustment',
    adjustMessage:
      'This will adjust system inventory based on stocktake differences. This action cannot be undone. Continue?',
    // Partial-count disclosure: uncounted rows are skipped by the adjustment
    adjustPartialMessage:
      'System inventory will be adjusted by the counted differences. This cannot be undone. Note: {uncounted} item(s) are uncounted ({counted}/{total} counted) and will NOT be adjusted. Continue?',
    // Zero-diff confirmation: still submits so backend INV-06 validates post-count drift and finalizes the stocktake
    adjustNoDiffMessage:
      'No snapshot differences detected. Submitting will verify any post-count inventory changes against the latest baseline and finalize this stocktake. This action cannot be undone. Continue?',
    adjustNoDiffPartialMessage:
      'No snapshot differences detected among counted items. Submitting will verify any post-count inventory changes against the latest baseline and finalize this stocktake. Note: {uncounted} item(s) are uncounted ({counted}/{total} counted) and will NOT be adjusted. This action cannot be undone. Continue?',
    cancelTitle: 'Cancel Stocktake',
    cancelMessage: 'Are you sure you want to cancel this stocktake? This cannot be undone.',
  },

  // Toast messages
  toast: {
    nothingCounted: 'No counted quantities entered; exited edit mode',
    created: 'Stocktake created',
    updated: 'Stocktake items saved',
    invalidQty: 'Counted quantity cannot be negative',
    adjusted: 'Inventory adjusted',
    cancelled: 'Stocktake cancelled',
    adjustFailed: 'Inventory adjustment failed',
    noDifference: 'No differences to adjust',
  },

  // Form
  form: {
    notes: 'Notes',
    notesPlaceholder: 'Optional stocktake notes',
    actualQtyPlaceholder: 'Enter actual quantity',
  },

  // Pagination
  pagination: {
    total: '{count} items',
    prev: 'Previous',
    next: 'Next',
  },

  // Empty state
  empty: 'No stocktakes yet',
  emptyHint: 'Click "New Stocktake" to start',

  // Permission
  permissionDenied: 'Permission Denied for Stocktake',
  permissionDeniedDesc:
    'Your role does not have permission to manage stocktakes. Please contact an administrator to assign products:manage.',

  // Filter
  filter: {
    all: 'All',
    draft: 'Draft',
    counting: 'Counting',
    adjusted: 'Adjusted',
    cancelled: 'Cancelled',
  },
};
