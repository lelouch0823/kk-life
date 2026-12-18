import { ROUTES } from '../../../../config/api';
import { ensurePageSessionReady } from '../../../../services/auth/index';
import {
  fetchSalesSpaceDetail,
  type SalesSpaceDetail,
} from '../../../../services/sales/spaces';
import { openProtectedDocument, previewProtectedImages } from '../../../../services/media/index';
import { formatEditorialPrice } from '../../../../utils/editorial';

Page({
  data: {
    spaceId: '',
    loading: true,
    error: '',
    detail: null as SalesSpaceDetail | null,
    priceText: '',
    swiperIndex: 0,
  },

  onLoad(options: Record<string, string | undefined>) {
    const spaceId = decodeURIComponent(options.id || '');
    this.setData({ spaceId });
    void this.initPage(spaceId);
  },

  onPullDownRefresh() {
    void this.loadSpace().finally(() => wx.stopPullDownRefresh());
  },

  onShareAppMessage() {
    const detail = this.data.detail;
    return {
      title: detail?.name || 'B1OCK Index 共享空间',
      path: `${ROUTES.SPACE_DETAIL}?id=${encodeURIComponent(this.data.spaceId)}`,
      imageUrl: detail?.coverUrl || detail?.imageFiles?.[0]?.resolvedUrl || undefined,
    };
  },

  async initPage(spaceId: string) {
    const ready = await ensurePageSessionReady();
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
    this.setData({ loading: !this.data.detail, error: '' });
    const res = await fetchSalesSpaceDetail(this.data.spaceId);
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

  onPreviewImage(e: WechatMiniprogram.TouchEvent) {
    const detail = this.data.detail;
    if (!detail || detail.imageFiles.length === 0) return;
    const idx = Number(e.currentTarget.dataset.index ?? this.data.swiperIndex);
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
