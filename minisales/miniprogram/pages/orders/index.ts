import { ROUTES } from '../../config/api';
import { ensurePageSessionReady } from '../../services/auth/index';
import { fetchSalesOrders, type SalesOrderListItem } from '../../services/sales/orders';
import { fetchSalesStats } from '../../services/sales/profile';
import { subscribePreorderBag } from '../../stores/preorder-bag';
import { refreshPendingOrderBadge, subscribeNotifications } from '../../stores/notifications';
import { getActiveStoreName, subscribeSession } from '../../stores/session';

const ORDER_STATUS_TABS = [
  { key: 'all', label: '全部' },
  { key: 'pending', label: '待审核' },
  { key: 'confirmed', label: '已确认' },
  { key: 'production', label: '备货中' },
  { key: 'fulfilled', label: '已完成' },
  { key: 'rejected', label: '已驳回' },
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

  onLoad() {
    this._unsubs = [
      subscribeSession((s) => {
        const store = getActiveStoreName();
        const name = s.salesProfile?.name || '';
        this.setData({
          subtitle: [store, name].filter(Boolean).join(' · '),
        });
      }),
      subscribePreorderBag((bag) => {
        this.setData({ bagCount: bag.totalQuantity });
      }),
      subscribeNotifications((n) => {
        this.setData({
          unreadCount: n.unreadCount,
          pendingOrderCount: n.pendingOrderCount,
        });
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
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
    }
  },

  onPullDownRefresh() {
    void this.refreshAll().finally(() => wx.stopPullDownRefresh());
  },

  onReachBottom() {
    if (!this.data.loading && !this.data.loadingMore && this.data.page < this.data.totalPages) {
      void this.loadOrders(false);
    }
  },

  async initPage() {
    const ready = await ensurePageSessionReady();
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
    if (statsRes.ok && statsRes.data) {
      this.setData({
        monthOrders: statsRes.data.monthOrders,
        totalOrders: statsRes.data.totalOrders,
      });
    }
  },

  async loadOrders(reset: boolean) {
    const nextPage = reset ? 1 : this.data.page + 1;
    this.setData(reset ? { loading: true, error: '' } : { loadingMore: true });

    const res = await fetchSalesOrders({
      page: nextPage,
      limit: 20,
      status: this.data.activeStatus,
      search: this.data.search,
    });

    if (!res.ok) {
      this.setData({
        loading: false,
        loadingMore: false,
        error: reset ? res.error || '订单加载失败' : '',
      });
      return;
    }

    this.setData({
      items: reset ? res.items : [...this.data.items, ...res.items],
      page: res.pagination.page,
      total: res.pagination.total,
      totalPages: res.pagination.totalPages,
      loading: false,
      loadingMore: false,
      error: '',
    });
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
