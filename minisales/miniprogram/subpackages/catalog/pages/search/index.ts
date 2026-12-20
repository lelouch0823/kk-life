import { ROUTES } from '../../../../config/api';
import { ensurePageSessionReady } from '../../../../services/auth/index';
import {
  createRequestCancelController,
  type RequestCancelController,
} from '../../../../services/http/client';
import {
  fetchProductSuggest,
  fetchSalesProducts,
  fetchVisualSearchStatus,
  searchProductsByImage,
  type ProductFilterFacets,
  type ProductSortKey,
  type SalesProductCard,
  type SuggestItem,
} from '../../../../services/sales/products';
import { addToPreorderBag, subscribePreorderBag } from '../../../../stores/preorder-bag';
import { subscribeFavorites, toggleProductFavorite } from '../../../../stores/favorites';
import { getSessionState } from '../../../../stores/session';
import {
  clearSearchHistory,
  loadPreferredViewMode,
  loadSearchHistory,
  recordSearchHistory,
  savePreferredViewMode,
  type CatalogViewMode,
} from '../../../../stores/search-history';
import { ensurePrivacyAuthorized } from '../../../../utils/privacy';
import { buildAppendListPatch, buildFavoriteMapDiffPatch } from '../../../../utils/set-data';
import type { FilterDraft } from '../../../../components/sales/filter-drawer/index';
import {
  buildActiveFilterChips,
  buildQuickAddBagInput,
  createDefaultFilterDraft,
  removeChipFromDraft,
  type ActiveFilterChip,
} from '../../../../pages/catalog/controller';
import {
  clampCropBox,
  compressCroppedImageViaCanvas,
  DEFAULT_CROP_BOX,
  FULL_CROP_BOX,
  TIGHT_CROP_BOX,
  type NormalizedCropBox,
} from '../../utils/visual-crop';

const SORT_LABELS: Array<{ key: ProductSortKey; label: string }> = [
  { key: 'recommended', label: '综合推荐' },
  { key: 'price_asc', label: '价格从低到高' },
  { key: 'price_desc', label: '价格从高到低' },
  { key: 'stock', label: '库存优先' },
  { key: 'updatedAt', label: '最新上架' },
  { key: 'name', label: '名称排序' },
];

