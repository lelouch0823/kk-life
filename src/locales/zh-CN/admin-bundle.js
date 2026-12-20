// 中文翻译 - 管理后台运维领域按需分包（仅 /admin 进入前预载）

import dashboard from './dashboard';
import stats from './stats';
import member from './member';
import settings from './settings';
import fileManager from './fileManager';
import trash from './trash';
import goodsOverview from './goodsOverview';
import purchaseOrder from './purchaseOrder';
import inventoryDashboard from './inventoryDashboard';
import stocktake from './stocktake';
import erpSync from './erpSync';
import oauth from './oauth';
import audit from './audit';

export default {
  dashboard,
  stats,
  member,
  settings,
  fileManager,
  trash,
  goodsOverview,
  purchaseOrder,
  inventoryDashboard,
  stocktake,
  ...erpSync,
  ...oauth,
  audit,
};
