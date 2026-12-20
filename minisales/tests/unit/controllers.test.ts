import { describe, expect, it } from 'vitest';
import {
  buildActiveFilterChips,
  createDefaultFilterDraft,
  isTopCategoryActive,
  removeChipFromDraft,
  resolveActiveSubcategories,
} from '../../miniprogram/pages/catalog/controller';
import {
  buildUpstreamCodesView,
  extractVariantMirrorFields,
  selectDimensionOption,
} from '../../miniprogram/subpackages/catalog/pages/product-detail/controller';
import {
  buildBagOrderPayload,
  buildSingleOrderPayload,
  createEmptyManualForm,
} from '../../miniprogram/subpackages/orders/pages/create/controller';
import {
  buildDuplicateOrderPlan,
  buildOrderUpdatePayload,
  buildWorkflowProgress,
  createOrderEditDraft,
} from '../../miniprogram/subpackages/orders/pages/detail/controller';
import { buildStatsChartView } from '../../miniprogram/subpackages/orders/pages/stats/controller';
import { normalizeSpaceDetail } from '../../miniprogram/services/sales/spaces';
import { clampCropBox, computeOutputDimensions } from '../../miniprogram/subpackages/catalog/utils/visual-crop';
import { buildAppendListPatch, buildFavoriteMapDiffPatch } from '../../miniprogram/utils/set-data';
import type { SalesProductDetail } from '../../miniprogram/services/sales/products';
import type { SalesOrderDetail } from '../../miniprogram/services/sales/orders';

