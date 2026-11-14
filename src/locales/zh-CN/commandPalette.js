// 命令面板
export default {
  title: '命令面板',
  placeholder: '搜索命令、页面、文件...',
  noResults: '未找到匹配结果',
  noResultsDesc: '尝试不同的关键词',
  categories: {
    navigation: '导航',
    files: '文件',
    products: '商品',
    orders: '订单',
    customers: '客户',
    actions: '操作',
  },
  actions: {
    toggleDarkMode: '切换深色模式',
    goToSettings: '前往设置',
    logout: '退出登录',
  },
  hints: {
    navigate: '选择',
    select: '确认',
    close: '关闭',
  },
  shortcut: '⌘K',
  fallbacks: {
    unnamedFile: '未命名文件',
    unnamedProduct: '未命名商品',
    unknownOrder: '未知订单',
    unknownCustomer: '未知客户',
    unknown: '未知',
  },
};
