import { ROUTES } from '../../../config/api';
import {
  clearPreorderBag,
  refreshBagStock,
  removeBagItemWithUndo,
  subscribePreorderBag,
  undoRemoveBagItem,
  updateBagItemQuantity,
  type PreorderBagState,
} from '../../../stores/preorder-bag';
import { getSessionState } from '../../../stores/session';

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
          const latest = (this as unknown as { _latestBag?: PreorderBagState })._latestBag;
          if (latest) {
            this.setData({ bag: latest });
          }
          void refreshBagStock({ storeId: getSessionState().activeStoreId });
        }
      },
    },
  },
  data: {
    bag: {
      scopeId: null,
      items: [],
      totalLines: 0,
      activeLines: 0,
      totalQuantity: 0,
      currencySummaries: [],
      refreshing: false,
      lastSyncedAt: 0,
      undoItem: null,
    } as PreorderBagState,
  },
  lifetimes: {
    attached() {
      const unsub = subscribePreorderBag((bag) => {
        (this as unknown as { _latestBag?: PreorderBagState })._latestBag = bag;
        if (this.properties.visible) {
          this.setData({ bag });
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
    onRefreshStock() {
      void refreshBagStock({ force: true, storeId: getSessionState().activeStoreId });
    },
    onQuantityChange(e: WechatMiniprogram.CustomEvent<{ value: number }>) {
      const key = String(e.currentTarget.dataset.key || '');
      if (!key) return;
      updateBagItemQuantity(key, e.detail.value);
    },
    onRemoveItem(e: WechatMiniprogram.TouchEvent) {
      const key = String(e.currentTarget.dataset.key || '');
      if (!key) return;
      removeBagItemWithUndo(key);
    },
    onUndoRemove() {
      undoRemoveBagItem();
    },
    onOpenProduct(e: WechatMiniprogram.TouchEvent) {
      const productId = String(e.currentTarget.dataset.productId || '');
      if (!productId) return;
      this.triggerEvent('close');
      wx.navigateTo({ url: `${ROUTES.PRODUCT_DETAIL}?id=${encodeURIComponent(productId)}` });
    },
    onClearAll() {
      if (this.data.bag.totalLines === 0) return;
      wx.showModal({
        title: '清空预订袋',
        content: '确认清空预订袋中的全部商品吗？',
        confirmText: '确认清空',
        success: (res) => {
          if (res.confirm) {
            clearPreorderBag();
          }
        },
      });
    },
    onCheckout() {
      if (this.data.bag.activeLines === 0) {
        wx.showToast({ title: '暂无可提交的在售商品', icon: 'none' });
        return;
      }
      this.triggerEvent('close');
      wx.navigateTo({ url: `${ROUTES.ORDER_CREATE}?source=bag` });
    },
  },
});
