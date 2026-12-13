/**
 * 销售端商品高频交互单一真源（SSOT）
 *
 * 统一收口 SalesCatalogView / SalesSearchView / SalesFavoritesView / SalesProductDetailView 的：
 * 1. 一键加入预购袋（强制透传单价 unitPrice 与币种 currency、区分现货/无现货 Toast、校验 bag_full 防止误闪成功态）；
 * 2. 飞入预购袋抛物线动效触发；
 * 3. 商品收藏切换与失败报错 Toast。
 *
 * @module composables/sales/useSalesProductActions
 */
import type { Router } from 'vue-router';
import type { SalesProduct } from '@/composables/useSalesProducts';
import {
  useSalesPreorderBag,
  type AddPreorderBagInput,
  type PreorderBagItem,
} from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useSalesFavorites } from '@/composables/sales/useSalesFavorites';
import { navigateToProductDetail } from '@/composables/sales/useSalesTransition';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { resolveSalesImageUrl } from '@/utils/sales-editorial';

export interface QuickAddBagResult {
  ok: boolean;
  reason?: string;
  navigated?: boolean;
  item?: PreorderBagItem;
}

export function useSalesProductActions() {
  const { t } = useI18n();
  const { addToast, success: showSuccessToast, warning: showWarningToast } = useToast();
  const { addItem: addBagItem } = useSalesPreorderBag();
  const { launchFlyToBag } = useSalesFlyToBag();
  const { toggleFavorite } = useSalesFavorites();

  /**
   * 展示加入预购袋结果提示（区分有现货 / 无现货，并提供一键打开预订袋动作）
   */
  const notifyBagAdded = (
    stockCount: number,
    addedQty: number,
    totalInBag: number
  ): void => {
    const message =
      stockCount > 0
        ? t('sales.bag.addedWithStockToast', {
            stock: stockCount,
            qty: addedQty,
            total: totalInBag,
          })
        : t('sales.bag.addedZeroStockToast', {
            qty: addedQty,
            total: totalInBag,
          });

    if (typeof showSuccessToast === 'function') {
      showSuccessToast(message);
    } else if (typeof addToast === 'function') {
      addToast({ message, type: 'success' });
    }
  };

  /**
   * 向预购袋添加指定规格并同步处理飞入动画与提示（供详情页与卡片一键加袋共用）
   */
  const addVariantToPreorderBag = (
    input: AddPreorderBagInput,
    options: {
      sourceEl?: Element | null;
      sourceEvent?: Event | MouseEvent | null;
      silent?: boolean;
    } = {}
  ): QuickAddBagResult => {
    const result = addBagItem(input);
    if (!result.ok) {
      if (result.reason === 'bag_full') {
        showWarningToast?.(t('sales.bag.fullLimit', '预订袋最多可添加 50 项商品'));
      }
      return { ok: false, reason: result.reason };
    }

    launchFlyToBag({
      sourceEl: options.sourceEl,
      sourceEvent: options.sourceEvent,
      imageUrl: input.imageUrl || null,
      qty: input.preorderQty ?? 1,
    });

    if (!options.silent && result.item) {
      notifyBagAdded(
        result.item.availableStock,
        Math.max(1, Math.trunc(Number(input.preorderQty ?? 1))),
        result.item.preorderQty
      );
    }

    return { ok: true, item: result.item };
  };

  /**
   * 卡片快捷加袋（单规格直接入袋 + 透传价格/币种；多规格自动导流至商品详情选规格）
   */
  const quickAddProductToBag = (
    product: SalesProduct,
    options: {
      router?: Router;
      sourcePath?: string;
      sourceEvent?: Event | MouseEvent | null;
      sourceEl?: Element | null;
      extraQuery?: Record<string, string | undefined>;
    } = {}
  ): QuickAddBagResult => {
    if (!product?.id) return { ok: false, reason: 'invalid_item' };

    const single = product.singleVariant;
    if (!single?.id) {
      if (options.router) {
        navigateToProductDetail(options.router, product, options.sourcePath, options.extraQuery);
      }
      return { ok: false, navigated: true };
    }

    const rawImage =
      product.primaryImage || (Array.isArray(product.images) ? product.images[0] : null);
    const resolvedImg = rawImage ? resolveSalesImageUrl(rawImage) : null;
    const stockCount = Number(single.availableQuantity ?? product.availableQuantity ?? 0);
    const unitPrice = single.price ?? product.price ?? null;
    const currency = single.currency || product.currency || 'CNY';

    return addVariantToPreorderBag(
      {
        productId: product.id,
        variantId: single.id,
        productName: product.name,
        brand: product.brand || '',
        series: product.series || '',
        category: product.category || '',
        sku: single.sku || product.sku || '',
        specLabel: single.specLabel || '',
        imageUrl: resolvedImg,
        unitPrice,
        currency,
        availableStock: stockCount,
        replenishmentQuantity: Number(
          single.replenishmentQuantity ?? product.replenishmentQuantity ?? 0
        ),
        preorderQty: 1,
      },
      {
        sourceEvent: options.sourceEvent,
        sourceEl: options.sourceEl,
      }
    );
  };

  /**
   * 统一收藏切换（仅在失败时弹报错提示，成功态由红心爆裂动效即时反馈）
   */
  const handleToggleProductFavorite = async (
    product: Pick<SalesProduct, 'id'> & Partial<SalesProduct>,
    options: { notifyOnSuccess?: boolean } = {}
  ): Promise<{ ok: boolean; favorited: boolean; error?: string }> => {
    const res = await toggleFavorite(product);
    if (!res.ok) {
      if (res.error) {
        showWarningToast?.(res.error);
      }
      return res;
    }
    if (options.notifyOnSuccess) {
      const msg = res.favorited
        ? t('sales.favorites.addedToast', '已加入收藏')
        : t('sales.favorites.removedToast', '已取消收藏');
      showSuccessToast?.(msg);
    }
    return res;
  };

  return {
    addVariantToPreorderBag,
    quickAddProductToBag,
    handleToggleProductFavorite,
    notifyBagAdded,
  };
}
