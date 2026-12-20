import { ROUTES } from '../../../../config/api';
import { ensurePageSessionReady } from '../../../../services/auth/index';
import {
  createRequestCancelController,
  type RequestCancelController,
} from '../../../../services/http/client';
import {
  fetchSalesProductDetail,
  type SalesProductDetail,
  type SalesVariantDetail,
} from '../../../../services/sales/products';
import { previewProtectedImages } from '../../../../services/media/index';
import {
  addToPreorderBag,
  isVariantInBag,
  subscribePreorderBag,
} from '../../../../stores/preorder-bag';
import { isProductFavorited, subscribeFavorites, toggleProductFavorite } from '../../../../stores/favorites';
import { getSessionState } from '../../../../stores/session';
import { copyTextWithPrivacy } from '../../../../utils/privacy';
import {
  buildDimensionSections,
  buildUpstreamCodesView,
  pickInitialVariant,
  selectDimensionOption,
  type DimensionSectionView,
  type UpstreamCodesView,
} from './controller';

Page({
  data: {
    productId: '',
    searchQuery: '',
    loading: true,
    error: '',

    detail: null as SalesProductDetail | null,
    activeVariant: null as SalesVariantDetail | null,
    selectedOptions: {} as Record<string, string>,
    dimensionSections: [] as DimensionSectionView[],
    upstreamView: null as UpstreamCodesView | null,
    historyExpanded: false,

    galleryUrls: [] as string[],
    galleryIndex: 0,
    quantity: 1,

    favorited: false,
    bagCount: 0,
    inBagQty: 0,
    justAdded: false,
    bagDrawerVisible: false,
  },

  _unsubs: [] as Array<() => void>,
  _justAddedTimer: null as ReturnType<typeof setTimeout> | null,
  _loadSeq: 0,
  _unloaded: false,
  _canceller: null as RequestCancelController | null,

  onLoad(options: Record<string, string | undefined>) {
    this._unloaded = false;
    const productId = decodeURIComponent(options.id || '');
    const preferredVariantId = options.variantId ? decodeURIComponent(options.variantId) : '';
    const searchQuery = options.q ? decodeURIComponent(options.q) : '';

    this.setData({ productId, searchQuery });

    this._unsubs = [
      subscribePreorderBag((bag) => {
        if (this._unloaded) return;
        const av = this.data.activeVariant;
        const inBag = av && productId ? isVariantInBag(productId, av.id) : null;
        const nextInBagQty = inBag ? inBag.quantity : 0;
        if (bag.totalQuantity !== this.data.bagCount || nextInBagQty !== this.data.inBagQty) {
          this.setData({
            bagCount: bag.totalQuantity,
            inBagQty: nextInBagQty,
          });
        }
      }),
      subscribeFavorites(() => {
        if (this._unloaded) return;
        const nextFav = isProductFavorited(productId);
        if (nextFav !== this.data.favorited) {
          this.setData({ favorited: nextFav });
        }
      }),
    ];

    void this.initPage(productId, preferredVariantId);
  },

  onUnload() {
    this._unloaded = true;
    this._canceller?.abort();
    this._canceller = null;
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
    if (this._justAddedTimer) {
      clearTimeout(this._justAddedTimer);
      this._justAddedTimer = null;
    }
  },

  async onPullDownRefresh() {
    try {
      const keepVid = this.data.activeVariant?.id || '';
      if (getSessionState().status !== 'ready') {
        await this.initPage(this.data.productId, keepVid);
      } else {
        await this.loadDetail(this.data.productId, keepVid, true);
      }
    } finally {
      wx.stopPullDownRefresh();
    }
  },

  async initPage(productId: string, preferredVariantId: string) {
    const ready = await ensurePageSessionReady();
    if (this._unloaded) return;
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    await this.loadDetail(productId, preferredVariantId);
  },

  async loadDetail(productId: string, preferredVariantId = '', silent = false) {
    if (this._unloaded) return;
    if (!productId) {
      this.setData({ loading: false, error: '缺少商品 ID' });
      return;
    }

    this._canceller?.abort();
    const canceller = createRequestCancelController();
    this._canceller = canceller;
    const seq = ++this._loadSeq;

    if (!silent || !this.data.detail) {
      this.setData({ loading: true, error: '' });
    }

    const res = await fetchSalesProductDetail(productId, {
      includeOutOfStock: true,
      storeId: getSessionState().activeStoreId,
      cancelController: canceller,
    });

    if (this._unloaded || seq !== this._loadSeq || res.aborted) return;

    if (!res.ok || !res.data) {
      this.setData({ loading: false, error: res.error || '商品不存在或已下架' });
      return;
    }

    const detail = res.data;
    const initialVariant = pickInitialVariant(detail, preferredVariantId);
    this.applyActiveVariant(detail, initialVariant, initialVariant ? initialVariant.optionsValues : {});
    this.setData({ loading: false, error: '' });
  },

  applyActiveVariant(
    detail: SalesProductDetail,
    variant: SalesVariantDetail | null,
    selectedOptions: Record<string, string>
  ) {
    const galleryUrls =
      variant && variant.imageUrls.length > 0
        ? variant.imageUrls
        : detail.imageUrls;

    const upstreamView = buildUpstreamCodesView(detail, variant, this.data.searchQuery);
    const inBag = variant ? isVariantInBag(detail.id, variant.id) : null;

    this.setData({
      detail,
      activeVariant: variant,
      selectedOptions,
      dimensionSections: buildDimensionSections(detail, selectedOptions),
      upstreamView,
      historyExpanded: upstreamView.hasHitInHistory,
      galleryUrls,
      galleryIndex: 0,
      inBagQty: inBag ? inBag.quantity : 0,
    });
  },

  onSwiperChange(e: WechatMiniprogram.SwiperChange) {
    this.setData({ galleryIndex: Number(e.detail?.current || 0) });
  },

  onPreviewGallery() {
    if (this.data.galleryUrls.length === 0) return;
    void previewProtectedImages(this.data.galleryUrls, this.data.galleryIndex);
  },

  onSelectOption(e: WechatMiniprogram.TouchEvent) {
    const detail = this.data.detail;
    if (!detail) return;
    const dimId = String(e.currentTarget.dataset.dimId || '');
    const value = String(e.currentTarget.dataset.value || '');
    if (!dimId || !value) return;

    const next = selectDimensionOption(detail, this.data.selectedOptions, dimId, value);
    if (!next.variant) {
      wx.showToast({ title: '暂无匹配规格', icon: 'none' });
      return;
    }
    this.applyActiveVariant(detail, next.variant, next.selectedOptions);
    if (next.autoSwitched) {
      wx.showToast({ title: '已自动切换到兼容规格', icon: 'none' });
    }
  },

  onSelectFlatVariant(e: WechatMiniprogram.TouchEvent) {
    const detail = this.data.detail;
    if (!detail) return;
    const vid = String(e.currentTarget.dataset.id || '');
    const found = detail.variants.find((v) => v.id === vid) || null;
    if (!found) return;
    this.applyActiveVariant(detail, found, found.optionsValues);
  },

  onQuantityChange(e: WechatMiniprogram.CustomEvent<{ value: number }>) {
    this.setData({ quantity: e.detail.value });
  },

  onCopyCode(e: WechatMiniprogram.TouchEvent) {
    const code = String(e.currentTarget.dataset.code || '');
    const label = String(e.currentTarget.dataset.label || '编码');
    if (!code) return;
    void copyTextWithPrivacy(code, `已复制${label}`);
  },

  onToggleHistory() {
    this.setData({ historyExpanded: !this.data.historyExpanded });
  },

  async onToggleFavorite() {
    if (!this.data.productId) return;
    const res = await toggleProductFavorite(this.data.productId);
    if (!res.ok && res.error) {
      wx.showToast({ title: res.error, icon: 'none' });
    } else if (res.ok) {
      wx.showToast({ title: res.favorited ? '已加入收藏' : '已取消收藏', icon: 'none' });
    }
  },

  onAddToBag() {
    const { detail, activeVariant, quantity } = this.data;
    if (!detail || !activeVariant) {
      wx.showToast({ title: '请先选择有效规格', icon: 'none' });
      return;
    }

    const res = addToPreorderBag({
      productId: detail.id,
      variantId: activeVariant.id,
      name: detail.name,
      brand: detail.brand,
      series: detail.series,
      category: detail.category,
      sku: activeVariant.sku || detail.sku,
      specLabel: activeVariant.specLabel,
      imageRaw: activeVariant.primaryImage || detail.images[0] || '',
      price: activeVariant.price ?? detail.price,
      currency: detail.currency,
      quantity,
      availableQuantity: activeVariant.availableQuantity,
      replenishmentQuantity: activeVariant.replenishmentQuantity,
    });

    if (!res.ok) {
      wx.showToast({ title: res.error || '加入预订袋失败', icon: 'none' });
      return;
    }

    this.setData({ justAdded: true });
    if (this._justAddedTimer) clearTimeout(this._justAddedTimer);
    this._justAddedTimer = setTimeout(() => {
      if (!this._unloaded) {
        this.setData({ justAdded: false });
      }
    }, 1200);
    wx.showToast({ title: `已加入预订袋（+${quantity}）`, icon: 'success' });
  },

  onImmediateOrder() {
    const { detail, activeVariant, quantity } = this.data;
    if (!detail || !activeVariant) {
      wx.showToast({ title: '请先选择有效规格', icon: 'none' });
      return;
    }
    const qs = `productId=${encodeURIComponent(detail.id)}&variantId=${encodeURIComponent(activeVariant.id)}&qty=${quantity}`;
    wx.navigateTo({ url: `${ROUTES.ORDER_CREATE}?${qs}` });
  },

  onRetry() {
    void this.loadDetail(this.data.productId);
  },
  onOpenBag() {
    this.setData({ bagDrawerVisible: true });
  },
  onCloseBag() {
    this.setData({ bagDrawerVisible: false });
  },
  onOpenSpaces() {
    wx.switchTab({ url: ROUTES.SPACES });
  },
});
