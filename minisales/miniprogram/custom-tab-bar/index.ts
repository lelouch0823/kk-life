import { ROUTES } from '../config/api';
import { subscribeFavorites } from '../stores/favorites';
import { subscribeNotifications } from '../stores/notifications';

interface TabItem {
  pagePath: string;
  text: string;
  icon: string;
  activeIcon: string;
}

const TAB_LIST: TabItem[] = [
  { pagePath: ROUTES.CATALOG, text: '选品', icon: 'storefront', activeIcon: 'storefront' },
  { pagePath: ROUTES.FAVORITES, text: '收藏', icon: 'heart', activeIcon: 'heart-filled' },
  { pagePath: ROUTES.ORDERS, text: '预订单', icon: 'bag', activeIcon: 'bag' },
  { pagePath: ROUTES.SPACES, text: '空间', icon: 'spaces', activeIcon: 'spaces' },
];

Component({
  options: {
    styleIsolation: 'isolated',
  },
  data: {
    selected: 0,
    list: TAB_LIST,
    favoriteCount: 0,
    pendingOrderCount: 0,
  },
  lifetimes: {
    attached() {
      this.syncSelectedFromRoute();
      const unsubFav = subscribeFavorites((s) => {
        if (s.totalCount !== this.data.favoriteCount) {
          this.setData({ favoriteCount: s.totalCount });
        }
      });
      const unsubNotif = subscribeNotifications((s) => {
        if (s.pendingOrderCount !== this.data.pendingOrderCount) {
          this.setData({ pendingOrderCount: s.pendingOrderCount });
        }
      });
      (this as unknown as { _unsubs?: Array<() => void> })._unsubs = [unsubFav, unsubNotif];
    },
    detached() {
      const unsubs = (this as unknown as { _unsubs?: Array<() => void> })._unsubs || [];
      unsubs.forEach((fn) => fn());
    },
  },
  pageLifetimes: {
    show() {
      this.syncSelectedFromRoute();
    },
  },
  methods: {
    syncSelectedFromRoute() {
      try {
        const pages = getCurrentPages();
        const top = pages[pages.length - 1];
        const route = top?.route ? `/${top.route}` : '';
        if (!route) return;
        const idx = TAB_LIST.findIndex((item) => item.pagePath === route);
        if (idx >= 0 && this.data.selected !== idx) {
          this.setData({ selected: idx });
        }
      } catch {
        // ignore
      }
    },
    setSelected(index: number) {
      if (this.data.selected !== index) {
        this.setData({ selected: index });
      }
    },
    onSwitchTab(e: WechatMiniprogram.TouchEvent) {
      const idx = Number(e.currentTarget.dataset.index);
      const item = TAB_LIST[idx];
      if (!item || idx === this.data.selected) return;
      // 不在离开页实例提前改写 selected，交由目标页 show 生命周期同步，防止回切时底栏闪烁错位
      wx.switchTab({ url: item.pagePath });
    },
  },
});
