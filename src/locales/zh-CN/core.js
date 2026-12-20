// 中文翻译 - 核心首屏包（登录、公开分享、全局壳层与通用交互，0 键名闪烁）

import common from './common';
import formatters from './formatters';
import upload from './upload';
import auth from './auth';
import gallery from './gallery';
import spaceModule from './space';
import misc from './misc';
import formDraft from './formDraft';
import keyboardShortcuts from './keyboardShortcuts';
import commandPalette from './commandPalette';
import print from './print';

export default {
  common,
  formatters,
  upload,
  auth,
  gallery,

  // 从 space.js 展开
  spaceManager: spaceModule.spaceManager,
  spacePublic: spaceModule.spacePublic,
  spaceAnalytics: spaceModule.spaceAnalytics,
  space: spaceModule.space,
  spaces: spaceModule.spaces,
  salesSpaces: spaceModule.salesSpaces,

  // 从 misc.js 展开
  share: misc.share,
  fileSelector: misc.fileSelector,
  moveFile: misc.moveFile,
  header: misc.header,
  sidebar: misc.sidebar,
  views: misc.views,
  fileOps: misc.fileOps,
  uploadQueue: misc.uploadQueue,
  batchDownload: misc.batchDownload,
  downloadTask: misc.downloadTask,
  loadingStage: misc.loadingStage,
  notification: misc.notification,
  search: misc.search,
  router: misc.router,
  pwa: misc.pwa,
  salesStats: misc.salesStats,
  ai: misc.ai,
  category: misc.category,
  reminders: misc.reminders,
  permissionDenied: misc.permissionDenied,
  tag: misc.tag,
  uploader: misc.uploader,
  auditLogs: misc.auditLogs,
  outboxOps: misc.outboxOps,

  commandPalette,
  formDraft,
  keyboardShortcuts,
  print,
};
