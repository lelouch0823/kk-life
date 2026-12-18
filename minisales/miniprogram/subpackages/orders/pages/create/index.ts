import { ROUTES } from '../../../../config/api';
import { ensurePageSessionReady } from '../../../../services/auth/index';
import {
  createSalesOrder,
  uploadSalesAttachment,
  type UploadedFileItem,
} from '../../../../services/sales/orders';
import {
  fetchSalesProductDetail,
  fetchSalesProducts,
  type SalesProductCard,
  type SalesProductDetail,
} from '../../../../services/sales/products';
import { createIdempotencyKeyTracker } from '../../../../services/http/client';
import {
  addToPreorderBag,
  clearBagDraft,
  clearPreorderBag,
  getPreorderBagState,
  loadBagDraft,
  refreshBagStock,
  removeBagItemWithUndo,
  saveBagDraft,
  subscribePreorderBag,
  undoRemoveBagItem,
  updateBagItemQuantity,
  updateBagItemRemark,
  type PreorderBagState,
} from '../../../../stores/preorder-bag';
import {
  getSessionState,
  setActiveStoreId,
  subscribeSession,
  type SalesStoreItem,
} from '../../../../stores/session';
import { refreshPendingOrderBadge } from '../../../../stores/notifications';
import { getTodayDateStr } from '../../../../utils/editorial';
import { ensurePrivacyAuthorized } from '../../../../utils/privacy';
import { extractVariantMirrorFields, pickInitialVariant } from '../../../catalog/pages/product-detail/controller';
import {
  buildBagOrderPayload,
  buildSingleOrderPayload,
  consumePendingOrderPrefill,
  createEmptyManualForm,
  type ManualOrderFormState,
} from './controller';

interface LocalAttachment {
  localId: string;
  tempFilePath: string;
  uploaded: UploadedFileItem | null;
}

