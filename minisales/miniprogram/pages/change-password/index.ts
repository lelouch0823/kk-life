import { ROUTES } from '../../config/api';
import { changeOwnPassword, logoutCurrentDevice } from '../../services/auth/index';
import { getSessionState } from '../../stores/session';

Page({
  data: {
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
    loading: false,
    error: '',
    forced: false,
  },

  _unloaded: false,

  onLoad() {
    this._unloaded = false;
    const s = getSessionState();
    this.setData({
      forced: Boolean(s.status === 'must_change_password' || s.user?.mustChangePassword),
    });
  },

  onUnload() {
    this._unloaded = true;
  },

  onInput(e: WechatMiniprogram.Input) {
    const field = String(e.currentTarget.dataset.field || '');
    if (field !== 'currentPassword' && field !== 'newPassword' && field !== 'confirmPassword') return;
    this.setData({ [field]: String(e.detail?.value || ''), error: '' });
  },

  async onSubmit() {
    const { currentPassword, newPassword, confirmPassword, loading } = this.data;
    if (loading) return;

    if (!currentPassword) {
      this.setData({ error: '请输入当前密码' });
      return;
    }
    if (newPassword.length < 6) {
      this.setData({ error: '新密码长度至少 6 位' });
      return;
    }
    if (newPassword === currentPassword) {
      this.setData({ error: '新密码不能与当前密码相同' });
      return;
    }
    if (newPassword !== confirmPassword) {
      this.setData({ error: '两次输入的新密码不一致' });
      return;
    }

    this.setData({ loading: true, error: '' });
    try {
      const res = await changeOwnPassword(currentPassword, newPassword);
      if (!res.ok) {
        this.setData({ error: res.error || '修改密码失败' });
        return;
      }

      wx.showToast({ title: '密码已更新', icon: 'success' });
      if (this.data.forced) {
        wx.switchTab({ url: ROUTES.CATALOG });
      } else {
        wx.navigateBack({ delta: 1 });
      }
    } finally {
      if (!this._unloaded) {
        this.setData({ loading: false });
      }
    }
  },

  async onLogout() {
    await logoutCurrentDevice();
  },
});
