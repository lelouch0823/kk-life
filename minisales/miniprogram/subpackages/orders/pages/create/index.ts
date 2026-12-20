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
import {
  createIdempotencyKeyTracker,
  createRequestCancelController,
  type RequestCancelController,
} from '../../../../services/http/client';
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
  _binderSeq: 0,
  _binderCanceller: null as RequestCancelController | null,
  _unloaded: false,

  onLoad(options: Record<string, string | undefined>) {
    this._unloaded = false;
    this._idemTracker.reset();

    this._unsubs = [
      subscribeSession((s) => {
        if (this._unloaded) return;
        const stores = s.salesProfile?.salesStores || [];
        const activeId = s.activeStoreId || stores[0]?.id || '';
        const idx = Math.max(0, stores.findIndex((st) => st.id === activeId));
        this.setData({ stores, activeStoreId: activeId, storeIndex: idx });
      }),
      subscribePreorderBag((bag) => {
        if (!this._unloaded) {
          this.setData({ bag });
        }
      }),
    ];

    void this.initPage(options);
  },

  onUnload() {
    this._unloaded = true;
    this._binderCanceller?.abort();
    this._binderCanceller = null;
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
    let loadingShown = false;
    try {
      wx.showLoading({ title: '加载商品规格…' });
      loadingShown = true;
    } catch {
      // ignore
    }

    let res: Awaited<ReturnType<typeof fetchSalesProductDetail>>;
    try {
      res = await fetchSalesProductDetail(productId, {
        includeOutOfStock: true,
        storeId: getSessionState().activeStoreId,
      });
    } finally {
      if (loadingShown) {
        try {
          wx.hideLoading();
        } catch {
          // ignore
        }
      }
    }

    if (this._unloaded) return;

    if (!res.ok || !res.data) {
      const errMsg = res.status === 404 ? '原关联商品已下架，请重新绑定在售商品或改用手工单' : res.error || '商品加载失败';
      this.setData({ lockedProduct: false, error: errMsg });
      wx.showToast({ title: errMsg, icon: 'none' });
      return;
    }

    const detail = res.data;
    const requestedMissing =
      Boolean(variantId) && !detail.variants.some((v) => v.id === variantId);
    const variant = pickInitialVariant(detail, variantId);
    if (!variant) {
      this.setData({ lockedProduct: false, error: '该商品当前暂无可预订规格，请重新选择' });
      wx.showToast({ title: '该商品暂无可预订规格', icon: 'none' });
      return;
    }

    const mirrors = extractVariantMirrorFields(detail, variant);
    this.setData({
      mode: 'single',
      lockedProduct: true,
      error: requestedMissing
        ? `原规格已下架，已切换至「${variant.specLabel || variant.sku}」，请核对后再提交`
        : '',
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
        unitPrice: '',
        price: variant.price ?? detail.price,
        currency: detail.currency || 'CNY',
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
      price: f.price,
      currency: f.currency,
      quantity: f.quantity,
      remark: f.remark,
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
        price: null,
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
    this._binderCanceller?.abort();
    const canceller = createRequestCancelController();
    this._binderCanceller = canceller;
    const seq = ++this._binderSeq;

    this.setData({ binderLoading: true });
    const res = await fetchSalesProducts({
      page: 1,
      limit: 20,
      search,
      stockState: 'all',
      cancelController: canceller,
    });
    if (this._unloaded || seq !== this._binderSeq || res.aborted) return;
    this.setData({
      binderLoading: false,
      binderProducts: res.ok ? res.items : [],
    });
  },

  async onPickBinderProduct(e: WechatMiniprogram.TouchEvent) {
    const pid = String(e.currentTarget.dataset.id || '');
    if (!pid) return;
    this._binderCanceller?.abort();
    const canceller = createRequestCancelController();
    this._binderCanceller = canceller;
    const seq = ++this._binderSeq;

    this.setData({ binderLoading: true });
    const res = await fetchSalesProductDetail(pid, {
      includeOutOfStock: true,
      storeId: this.data.activeStoreId || null,
      cancelController: canceller,
    });
    if (this._unloaded || seq !== this._binderSeq || res.aborted) return;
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
        unitPrice: '',
        price: variant.price ?? detail.price,
        currency: detail.currency || 'CNY',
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
      // 合并建单提交前确保实时库存与上下架状态已同步，防止已下架规格抢跑提交
      if (this.data.mode === 'bag' && this.data.bag.refreshing) {
        await refreshBagStock({ force: true, storeId: this.data.activeStoreId || null });
      }

      // Step 1：按顺序上传未传附件并回写结果，失败重试无需重复传已成功文件
      if (pendingUploads.length > 0) {
        this.setData({ submitStage: 'uploading' });
        for (let i = 0; i < attachments.length; i += 1) {
          if (attachments[i].uploaded) continue;
          const upRes = await uploadSalesAttachment(attachments[i].tempFilePath);
          if (this._unloaded) return;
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
              bagItems: getPreorderBagState().items,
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

      if (this._idemTracker.shouldResetForStatus(createRes.status, createRes.retryable)) {
        this._idemTracker.reset();
      }

      if (this._unloaded) return;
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
      if (!this._unloaded) {
        this.setData({ submitting: false, submitStage: '' });
      }
    }
  },
});
