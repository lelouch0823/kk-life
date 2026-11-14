// Command Palette
export default {
  title: 'Command Palette',
  placeholder: 'Search commands, pages, files...',
  noResults: 'No matching results',
  noResultsDesc: 'Try different keywords',
  categories: {
    navigation: 'Navigation',
    files: 'Files',
    products: 'Products',
    orders: 'Orders',
    customers: 'Customers',
    actions: 'Actions',
  },
  actions: {
    toggleDarkMode: 'Toggle Dark Mode',
    goToSettings: 'Go to Settings',
    logout: 'Logout',
  },
  hints: {
    navigate: 'Navigate',
    select: 'Select',
    close: 'Close',
  },
  shortcut: '⌘K',
  fallbacks: {
    unnamedFile: 'Unnamed File',
    unnamedProduct: 'Unnamed Product',
    unknownOrder: 'Unknown Order',
    unknownCustomer: 'Unknown Customer',
    unknown: 'Unknown',
  },
};
