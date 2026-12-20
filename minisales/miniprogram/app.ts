import { bootstrapSalesSession, initAuthRuntime } from './services/auth/index';
import { ensureMediaToken } from './services/media/index';
import { getAppTheme, getNavMetrics } from './utils/nav-metrics';
import { initPrivacyListener } from './utils/privacy';
import { pauseNotificationPolling, resumeNotificationPolling } from './stores/notifications';
import { getSessionState } from './stores/session';

App<IAppOption>({
  globalData: {
    theme: 'light',
    navMetrics: {
      statusBarHeight: 44,
      navBarHeight: 44,
      totalNavHeight: 88,
      capsuleRightInset: 96,
      safeAreaBottom: 0,
    },
  },

  onLaunch() {
    initPrivacyListener();
    initAuthRuntime();

    const metrics = getNavMetrics(true);
    this.globalData.navMetrics = {
      statusBarHeight: metrics.statusBarHeight,
      navBarHeight: metrics.navBarHeight,
      totalNavHeight: metrics.totalNavHeight,
      capsuleRightInset: metrics.capsuleRightInset,
      safeAreaBottom: metrics.safeAreaBottom,
    };
    this.globalData.theme = getAppTheme();

    if (typeof wx.onThemeChange === 'function') {
      wx.onThemeChange((res) => {
        this.globalData.theme = res.theme === 'dark' ? 'dark' : 'light';
      });
    }

    if (typeof wx.onMemoryWarning === 'function') {
      wx.onMemoryWarning(() => {
        // 收到系统内存告警时暂停后台轮询，主动减负
        pauseNotificationPolling();
      });
    }

    void this.bootstrapSession();
  },

  onShow() {
    if (getSessionState().status === 'ready') {
      void ensureMediaToken();
      resumeNotificationPolling();
    }
  },

  onHide() {
    pauseNotificationPolling();
  },

  async bootstrapSession() {
    await bootstrapSalesSession();
  },
});
