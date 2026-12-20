import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '../../miniprogram/config/api';
import {
  fetchProductSuggest,
  fetchSalesProducts,
} from '../../miniprogram/services/sales/products';
import { normalizeOrderDetail } from '../../miniprogram/services/sales/orders';
import { fetchSalesSessions } from '../../miniprogram/services/sales/profile';
import { normalizeSpaceDetail } from '../../miniprogram/services/sales/spaces';
import { buildDuplicateOrderPlan } from '../../miniprogram/subpackages/orders/pages/detail/controller';
import { resetWxMockStorage } from '../setup/wx';

describe('Backend /api/sales/* DTO contract alignment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWxMockStorage();
    wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, 'jwt-contract-1');
  });

  it('maps /products/suggest text/value/hotKeywords and preserves raw child category names in facets', async () => {
    vi.mocked(wx.request).mockImplementationOnce((opts) => {
      opts.success?.({
        statusCode: 200,
        data: {
          success: true,
          data: {
            mode: 'suggest',
            query: 'bao',
            totalMatched: 3,
            suggestions: [
              { type: 'category', id: 'cat:单肩包', text: '单肩包', value: '单肩包', parentName: '包袋', count: 8 },
              { type: 'brand', id: 'brand:B1OCK', text: 'B1OCK', value: 'B1OCK', count: 20 },
              { type: 'product', id: 'prod-9', text: '雕塑牛皮包', brand: 'B1OCK', price: 3200, currency: 'CNY' },
            ],
            discovery: {
              hotKeywords: [
                { text: '青花瓷杯', kind: 'product', id: 'p1' },
                { text: '羊绒围巾', kind: 'category', count: 5 },
              ],
              categories: [{ id: 'c1', name: '包袋', count: 14 }],
              featuredProducts: [],
            },
          },
        },
        header: {},
        cookies: [],
        profile: {} as WechatMiniprogram.RequestProfile,
        errMsg: 'request:ok',
      });
      return {} as WechatMiniprogram.RequestTask;
    });

    const sugRes = await fetchProductSuggest('bao', 10);
    expect(sugRes.ok).toBe(true);
    expect(sugRes.data?.suggestions[0]).toMatchObject({
      type: 'category',
      label: '单肩包',
      value: '单肩包',
      sublabel: '包袋 · 8 款在售',
    });
    expect(sugRes.data?.suggestions[2]).toMatchObject({
      type: 'product',
      productId: 'prod-9',
      label: '雕塑牛皮包',
      priceText: '¥3,200',
    });
    expect(sugRes.data?.discovery.hotKeywords).toEqual(['青花瓷杯', '羊绒围巾']);

    vi.mocked(wx.request).mockImplementationOnce((opts) => {
      opts.success?.({
        statusCode: 200,
        data: {
          success: true,
          data: [],
          pagination: { page: 1, limit: 12, total: 10, totalPages: 1 },
          filters: {
            brands: ['B1OCK'],
            categories: ['单肩包'],
            series: [],
            categoryGroups: [
              {
                id: 'bag',
                name: '包袋',
                count: 10,
                children: [{ id: 'shoulder', name: '单肩包', sortOrder: 1, count: 6 }],
              },
            ],
          },
        },
        header: {},
        cookies: [],
        profile: {} as WechatMiniprogram.RequestProfile,
        errMsg: 'request:ok',
      });
      return {} as WechatMiniprogram.RequestTask;
    });

    const prodRes = await fetchSalesProducts({ page: 1, includeFilters: true });
    expect(prodRes.filters?.categoryGroups[0]?.children[0]?.fullName).toBe('单肩包');
  });

  it('normalizes order detail lines from backend mapOrderLine (*Quantity, snapshotName, specs, storeNameSnapshot, timeline & history)', () => {
    const detail = normalizeOrderDetail({
      id: 'ord-100',
      orderNo: 'ORD-20261220-001',
      status: 'confirmed',
      procurementStatus: 'ordered',
      displayStatus: 'partially_received',
      deliveryStatus: 'in_transit',
      storeNameSnapshot: '上海新天地旗舰店',
      customer: {
        name: '林女士',
        phone: '13987654321',
        company: '独立买手店',
      },
      lines: [
        {
          id: 'line-1',
          productId: 'p-1',
          variantId: 'v-1',
          variantStatus: 'active',
          snapshotName: '手工锤纹银壶',
          sku: 'SLV-01',
          specSummary: '纯银 / 800ml',
          orderedQuantity: 4,
          procuredQuantity: 4,
          receivedQuantity: 2,
          reservedQuantity: 2,
          shippedQuantity: 1,
          returnedQuantity: 0,
          cancelledQuantity: 0,
          stockSnapshot: 0,
          currentAvailableStock: 2,
          replenishmentQuantity: 3,
          snapshotImageUrl: 'http://127.0.0.1:8080/file/pot-key?access=expired-tk',
          specs: {
            brand: 'B1OCK',
            series: 'Craft',
            remark: '礼盒丝带包装',
          },
        },
        {
          id: 'line-2',
          productId: 'p-2',
          variantId: 'v-archived',
          variantStatus: 'archived',
          snapshotName: '绝版品茗杯',
          sku: 'CUP-99',
          orderedQuantity: 2,
        },
      ],
      timeline: [
        {
          id: 'tl-1',
          actionType: 'field_updated',
          actorName: '张店长',
          fieldName: 'quantity',
          oldValue: '2',
          newValue: '4',
          reason: '客户追加数量',
          createdAt: 1766000000000,
        },
      ],
      shipments: [
        {
          id: 'sh-1',
          lineLabel: '手工锤纹银壶',
          quantity: 1,
          note: '顺丰 SF10086',
          createdAt: 1766003600000,
        },
      ],
      returns: [
        {
          id: 'uuid-raw-999',
          lineLabel: '绝版品茗杯',
          quantity: 1,
          reason: '运输磕碰',
          note: '已换新',
          createdAt: 1766007200000,
        },
      ],
    });

    expect(detail.storeName).toBe('上海新天地旗舰店');
    expect(detail.procurementMeta?.label).toBe('部分到货');
    expect(detail.customer?.phoneMasked).toBe('139****4321');
    expect(detail.lines[0]).toMatchObject({
      name: '手工锤纹银壶',
      brand: 'B1OCK',
      orderedQty: 4,
      purchasedQty: 4,
      receivedQty: 2,
      reservedQty: 2,
      shippedQty: 1,
      remark: '礼盒丝带包装',
      snapshotImageRaw: 'http://127.0.0.1:8080/file/pot-key',
    });
    expect(detail.fieldUpdateHistory).toHaveLength(1);
    expect(detail.fieldUpdateHistory[0].changes[0]).toEqual({
      field: '预订数量',
      oldValue: '2',
      newValue: '4',
    });
    expect(detail.shipments[0].carrier).toBe('手工锤纹银壶');
    expect(detail.returns[0].returnNo).toBe('绝版品茗杯');
    expect(detail.returns[0].reason).toBe('运输磕碰 · 已换新');

    // 再来一单自动将已下架变体标记为 unavailable 且保持无过期票据的原始图引用
    const plan = buildDuplicateOrderPlan(detail);
    expect(plan.type).toBe('bag_multi');
    if (plan.type === 'bag_multi') {
      expect(plan.entries[0].unavailable).toBe(false);
      expect(plan.entries[0].imageRaw).toBe('http://127.0.0.1:8080/file/pot-key');
      expect(plan.entries[1].unavailable).toBe(true);
    }
  });

  it('masks session device IPs and builds clean public share URLs for authorized spaces', async () => {
    vi.mocked(wx.request).mockImplementationOnce((opts) => {
      opts.success?.({
        statusCode: 200,
        data: {
          success: true,
          data: [
            {
              id: 'sess-1',
              clientSurface: 'miniprogram',
              ipAddress: '114.80.166.24',
              createdAt: 1766000000000,
              isCurrent: true,
            },
          ],
        },
        header: {},
        cookies: [],
        profile: {} as WechatMiniprogram.RequestProfile,
        errMsg: 'request:ok',
      });
      return {} as WechatMiniprogram.RequestTask;
    });

    const sessRes = await fetchSalesSessions();
    expect(sessRes.ok).toBe(true);
    expect(sessRes.items[0].ipAddressMasked).toBe('114.80.*.*');

    const space = normalizeSpaceDetail({
      id: 'sp-pub',
      name: '2026 秋冬高定画册',
      template: 'portfolio',
      is_public: 1,
      share_token: 'tok-autumn-2026',
      view_count: 38,
      hasPassword: true,
      files: [],
    });
    expect(space.viewCount).toBe(38);
    expect(space.publicShareUrl).toBe('http://127.0.0.1:8080/space/tok-autumn-2026');
  });
});
