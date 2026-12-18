import { ROUTES } from '../../config/api';
import { ensurePageSessionReady } from '../../services/auth/index';
import {
  fetchFavoriteList,
  type SalesFavoriteProduct,
} from '../../services/sales/favorites';
import type { SalesProductCard } from '../../services/sales/products';
import { addToPreorderBag, subscribePreorderBag } from '../../stores/preorder-bag';
import {
  getFavoritesState,
  subscribeFavorites,
  toggleProductFavorite,
} from '../../stores/favorites';
import { subscribeNotifications } from '../../stores/notifications';
import { getAdvisorInitial, subscribeSession } from '../../stores/session';
import {
  loadPreferredViewMode,
  savePreferredViewMode,
  type CatalogViewMode,
} from '../../stores/search-history';
import { buildQuickAddBagInput } from '../catalog/controller';

Page({
  data: {
    advisorInitial: '',
    bagCount: 0,
    unreadCount: 0,
    totalCount: 0,
    search: '',
    viewMode: 'grid' as CatalogViewMode,

    items: [] as SalesFavoriteProduct[],
    page: 1,
    totalPages: 1,
    total: 0,
    loading: true,
    loadingMore: false,
    error: '',

    bagDrawerVisible: false,
    notifyDrawerVisible: false,
  },

  _unsubs: [] as Array<() => void>,
  _searchTimer: null as ReturnType<typeof setTimeout> | null,
  _lastLoadedVersion: -1,

  onLoad() {
    this.setData({ viewMode: loadPreferredViewMode() });

    this._unsubs = [
      subscribeSession((s) => {
        this.setData({ advisorInitial: getAdvisorInitial(s.salesProfile?.name) });
      }),
      subscribePreorderBag((bag) => {
        this.setData({ bagCount: bag.totalQuantity });
      }),
      subscribeNotifications((n) => {
        this.setData({ unreadCount: n.unreadCount });
      }),
      subscribeFavorites((fav) => {
        this.setData({ totalCount: fav.totalCount });
      }),
    ];

    void this.initPage();
  },

  onShow() {
    const tabBar = this.getTabBar?.() as { setSelected?: (idx: number) => void } | undefined;
    tabBar?.setSelected?.(1);

    const favVersion = getFavoritesState().version;
    if (this._lastLoadedVersion !== -1 && favVersion !== this._lastLoadedVersion) {
      void this.loadFavorites(true);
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
    void this.loadFavorites(true).finally(() => wx.stopPullDownRefresh());
  },

  onReachBottom() {
    if (!this.data.loading && !this.data.loadingMore && this.data.page < this.data.totalPages) {
      void this.loadFavorites(false);
    }
  },

  async initPage() {
    const ready = await ensurePageSessionReady();
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    await this.loadFavorites(true);
  },

  async loadFavorites(reset: boolean) {
    const nextPage = reset ? 1 : this.data.page + 1;
    this.setData(reset ? { loading: true, error: '' } : { loadingMore: true });

    const res = await fetchFavoriteList({
      page: nextPage,
      limit: 20,
      search: this.data.search,
    });

    if (!res.ok) {
      this.setData({
        loading: false,
        loadingMore: false,
        error: reset ? res.error || '收藏列表加载失败' : '',
      });
      return;
    }

    this._lastLoadedVersion = getFavoritesState().version;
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

  onSearchInput(e: WechatMiniprogram.Input) {
    const val = String(e.detail?.value || '');
    this.setData({ search: val });
    if (this._searchTimer) clearTimeout(this._searchTimer);
    this._searchTimer = setTimeout(() => {
      void this.loadFavorites(true);
    }, 260);
  },

  onClearSearch() {
    this.setData({ search: '' });
    void this.loadFavorites(true);
  },

  onToggleViewMode() {
    const next: CatalogViewMode = this.data.viewMode === 'grid' ? 'list' : 'grid';
    savePreferredViewMode(next);
    this.setData({ viewMode: next });
  },

  onOpenProduct(e: WechatMiniprogram.CustomEvent<{ productId: string }>) {
    const id = e.detail?.productId;
    if (!id) return;
    wx.navigateTo({ url: `${ROUTES.PRODUCT_DETAIL}?id=${encodeURIComponent(id)}` });
  },

  async onToggleFavorite(e: WechatMiniprogram.CustomEvent<{ productId: string }>) {
    const id = e.detail?.productId;
    if (!id) return;
    const prevItems = this.data.items;
    const prevTotal = this.data.total;
    this.setData({
      items: prevItems.filter((item) => item.id !== id),
      total: Math.max(0, prevTotal - 1),
    });

    const res = await toggleProductFavorite(id);
    if (!res.ok) {
      this.setData({ items: prevItems, total: prevTotal });
      wx.showToast({ title: res.error || '取消收藏失败', icon: 'none' });
      return;
    }

    this._lastLoadedVersion = getFavoritesState().version;
    wx.showToast({ title: '已移出收藏', icon: 'none' });
  },

  onQuickAdd(e: WechatMiniprogram.CustomEvent<{ product: SalesProductCard }>) {
    const input = buildQuickAddBagInput(e.detail.product);
    if (!input) return;
    const res = addToPreorderBag(input);
    if (!res.ok) {
      wx.showToast({ title: res.error || '加入预订袋失败', icon: 'none' });
      return;
    }
    wx.showToast({ title: '已加入预订袋', icon: 'success' });
  },

  onGoCatalog() {
    wx.switchTab({ url: ROUTES.CATALOG });
  },
  onRetry() {
    void this.loadFavorites(true);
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
  onOpenProfile() {
    wx.navigateTo({ url: ROUTES.STATS });
  },
});
