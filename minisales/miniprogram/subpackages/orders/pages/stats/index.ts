import { ROUTES } from '../../../../config/api';
import {
  bindWechatAccount,
  ensurePageSessionReady,
  logoutAllDevices,
  logoutCurrentDevice,
} from '../../../../services/auth/index';
import {
  fetchSalesSessions,
  fetchSalesStats,
  revokeSalesSession,
  type SalesSessionDevice,
  type SalesStatsData,
} from '../../../../services/sales/profile';
import {
  getActiveStoreName,
  subscribeSession,
  type SalesAdvisorProfile,
} from '../../../../stores/session';
import {
  buildStatsChartView,
  type StatsChartView,
  type StatsRangeDays,
} from './controller';

Page({
  data: {
    profile: null as SalesAdvisorProfile | null,
    activeStoreName: '',
    wechatConfigured: true,
    loginMethod: 'password' as 'password' | 'wechat' | null,

    loading: true,
    error: '',
    stats: null as SalesStatsData | null,
    rangeDays: 30 as StatsRangeDays,
    chart: null as StatsChartView | null,
    selectedBarIndex: -1,

    sessions: [] as SalesSessionDevice[],
    sessionsLoading: false,
    bindingWechat: false,
  },

  _unsubSession: null as (() => void) | null,

  onLoad() {
    this._unsubSession = subscribeSession((s) => {
      this.setData({
        profile: s.salesProfile,
        activeStoreName: getActiveStoreName(),
        wechatConfigured: s.wechatConfigured,
        loginMethod: s.loginMethod,
      });
    });

    void this.initPage();
  },

  onUnload() {
    if (this._unsubSession) {
      this._unsubSession();
      this._unsubSession = null;
    }
  },

  onPullDownRefresh() {
    void this.loadAll().finally(() => wx.stopPullDownRefresh());
  },

  async initPage() {
    const ready = await ensurePageSessionReady();
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    await this.loadAll();
  },

  async loadAll() {
    this.setData({ loading: !this.data.stats, sessionsLoading: true, error: '' });
    const [statsRes, sessRes] = await Promise.all([fetchSalesStats(), fetchSalesSessions()]);

    if (!statsRes.ok || !statsRes.data) {
      this.setData({
        loading: false,
        sessionsLoading: false,
        error: statsRes.error || '统计数据加载失败',
      });
      return;
    }

    const chart = buildStatsChartView(statsRes.data, this.data.rangeDays);
    this.setData({
      stats: statsRes.data,
      chart,
      selectedBarIndex: -1,
      sessions: sessRes.ok ? sessRes.items : [],
      loading: false,
      sessionsLoading: false,
      error: '',
    });
  },

  onSelectRange(e: WechatMiniprogram.TouchEvent) {
    const days = Number(e.currentTarget.dataset.days || 30) as StatsRangeDays;
    if (!this.data.stats || days === this.data.rangeDays) return;
    this.setData({
      rangeDays: days,
      chart: buildStatsChartView(this.data.stats, days),
      selectedBarIndex: -1,
    });
  },

  onSelectBar(e: WechatMiniprogram.TouchEvent) {
    const idx = Number(e.currentTarget.dataset.index);
    this.setData({
      selectedBarIndex: this.data.selectedBarIndex === idx ? -1 : idx,
    });
  },

  async onBindWechat() {
    if (this.data.bindingWechat) return;
    this.setData({ bindingWechat: true });
    try {
      const res = await bindWechatAccount();
      if (res.ok) {
        wx.showToast({ title: '微信绑定成功', icon: 'success' });
      } else {
        wx.showToast({ title: res.error || '微信绑定失败', icon: 'none' });
      }
    } finally {
      this.setData({ bindingWechat: false });
    }
  },

  onChangePassword() {
    wx.navigateTo({ url: ROUTES.CHANGE_PASSWORD });
  },

  onRevokeSession(e: WechatMiniprogram.TouchEvent) {
    const sid = String(e.currentTarget.dataset.sid || '');
    const isCurrent = Boolean(e.currentTarget.dataset.current);
    if (!sid) return;

    wx.showModal({
      title: isCurrent ? '退出当前设备' : '下线该设备',
      content: isCurrent ? '确认退出当前设备登录吗？' : '确认强制下线该设备会话吗？',
      success: async (res) => {
        if (!res.confirm) return;
        const r = await revokeSalesSession(sid);
        if (!r.ok) {
          wx.showToast({ title: r.error || '操作失败', icon: 'none' });
          return;
        }
        if (r.revokedSelf || isCurrent) {
          await logoutCurrentDevice();
          return;
        }
        wx.showToast({ title: '设备已下线', icon: 'success' });
        const refreshed = await fetchSalesSessions();
        if (refreshed.ok) this.setData({ sessions: refreshed.items });
      },
    });
  },

  onLogoutCurrent() {
    wx.showModal({
      title: '退出登录',
      content: '确认退出当前账号吗？',
      success: async (res) => {
        if (res.confirm) {
          await logoutCurrentDevice();
        }
      },
    });
  },

  onLogoutAll() {
    wx.showModal({
      title: '全设备下线',
      content: '将立即吊销本账号在所有手机、小程序和电脑浏览器上的登录会话，确认继续吗？',
      confirmText: '全部下线',
      success: async (res) => {
        if (res.confirm) {
          await logoutAllDevices();
        }
      },
    });
  },

  onRefreshSessions() {
    void this.loadAll();
  },
  onRetry() {
    void this.loadAll();
  },
});
