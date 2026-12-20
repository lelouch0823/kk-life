import { ROUTES } from '../../../../config/api';
import { ensurePageSessionReady } from '../../../../services/auth/index';
import {
  createIdempotencyKeyTracker,
  createRequestCancelController,
  type RequestCancelController,
} from '../../../../services/http/client';
import {
  addSalesOrderComment,
  fetchSalesOrderDetail,
  updateSalesOrder,
  uploadSalesAttachment,
  voidSalesOrder,
  type SalesOrderDetail,
} from '../../../../services/sales/orders';
import { openProtectedDocument, previewProtectedImages } from '../../../../services/media/index';
import { batchApplyToPreorderBag, getPreorderBagState } from '../../../../stores/preorder-bag';
import { refreshNotificationsAndBadges } from '../../../../stores/notifications';
import { getSessionState } from '../../../../stores/session';
import { getTodayDateStr } from '../../../../utils/editorial';
import { copyTextWithPrivacy, ensurePrivacyAuthorized } from '../../../../utils/privacy';
import { setPendingOrderPrefill } from '../create/controller';
import {
  buildDuplicateOrderPlan,
  buildOrderUpdatePayload,
  buildWorkflowProgress,
  createOrderEditDraft,
  resolveTimelineActionLabel,
  type OrderEditDraft,
  type WorkflowStepView,
} from './controller';

