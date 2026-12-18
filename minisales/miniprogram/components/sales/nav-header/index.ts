import { getNavMetrics } from '../../../utils/nav-metrics';

Component({
  options: {
    styleIsolation: 'isolated',
    multipleSlots: true,
  },
  properties: {
    brand: {
      type: Boolean,
      value: false,
    },
    title: {
      type: String,
      value: '',
    },
    subtitle: {
      type: String,
      value: '',
    },
    showBack: {
      type: Boolean,
      value: false,
    },
    showBag: {
      type: Boolean,
      value: false,
    },
    bagCount: {
      type: Number,
      value: 0,
    },
    showNotify: {
      type: Boolean,
      value: false,
    },
    unreadCount: {
      type: Number,
      value: 0,
    },
    showProfile: {
      type: Boolean,
      value: false,
    },
    advisorInitial: {
      type: String,
      value: '',
    },
    bordered: {
      type: Boolean,
      value: true,
    },
  },
  data: {
    statusBarHeight: 44,
    navBarHeight: 44,
    totalNavHeight: 88,
    capsuleRightInset: 96,
  },
  lifetimes: {
    attached() {
      const m = getNavMetrics();
      this.setData({
        statusBarHeight: m.statusBarHeight,
        navBarHeight: m.navBarHeight,
        totalNavHeight: m.totalNavHeight,
        capsuleRightInset: m.capsuleRightInset,
      });
    },
  },
  methods: {
    onBackTap() {
      const pages = getCurrentPages();
      if (pages.length > 1) {
        wx.navigateBack({ delta: 1 });
      } else {
        wx.switchTab({ url: '/pages/catalog/index' });
      }
      this.triggerEvent('back');
    },
    onBagTap() {
      this.triggerEvent('openbag');
    },
    onNotifyTap() {
      this.triggerEvent('opennotify');
    },
    onProfileTap() {
      this.triggerEvent('openprofile');
    },
  },
});
