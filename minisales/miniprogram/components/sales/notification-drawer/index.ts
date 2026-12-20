import { ROUTES } from '../../../config/api';
import {
  markNotificationAsRead,
  refreshNotifications,
  subscribeNotifications,
  type NotificationStoreState,
} from '../../../stores/notifications';

Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    visible: {
      type: Boolean,
      value: false,
      observer(val: boolean) {
        if (val) {
          const latest = (this as unknown as { _latestState?: NotificationStoreState })._latestState;
          if (latest) {
            this.setData({ state: latest });
          }
          void refreshNotifications(false);
        }
      },
    },
  },
  data: {
    state: {
      scopeId: null,
      list: [],
      unreadCount: 0,
      pendingOrderCount: 0,
      loading: false,
    } as NotificationStoreState,
  },
  lifetimes: {
    attached() {
      const unsub = subscribeNotifications((state) => {
        (this as unknown as { _latestState?: NotificationStoreState })._latestState = state;
        if (this.properties.visible) {
          this.setData({ state });
        }
      });
      (this as unknown as { _unsub?: () => void })._unsub = unsub;
    },
    detached() {
      const unsub = (this as unknown as { _unsub?: () => void })._unsub;
      if (unsub) unsub();
    },
  },
  methods: {
    onClose() {
      this.triggerEvent('close');
    },
    onRefresh() {
      void refreshNotifications(false);
    },
    async onMarkAllRead() {
      if (this.data.state.unreadCount === 0) return;
      const ok = await markNotificationAsRead('all');
      if (ok) {
        wx.showToast({ title: '已全部标为已读', icon: 'none' });
      }
    },
    async onItemTap(e: WechatMiniprogram.TouchEvent) {
      const id = String(e.currentTarget.dataset.id || '');
      const orderId = String(e.currentTarget.dataset.orderId || '');
      if (id) {
        void markNotificationAsRead(id);
      }
      if (orderId) {
        this.triggerEvent('close');
        wx.navigateTo({ url: `${ROUTES.ORDER_DETAIL}?id=${encodeURIComponent(orderId)}` });
      }
    },
  },
});
