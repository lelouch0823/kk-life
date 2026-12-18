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
      const unsubFav = subscribeFavorites((s) => {
        this.setData({ favoriteCount: s.totalCount });
      });
      const unsubNotif = subscribeNotifications((s) => {
        this.setData({ pendingOrderCount: s.pendingOrderCount });
      });
      (this as unknown as { _unsubs?: Array<() => void> })._unsubs = [unsubFav, unsubNotif];
    },
    detached() {
      const unsubs = (this as unknown as { _unsubs?: Array<() => void> })._unsubs || [];
      unsubs.forEach((fn) => fn());
    },
  },
  methods: {
    setSelected(index: number) {
      if (this.data.selected !== index) {
        this.setData({ selected: index });
      }
    },
    onSwitchTab(e: WechatMiniprogram.TouchEvent) {
      const idx = Number(e.currentTarget.dataset.index);
      const item = TAB_LIST[idx];
      if (!item) return;
      this.setData({ selected: idx });
      wx.switchTab({ url: item.pagePath });
    },
  },
});
