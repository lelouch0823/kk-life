// 中文翻译 - 全量聚合入口（供 i18n 完整性门禁与双语对拍测试使用）

import core from './core';
import salesBundle from './sales-bundle';
import adminBundle from './admin-bundle';

export default {
  ...core,
  ...salesBundle,
  ...adminBundle,
};
