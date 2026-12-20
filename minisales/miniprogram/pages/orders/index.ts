import { ROUTES } from '../../config/api';
import { ensurePageSessionReady } from '../../services/auth/index';
import {
  createRequestCancelController,
  type RequestCancelController,
} from '../../services/http/client';
import { fetchSalesOrders, type SalesOrderListItem } from '../../services/sales/orders';
import { fetchSalesStats } from '../../services/sales/profile';
import { subscribePreorderBag } from '../../stores/preorder-bag';
import { refreshPendingOrderBadge, subscribeNotifications } from '../../stores/notifications';
import { getActiveStoreName, getSessionState, subscribeSession } from '../../stores/session';
import { buildAppendListPatch } from '../../utils/set-data';

const ORDER_STATUS_TABS = [
  { key: 'all', label: '全部' },
  { key: 'pending', label: '待审核' },
  { key: 'confirmed', label: '已确认' },
  { key: 'production', label: '备货中' },
  { key: 'shipping', label: '运输中' },
  { key: 'arrived', label: '已到店' },
  { key: 'fulfilled', label: '已完成' },
  { key: 'rejected', label: '已驳回' },
  { key: 'void', label: '已作废' },
];

Page({
  data: {
    subtitle: '',
    bagCount: 0,
    unreadCount: 0,
    pendingOrderCount: 0,
    monthOrders: 0,
    totalOrders: 0,

    statusTabs: ORDER_STATUS_TABS,
    activeStatus: 'all',
    search: '',

    items: [] as SalesOrderListItem[],
    page: 1,
    total: 0,
    totalPages: 1,
    loading: true,
    loadingMore: false,
    error: '',

    bagDrawerVisible: false,
    notifyDrawerVisible: false,
  },

  _unsubs: [] as Array<() => void>,
  _searchTimer: null as ReturnType<typeof setTimeout> | null,
  _initialized: false,
  _loadSeq: 0,
  _unloaded: false,
  _listCanceller: null as RequestCancelController | null,

  onLoad() {
    this._unloaded = false;
    this._unsubs = [
      subscribeSession((s) => {
        const store = getActiveStoreName();
        const name = s.salesProfile?.name || '';
        const nextSubtitle = [store, name].filter(Boolean).join(' · ');
        if (!this._unloaded && nextSubtitle !== this.data.subtitle) {
          this.setData({ subtitle: nextSubtitle });
        }
      }),
      subscribePreorderBag((bag) => {
        if (!this._unloaded && bag.totalQuantity !== this.data.bagCount) {
          this.setData({ bagCount: bag.totalQuantity });
        }
      }),
      subscribeNotifications((n) => {
        if (
          !this._unloaded &&
          (n.unreadCount !== this.data.unreadCount ||
            n.pendingOrderCount !== this.data.pendingOrderCount)
        ) {
          this.setData({
            unreadCount: n.unreadCount,
            pendingOrderCount: n.pendingOrderCount,
          });
        }
      }),
    ];

    void this.initPage();
  },

  onShow() {
    const tabBar = this.getTabBar?.() as { setSelected?: (idx: number) => void } | undefined;
    tabBar?.setSelected?.(2);

    if (this._initialized) {
      void this.refreshAll();
    }
  },

  onUnload() {
    this._unloaded = true;
    this._listCanceller?.abort();
    this._listCanceller = null;
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
    }
  },

  async onPullDownRefresh() {
    try {
      if (!this._initialized || getSessionState().status !== 'ready') {
        await this.initPage();
      } else {
        await this.refreshAll();
      }
    } finally {
      wx.stopPullDownRefresh();
    }
  },

  onReachBottom() {
    if (!this.data.loading && !this.data.loadingMore && this.data.page < this.data.totalPages) {
      void this.loadOrders(false);
    }
  },

  async initPage() {
    const ready = await ensurePageSessionReady();
    if (this._unloaded) return;
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    this._initialized = true;
    await this.refreshAll();
  },

  async refreshAll() {
    const [statsRes] = await Promise.all([
      fetchSalesStats(),
      this.loadOrders(true),
      refreshPendingOrderBadge(),
    ]);
    if (this._unloaded) return;
    if (statsRes.ok && statsRes.data) {
      this.setData({
        monthOrders: statsRes.data.monthOrders,
        totalOrders: statsRes.data.totalOrders,
        ...(typeof statsRes.data.pendingOrders === 'number'
          ? { pendingOrderCount: statsRes.data.pendingOrders }
          : {}),
      });
    }
  },

  async loadOrders(reset: boolean) {
    if (this._unloaded) return;
    if (reset) {
      this._listCanceller?.abort();
    }
    const canceller = createRequestCancelController();
    this._listCanceller = canceller;
    const seq = ++this._loadSeq;

    const nextPage = reset ? 1 : this.data.page + 1;
    this.setData(reset ? { loading: true, error: '' } : { loadingMore: true });

    const res = await fetchSalesOrders({
      page: nextPage,
      limit: 20,
      status: this.data.activeStatus,
      search: this.data.search,
      cancelController: canceller,
    });

    if (this._unloaded || seq !== this._loadSeq || res.aborted) {
      return;
    }

    if (!res.ok) {
      this.setData({
        loading: false,
        loadingMore: false,
        error: reset ? res.error || '订单加载失败' : '',
      });
      if (!reset) {
        wx.showToast({ title: res.error || '加载更多失败', icon: 'none' });
      }
      return;
    }

    const baseMeta = {
      page: res.pagination.page,
      total: res.pagination.total,
      totalPages: res.pagination.totalPages,
      loading: false,
      loadingMore: false,
      error: '',
    };

    if (reset) {
      this.setData({
        items: res.items,
        ...baseMeta,
      });
    } else {
      this.setData(buildAppendListPatch('items', this.data.items.length, res.items, baseMeta));
    }
  },

  onSelectStatus(e: WechatMiniprogram.TouchEvent) {
    const key = String(e.currentTarget.dataset.key || 'all');
    if (key === this.data.activeStatus) return;
    this.setData({ activeStatus: key });
    void this.loadOrders(true);
  },

  onSearchInput(e: WechatMiniprogram.Input) {
    const val = String(e.detail?.value || '');
    this.setData({ search: val });
    if (this._searchTimer) clearTimeout(this._searchTimer);
    this._searchTimer = setTimeout(() => {
      void this.loadOrders(true);
    }, 300);
  },

  onClearSearch() {
    this.setData({ search: '' });
    void this.loadOrders(true);
  },

  onOpenOrderDetail(e: WechatMiniprogram.TouchEvent) {
    const id = String(e.currentTarget.dataset.id || '');
    if (!id) return;
    wx.navigateTo({ url: `${ROUTES.ORDER_DETAIL}?id=${encodeURIComponent(id)}` });
  },

  onCreateOrder() {
    wx.navigateTo({ url: ROUTES.ORDER_CREATE });
  },

  onOpenStats() {
    wx.navigateTo({ url: ROUTES.STATS });
  },

  onRetry() {
    void this.refreshAll();
  },
  onOpenBag() {
    this.setData({ bagDrawerVisible: true });
  },
  onCloseBag() {
    this.setData({ bagDrawerVisible: false });
  },
  onOpenNotify() {
    this.setData({ notifyDrawerVisible: true });
  },
  onCloseNotify() {
    this.setData({ notifyDrawerVisible: false });
  },
});
