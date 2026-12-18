/**
 * 微信小程序自定义导航栏与安全区几何指标（仅用 3.x 现代 API wx.getWindowInfo，零废弃 API）
 */

export interface NavMetrics {
  statusBarHeight: number;
  navBarHeight: number;
  totalNavHeight: number;
  capsuleRightInset: number;
  safeAreaBottom: number;
  windowWidth: number;
  windowHeight: number;
}

const DEFAULT_METRICS: NavMetrics = {
  statusBarHeight: 44,
  navBarHeight: 44,
  totalNavHeight: 88,
  capsuleRightInset: 96,
  safeAreaBottom: 0,
  windowWidth: 375,
  windowHeight: 812,
};

let cachedMetrics: NavMetrics | null = null;

export function getNavMetrics(forceRefresh = false): NavMetrics {
  if (cachedMetrics && !forceRefresh) {
    return cachedMetrics;
  }

  try {
    const winInfo = typeof wx !== 'undefined' && typeof wx.getWindowInfo === 'function'
      ? wx.getWindowInfo()
      : null;

    const statusBarHeight = Number(winInfo?.statusBarHeight || 44);
    const windowWidth = Number(winInfo?.windowWidth || 375);
    const windowHeight = Number(winInfo?.windowHeight || 812);
    const safeAreaBottom = winInfo?.safeArea
      ? Math.max(0, Number(winInfo.screenHeight || windowHeight) - Number(winInfo.safeArea.bottom || windowHeight))
      : 0;

    let navBarHeight = 44;
    let capsuleRightInset = 96;

    if (typeof wx !== 'undefined' && typeof wx.getMenuButtonBoundingClientRect === 'function') {
      const rect = wx.getMenuButtonBoundingClientRect();
      if (rect && rect.height > 0 && rect.top >= 0) {
        const gap = Math.max(4, rect.top - statusBarHeight);
        navBarHeight = rect.height + gap * 2;
        capsuleRightInset = Math.max(88, windowWidth - rect.left + 8);
      }
    }

    cachedMetrics = {
      statusBarHeight,
      navBarHeight,
      totalNavHeight: statusBarHeight + navBarHeight,
      capsuleRightInset,
      safeAreaBottom,
      windowWidth,
      windowHeight,
    };
    return cachedMetrics;
  } catch {
    return { ...DEFAULT_METRICS };
  }
}

export function resetNavMetricsCache(): void {
  cachedMetrics = null;
}

export function getAppTheme(): 'light' | 'dark' {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getAppBaseInfo === 'function') {
      const info = wx.getAppBaseInfo();
      return info?.theme === 'dark' ? 'dark' : 'light';
    }
  } catch {
    // ignore
  }
  return 'light';
}
