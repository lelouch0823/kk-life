import { ROUTES } from '../../config/api';
import { ensurePageSessionReady } from '../../services/auth/index';
import { fetchSalesSpaces, type SalesSpaceCard } from '../../services/sales/spaces';
import { subscribePreorderBag } from '../../stores/preorder-bag';
import { subscribeNotifications } from '../../stores/notifications';
import { getAdvisorInitial, subscribeSession } from '../../stores/session';

const TEMPLATE_LABELS: Record<string, string> = {
  all: '全部',
  gallery: '画廊',
  product: '商品',
  portfolio: '作品集',
  document: '文档库',
  collection: '合集',
};

Page({
  data: {
    advisorInitial: '',
    bagCount: 0,
    unreadCount: 0,

    allItems: [] as SalesSpaceCard[],
    filteredItems: [] as SalesSpaceCard[],
    templatePills: [] as Array<{ key: string; label: string; count: number }>,
    activeTemplate: 'all',
    showTemplateFilter: false,

    loading: true,
    error: '',
    bagDrawerVisible: false,
    notifyDrawerVisible: false,
  },

  _unsubs: [] as Array<() => void>,

  onLoad() {
    this._unsubs = [
      subscribeSession((s) => {
        this.setData({ advisorInitial: getAdvisorInitial(s.salesProfile?.name) });
      }),
      subscribePreorderBag((bag) => {
        this.setData({ bagCount: bag.totalQuantity });
      }),
      subscribeNotifications((n) => {
        this.setData({ unreadCount: n.unreadCount });
      }),
    ];

    void this.initPage();
  },

  onShow() {
    const tabBar = this.getTabBar?.() as { setSelected?: (idx: number) => void } | undefined;
    tabBar?.setSelected?.(3);
  },

  onUnload() {
    this._unsubs.forEach((fn) => fn());
    this._unsubs = [];
  },

  onPullDownRefresh() {
    void this.loadSpaces().finally(() => wx.stopPullDownRefresh());
  },

  async initPage() {
    const ready = await ensurePageSessionReady();
    if (!ready) {
      this.setData({ loading: false });
      return;
    }
    await this.loadSpaces();
  },

  async loadSpaces() {
    this.setData({ loading: true, error: '' });
    const res = await fetchSalesSpaces();
    if (!res.ok) {
      this.setData({ loading: false, error: res.error || '共享空间加载失败' });
      return;
    }

    const items = res.items;
    const countMap = new Map<string, number>();
    for (const item of items) {
      countMap.set(item.template, (countMap.get(item.template) || 0) + 1);
    }

    const showTemplateFilter = items.length > 4 && countMap.size > 1;
    const templatePills = showTemplateFilter
      ? [
          { key: 'all', label: '全部', count: items.length },
          ...Array.from(countMap.entries()).map(([key, count]) => ({
            key,
            label: TEMPLATE_LABELS[key] || key,
            count,
          })),
        ]
      : [];

    const activeTemplate = showTemplateFilter ? this.data.activeTemplate : 'all';
    const filteredItems =
      activeTemplate === 'all' ? items : items.filter((i) => i.template === activeTemplate);

    this.setData({
      allItems: items,
      filteredItems,
      templatePills,
      showTemplateFilter,
      activeTemplate,
      loading: false,
      error: '',
    });
  },

  onSelectTemplate(e: WechatMiniprogram.TouchEvent) {
    const key = String(e.currentTarget.dataset.key || 'all');
    const filteredItems =
      key === 'all' ? this.data.allItems : this.data.allItems.filter((i) => i.template === key);
    this.setData({ activeTemplate: key, filteredItems });
  },

  onOpenSpace(e: WechatMiniprogram.TouchEvent) {
    const id = String(e.currentTarget.dataset.id || '');
    if (!id) return;
    wx.navigateTo({ url: `${ROUTES.SPACE_DETAIL}?id=${encodeURIComponent(id)}` });
  },

  onRetry() {
    void this.loadSpaces();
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
});
