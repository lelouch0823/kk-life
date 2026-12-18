import type {
  ProductDimension,
  SalesProductDetail,
  SalesVariantDetail,
  UpstreamCodeItem,
} from '../../../../services/sales/products';

export interface DimensionOptionView {
  value: string;
  selected: boolean;
  available: boolean;
  inStock: boolean;
  stockCount: number;
  replenishmentCount: number;
}

export interface DimensionSectionView {
  id: string;
  name: string;
  isColor: boolean;
  options: DimensionOptionView[];
}

export interface UpstreamCodesView {
  primary: UpstreamCodeItem | null;
  history: UpstreamCodeItem[];
  hasHitInHistory: boolean;
  fallbackLabel: string;
  fallbackCode: string;
}

export function pickInitialVariant(
  detail: SalesProductDetail,
  preferredVariantId?: string | null
): SalesVariantDetail | null {
  if (!detail.variants || detail.variants.length === 0) return null;
  if (preferredVariantId) {
    const exact = detail.variants.find((v) => v.id === preferredVariantId);
    if (exact) return exact;
  }
  return detail.variants.find((v) => v.inStock) || detail.variants[0];
}

export function selectDimensionOption(
  detail: SalesProductDetail,
  currentSelected: Record<string, string>,
  dimId: string,
  value: string
): {
  selectedOptions: Record<string, string>;
  variant: SalesVariantDetail | null;
  autoSwitched: boolean;
} {
  const candidate = { ...currentSelected, [dimId]: value };

  const exact = detail.variants.find((v) =>
    detail.dimensions.every((d) => !candidate[d.id] || v.optionsValues[d.id] === candidate[d.id])
  );
  if (exact) {
    return {
      selectedOptions: { ...exact.optionsValues },
      variant: exact,
      autoSwitched: false,
    };
  }

  // 组合不兼容时自动切换到包含目标选项的最优兼容规格（现货优先）
  const compatible = detail.variants.filter((v) => v.optionsValues[dimId] === value);
  const fallback = compatible.find((v) => v.inStock) || compatible[0] || null;
  if (fallback) {
    return {
      selectedOptions: { ...fallback.optionsValues },
      variant: fallback,
      autoSwitched: true,
    };
  }

  return {
    selectedOptions: currentSelected,
    variant: null,
    autoSwitched: false,
  };
}

export function buildDimensionSections(
  detail: SalesProductDetail,
  selectedOptions: Record<string, string>
): DimensionSectionView[] {
  return detail.dimensions.map((dim: ProductDimension) => ({
    id: dim.id,
    name: dim.name,
    isColor: dim.isColor,
    options: dim.values.map((val) => {
      const exactVariants = detail.variants.filter(
        (v) =>
          v.optionsValues[dim.id] === val &&
          detail.dimensions.every(
            (other) => other.id === dim.id || !selectedOptions[other.id] || v.optionsValues[other.id] === selectedOptions[other.id]
          )
      );
      const anyVariants = detail.variants.filter((v) => v.optionsValues[dim.id] === val);
      const pool = exactVariants.length > 0 ? exactVariants : anyVariants;
      const stockCount = pool.reduce((sum, v) => sum + v.availableQuantity, 0);
      const replenishmentCount = pool.reduce((sum, v) => sum + v.replenishmentQuantity, 0);

      return {
        value: val,
        selected: selectedOptions[dim.id] === val,
        available: anyVariants.length > 0,
        inStock: stockCount > 0,
        stockCount,
        replenishmentCount,
      };
    }),
  }));
}

export function buildUpstreamCodesView(
  detail: SalesProductDetail,
  activeVariant: SalesVariantDetail | null,
  searchQuery = ''
): UpstreamCodesView {
  const rawList =
    activeVariant && activeVariant.upstreamCodes.length > 0
      ? activeVariant.upstreamCodes
      : detail.upstreamCodes;

  const normalizedQ = searchQuery.trim().toLowerCase();
  const primary = rawList.find((c) => c.isPrimary) || rawList[0] || null;
  const history = rawList.filter((c) => c !== primary);
  const hasHitInHistory = Boolean(
    normalizedQ &&
      history.some(
        (c) =>
          c.systemCode.toLowerCase().includes(normalizedQ) ||
          c.supplierCode.toLowerCase().includes(normalizedQ)
      )
  );

  const fallbackCode = activeVariant?.sku || detail.sku || detail.spu || '';
  const fallbackLabel = activeVariant?.sku || detail.sku ? 'SKU' : 'SPU';

  return {
    primary,
    history,
    hasHitInHistory,
    fallbackLabel,
    fallbackCode,
  };
}

export function extractVariantMirrorFields(
  detail: SalesProductDetail,
  variant: SalesVariantDetail | null
): { color: string; material: string; size: string } {
  let color = '';
  let material = '';
  const sizeParts: string[] = [];

  if (variant) {
    for (const [dimId, val] of Object.entries(variant.optionsValues)) {
      const label = (detail.dimensionMap[dimId] || dimId).toLowerCase();
      if (/颜色|色系|色彩|color|colour/.test(label)) {
        color = val;
      } else if (/材质|面料|材料|material/.test(label)) {
        material = val;
      } else {
        sizeParts.push(val);
      }
    }
  }

  return {
    color,
    material,
    size: sizeParts.join(' / '),
  };
}
