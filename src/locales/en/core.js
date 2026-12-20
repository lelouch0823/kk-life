// English Locale - Core Initial Bundle (login, public shares, shell & common UI)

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

  spaceManager: spaceModule.spaceManager,
  spacePublic: spaceModule.spacePublic,
  spaceAnalytics: spaceModule.spaceAnalytics,
  space: spaceModule.space,
  spaces: spaceModule.spaces,
  salesSpaces: spaceModule.salesSpaces,

  // Expanded from misc.js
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
