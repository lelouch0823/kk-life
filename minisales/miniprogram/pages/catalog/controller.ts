import type {
  CategoryFacetGroup,
  ProductFilterFacets,
  ProductSortKey,
  SalesProductCard,
  StockStateFilter,
} from '../../services/sales/products';
import type { FilterDraft } from '../../components/sales/filter-drawer/index';
import type { AddBagInput } from '../../stores/preorder-bag';

export interface ActiveFilterChip {
  id: string;
  field: 'stockState' | 'category' | 'brand' | 'series' | 'price' | 'sort';
  value: string;
  label: string;
}

const STOCK_LABELS: Record<StockStateFilter, string> = {
  all: '全部在售',
  in_stock: '仅看现货',
  low_stock: '低库存预警',
  out_of_stock: '无现货可预订',
};

const SORT_LABELS: Record<ProductSortKey, string> = {
  recommended: '综合推荐',
  price_asc: '价格从低到高',
  price_desc: '价格从高到低',
  stock: '库存优先',
  updatedAt: '最新上架',
  name: '名称排序',
};

export function createDefaultFilterDraft(): FilterDraft {
  return {
    stockState: 'all',
    categories: [],
    brands: [],
    series: [],
    minPrice: '',
    maxPrice: '',
    sortKey: 'recommended',
  };
}

export function buildActiveFilterChips(draft: FilterDraft): ActiveFilterChip[] {
  const chips: ActiveFilterChip[] = [];

  if (draft.stockState !== 'all') {
    chips.push({
      id: `stock:${draft.stockState}`,
      field: 'stockState',
      value: draft.stockState,
      label: STOCK_LABELS[draft.stockState] || draft.stockState,
    });
  }

  for (const cat of draft.categories) {
    chips.push({ id: `cat:${cat}`, field: 'category', value: cat, label: cat });
  }
  for (const brand of draft.brands) {
    chips.push({ id: `brand:${brand}`, field: 'brand', value: brand, label: `品牌: ${brand}` });
  }
  for (const ser of draft.series) {
    chips.push({ id: `series:${ser}`, field: 'series', value: ser, label: `系列: ${ser}` });
  }

  if (draft.minPrice || draft.maxPrice) {
    const label =
      draft.minPrice && draft.maxPrice
        ? `¥${draft.minPrice} - ¥${draft.maxPrice}`
        : draft.minPrice
          ? `¥${draft.minPrice} 以上`
          : `¥${draft.maxPrice} 以下`;
    chips.push({ id: 'price', field: 'price', value: 'price', label });
  }

  if (draft.sortKey !== 'recommended') {
    chips.push({
      id: `sort:${draft.sortKey}`,
      field: 'sort',
      value: draft.sortKey,
      label: SORT_LABELS[draft.sortKey],
    });
  }

  return chips;
}

export function removeChipFromDraft(draft: FilterDraft, field: ActiveFilterChip['field'], value: string): FilterDraft {
  switch (field) {
    case 'stockState':
      return { ...draft, stockState: 'all' };
    case 'category':
      return { ...draft, categories: draft.categories.filter((c) => c !== value) };
    case 'brand':
      return { ...draft, brands: draft.brands.filter((b) => b !== value) };
    case 'series':
      return { ...draft, series: draft.series.filter((s) => s !== value) };
    case 'price':
      return { ...draft, minPrice: '', maxPrice: '' };
    case 'sort':
      return { ...draft, sortKey: 'recommended' };
    default:
      return draft;
  }
}

export function isTopCategoryActive(
  selectedCategories: string[],
  groupName: string,
  facets: ProductFilterFacets | null
): boolean {
  if (selectedCategories.includes(groupName)) return true;
  if (selectedCategories.some((sel) => sel.startsWith(`${groupName}/`))) return true;
  const matchedGroup = facets?.categoryGroups?.find((g) => g.name === groupName);
  if (!matchedGroup) return false;
  return matchedGroup.children.some((c) =>
    selectedCategories.includes(c.fullName) || selectedCategories.includes(c.name)
  );
}

export function resolveActiveSubcategories(
  draft: FilterDraft,
  facets: ProductFilterFacets | null
): { parentName: string; items: Array<{ name: string; fullName: string; count: number; active: boolean }> } | null {
  if (!facets || facets.categoryGroups.length === 0 || draft.categories.length === 0) {
    return null;
  }

  const matchedGroups = new Set<CategoryFacetGroup>();
  for (const selected of draft.categories) {
    const hit = facets.categoryGroups.find(
      (g) =>
        g.name === selected ||
        selected.startsWith(`${g.name}/`) ||
        g.children.some((c) => c.fullName === selected || c.name === selected)
    );
    if (!hit) return null;
    matchedGroups.add(hit);
  }

  if (matchedGroups.size !== 1) {
    return null;
  }
  const [matchedGroup] = Array.from(matchedGroups);
  if (!matchedGroup || matchedGroup.children.length === 0) {
    return null;
  }

  return {
    parentName: matchedGroup.name,
    items: matchedGroup.children.map((c) => ({
      ...c,
      active: draft.categories.includes(c.fullName) || draft.categories.includes(c.name),
    })),
  };
}

export function buildQuickAddBagInput(product: SalesProductCard): AddBagInput | null {
  if (!product.singleVariant?.id) return null;
  return {
    productId: product.id,
    variantId: product.singleVariant.id,
    name: product.name,
    brand: product.brand,
    series: product.series,
    category: product.category,
    sku: product.singleVariant.sku || product.sku,
    specLabel: product.singleVariant.specLabel || '默认规格',
    imageRaw: product.primaryImage,
    price: product.price,
    currency: product.currency,
    quantity: 1,
    availableQuantity: product.singleVariant.availableQuantity,
    replenishmentQuantity: product.singleVariant.replenishmentQuantity,
  };
}
