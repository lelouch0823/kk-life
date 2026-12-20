import { ROUTES } from '../../config/api';
import {
  bindWechatAccount,
  loginWithPassword,
  loginWithWechat,
} from '../../services/auth/index';
import { getSessionState, subscribeSession } from '../../stores/session';

Page({
  data: {
    username: '',
    password: '',
    showPassword: false,
    loading: false,
    wechatLoading: false,
    error: '',
    pendingWechatBind: false,
    wechatConfigured: true,
    agreedPrivacy: true,
  },

  _unsubSession: null as (() => void) | null,
  _unloaded: false,

  onLoad() {
    this._unloaded = false;
    const current = getSessionState();
    if (current.status === 'ready' && current.salesProfile) {
      wx.switchTab({ url: ROUTES.CATALOG });
      return;
    }

    this._unsubSession = subscribeSession((s) => {
      if (!this._unloaded && s.wechatConfigured !== this.data.wechatConfigured) {
        this.setData({ wechatConfigured: s.wechatConfigured });
      }
    });
  },

  onUnload() {
    this._unloaded = true;
    if (this._unsubSession) {
      this._unsubSession();
      this._unsubSession = null;
    }
  },

  onFieldInput(e: WechatMiniprogram.Input) {
    const field = String(e.currentTarget.dataset.field || '');
    if (field !== 'username' && field !== 'password') return;
    this.setData({ [field]: String(e.detail?.value || ''), error: '' });
  },

  onTogglePassword() {
    this.setData({ showPassword: !this.data.showPassword });
  },

  onOpenPrivacyContract() {
    if (typeof wx.openPrivacyContract === 'function') {
      wx.openPrivacyContract();
    }
  },

  async onPasswordLogin() {
    const { username, password, loading, pendingWechatBind } = this.data;
    if (loading) return;

    if (!username.trim()) {
      this.setData({ error: '请输入账号、手机号或姓名' });
      return;
    }
    if (!password) {
      this.setData({ error: '请输入登录密码' });
      return;
    }

    this.setData({ loading: true, error: '' });
    try {
      const res = await loginWithPassword(username, password);
      if (!res.ok) {
        let msg = res.error || '登录失败';
        if (typeof res.remaining === 'number' && res.remaining > 0) {
          msg = `${msg}（还可尝试 ${res.remaining} 次）`;
        }
        this.setData({ error: msg });
        return;
      }

      if (res.mustChangePassword) {
        wx.showToast({ title: '请先修改初始密码', icon: 'none' });
        wx.reLaunch({ url: ROUTES.CHANGE_PASSWORD });
        return;
      }

      if (pendingWechatBind) {
        const bindRes = await bindWechatAccount();
        this.setData({ pendingWechatBind: false });
        if (bindRes.ok) {
          wx.showToast({ title: '登录并已绑定微信', icon: 'success' });
        } else {
          wx.showToast({ title: bindRes.error || '已登录，微信绑定可稍后在统计页重试', icon: 'none' });
        }
      } else {
        wx.showToast({ title: '欢迎回来', icon: 'success' });
      }

      wx.switchTab({ url: ROUTES.CATALOG });
    } finally {
      if (!this._unloaded) {
        this.setData({ loading: false });
      }
    }
  },

  async onWechatLogin() {
    if (this.data.wechatLoading || this.data.loading || !this.data.wechatConfigured) return;

    this.setData({ wechatLoading: true, error: '' });
    try {
      const res = await loginWithWechat();
      if (this._unloaded) return;
      if (res.ok) {
        if (res.mustChangePassword) {
          wx.reLaunch({ url: ROUTES.CHANGE_PASSWORD });
          return;
        }
        wx.showToast({ title: '微信登录成功', icon: 'success' });
        wx.switchTab({ url: ROUTES.CATALOG });
        return;
      }

      this.setData({
        pendingWechatBind: Boolean(res.needBind),
        error: res.error || '微信登录失败',
      });
    } finally {
      if (!this._unloaded) {
        this.setData({ wechatLoading: false });
      }
    }
  },
});