Page({
  data: {
    orderId: '',
    loading: true,
    error: '',
    detail: null as SalesOrderDetail | null,

    terminated: false,
    terminatedTone: 'neutral' as 'danger' | 'neutral',
    terminatedTitle: '',
    steps: [] as WorkflowStepView[],
    timelineViews: [] as Array<SalesOrderDetail['timeline'][number] & { actionLabel: string }>,

    activeTab: 'timeline' as 'timeline' | 'logistics',
    commentText: '',
    commentSubmitting: false,
    commentFailedText: '',

    showFullCustomerPhone: false,
    uploadingAttachment: false,

    editModalVisible: false,
    editSubmitting: false,
    editError: '',
    editDraft: null as OrderEditDraft | null,
    today: getTodayDateStr(),

    diffModalVisible: false,
  },

  _loadSeq: 0,
  _unloaded: false,
  _canceller: null as RequestCancelController | null,
  _commentIdemTracker: createIdempotencyKeyTracker('ord-cmt'),
  _editIdemTracker: createIdempotencyKeyTracker('ord-upd'),
  _voidIdemTracker: createIdempotencyKeyTracker('ord-void'),

  onLoad(options: Record<string, string | undefined>) {
    this._unloaded = false;
    this._commentIdemTracker.reset();
    this._editIdemTracker.reset();
    this._voidIdemTracker.reset();

    const orderId = decodeURIComponent(options.id || '');
    this.setData({ orderId });
    void this.initPage(orderId);
  },

  onUnload() {
    this._unloaded = true;
    this._canceller?.abort();
    this._canceller = null;
  },

  async onPullDownRefresh() {
    try {
      if (getSessionState().status !== 'ready') {
        await this.initPage(this.data.orderId);
      } else {
        await this.loadDetail();
      }
    } finally {
      wx.stopPullDownRefresh();
    }
  },

  async initPage(orderId: string) {
    const ready = await ensurePageSessionReady();
    if (this._unloaded) return;
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    if (!orderId) {
      this.setData({ loading: false, error: '缺少订单 ID' });
      return;
    }
    await this.loadDetail();
  },

  async loadDetail() {
    if (this._unloaded) return;
    this._canceller?.abort();
    const canceller = createRequestCancelController();
    this._canceller = canceller;
    const seq = ++this._loadSeq;

    this.setData({ loading: !this.data.detail, error: '' });
    const res = await fetchSalesOrderDetail(this.data.orderId, canceller);
    if (this._unloaded || seq !== this._loadSeq || res.aborted) return;
    if (!res.ok || !res.data) {
      this.setData({ loading: false, error: res.error || '订单详情加载失败' });
      return;
    }

    const detail = res.data;
    const progress = buildWorkflowProgress(detail.status);
    const timelineViews = detail.timeline.map((item) => ({
      ...item,
      actionLabel: resolveTimelineActionLabel(item.actionType),
    }));

    this.setData({
      detail,
      terminated: progress.terminated,
      terminatedTone: progress.terminatedTone,
      terminatedTitle: progress.terminatedTitle,
      steps: progress.steps,
      timelineViews,
      loading: false,
      error: '',
    });

    // 详情 GET 后端已自动清未读，同步刷新角标
    void refreshNotificationsAndBadges();
  },

  onCopyOrderNo() {
    const no = this.data.detail?.orderNo;
    if (!no) return;
    void copyTextWithPrivacy(no, '已复制订单号');
  },

  onCopyTrackingNo() {
    const no = this.data.detail?.logisticsTrackingNo;
    if (!no) return;
    void copyTextWithPrivacy(no, '已复制物流单号');
  },

  onToggleCustomerPhone() {
    this.setData({ showFullCustomerPhone: !this.data.showFullCustomerPhone });
  },

  onCopyCustomerPhone() {
    const phone = this.data.detail?.customer?.phone;
    if (!phone) return;
    void copyTextWithPrivacy(phone, '已复制客户联系电话');
  },

  onOpenEditModal() {
    const detail = this.data.detail;
    if (!detail || !detail.canEdit) return;
    this._editIdemTracker.reset();
    this.setData({
      editDraft: createOrderEditDraft(detail),
      editError: '',
      editModalVisible: true,
    });
  },

  onCloseEditModal() {
    if (this.data.editSubmitting) return;
    this.setData({ editModalVisible: false, editError: '' });
  },

  onEditFieldInput(e: WechatMiniprogram.Input) {
    const field = String(e.currentTarget.dataset.field || '');
    if (!field || !this.data.editDraft) return;
    this.setData({
      [`editDraft.${field}`]: String(e.detail?.value || ''),
      editError: '',
    });
  },

  onEditQtyChange(e: WechatMiniprogram.CustomEvent<{ value: number }>) {
    if (!this.data.editDraft) return;
    this.setData({ 'editDraft.quantity': e.detail.value, editError: '' });
  },

  onEditDeadlineChange(e: WechatMiniprogram.PickerChange) {
    if (!this.data.editDraft) return;
    this.setData({ 'editDraft.deadline': String(e.detail?.value || ''), editError: '' });
  },

  async onSubmitEditOrder() {
    const detail = this.data.detail;
    const draft = this.data.editDraft;
    if (!detail || !draft || this.data.editSubmitting) return;

    const built = buildOrderUpdatePayload(detail, draft);
    if (!built.ok || !built.payload) {
      this.setData({ editError: built.error || '请检查修改内容' });
      return;
    }

    this.setData({ editSubmitting: true, editError: '' });
    try {
      const idemKey = this._editIdemTracker.getKey();
      const res = await updateSalesOrder(detail.id, built.payload, idemKey);
      if (this._editIdemTracker.shouldResetForStatus(res.status, res.retryable)) {
        this._editIdemTracker.reset();
      }
      if (this._unloaded) return;
      if (!res.ok) {
        this.setData({ editError: res.error || '订单更新失败，请重试' });
        return;
      }

      const wasReopen = detail.status === 'rejected' || detail.status === 'void';
      this.setData({ editModalVisible: false });
      wx.showToast({
        title: wasReopen ? '已修正并重提待审' : '订单信息已更新',
        icon: 'success',
      });
      await this.loadDetail();
    } finally {
      if (!this._unloaded) {
        this.setData({ editSubmitting: false });
      }
    }
  },

  async onSupplementAttachment() {
    const detail = this.data.detail;
    if (!detail || !detail.canEdit || this.data.uploadingAttachment) return;
    if (detail.files.length >= 50) {
      wx.showToast({ title: '单个订单最多关联 50 个附件', icon: 'none' });
      return;
    }

    const agreed = await ensurePrivacyAuthorized();
    if (!agreed) return;

    const remain = Math.min(9, 50 - detail.files.length);
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed', 'original'],
      success: async (res) => {
        const files = res.tempFiles || [];
        if (files.length === 0 || this._unloaded) return;

        this.setData({ uploadingAttachment: true });
        let uploadedCount = 0;
        try {
          for (const f of files) {
            if (!f.tempFilePath) continue;
            const up = await uploadSalesAttachment(f.tempFilePath, { orderId: detail.id });
            if (this._unloaded) return;
            if (!up.ok) {
              wx.showToast({ title: up.error || '部分附件上传失败', icon: 'none' });
              break;
            }
            uploadedCount += 1;
          }
          if (uploadedCount > 0 && !this._unloaded) {
            wx.showToast({ title: `已补传 ${uploadedCount} 张参考图`, icon: 'success' });
            await this.loadDetail();
          }
        } finally {
          if (!this._unloaded) {
            this.setData({ uploadingAttachment: false });
          }
        }
      },
    });
  },

  onDuplicateOrder() {
    const detail = this.data.detail;
    if (!detail) return;
    const plan = buildDuplicateOrderPlan(detail);

    if (plan.type === 'single_bound') {
      const qs = `productId=${encodeURIComponent(plan.productId)}&variantId=${encodeURIComponent(plan.variantId)}&qty=${plan.qty}`;
      wx.navigateTo({ url: `${ROUTES.ORDER_CREATE}?${qs}` });
      return;
    }

    if (plan.type === 'bag_multi') {
      const bag = getPreorderBagState();
      const applyAndGo = (mode: 'replace' | 'append') => {
        const applied = batchApplyToPreorderBag(plan.entries, mode);
        const unavailableCount = plan.entries.filter((e) => e.unavailable).length;
        if (unavailableCount > 0) {
          wx.showToast({
            title: `有 ${unavailableCount} 款规格已下架，请在预订袋核对`,
            icon: 'none',
          });
        } else if (applied.skippedCount > 0) {
          wx.showToast({
            title: `已加入 ${applied.addedCount} 款（超出上限跳过 ${applied.skippedCount} 款）`,
            icon: 'none',
          });
        }
        wx.navigateTo({ url: `${ROUTES.ORDER_CREATE}?source=bag` });
      };

      if (bag.totalLines > 0) {
        wx.showModal({
          title: '填充预订袋',
          content: `当前预订袋已有 ${bag.totalLines} 款商品，请选择直接追加还是清空替换为本单商品？`,
          confirmText: '替换原袋',
          cancelText: '追加加入',
          success: (res) => {
            applyAndGo(res.confirm ? 'replace' : 'append');
          },
        });
      } else {
        applyAndGo('append');
      }
      return;
    }

    setPendingOrderPrefill(plan.prefill);
    wx.navigateTo({ url: ROUTES.ORDER_CREATE });
  },

  onVoidOrder() {
    const detail = this.data.detail;
    if (!detail || !detail.canVoid) return;

    wx.showModal({
      title: '作废预订单',
      content: `确定作废订单 ${detail.orderNo} 吗？作废后不可恢复。`,
      confirmText: '确认作废',
      success: async (res) => {
        if (!res.confirm) return;
        let loadingShown = false;
        try {
          wx.showLoading({ title: '正在作废…', mask: true });
          loadingShown = true;
        } catch {
          // ignore
        }
        let result: Awaited<ReturnType<typeof voidSalesOrder>>;
        try {
          const idemKey = this._voidIdemTracker.getKey();
          result = await voidSalesOrder(detail.id, idemKey);
          if (this._voidIdemTracker.shouldResetForStatus(result.status, result.retryable)) {
            this._voidIdemTracker.reset();
          }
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
        if (!result.ok) {
          wx.showToast({ title: result.error || '作废失败', icon: 'none' });
          return;
        }
        wx.showToast({ title: '订单已作废', icon: 'success' });
        await this.loadDetail();
      },
    });
  },

  onPreviewFile(e: WechatMiniprogram.TouchEvent) {
    const detail = this.data.detail;
    if (!detail) return;
    const id = String(e.currentTarget.dataset.id || '');
    const file = detail.files.find((f) => f.id === id);
    if (!file) return;

    if (file.isImage) {
      const imgFiles = detail.files.filter((f) => f.isImage);
      const idx = Math.max(0, imgFiles.findIndex((f) => f.id === id));
      void previewProtectedImages(
        imgFiles.map((f) => f.url),
        idx
      );
    } else {
      void openProtectedDocument(file.url, file.filename);
    }
  },

  onSwitchTab(e: WechatMiniprogram.TouchEvent) {
    const tab = String(e.currentTarget.dataset.tab || 'timeline') as 'timeline' | 'logistics';
    this.setData({ activeTab: tab });
  },

  onOpenDiffModal() {
    this.setData({ diffModalVisible: true });
  },
  onCloseDiffModal() {
    this.setData({ diffModalVisible: false });
  },

  onCommentInput(e: WechatMiniprogram.Input) {
    const nextVal = String(e.detail?.value || '');
    if (nextVal !== this.data.commentText) {
      this._commentIdemTracker.reset();
    }
    this.setData({ commentText: nextVal });
  },

  async onSendComment() {
    const text = (this.data.commentText || this.data.commentFailedText).trim();
    if (!text || this.data.commentSubmitting) return;

    this.setData({ commentSubmitting: true });
    try {
      const idemKey = this._commentIdemTracker.getKey();
      const res = await addSalesOrderComment(this.data.orderId, text, idemKey);
      if (this._commentIdemTracker.shouldResetForStatus(res.status, res.retryable)) {
        this._commentIdemTracker.reset();
      }
      if (this._unloaded) return;
      if (!res.ok) {
        this.setData({ commentFailedText: text });
        wx.showToast({ title: res.error || '留言发送失败，请重试', icon: 'none' });
        return;
      }
      this.setData({ commentText: '', commentFailedText: '' });
      wx.showToast({ title: '留言已发送', icon: 'success' });
      await this.loadDetail();
    } finally {
      if (!this._unloaded) {
        this.setData({ commentSubmitting: false });
      }
    }
  },

  onRetry() {
    void this.loadDetail();
  },
});
