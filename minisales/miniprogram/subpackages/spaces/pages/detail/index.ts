import { ROUTES } from '../../../../config/api';
import { ensurePageSessionReady } from '../../../../services/auth/index';
import {
  createRequestCancelController,
  type RequestCancelController,
} from '../../../../services/http/client';
import {
  fetchSalesSpaceDetail,
  type SalesSpaceDetail,
} from '../../../../services/sales/spaces';
import { openProtectedDocument, previewProtectedImages } from '../../../../services/media/index';
import { getSessionState } from '../../../../stores/session';
import { formatEditorialPrice } from '../../../../utils/editorial';
import { copyTextWithPrivacy } from '../../../../utils/privacy';

Page({
  data: {
    spaceId: '',
    loading: true,
    error: '',
    detail: null as SalesSpaceDetail | null,
    priceText: '',
    swiperIndex: 0,
  },

  _loadSeq: 0,
  _unloaded: false,
  _canceller: null as RequestCancelController | null,

  onLoad(options: Record<string, string | undefined>) {
    this._unloaded = false;
    const spaceId = decodeURIComponent(options.id || '');
    this.setData({ spaceId });
    void this.initPage(spaceId);
  },

  onUnload() {
    this._unloaded = true;
    this._canceller?.abort();
    this._canceller = null;
  },

  async onPullDownRefresh() {
    try {
      if (getSessionState().status !== 'ready') {
        await this.initPage(this.data.spaceId);
      } else {
        await this.loadSpace();
      }
    } finally {
      wx.stopPullDownRefresh();
    }
  },

  async initPage(spaceId: string) {
    const ready = await ensurePageSessionReady();
    if (this._unloaded) return;
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    if (!spaceId) {
      this.setData({ loading: false, error: '缺少空间 ID' });
      return;
    }
    await this.loadSpace();
  },

  async loadSpace() {
    if (this._unloaded) return;
    this._canceller?.abort();
    const canceller = createRequestCancelController();
    this._canceller = canceller;
    const seq = ++this._loadSeq;

    this.setData({ loading: !this.data.detail, error: '' });
    const res = await fetchSalesSpaceDetail(this.data.spaceId, canceller);
    if (this._unloaded || seq !== this._loadSeq || res.aborted) return;
    if (!res.ok || !res.data) {
      this.setData({ loading: false, error: res.error || '共享空间不存在或已过期' });
      return;
    }

    const fmt = formatEditorialPrice(res.data.productPrice);
    this.setData({
      detail: res.data,
      priceText: fmt ? fmt.fullText : '',
      swiperIndex: 0,
      loading: false,
      error: '',
    });
  },

  onSwiperChange(e: WechatMiniprogram.SwiperChange) {
    this.setData({ swiperIndex: Number(e.detail?.current || 0) });
  },

  onCopyShareLink() {
    const detail = this.data.detail;
    if (!detail?.publicShareUrl) return;
    const tip = detail.hasPassword
      ? '已复制公开链接（访问需输入空间口令）'
      : '已复制对客公开分享链接';
    void copyTextWithPrivacy(detail.publicShareUrl, tip);
  },

  onPreviewImage(e: WechatMiniprogram.TouchEvent) {
    const detail = this.data.detail;
    if (!detail || detail.imageFiles.length === 0) return;
    const targetUrl = String(e.currentTarget.dataset.url || '').trim();
    let idx = -1;
    if (targetUrl) {
      idx = detail.imageFiles.findIndex((f) => f.url === targetUrl);
    }
    if (idx < 0) {
      idx = Number(e.currentTarget.dataset.index ?? this.data.swiperIndex) || 0;
    }
    void previewProtectedImages(
      detail.imageFiles.map((f) => f.url),
      idx
    );
  },

  onOpenDoc(e: WechatMiniprogram.TouchEvent) {
    const url = String(e.currentTarget.dataset.url || '');
    const name = String(e.currentTarget.dataset.name || '文档');
    if (!url) return;
    void openProtectedDocument(url, name);
  },

  onOpenSubspace(e: WechatMiniprogram.TouchEvent) {
    const id = String(e.currentTarget.dataset.id || '');
    if (!id) return;
    wx.navigateTo({ url: `${ROUTES.SPACE_DETAIL}?id=${encodeURIComponent(id)}` });
  },

  onRetry() {
    void this.loadSpace();
  },
});
