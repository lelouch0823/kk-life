import { ROUTES } from '../../config/api';
import { ensurePageSessionReady } from '../../services/auth/index';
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
import type { FilterDraft } from '../../components/sales/filter-drawer/index';
import {
  buildActiveFilterChips,
  buildQuickAddBagInput,
  createDefaultFilterDraft,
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
  _bootstrapped: false,

  onLoad() {
    this._unsubs = [
      subscribeSession((s) => {
        this.setData({
          storeSubtitle: getActiveStoreName() || s.salesProfile?.name || '',
          advisorInitial: getAdvisorInitial(s.salesProfile?.name),
          sessionError:
            s.status === 'transient_error' || s.status === 'forbidden' ? s.lastError || '加载异常' : '',
        });
      }),
      subscribePreorderBag((bag) => {
        this.setData({ bagCount: bag.totalQuantity });
      }),
      subscribeNotifications((n) => {
        this.setData({ unreadCount: n.unreadCount });
      }),
      subscribeFavorites((fav) => {
        const map: Record<string, boolean> = {};
        for (const id of fav.favoriteIds) map[id] = true;
        this.setData({ favoriteMap: map });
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
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
  },

  onPullDownRefresh() {
    void this.loadProducts(true).finally(() => wx.stopPullDownRefresh());
  },

  onReachBottom() {
    if (!this.data.loading && !this.data.loadingMore && this.data.page < this.data.totalPages) {
      void this.loadProducts(false);
    }
  },

  async initPage() {
    const ready = await ensurePageSessionReady();
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    this._bootstrapped = true;

    const [visual] = await Promise.all([
      fetchVisualSearchStatus(),
      this.loadProducts(true, true),
    ]);
    this.setData({ visualSearchEnabled: Boolean(visual.enabled && visual.available) });
  },

  async onRetrySession() {
    this.setData({ loading: true, sessionError: '' });
    await this.initPage();
  },

  syncFilterDerived(draft: FilterDraft, facets: ProductFilterFacets | null) {
    const activeChips = buildActiveFilterChips(draft);
    const cats = (facets?.categoryGroups && facets.categoryGroups.length > 0
      ? facets.categoryGroups.map((g) => ({ name: g.name, count: g.count }))
      : facets?.categories || []
    ).slice(0, 6);

    const topCategories = cats.map((c) => ({
      ...c,
      active: draft.categories.includes(c.name) || draft.categories.some((sel) => sel.startsWith(`${c.name}/`)),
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
    });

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
    this.setData({
      items: reset ? res.items : [...this.data.items, ...res.items],
      page: res.pagination.page,
      total: res.pagination.total,
      totalPages: res.pagination.totalPages,
      facets: nextFacets,
      loading: false,
      loadingMore: false,
      error: '',
    });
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
      this.data.draft.categories.length === 1 &&
      (this.data.draft.categories[0] === name || this.data.draft.categories[0].startsWith(`${name}/`));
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
    const nextDraft: FilterDraft = { ...this.data.draft, categories: [value] };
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
    });
    if (seq !== this._previewSeq) return;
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
