import { ROUTES } from '../../../../config/api';
import { ensurePageSessionReady } from '../../../../services/auth/index';
import {
  addSalesOrderComment,
  fetchSalesOrderDetail,
  voidSalesOrder,
  type SalesOrderDetail,
} from '../../../../services/sales/orders';
import { openProtectedDocument, previewProtectedImages } from '../../../../services/media/index';
import { batchApplyToPreorderBag, getPreorderBagState } from '../../../../stores/preorder-bag';
import { refreshNotificationsAndBadges } from '../../../../stores/notifications';
import { copyTextWithPrivacy } from '../../../../utils/privacy';
import { setPendingOrderPrefill } from '../create/controller';
import {
  buildDuplicateOrderPlan,
  buildWorkflowProgress,
  resolveTimelineActionLabel,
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

    diffModalVisible: false,
  },

  onLoad(options: Record<string, string | undefined>) {
    const orderId = decodeURIComponent(options.id || '');
    this.setData({ orderId });
    void this.initPage(orderId);
  },

  onPullDownRefresh() {
    void this.loadDetail().finally(() => wx.stopPullDownRefresh());
  },

  async initPage(orderId: string) {
    const ready = await ensurePageSessionReady();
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
    this.setData({ loading: !this.data.detail, error: '' });
    const res = await fetchSalesOrderDetail(this.data.orderId);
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
      if (bag.totalLines > 0) {
        wx.showModal({
          title: '填充预订袋',
          content: `当前预订袋已有 ${bag.totalLines} 款商品，请选择直接追加还是清空替换为本单商品？`,
          confirmText: '替换原袋',
          cancelText: '追加加入',
          success: (res) => {
            batchApplyToPreorderBag(plan.entries, res.confirm ? 'replace' : 'append');
            wx.navigateTo({ url: `${ROUTES.ORDER_CREATE}?source=bag` });
          },
        });
      } else {
        batchApplyToPreorderBag(plan.entries, 'append');
        wx.navigateTo({ url: `${ROUTES.ORDER_CREATE}?source=bag` });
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
        wx.showLoading({ title: '正在作废…', mask: true });
        const result = await voidSalesOrder(detail.id);
        wx.hideLoading();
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
    this.setData({ commentText: String(e.detail?.value || '') });
  },

  async onSendComment() {
    const text = (this.data.commentText || this.data.commentFailedText).trim();
    if (!text || this.data.commentSubmitting) return;

    this.setData({ commentSubmitting: true });
    try {
      const res = await addSalesOrderComment(this.data.orderId, text);
      if (!res.ok) {
        this.setData({ commentFailedText: text });
        wx.showToast({ title: res.error || '留言发送失败，请重试', icon: 'none' });
        return;
      }
      this.setData({ commentText: '', commentFailedText: '' });
      wx.showToast({ title: '留言已发送', icon: 'success' });
      await this.loadDetail();
    } finally {
      this.setData({ commentSubmitting: false });
    }
  },

  onRetry() {
    void this.loadDetail();
  },
});
