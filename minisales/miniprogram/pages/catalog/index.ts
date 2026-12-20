import { ROUTES } from '../../config/api';
import { ensurePageSessionReady } from '../../services/auth/index';
import {
  createRequestCancelController,
  type RequestCancelController,
} from '../../services/http/client';
import {
  fetchSalesProducts,
  fetchVisualSearchStatus,
  type ProductFilterFacets,
  type SalesProductCard,
  type StockStateFilter,
} from '../../services/sales/products';
import {
  getActiveStoreName,
  getAdvisorInitial,
  getSessionState,
  subscribeSession,
} from '../../stores/session';
import { addToPreorderBag, subscribePreorderBag } from '../../stores/preorder-bag';
import { subscribeFavorites, toggleProductFavorite } from '../../stores/favorites';
import { subscribeNotifications } from '../../stores/notifications';
import { buildAppendListPatch, buildFavoriteMapDiffPatch } from '../../utils/set-data';
import type { FilterDraft } from '../../components/sales/filter-drawer/index';
import {
  buildActiveFilterChips,
  buildQuickAddBagInput,
  createDefaultFilterDraft,
  isTopCategoryActive,
  removeChipFromDraft,
  resolveActiveSubcategories,
  type ActiveFilterChip,
} from './controller';

const QUICK_STOCK_PILLS: Array<{ value: StockStateFilter; label: string }> = [
  { value: 'all', label: '全部在售' },
  { value: 'in_stock', label: '仅看现货' },
  { value: 'low_stock', label: '低库存预警' },
  { value: 'out_of_stock', label: '无现货可预订' },
];