describe('Page controllers & pure domain logic', () => {
  it('builds and removes catalog filter chips accurately', () => {
    const draft = {
      ...createDefaultFilterDraft(),
      stockState: 'in_stock' as const,
      categories: ['包袋'],
      brands: ['B1OCK'],
      minPrice: '500',
      maxPrice: '1500',
      sortKey: 'price_asc' as const,
    };
    const chips = buildActiveFilterChips(draft);
    expect(chips).toHaveLength(5);

    const next = removeChipFromDraft(draft, 'price', 'price');
    expect(next.minPrice).toBe('');
    expect(next.maxPrice).toBe('');
  });

  it('handles multi-dimension auto-switch, upstream lookup codes, and mirror fields dynamically', () => {
    const detail: SalesProductDetail = {
      id: 'p1',
      name: '雕塑花器',
      sku: 'SPU-1',
      spu: 'SPU-1',
      brand: 'B1OCK',
      series: 'Atelier',
      category: '家居',
      price: 1200,
      currency: 'CNY',
      priceFormatted: null,
      description: '',
      images: [],
      imageUrls: [],
      status: 'active',
      specifications: [],
      dimensionMap: { dim_c: '颜色', dim_m: '材质', dim_s: '尺寸' },
      dimensions: [
        { id: 'dim_c', name: '颜色', isColor: true, values: ['黑曜', '象牙白'] },
        { id: 'dim_m', name: '材质', isColor: false, values: ['陶瓷', '金属'] },
        { id: 'dim_s', name: '尺寸', isColor: false, values: ['M', 'L'] },
      ],
      upstreamCodes: [
        { id: 'c1', systemCode: 'SYS-2026', supplierCode: 'SUP-01', year: '2026', standardPrice: 1200, isPrimary: true },
        { id: 'c2', systemCode: 'SYS-2025-OLD', supplierCode: 'SUP-00', year: '2025', standardPrice: 1100, isPrimary: false },
      ],
      variants: [
        {
          id: 'v1',
          productId: 'p1',
          sku: 'SKU-1',
          price: 1200,
          priceFormatted: null,
          status: 'active',
          optionsValues: { dim_c: '黑曜', dim_m: '陶瓷', dim_s: 'M' },
          specLabel: '颜色: 黑曜 / 材质: 陶瓷 / 尺寸: M',
          imageId: '',
          images: [],
          imageUrls: [],
          primaryImage: '',
          primaryImageUrl: '',
          stockQuantity: 3,
          availableQuantity: 3,
          replenishmentQuantity: 0,
          replenishmentPoCount: 0,
          inStock: true,
          stockBadge: { key: 'low_stock', label: '低库存', tone: 'warning' },
          upstreamCodes: [],
          storeInventory: { visibilityMode: 'off', ownStores: [], peerStores: [] },
        },
        {
          id: 'v2',
          productId: 'p1',
          sku: 'SKU-2',
          price: 1400,
          priceFormatted: null,
          status: 'active',
          optionsValues: { dim_c: '象牙白', dim_m: '金属', dim_s: 'L' },
          specLabel: '颜色: 象牙白 / 材质: 金属 / 尺寸: L',
          imageId: '',
          images: [],
          imageUrls: [],
          primaryImage: '',
          primaryImageUrl: '',
          stockQuantity: 0,
          availableQuantity: 0,
          replenishmentQuantity: 5,
          replenishmentPoCount: 1,
          inStock: false,
          stockBadge: { key: 'out_of_stock', label: '缺货 · 可预订', tone: 'warning' },
          upstreamCodes: [],
          storeInventory: { visibilityMode: 'off', ownStores: [], peerStores: [] },
        },
      ],
    };

    const switched = selectDimensionOption(detail, { dim_c: '黑曜', dim_m: '陶瓷', dim_s: 'M' }, 'dim_c', '象牙白');
    expect(switched.autoSwitched).toBe(true);
    expect(switched.variant?.id).toBe('v2');

    const mirrors = extractVariantMirrorFields(detail, switched.variant);
    expect(mirrors).toEqual({ color: '象牙白', material: '金属', size: 'L' });

    const codes = buildUpstreamCodesView(detail, switched.variant, '2025-OLD');
    expect(codes.primary?.systemCode).toBe('SYS-2026');
    expect(codes.hasHitInHistory).toBe(true);
  });

  it('omits unitPrice on variant-bound bag order lines and enforces reference photo on manual order', () => {
    const bagBuilt = buildBagOrderPayload({
      bagItems: [
        {
          key: 'p1:v1',
          productId: 'p1',
          variantId: 'v1',
          name: '大衣',
          brand: 'B1OCK',
          series: '',
          category: '',
          sku: 'S1',
          specLabel: '黑 / M',
          imageRaw: '',
          imageUrl: '',
          price: 1999,
          currency: 'CNY',
          priceText: '¥1,999',
          quantity: 2,
          remark: '加急',
          availableQuantity: 1,
          replenishmentQuantity: 0,
          stockBadge: { key: 'low_stock', label: '低库存', tone: 'warning' },
          unavailable: false,
          addedAt: 1,
        },
      ],
      deadline: '2099-12-31',
      remark: '整单备注',
      storeId: 'st-1',
      fileIds: [],
    });

    expect(bagBuilt.ok).toBe(true);
    expect(bagBuilt.payload?.lines?.[0]).not.toHaveProperty('unitPrice');
    expect(bagBuilt.payload?.storeId).toBe('st-1');

    const manualFail = buildSingleOrderPayload({
      form: { ...createEmptyManualForm(), name: '手工款' },
      storeId: null,
      uploadedFiles: [],
      pendingLocalCount: 0,
    });
    expect(manualFail.ok).toBe(false);
    expect(manualFail.error).toContain('参考图');

    // 自由手工建单支持可选协商单价，绑定规格建单自动省略 unitPrice
    const manualWithPrice = buildSingleOrderPayload({
      form: { ...createEmptyManualForm(), name: '定制手工款', unitPrice: '1680.5' },
      storeId: 'st-1',
      uploadedFiles: [{ id: 'f1', storageKey: 'k1', name: 'a.jpg', size: 1, type: 'image/jpeg', url: '/file/k1', resolvedUrl: '', instantUpload: false }],
      pendingLocalCount: 0,
    });
    expect(manualWithPrice.ok).toBe(true);
    expect(manualWithPrice.payload?.unitPrice).toBe(1680.5);
  });

  it('computes order workflow steps, duplicate plans, stats window, space fallback images, and visual crop bounds', () => {
    expect(buildWorkflowProgress('production').steps.find((s) => s.key === 'production')?.state).toBe('current');
    expect(buildWorkflowProgress('rejected').terminated).toBe(true);

    const multiOrder = {
      id: 'o1',
      orderNo: 'ORD-1',
      status: 'confirmed',
      lines: [
        { id: 'l1', name: 'A', brand: '', sku: 'A1', specSummary: 'M', quantity: 2, productId: 'p1', variantId: 'v1', stockSnapshot: 1, currentAvailableStock: 1, replenishmentQuantity: 0, orderedQty: 2, purchasedQty: 0, receivedQty: 0, shippedQty: 0, cancelledQty: 0, reservedQty: 0, returnedQty: 0, snapshotImageUrl: '', remark: '' },
        { id: 'l2', name: 'B', brand: '', sku: 'B1', specSummary: 'L', quantity: 1, productId: 'p2', variantId: 'v2', stockSnapshot: 0, currentAvailableStock: 0, replenishmentQuantity: 0, orderedQty: 1, purchasedQty: 0, receivedQty: 0, shippedQty: 0, cancelledQty: 0, reservedQty: 0, returnedQty: 0, snapshotImageUrl: '', remark: '' },
      ],
    } as unknown as SalesOrderDetail;
    const dup = buildDuplicateOrderPlan(multiOrder);
    expect(dup.type).toBe('bag_multi');

    const chart = buildStatsChartView(
      {
        totalOrders: 10,
        completedOrders: 5,
        monthOrders: 6,
        completionRate: 50,
        monthlyTrend: Array.from({ length: 30 }, (_, i) => ({
          date: `2026-11-${String(i + 1).padStart(2, '0')}`,
          shortDate: `11-${String(i + 1).padStart(2, '0')}`,
          count: i === 28 ? 5 : 1,
        })),
      },
      7
    );
    expect(chart.bars).toHaveLength(7);
    expect(chart.peakCount).toBe(5);
    expect(chart.bars.some((b) => b.isPeak)).toBe(true);

    const space = normalizeSpaceDetail({
      id: 'sp1',
      name: '商品展厅',
      template: 'product',
      files: [],
      template_data: JSON.stringify({ images: ['/file/img-a', '/file/img-b'] }),
    });
    expect(space.imageFiles).toHaveLength(2);

    const clamped = clampCropBox({ x: -0.2, y: 0.9, width: 0.5, height: 0.5 });
    expect(clamped.x).toBe(0);
    expect(clamped.y).toBe(0.5);

    const dims = computeOutputDimensions(2000, 1000, { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }, 640);
    expect(Math.max(dims.outWidth, dims.outHeight)).toBeLessThanOrEqual(640);
  });

  it('keeps subcategory bar active by exact child name, builds order reopen/update payloads, and generates incremental setData patches', () => {
    const facets = {
      brands: [],
      categories: [],
      series: [],
      categoryGroups: [
        {
          name: '包袋',
          count: 10,
          children: [
            { name: '单肩包', fullName: '单肩包', count: 6 },
            { name: '手提包', fullName: '手提包', count: 4 },
          ],
        },
      ],
    };
    const draft = { ...createDefaultFilterDraft(), categories: ['单肩包'] };
    expect(isTopCategoryActive(draft.categories, '包袋', facets)).toBe(true);
    const subBar = resolveActiveSubcategories(draft, facets);
    expect(subBar?.parentName).toBe('包袋');
    expect(subBar?.items.find((i) => i.name === '单肩包')?.active).toBe(true);

    // 多行驳回订单重提仅传整单备注与交期，不触碰单行禁止字段
    const rejectedMulti = {
      id: 'o-rej',
      orderNo: 'ORD-REJ',
      status: 'rejected',
      canEdit: true,
      isMultiLine: true,
      name: '合单',
      brand: '',
      series: '',
      category: '',
      sku: '',
      size: '',
      color: '',
      material: '',
      remark: '旧备注',
      deadline: '2099-10-01',
      unitPrice: null,
      quantity: 3,
      productId: null,
      variantId: null,
    } as unknown as SalesOrderDetail;
    const editDraft = createOrderEditDraft(rejectedMulti);
    editDraft.remark = '已补充客户尺码确认单';
    const updMulti = buildOrderUpdatePayload(rejectedMulti, editDraft);
    expect(updMulti.ok).toBe(true);
    expect(updMulti.payload?.updates).toEqual({
      deadline: '2099-10-01',
      remark: '已补充客户尺码确认单',
    });

    // 增量分页路径补丁与收藏表 diff 补丁
    const pagePatch = buildAppendListPatch('items', 12, [{ id: 'p13' }, { id: 'p14' }], { page: 2 });
    expect(pagePatch).toEqual({
      page: 2,
      'items[12]': { id: 'p13' },
      'items[13]': { id: 'p14' },
    });

    const favInit = buildFavoriteMapDiffPatch({}, ['a', 'b'], false);
    expect(favInit.patch).toEqual({ favoriteMap: { a: true, b: true } });
    const favNoop = buildFavoriteMapDiffPatch(favInit.nextMap, ['a', 'b'], true);
    expect(favNoop.patch).toBeNull();
    const favDelta = buildFavoriteMapDiffPatch(favInit.nextMap, ['b', 'c'], true);
    expect(favDelta.patch).toEqual({ 'favoriteMap.c': true, 'favoriteMap.a': false });
  });
});