Page({
  data: {
    query: '',
    inputFocused: false,
    mode: 'discovery' as 'discovery' | 'suggest' | 'results',
    bagCount: 0,
    favoriteMap: {} as Record<string, boolean>,
    viewMode: 'grid' as CatalogViewMode,

    // 发现页数据
    visualSearchEnabled: false,
    history: [] as string[],
    historyExpanded: false,
    hotKeywordsAll: [] as string[],
    hotKeywordsVisible: [] as string[],
    hotOffset: 0,
    hideHotKeywords: false,
    discoveryCategories: [] as Array<{ name: string; count: number }>,
    featuredProducts: [] as SalesProductCard[],

    // 实时联想
    suggestions: [] as SuggestItem[],
    suggestLoading: false,

    // 结果页与筛选
    draft: createDefaultFilterDraft(),
    activeChips: [] as ActiveFilterChip[],
    facets: null as ProductFilterFacets | null,
    sortOptions: SORT_LABELS,
    sortIndex: 0,
    items: [] as SalesProductCard[],
    page: 1,
    total: 0,
    totalPages: 1,
    loading: false,
    loadingMore: false,
    error: '',

    // 以图搜图
    visualActive: false,
    visualSourcePath: '',
    visualPreviewPath: '',
    visualScanning: false,
    visualCacheHit: false,
    visualRateLimited: false,
    visualError: '',
    cropModalVisible: false,
    cropBox: DEFAULT_CROP_BOX as NormalizedCropBox,
    cropPreset: 'default' as 'default' | 'tight' | 'full',

    filterDrawerVisible: false,
    previewCount: -1,
    bagDrawerVisible: false,
  },

  _unsubs: [] as Array<() => void>,
  _suggestTimer: null as ReturnType<typeof setTimeout> | null,
  _suggestSeq: 0,
  _previewSeq: 0,
  _searchSeq: 0,
  _unloaded: false,
  _favMapReady: false,
  _favMapShadow: {} as Record<string, boolean>,
  _lastMoveFlushAt: 0,
  _suggestCanceller: null as RequestCancelController | null,
  _searchCanceller: null as RequestCancelController | null,
  _previewCanceller: null as RequestCancelController | null,
  _dragStart: null as {
    mode: 'move' | 'resize';
    clientX: number;
    clientY: number;
    box: NormalizedCropBox;
    stageWidth: number;
    stageHeight: number;
  } | null,

  onLoad(options: Record<string, string | undefined>) {
    this._unloaded = false;
    this._favMapReady = false;
    this._favMapShadow = {};

    this.setData({
      viewMode: loadPreferredViewMode(),
      history: loadSearchHistory(),
      inputFocused: options.focus === '1',
    });

    this._unsubs = [
      subscribePreorderBag((bag) => {
        if (!this._unloaded && bag.totalQuantity !== this.data.bagCount) {
          this.setData({ bagCount: bag.totalQuantity });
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

    void this.initPage(options);
  },

  onUnload() {
    this._unloaded = true;
    this._suggestCanceller?.abort();
    this._suggestCanceller = null;
    this._searchCanceller?.abort();
    this._searchCanceller = null;
    this._previewCanceller?.abort();
    this._previewCanceller = null;
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
    if (this._suggestTimer) {
      clearTimeout(this._suggestTimer);
      this._suggestTimer = null;
    }
  },

  onReachBottom() {
    if (
      this.data.mode === 'results' &&
      !this.data.visualActive &&
      !this.data.loading &&
      !this.data.loadingMore &&
      this.data.page < this.data.totalPages
    ) {
      void this.runTextSearch(false);
    }
  },

  async initPage(options: Record<string, string | undefined>) {
    const ready = await ensurePageSessionReady();
    if (!ready || this._unloaded) return;

    const [visualStatus, discoveryRes] = await Promise.all([
      fetchVisualSearchStatus(),
      fetchProductSuggest('', 10),
    ]);
    if (this._unloaded) return;

    const visualEnabled = Boolean(visualStatus.enabled && visualStatus.available);
    const hotAll = discoveryRes.ok && discoveryRes.data ? discoveryRes.data.discovery.hotKeywords : [];

    this.setData({
      visualSearchEnabled: visualEnabled,
      hotKeywordsAll: hotAll,
      hotKeywordsVisible: hotAll.slice(0, 8),
      discoveryCategories: discoveryRes.ok && discoveryRes.data ? discoveryRes.data.discovery.categories.slice(0, 6) : [],
      featuredProducts: discoveryRes.ok && discoveryRes.data ? discoveryRes.data.discovery.featuredProducts.slice(0, 6) : [],
    });

    if (options.q) {
      this.setData({ query: decodeURIComponent(options.q) });
      void this.runTextSearch(true);
    } else if (options.browse === '1') {
      void this.runTextSearch(true);
    } else if (options.visual === '1' && visualEnabled) {
      void this.pickVisualImage(['album', 'camera']);
    }
  },

  onInputChange(e: WechatMiniprogram.Input) {
    const val = String(e.detail?.value || '');
    this.setData({ query: val });

    if (this._suggestTimer) clearTimeout(this._suggestTimer);
    if (!val.trim()) {
      this.setData({
        mode: this.data.visualActive ? 'results' : 'discovery',
        suggestions: [],
      });
      return;
    }

    this.setData({ mode: 'suggest', suggestLoading: true });
    this._suggestTimer = setTimeout(() => {
      void this.loadSuggestions(val);
    }, 120);
  },

  async loadSuggestions(q: string) {
    this._suggestCanceller?.abort();
    const canceller = createRequestCancelController();
    this._suggestCanceller = canceller;
    const seq = ++this._suggestSeq;
    const res = await fetchProductSuggest(q, 10, canceller);
    if (this._unloaded || seq !== this._suggestSeq || res.aborted) return;
    this.setData({
      suggestLoading: false,
      suggestions: res.ok && res.data ? res.data.suggestions : [],
    });
  },

  onInputConfirm() {
    this.setData({ visualActive: false, visualRateLimited: false, visualError: '' });
    void this.runTextSearch(true);
  },

  onClearInput() {
    this.setData({
      query: '',
      suggestions: [],
      mode: this.data.visualActive ? 'results' : 'discovery',
    });
  },

  onSelectHistory(e: WechatMiniprogram.TouchEvent) {
    const kw = String(e.currentTarget.dataset.kw || '');
    if (!kw) return;
    this.setData({ query: kw, visualActive: false });
    void this.runTextSearch(true);
  },

  onToggleHistoryExpand() {
    this.setData({ historyExpanded: !this.data.historyExpanded });
  },

  onClearHistory() {
    wx.showModal({
      title: '清空搜索历史',
      content: '确认清除当前账号的最近搜索记录吗？',
      success: (res) => {
        if (res.confirm) {
          this.setData({ history: clearSearchHistory() });
        }
      },
    });
  },

  onRotateHotKeywords() {
    const all = this.data.hotKeywordsAll;
    if (all.length <= 8) return;
    const nextOffset = (this.data.hotOffset + 8) % all.length;
    const sliced: string[] = [];
    for (let i = 0; i < Math.min(8, all.length); i += 1) {
      sliced.push(all[(nextOffset + i) % all.length]);
    }
    this.setData({ hotOffset: nextOffset, hotKeywordsVisible: sliced });
  },

  onToggleHideHot() {
    this.setData({ hideHotKeywords: !this.data.hideHotKeywords });
  },

  onSelectDiscoveryCategory(e: WechatMiniprogram.TouchEvent) {
    const name = String(e.currentTarget.dataset.name || '');
    if (!name) return;
    const nextDraft: FilterDraft = { ...this.data.draft, categories: [name] };
    this.setData({
      draft: nextDraft,
      activeChips: buildActiveFilterChips(nextDraft),
      visualActive: false,
    });
    void this.runTextSearch(true);
  },

  onBrowseAllInStock() {
    this.setData({ query: '', visualActive: false });
    void this.runTextSearch(true);
  },

  onSelectSuggestion(e: WechatMiniprogram.TouchEvent) {
    const idx = Number(e.currentTarget.dataset.index);
    const item = this.data.suggestions[idx];
    if (!item) return;

    if (item.type === 'product' && item.productId) {
      wx.navigateTo({ url: `${ROUTES.PRODUCT_DETAIL}?id=${encodeURIComponent(item.productId)}` });
      return;
    }
    if (item.type === 'category') {
      const catVal = item.value || item.label;
      const nextDraft: FilterDraft = { ...this.data.draft, categories: [catVal] };
      this.setData({
        query: '',
        draft: nextDraft,
        activeChips: buildActiveFilterChips(nextDraft),
        visualActive: false,
      });
      void this.runTextSearch(true);
      return;
    }
    if (item.type === 'brand') {
      const brandVal = item.value || item.label;
      const nextDraft: FilterDraft = { ...this.data.draft, brands: [brandVal] };
      this.setData({
        query: '',
        draft: nextDraft,
        activeChips: buildActiveFilterChips(nextDraft),
        visualActive: false,
      });
      void this.runTextSearch(true);
      return;
    }

    this.setData({ query: item.value || item.label, visualActive: false });
    void this.runTextSearch(true);
  },

  onFillSuggestion(e: WechatMiniprogram.TouchEvent) {
    const label = String(e.currentTarget.dataset.label || '');
    if (!label) return;
    this.setData({ query: label });
    void this.loadSuggestions(label);
  },

  async runTextSearch(reset: boolean) {
    if (this._unloaded) return;
    this._suggestCanceller?.abort();
    if (reset) {
      this._searchCanceller?.abort();
    }
    const canceller = createRequestCancelController();
    this._searchCanceller = canceller;
    const seq = ++this._searchSeq;

    const kw = this.data.query.trim();
    if (kw && reset) {
      this.setData({ history: recordSearchHistory(kw) });
    }

    const nextPage = reset ? 1 : this.data.page + 1;
    this.setData({
      mode: 'results',
      loading: reset,
      loadingMore: !reset,
      error: '',
    });

    const { draft } = this.data;
    const res = await fetchSalesProducts({
      page: nextPage,
      limit: 12,
      search: kw,
      stockState: draft.stockState,
      categories: draft.categories,
      brands: draft.brands,
      series: draft.series,
      minPrice: draft.minPrice,
      maxPrice: draft.maxPrice,
      sortKey: draft.sortKey,
      includeFilters: !this.data.facets,
      storeId: getSessionState().activeStoreId,
      cancelController: canceller,
    });

    if (this._unloaded || seq !== this._searchSeq || res.aborted) {
      return;
    }

    if (!res.ok) {
      this.setData({
        loading: false,
        loadingMore: false,
        error: reset ? res.error || '搜索失败，请重试' : '',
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
      facets: res.filters || this.data.facets,
      activeChips: buildActiveFilterChips(draft),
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

  // ============================================================================
  // 以图搜图（隐私校验 → wx.chooseMedia → 框选裁切 → Canvas 2D 白底压缩 → 上传）
  // ============================================================================

  onCameraVisualSearch() {
    void this.pickVisualImage(['camera']);
  },

  onAlbumVisualSearch() {
    void this.pickVisualImage(['album']);
  },

  onToolbarCameraTap() {
    void this.pickVisualImage(['album', 'camera']);
  },

  async pickVisualImage(sourceType: Array<'album' | 'camera'>) {
    if (!this.data.visualSearchEnabled) {
      wx.showToast({ title: '当前环境未开启以图搜图', icon: 'none' });
      return;
    }

    const agreed = await ensurePrivacyAuthorized();
    if (!agreed) {
      wx.showToast({ title: '请先同意隐私保护指引后再使用识图', icon: 'none' });
      return;
    }

    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType,
      sizeType: ['compressed', 'original'],
      success: (res) => {
        const file = res.tempFiles?.[0];
        if (!file?.tempFilePath) return;
        if (file.size && file.size > 20 * 1024 * 1024) {
          wx.showToast({ title: '图片体积超过 20MB 限制', icon: 'none' });
          return;
        }
        this.setData({
          visualSourcePath: file.tempFilePath,
          cropBox: DEFAULT_CROP_BOX,
          cropPreset: 'default',
          cropModalVisible: true,
        });
      },
    });
  },

  onSelectCropPreset(e: WechatMiniprogram.TouchEvent) {
    const preset = String(e.currentTarget.dataset.preset || 'default') as 'default' | 'tight' | 'full';
    const box =
      preset === 'full' ? FULL_CROP_BOX : preset === 'tight' ? TIGHT_CROP_BOX : DEFAULT_CROP_BOX;
    this.setData({ cropPreset: preset, cropBox: box });
  },

  onCropTouchStart(e: WechatMiniprogram.TouchEvent) {
    const touch = e.touches?.[0];
    if (!touch) return;
    const mode = String(e.currentTarget.dataset.mode || 'move') as 'move' | 'resize';
    const query = wx.createSelectorQuery().in(this);
    query
      .select('#crop-stage')
      .boundingClientRect((rect) => {
        if (!rect || !rect.width || !rect.height) return;
        this._dragStart = {
          mode,
          clientX: touch.clientX,
          clientY: touch.clientY,
          box: { ...this.data.cropBox },
          stageWidth: rect.width,
          stageHeight: rect.height,
        };
      })
      .exec();
  },

  onCropTouchMove(e: WechatMiniprogram.TouchEvent) {
    const touch = e.touches?.[0];
    const drag = this._dragStart;
    if (!touch || !drag) return;

    const now = Date.now();
    if (now - this._lastMoveFlushAt < 16) return;

    const dx = (touch.clientX - drag.clientX) / drag.stageWidth;
    const dy = (touch.clientY - drag.clientY) / drag.stageHeight;

    const nextBox =
      drag.mode === 'move'
        ? clampCropBox({
            ...drag.box,
            x: drag.box.x + dx,
            y: drag.box.y + dy,
          })
        : clampCropBox({
            ...drag.box,
            width: drag.box.width + dx,
            height: drag.box.height + dy,
          });

    const cur = this.data.cropBox;
    if (
      nextBox.x === cur.x &&
      nextBox.y === cur.y &&
      nextBox.width === cur.width &&
      nextBox.height === cur.height
    ) {
      return;
    }
    this._lastMoveFlushAt = now;
    this.setData({ cropBox: nextBox });
  },

  onCropTouchEnd() {
    this._dragStart = null;
  },

  onCloseCropModal() {
    this.setData({ cropModalVisible: false });
  },

  onOpenReCrop() {
    if (!this.data.visualSourcePath) return;
    this.setData({ cropModalVisible: true });
  },

  async onConfirmCropAndSearch() {
    const sourcePath = this.data.visualSourcePath;
    if (!sourcePath || this._unloaded) return;

    this.setData({
      cropModalVisible: false,
      mode: 'results',
      visualActive: true,
      visualScanning: true,
      visualRateLimited: false,
      visualError: '',
      loading: true,
      error: '',
    });

    const compressedPath = await compressCroppedImageViaCanvas(
      this,
      '#visual-compress-canvas',
      sourcePath,
      this.data.cropBox
    );
    if (this._unloaded) return;
    this.setData({ visualPreviewPath: compressedPath });
    await this.executeVisualUploadSearch(compressedPath);
  },

  async rerunVisualSearchWithCompressed() {
    const existing = this.data.visualPreviewPath;
    if (existing) {
      this.setData({
        visualScanning: true,
        visualRateLimited: false,
        visualError: '',
        loading: true,
        error: '',
      });
      await this.executeVisualUploadSearch(existing);
      return;
    }
    await this.onConfirmCropAndSearch();
  },

  async executeVisualUploadSearch(compressedPath: string) {
    this._searchCanceller?.abort();
    const canceller = createRequestCancelController();
    this._searchCanceller = canceller;
    const seq = ++this._searchSeq;

    const { draft } = this.data;
    const res = await searchProductsByImage(compressedPath, {
      stockState: draft.stockState,
      categories: draft.categories,
      brands: draft.brands,
      series: draft.series,
      minPrice: draft.minPrice,
      maxPrice: draft.maxPrice,
      limit: 24,
      cancelController: canceller,
    });

    if (this._unloaded || seq !== this._searchSeq || res.aborted) return;

    if (!res.ok) {
      this.setData({
        visualScanning: false,
        loading: false,
        visualRateLimited: res.rateLimited,
        visualError: res.error || '未能识别相似款式',
        items: [],
        total: 0,
      });
      return;
    }

    this.setData({
      visualScanning: false,
      loading: false,
      visualCacheHit: res.cacheHit,
      visualRateLimited: false,
      visualError: '',
      items: res.items,
      total: res.items.length,
      page: 1,
      totalPages: 1,
    });
  },

  onExitVisualSearch() {
    this.setData({
      visualActive: false,
      visualSourcePath: '',
      visualPreviewPath: '',
      visualRateLimited: false,
      visualError: '',
      items: [],
      mode: this.data.query.trim() ? 'results' : 'discovery',
    });
    if (this.data.query.trim()) {
      void this.runTextSearch(true);
    }
  },

  // ============================================================================
  // 结果控制条与筛选抽屉
  // ============================================================================

  onSortChange(e: WechatMiniprogram.PickerChange) {
    const idx = Number(e.detail?.value || 0);
    const chosen = SORT_LABELS[idx] || SORT_LABELS[0];
    const nextDraft: FilterDraft = { ...this.data.draft, sortKey: chosen.key };
    this.setData({
      sortIndex: idx,
      draft: nextDraft,
      activeChips: buildActiveFilterChips(nextDraft),
    });
    if (this.data.visualActive) void this.rerunVisualSearchWithCompressed();
    else void this.runTextSearch(true);
  },

  onToggleInStockOnly() {
    const nextStock = this.data.draft.stockState === 'in_stock' ? 'all' : 'in_stock';
    const nextDraft: FilterDraft = { ...this.data.draft, stockState: nextStock };
    this.setData({ draft: nextDraft, activeChips: buildActiveFilterChips(nextDraft) });
    if (this.data.visualActive) void this.rerunVisualSearchWithCompressed();
    else void this.runTextSearch(true);
  },

  onToggleStockFirst() {
    const nextSort: ProductSortKey = this.data.draft.sortKey === 'stock' ? 'recommended' : 'stock';
    const sortIndex = Math.max(0, SORT_LABELS.findIndex((s) => s.key === nextSort));
    const nextDraft: FilterDraft = { ...this.data.draft, sortKey: nextSort };
    this.setData({
      sortIndex,
      draft: nextDraft,
      activeChips: buildActiveFilterChips(nextDraft),
    });
    void this.runTextSearch(true);
  },

  onToggleViewMode() {
    const next: CatalogViewMode = this.data.viewMode === 'grid' ? 'list' : 'grid';
    savePreferredViewMode(next);
    this.setData({ viewMode: next });
  },

  onRemoveChip(e: WechatMiniprogram.TouchEvent) {
    const field = String(e.currentTarget.dataset.field || '') as ActiveFilterChip['field'];
    const value = String(e.currentTarget.dataset.value || '');
    const nextDraft = removeChipFromDraft(this.data.draft, field, value);
    const sortIndex = Math.max(0, SORT_LABELS.findIndex((s) => s.key === nextDraft.sortKey));
    this.setData({
      draft: nextDraft,
      sortIndex,
      activeChips: buildActiveFilterChips(nextDraft),
    });
    if (this.data.visualActive) void this.rerunVisualSearchWithCompressed();
    else void this.runTextSearch(true);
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
      search: this.data.visualActive ? '' : this.data.query.trim(),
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
    if (res.ok) this.setData({ previewCount: res.pagination.total });
  },
  onFilterApply(e: WechatMiniprogram.CustomEvent<{ draft: FilterDraft }>) {
    const nextDraft = e.detail.draft;
    const sortIndex = Math.max(0, SORT_LABELS.findIndex((s) => s.key === nextDraft.sortKey));
    this.setData({
      filterDrawerVisible: false,
      draft: nextDraft,
      sortIndex,
      activeChips: buildActiveFilterChips(nextDraft),
    });
    if (this.data.visualActive) void this.rerunVisualSearchWithCompressed();
    else void this.runTextSearch(true);
  },

  onLoadMoreTap() {
    if (
      !this.data.visualActive &&
      !this.data.loading &&
      !this.data.loadingMore &&
      this.data.page < this.data.totalPages
    ) {
      void this.runTextSearch(false);
    }
  },

  onOpenProduct(e: WechatMiniprogram.CustomEvent<{ productId: string }>) {
    const id = e.detail?.productId;
    if (!id) return;
    const q = this.data.query.trim();
    const qs = q ? `&q=${encodeURIComponent(q)}` : '';
    wx.navigateTo({ url: `${ROUTES.PRODUCT_DETAIL}?id=${encodeURIComponent(id)}${qs}` });
  },

  async onToggleFavorite(e: WechatMiniprogram.CustomEvent<{ productId: string }>) {
    const id = e.detail?.productId;
    if (!id) return;
    const res = await toggleProductFavorite(id);
    if (!res.ok && res.error) wx.showToast({ title: res.error, icon: 'none' });
  },

  onQuickAdd(e: WechatMiniprogram.CustomEvent<{ product: SalesProductCard }>) {
    const input = buildQuickAddBagInput(e.detail.product);
    if (!input) return;
    const res = addToPreorderBag(input);
    wx.showToast({ title: res.ok ? '已加入预订袋' : res.error || '加入失败', icon: res.ok ? 'success' : 'none' });
  },

  onOpenBag() {
    this.setData({ bagDrawerVisible: true });
  },
  onCloseBag() {
    this.setData({ bagDrawerVisible: false });
  },
});