Page({
  data: {
    storeSubtitle: '',
    advisorInitial: '',
    bagCount: 0,
    unreadCount: 0,
    sessionError: '',

    visualSearchEnabled: false,
    quickStockPills: QUICK_STOCK_PILLS,
    topCategories: [] as Array<{ name: string; count: number; active: boolean }>,
    subcategoryBar: null as ReturnType<typeof resolveActiveSubcategories>,

    draft: createDefaultFilterDraft(),
    activeChips: [] as ActiveFilterChip[],
    activeFilterCount: 0,
    facets: null as ProductFilterFacets | null,

    items: [] as SalesProductCard[],
    favoriteMap: {} as Record<string, boolean>,
    page: 1,
    total: 0,
    totalPages: 1,
    loading: true,
    loadingMore: false,
    error: '',

    filterDrawerVisible: false,
    previewCount: -1,
    bagDrawerVisible: false,
    notifyDrawerVisible: false,
  },

  _unsubs: [] as Array<() => void>,
  _previewSeq: 0,
  _loadSeq: 0,
  _bootstrapped: false,
  _unloaded: false,
  _favMapReady: false,
  _favMapShadow: {} as Record<string, boolean>,
  _listCanceller: null as RequestCancelController | null,
  _previewCanceller: null as RequestCancelController | null,

  onLoad() {
    this._unloaded = false;
    this._favMapReady = false;
    this._favMapShadow = {};

    this._unsubs = [
      subscribeSession((s) => {
        if (this._unloaded) return;
        const nextSubtitle = getActiveStoreName() || s.salesProfile?.name || '';
        const nextInitial = getAdvisorInitial(s.salesProfile?.name);
        const nextErr =
          s.status === 'transient_error' || s.status === 'forbidden' ? s.lastError || '加载异常' : '';
        if (
          nextSubtitle !== this.data.storeSubtitle ||
          nextInitial !== this.data.advisorInitial ||
          nextErr !== this.data.sessionError
        ) {
          this.setData({
            storeSubtitle: nextSubtitle,
            advisorInitial: nextInitial,
            sessionError: nextErr,
          });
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
        if (this._unloaded) return;
        const diff = buildFavoriteMapDiffPatch(this._favMapShadow, fav.favoriteIds, this._favMapReady);
        this._favMapShadow = diff.nextMap;
        this._favMapReady = true;
        if (diff.patch) {
          this.setData(diff.patch);
        }
      }),
    ];

    void this.initPage();
  },

  onShow() {
    const tabBar = this.getTabBar?.() as { setSelected?: (idx: number) => void } | undefined;
    tabBar?.setSelected?.(0);

    if (this._bootstrapped && getSessionState().status === 'ready' && this.data.items.length === 0 && !this.data.loading) {
      void this.loadProducts(true);
    }
  },

  onUnload() {
    this._unloaded = true;
    this._listCanceller?.abort();
    this._listCanceller = null;
    this._previewCanceller?.abort();
    this._previewCanceller = null;
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
  },

  async onPullDownRefresh() {
    try {
      if (!this._bootstrapped || getSessionState().status !== 'ready') {
        await this.initPage();
      } else {
        await this.loadProducts(true);
      }
    } finally {
      wx.stopPullDownRefresh();
    }
  },

  onReachBottom() {
    if (!this.data.loading && !this.data.loadingMore && this.data.page < this.data.totalPages) {
      void this.loadProducts(false);
    }
  },

  async initPage() {
    const ready = await ensurePageSessionReady();
    if (this._unloaded) return;
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    this._bootstrapped = true;

    const [visual] = await Promise.all([
      fetchVisualSearchStatus(),
      this.loadProducts(true, true),
    ]);
    if (this._unloaded) return;
    this.setData({ visualSearchEnabled: Boolean(visual.enabled && visual.available) });
  },

  async onRetrySession() {
    this.setData({ loading: true, sessionError: '' });
    await this.initPage();
  },

  onRetryLoad() {
    void this.loadProducts(true);
  },

  syncFilterDerived(draft: FilterDraft, facets: ProductFilterFacets | null) {
    if (this._unloaded) return;
    const activeChips = buildActiveFilterChips(draft);
    const cats = (facets?.categoryGroups && facets.categoryGroups.length > 0
      ? facets.categoryGroups.map((g) => ({ name: g.name, count: g.count }))
      : facets?.categories || []
    ).slice(0, 6);

    const topCategories = cats.map((c) => ({
      ...c,
      active: isTopCategoryActive(draft.categories, c.name, facets),
    }));

    this.setData({
      draft,
      activeChips,
      activeFilterCount: activeChips.length,
      topCategories,
      subcategoryBar: resolveActiveSubcategories(draft, facets),
    });
  },

  async loadProducts(reset: boolean, includeFilters = false) {
    if (this._unloaded) return;
    if (reset) {
      this._listCanceller?.abort();
    }
    const canceller = createRequestCancelController();
    this._listCanceller = canceller;
    const seq = ++this._loadSeq;

    const nextPage = reset ? 1 : this.data.page + 1;
    this.setData(reset ? { loading: true, error: '' } : { loadingMore: true });

    const { draft } = this.data;
    const res = await fetchSalesProducts({
      page: nextPage,
      limit: 12,
      stockState: draft.stockState,
      categories: draft.categories,
      brands: draft.brands,
      series: draft.series,
      minPrice: draft.minPrice,
      maxPrice: draft.maxPrice,
      sortKey: draft.sortKey,
      includeFilters: includeFilters || !this.data.facets,
      storeId: getSessionState().activeStoreId,
      cancelController: canceller,
    });

    if (this._unloaded || seq !== this._loadSeq || res.aborted) {
      return;
    }

    if (!res.ok) {
      this.setData({
        loading: false,
        loadingMore: false,
        error: reset ? res.error || '选品图鉴加载失败' : '',
      });
      if (!reset) {
        wx.showToast({ title: res.error || '加载更多失败', icon: 'none' });
      }
      return;
    }

    const nextFacets = res.filters || this.data.facets;
    const baseMeta = {
      page: res.pagination.page,
      total: res.pagination.total,
      totalPages: res.pagination.totalPages,
      facets: nextFacets,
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
    this.syncFilterDerived(draft, nextFacets);
  },

  onOpenSearch() {
    wx.navigateTo({ url: `${ROUTES.SEARCH}?focus=1` });
  },

  onOpenVisualSearch() {
    wx.navigateTo({ url: `${ROUTES.SEARCH}?visual=1` });
  },

  onBrowseAll() {
    wx.navigateTo({ url: `${ROUTES.SEARCH}?browse=1` });
  },

  onSelectQuickStock(e: WechatMiniprogram.TouchEvent) {
    const value = String(e.currentTarget.dataset.value || 'all') as StockStateFilter;
    if (value === this.data.draft.stockState) return;
    const nextDraft: FilterDraft = { ...this.data.draft, stockState: value };
    this.syncFilterDerived(nextDraft, this.data.facets);
    void this.loadProducts(true);
  },

  onSelectTopCategory(e: WechatMiniprogram.TouchEvent) {
    const name = String(e.currentTarget.dataset.name || '');
    if (!name) return;
    const isSelected =
      this.data.draft.categories.length > 0 &&
      isTopCategoryActive(this.data.draft.categories, name, this.data.facets) &&
      this.data.draft.categories.every((sel) =>
        isTopCategoryActive([sel], name, this.data.facets)
      );
    const nextDraft: FilterDraft = {
      ...this.data.draft,
      categories: isSelected ? [] : [name],
    };
    this.syncFilterDerived(nextDraft, this.data.facets);
    void this.loadProducts(true);
  },

  onSelectSubcategory(e: WechatMiniprogram.TouchEvent) {
    const value = String(e.currentTarget.dataset.value || '');
    if (!value) return;
    const parentName = this.data.subcategoryBar?.parentName || '';
    const isSameSingle =
      this.data.draft.categories.length === 1 && this.data.draft.categories[0] === value;
    const nextCategories =
      isSameSingle && parentName && value !== parentName ? [parentName] : [value];
    const nextDraft: FilterDraft = { ...this.data.draft, categories: nextCategories };
    this.syncFilterDerived(nextDraft, this.data.facets);
    void this.loadProducts(true);
  },

  onRemoveChip(e: WechatMiniprogram.TouchEvent) {
    const field = String(e.currentTarget.dataset.field || '') as ActiveFilterChip['field'];
    const value = String(e.currentTarget.dataset.value || '');
    const nextDraft = removeChipFromDraft(this.data.draft, field, value);
    this.syncFilterDerived(nextDraft, this.data.facets);
    void this.loadProducts(true);
  },

  onResetFilters() {
    const nextDraft = createDefaultFilterDraft();
    this.syncFilterDerived(nextDraft, this.data.facets);
    void this.loadProducts(true);
  },

  onOpenFilterDrawer() {
    this.setData({ filterDrawerVisible: true, previewCount: this.data.total });
  },

  onCloseFilterDrawer() {
    this.setData({ filterDrawerVisible: false });
  },

  async onFilterPreview(e: WechatMiniprogram.CustomEvent<{ draft: FilterDraft }>) {
    this._previewCanceller?.abort();
    const canceller = createRequestCancelController();
    this._previewCanceller = canceller;
    const seq = ++this._previewSeq;
    const d = e.detail.draft;
    const res = await fetchSalesProducts({
      page: 1,
      limit: 1,
      stockState: d.stockState,
      categories: d.categories,
      brands: d.brands,
      series: d.series,
      minPrice: d.minPrice,
      maxPrice: d.maxPrice,
      sortKey: d.sortKey,
      facetsOnly: true,
      cancelController: canceller,
    });
    if (this._unloaded || seq !== this._previewSeq || res.aborted) return;
    if (res.ok) {
      this.setData({ previewCount: res.pagination.total });
    }
  },

  onFilterApply(e: WechatMiniprogram.CustomEvent<{ draft: FilterDraft }>) {
    const nextDraft = e.detail.draft;
    this.setData({ filterDrawerVisible: false });
    this.syncFilterDerived(nextDraft, this.data.facets);
    void this.loadProducts(true);
  },

  onOpenProduct(e: WechatMiniprogram.CustomEvent<{ productId: string }>) {
    const id = e.detail?.productId;
    if (!id) return;
    wx.navigateTo({ url: `${ROUTES.PRODUCT_DETAIL}?id=${encodeURIComponent(id)}` });
  },

  async onToggleFavorite(e: WechatMiniprogram.CustomEvent<{ productId: string }>) {
    const id = e.detail?.productId;
    if (!id) return;
    const res = await toggleProductFavorite(id);
    if (!res.ok && res.error) {
      wx.showToast({ title: res.error, icon: 'none' });
    } else if (res.ok) {
      wx.showToast({ title: res.favorited ? '已加入收藏' : '已取消收藏', icon: 'none' });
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
  onLoadMoreTap() {
    if (!this.data.loadingMore && this.data.page < this.data.totalPages) {
      void this.loadProducts(false);
    }
  },
});
