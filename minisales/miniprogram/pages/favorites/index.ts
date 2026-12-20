import { ROUTES } from '../../config/api';
import { ensurePageSessionReady } from '../../services/auth/index';
import {
  createRequestCancelController,
  type RequestCancelController,
} from '../../services/http/client';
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
import { getAdvisorInitial, getSessionState, subscribeSession } from '../../stores/session';
import {
  loadPreferredViewMode,
  savePreferredViewMode,
  type CatalogViewMode,
} from '../../stores/search-history';
import { buildAppendListPatch } from '../../utils/set-data';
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
  _loadSeq: 0,
  _unloaded: false,
  _listCanceller: null as RequestCancelController | null,

  onLoad() {
    this._unloaded = false;
    this.setData({ viewMode: loadPreferredViewMode() });

    this._unsubs = [
      subscribeSession((s) => {
        const nextInitial = getAdvisorInitial(s.salesProfile?.name);
        if (!this._unloaded && nextInitial !== this.data.advisorInitial) {
          this.setData({ advisorInitial: nextInitial });
        }
      }),
      subscribePreorderBag((bag) => {
        if (!this._unloaded && bag.totalQuantity !== this.data.bagCount) {
          this.setData({ bagCount: bag.totalQuantity });
        }
      }),
      subscribeNotifications((n) => {
        if (!this._unloaded && n.unreadCount !== this.data.unreadCount) {
          this.setData({ unreadCount: n.unreadCount });
        }
      }),
      subscribeFavorites((fav) => {
        if (!this._unloaded && fav.totalCount !== this.data.totalCount) {
          this.setData({ totalCount: fav.totalCount });
        }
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
      if (getSessionState().status !== 'ready') {
        await this.initPage();
      } else {
        await this.loadFavorites(true);
      }
    } finally {
      wx.stopPullDownRefresh();
    }
  },

  onReachBottom() {
    if (!this.data.loading && !this.data.loadingMore && this.data.page < this.data.totalPages) {
      void this.loadFavorites(false);
    }
  },

  async initPage() {
    const ready = await ensurePageSessionReady();
    if (this._unloaded) return;
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    await this.loadFavorites(true);
  },

  async loadFavorites(reset: boolean) {
    if (this._unloaded) return;
    if (reset) {
      this._listCanceller?.abort();
    }
    const canceller = createRequestCancelController();
    this._listCanceller = canceller;
    const seq = ++this._loadSeq;

    const nextPage = reset ? 1 : this.data.page + 1;
    this.setData(reset ? { loading: true, error: '' } : { loadingMore: true });

    const res = await fetchFavoriteList({
      page: nextPage,
      limit: 20,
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
        error: reset ? res.error || '收藏列表加载失败' : '',
      });
      if (!reset) {
        wx.showToast({ title: res.error || '加载更多失败', icon: 'none' });
      }
      return;
    }

    this._lastLoadedVersion = getFavoritesState().version;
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
    if (this._unloaded) return;
    if (!res.ok) {
      this.setData({ items: prevItems, total: prevTotal });
      wx.showToast({ title: res.error || '取消收藏失败', icon: 'none' });
      return;
    }

    this._lastLoadedVersion = getFavoritesState().version;
    wx.showToast({ title: '已移出收藏', icon: 'none' });
  },

  onEmptyAction() {
    if (this.data.search) {
      this.onClearSearch();
    } else {
      this.onGoCatalog();
    }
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