Page({
  data: {
    mode: 'single' as 'bag' | 'single',
    today: getTodayDateStr(),

    // 多门店
    stores: [] as SalesStoreItem[],
    activeStoreId: '' as string,
    storeIndex: 0,

    // 模式 A：预订袋
    bag: getPreorderBagState() as PreorderBagState,
    bagDeadline: '',
    bagRemark: '',
    expandedRemarkKeys: {} as Record<string, boolean>,

    // 模式 B：单品锁定 / 自由手工单
    form: createEmptyManualForm() as ManualOrderFormState,
    lockedProduct: false,

    // 附件列表（两种模式共享）
    attachments: [] as LocalAttachment[],

    // 商品绑定弹窗
    binderVisible: false,
    binderKeyword: '',
    binderLoading: false,
    binderProducts: [] as SalesProductCard[],
    binderDetail: null as SalesProductDetail | null,

    submitting: false,
    submitStage: '' as '' | 'uploading' | 'creating',
    error: '',
  },

  _unsubs: [] as Array<() => void>,
  _idemTracker: createIdempotencyKeyTracker('sales-ord'),
  _binderTimer: null as ReturnType<typeof setTimeout> | null,

  onLoad(options: Record<string, string | undefined>) {
    this._unsubs = [
      subscribeSession((s) => {
        const stores = s.salesProfile?.salesStores || [];
        const activeId = s.activeStoreId || stores[0]?.id || '';
        const idx = Math.max(0, stores.findIndex((st) => st.id === activeId));
        this.setData({ stores, activeStoreId: activeId, storeIndex: idx });
      }),
      subscribePreorderBag((bag) => {
        this.setData({ bag });
      }),
    ];

    void this.initPage(options);
  },

  onUnload() {
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
    if (this._binderTimer) {
      clearTimeout(this._binderTimer);
      this._binderTimer = null;
    }
  },

  async initPage(options: Record<string, string | undefined>) {
    const ready = await ensurePageSessionReady();
    if (!ready) return;

    const draft = loadBagDraft();
    this.setData({ bagDeadline: draft.deadline, bagRemark: draft.remark });

    if (options.source === 'bag') {
      this.setData({ mode: 'bag' });
      void refreshBagStock({ force: true, storeId: getSessionState().activeStoreId });
      return;
    }

    const productId = options.productId ? decodeURIComponent(options.productId) : '';
    const variantId = options.variantId ? decodeURIComponent(options.variantId) : '';
    const qty = Math.max(1, Number.parseInt(options.qty || '1', 10) || 1);

    if (productId) {
      await this.hydrateBoundProduct(productId, variantId, qty);
      return;
    }

    const prefill = consumePendingOrderPrefill();
    if (prefill) {
      this.setData({
        mode: 'single',
        form: { ...createEmptyManualForm(), ...prefill },
        lockedProduct: Boolean(prefill.productId && prefill.variantId),
      });
      if (prefill.productId && prefill.variantId) {
        await this.hydrateBoundProduct(prefill.productId, prefill.variantId, prefill.quantity || 1);
      }
    }
  },

  async hydrateBoundProduct(productId: string, variantId: string, qty: number) {
    wx.showLoading({ title: '加载商品规格…' });
    const res = await fetchSalesProductDetail(productId, {
      includeOutOfStock: true,
      storeId: getSessionState().activeStoreId,
    });
    wx.hideLoading();

    if (!res.ok || !res.data) {
      wx.showToast({ title: res.error || '商品加载失败', icon: 'none' });
      return;
    }

    const detail = res.data;
    const variant = pickInitialVariant(detail, variantId);
    if (!variant) {
      wx.showToast({ title: '该商品暂无可预订规格', icon: 'none' });
      return;
    }

    const mirrors = extractVariantMirrorFields(detail, variant);
    this.setData({
      mode: 'single',
      lockedProduct: true,
      form: {
        ...this.data.form,
        name: detail.name,
        brand: detail.brand,
        series: detail.series,
        category: detail.category,
        sku: variant.sku || detail.sku,
        size: mirrors.size,
        color: mirrors.color,
        material: mirrors.material,
        quantity: qty,
        productId: detail.id,
        variantId: variant.id,
        specLabel: variant.specLabel,
        imageRaw: variant.primaryImage || detail.images[0] || '',
        imageUrl: variant.primaryImageUrl || detail.imageUrls[0] || '',
        stockSnapshot: variant.availableQuantity,
        replenishmentQuantity: variant.replenishmentQuantity,
      },
    });
  },

  onStoreChange(e: WechatMiniprogram.PickerChange) {
    const idx = Number(e.detail?.value || 0);
    const store = this.data.stores[idx];
    if (!store) return;
    setActiveStoreId(store.id);
    this.setData({ activeStoreId: store.id, storeIndex: idx });

    if (this.data.mode === 'bag') {
      void refreshBagStock({ force: true, storeId: store.id });
    } else if (this.data.lockedProduct && this.data.form.productId && this.data.form.variantId) {
      void this.hydrateBoundProduct(
        this.data.form.productId,
        this.data.form.variantId,
        this.data.form.quantity
      );
    }
  },

  onSwitchToBagMode() {
    this.setData({ mode: 'bag', error: '' });
    void refreshBagStock({ force: true, storeId: this.data.activeStoreId || null });
  },

  onSwitchToSingleMode() {
    this.setData({ mode: 'single', error: '' });
  },

  // ============================================================================
  // 预订袋模式交互
  // ============================================================================

  onBagQtyChange(e: WechatMiniprogram.CustomEvent<{ value: number }>) {
    const key = String(e.currentTarget.dataset.key || '');
    if (key) updateBagItemQuantity(key, e.detail.value);
  },

  onBagRemoveItem(e: WechatMiniprogram.TouchEvent) {
    const key = String(e.currentTarget.dataset.key || '');
    if (key) removeBagItemWithUndo(key);
  },

  onBagUndoRemove() {
    undoRemoveBagItem();
  },

  onToggleLineRemark(e: WechatMiniprogram.TouchEvent) {
    const key = String(e.currentTarget.dataset.key || '');
    if (!key) return;
    this.setData({
      [`expandedRemarkKeys.${key}`]: !this.data.expandedRemarkKeys[key],
    });
  },

  onBagLineRemarkInput(e: WechatMiniprogram.Input) {
    const key = String(e.currentTarget.dataset.key || '');
    if (key) updateBagItemRemark(key, String(e.detail?.value || ''));
  },

  onBagDeadlineChange(e: WechatMiniprogram.PickerChange) {
    const deadline = String(e.detail?.value || '');
    this.setData({ bagDeadline: deadline, error: '' });
    saveBagDraft({ deadline, remark: this.data.bagRemark });
  },

  onBagRemarkInput(e: WechatMiniprogram.Input) {
    const remark = String(e.detail?.value || '');
    this.setData({ bagRemark: remark });
    saveBagDraft({ deadline: this.data.bagDeadline, remark });
  },

  onContinueBrowsing() {
    wx.switchTab({ url: ROUTES.CATALOG });
  },

  // ============================================================================
  // 单品 / 自由手工模式交互
  // ============================================================================

  onMoveLockedToBag() {
    const f = this.data.form;
    if (!f.productId || !f.variantId) return;
    const res = addToPreorderBag({
      productId: f.productId,
      variantId: f.variantId,
      name: f.name,
      brand: f.brand,
      series: f.series,
      category: f.category,
      sku: f.sku,
      specLabel: f.specLabel,
      imageRaw: f.imageRaw,
      quantity: f.quantity,
      availableQuantity: f.stockSnapshot ?? 0,
      replenishmentQuantity: f.replenishmentQuantity,
    });
    if (res.ok) {
      wx.showToast({ title: '已放入预订袋', icon: 'success' });
      wx.switchTab({ url: ROUTES.CATALOG });
    } else {
      wx.showToast({ title: res.error || '加入失败', icon: 'none' });
    }
  },

  onClearBoundProduct() {
    this.setData({
      lockedProduct: false,
      form: {
        ...this.data.form,
        productId: null,
        variantId: null,
        specLabel: '',
        imageRaw: '',
        imageUrl: '',
        stockSnapshot: null,
        replenishmentQuantity: 0,
      },
    });
  },

  onFormInput(e: WechatMiniprogram.Input) {
    const field = String(e.currentTarget.dataset.field || '');
    if (!field) return;
    this.setData({ [`form.${field}`]: String(e.detail?.value || ''), error: '' });
  },

  onSingleQtyChange(e: WechatMiniprogram.CustomEvent<{ value: number }>) {
    this.setData({ 'form.quantity': e.detail.value });
  },

  onSingleDeadlineChange(e: WechatMiniprogram.PickerChange) {
    this.setData({ 'form.deadline': String(e.detail?.value || ''), error: '' });
  },

  // ============================================================================
  // 商品规格绑定器弹窗
  // ============================================================================

  onOpenBinder() {
    this.setData({ binderVisible: true, binderDetail: null });
    void this.searchBinderProducts('');
  },

  onCloseBinder() {
    this.setData({ binderVisible: false, binderDetail: null });
  },

  onBinderInput(e: WechatMiniprogram.Input) {
    const kw = String(e.detail?.value || '');
    this.setData({ binderKeyword: kw });
    if (this._binderTimer) clearTimeout(this._binderTimer);
    this._binderTimer = setTimeout(() => {
      void this.searchBinderProducts(kw);
    }, 240);
  },

  async searchBinderProducts(search: string) {
    this.setData({ binderLoading: true });
    const res = await fetchSalesProducts({
      page: 1,
      limit: 20,
      search,
      stockState: 'all',
    });
    this.setData({
      binderLoading: false,
      binderProducts: res.ok ? res.items : [],
    });
  },

  async onPickBinderProduct(e: WechatMiniprogram.TouchEvent) {
    const pid = String(e.currentTarget.dataset.id || '');
    if (!pid) return;
    this.setData({ binderLoading: true });
    const res = await fetchSalesProductDetail(pid, {
      includeOutOfStock: true,
      storeId: this.data.activeStoreId || null,
    });
    this.setData({
      binderLoading: false,
      binderDetail: res.ok ? res.data : null,
    });
  },

  onBackToBinderList() {
    this.setData({ binderDetail: null });
  },

  onPickBinderVariant(e: WechatMiniprogram.TouchEvent) {
    const detail = this.data.binderDetail;
    const vid = String(e.currentTarget.dataset.id || '');
    if (!detail || !vid) return;
    const variant = detail.variants.find((v) => v.id === vid);
    if (!variant) return;

    const mirrors = extractVariantMirrorFields(detail, variant);
    this.setData({
      binderVisible: false,
      binderDetail: null,
      lockedProduct: true,
      form: {
        ...this.data.form,
        name: detail.name,
        brand: detail.brand,
        series: detail.series,
        category: detail.category,
        sku: variant.sku || detail.sku,
        size: mirrors.size,
        color: mirrors.color,
        material: mirrors.material,
        productId: detail.id,
        variantId: variant.id,
        specLabel: variant.specLabel,
        imageRaw: variant.primaryImage || detail.images[0] || '',
        imageUrl: variant.primaryImageUrl || detail.imageUrls[0] || '',
        stockSnapshot: variant.availableQuantity,
        replenishmentQuantity: variant.replenishmentQuantity,
      },
    });
  },

  // ============================================================================
  // 参考图选择与删除（wx.chooseMedia + 隐私授权）
  // ============================================================================

  async onAddAttachment() {
    if (this.data.attachments.length >= 9) {
      wx.showToast({ title: '单次最多上传 9 张参考图', icon: 'none' });
      return;
    }

    const agreed = await ensurePrivacyAuthorized();
    if (!agreed) return;

    const remain = 9 - this.data.attachments.length;
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed', 'original'],
      success: (res) => {
        const added: LocalAttachment[] = (res.tempFiles || []).map((f, idx) => ({
          localId: `att-${Date.now()}-${idx}`,
          tempFilePath: f.tempFilePath,
          uploaded: null,
        }));
        this.setData({
          attachments: [...this.data.attachments, ...added],
          error: '',
        });
      },
    });
  },

  onRemoveAttachment(e: WechatMiniprogram.TouchEvent) {
    const localId = String(e.currentTarget.dataset.id || '');
    this.setData({
      attachments: this.data.attachments.filter((a) => a.localId !== localId),
    });
  },

  // ============================================================================
  // 提交建单（先传待传参考图 → 幂等键保护 POST /api/sales/orders）
  // ============================================================================

  async onSubmit() {
    if (this.data.submitting) return;

    const attachments = [...this.data.attachments];
    const pendingUploads = attachments.filter((a) => !a.uploaded);
    const uploadedSoFar = attachments
      .map((a) => a.uploaded)
      .filter((u): u is UploadedFileItem => Boolean(u));

    // 先做表单预检，避免无效表单触发上传
    if (this.data.mode === 'bag') {
      const check = buildBagOrderPayload({
        bagItems: this.data.bag.items,
        deadline: this.data.bagDeadline,
        remark: this.data.bagRemark,
        storeId: this.data.activeStoreId || null,
        fileIds: [],
      });
      if (!check.ok) {
        this.setData({ error: check.error || '请检查表单' });
        return;
      }
    } else {
      const check = buildSingleOrderPayload({
        form: this.data.form,
        storeId: this.data.activeStoreId || null,
        uploadedFiles: uploadedSoFar,
        pendingLocalCount: pendingUploads.length,
      });
      if (!check.ok) {
        this.setData({ error: check.error || '请检查表单' });
        return;
      }
    }

    this.setData({ submitting: true, error: '' });

    try {
      // Step 1：按顺序上传未传附件并回写结果，失败重试无需重复传已成功文件
      if (pendingUploads.length > 0) {
        this.setData({ submitStage: 'uploading' });
        for (let i = 0; i < attachments.length; i += 1) {
          if (attachments[i].uploaded) continue;
          const upRes = await uploadSalesAttachment(attachments[i].tempFilePath);
          if (!upRes.ok || !upRes.data) {
            this.setData({
              attachments,
              error: upRes.error || '参考图上传失败，请重试',
            });
            return;
          }
          attachments[i] = { ...attachments[i], uploaded: upRes.data };
        }
        this.setData({ attachments });
      }

      const finalFiles = attachments
        .map((a) => a.uploaded)
        .filter((u): u is UploadedFileItem => Boolean(u));

      const built =
        this.data.mode === 'bag'
          ? buildBagOrderPayload({
              bagItems: this.data.bag.items,
              deadline: this.data.bagDeadline,
              remark: this.data.bagRemark,
              storeId: this.data.activeStoreId || null,
              fileIds: finalFiles.map((f) => f.id),
            })
          : buildSingleOrderPayload({
              form: this.data.form,
              storeId: this.data.activeStoreId || null,
              uploadedFiles: finalFiles,
              pendingLocalCount: 0,
            });

      if (!built.ok || !built.payload) {
        this.setData({ error: built.error || '请检查订单信息' });
        return;
      }

      // Step 2：携带稳定幂等键提交建单
      this.setData({ submitStage: 'creating' });
      const idemKey = this._idemTracker.getKey();
      const createRes = await createSalesOrder(built.payload, idemKey);

      if (this._idemTracker.shouldResetForStatus(createRes.status)) {
        this._idemTracker.reset();
      }

      if (!createRes.ok || !createRes.data?.id) {
        this.setData({ error: createRes.error || '创建预订单失败，请稍后重试' });
        return;
      }

      if (this.data.mode === 'bag') {
        clearPreorderBag();
        clearBagDraft();
      }
      void refreshPendingOrderBadge();

      wx.showToast({ title: '预订单创建成功', icon: 'success' });
      wx.redirectTo({
        url: `${ROUTES.ORDER_DETAIL}?id=${encodeURIComponent(createRes.data.id)}`,
      });
    } finally {
      this.setData({ submitting: false, submitStage: '' });
    }
  },
});
