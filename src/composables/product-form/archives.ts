interface ProductVariant {
  id?: string;
  sku: string;
  options_values: Record<string, string>;
  _clientKey?: string;
  _incomplete?: boolean;
  status: string;
  [key: string]: unknown;
}

interface ProductOption {
  id: string | null;
  name: string;
  values: string[];
  inputValue: string;
  archivedValues?: Array<{ id: string; value: string; status: string }>;
  [key: string]: unknown;
}

interface BuildVariantsAfterDimensionArchiveOptions {
  variants?: ProductVariant[];
  archivedOption: ProductOption;
  mode?: string;
  removeDimensionFromVariant: (variant: ProductVariant, option: ProductOption) => ProductVariant;
  getVariantOptionValue: (variant: ProductVariant, option: ProductOption) => string | undefined;
  buildVariantOptionsKey: (optionsValues: Record<string, string>) => string;
  markVariantCompleteness: (variant: ProductVariant, dimensionNames?: string[]) => ProductVariant;
  getNextDimensionNames: () => string[];
}

interface ApplyBatchBuilderSelectionOptions {
  existingOptions?: ProductOption[];
  existingVariants?: ProductVariant[];
  options?: Array<{ name: string; values: string[] }>;
  variants?: ProductVariant[];
  buildVariantOptionsKey: (optionsValues: Record<string, string>) => string;
  markVariantCompleteness: (variant: ProductVariant, dimensionNames?: string[]) => ProductVariant;
}

export function buildVariantsAfterDimensionArchive({
  variants = [],
  archivedOption,
  mode = 'archive_variants',
  removeDimensionFromVariant,
  getVariantOptionValue,
  buildVariantOptionsKey,
  markVariantCompleteness,
  getNextDimensionNames,
}: BuildVariantsAfterDimensionArchiveOptions): ProductVariant[] {
  const nextDimensionNames = getNextDimensionNames();

  if (mode === 'merge_keep') {
    const dedupedVariants: ProductVariant[] = [];
    const seenKeys = new Set<string>();

    for (const variant of variants) {
      const nextVariant = removeDimensionFromVariant(variant, archivedOption);
      const key = buildVariantOptionsKey(nextVariant.options_values);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      dedupedVariants.push(nextVariant);
    }

    return dedupedVariants.map((variant) =>
      markVariantCompleteness(variant, nextDimensionNames)
    );
  }

  return variants
    .filter((variant) => getVariantOptionValue(variant, archivedOption) === undefined)
    .map((variant) => markVariantCompleteness(variant, nextDimensionNames));
}

export function applyBatchBuilderSelection({
  existingOptions = [],
  existingVariants = [],
  options = [],
  variants = [],
  buildVariantOptionsKey,
  markVariantCompleteness,
}: ApplyBatchBuilderSelectionOptions) {
  const existingByName = new Map(
    (existingOptions || [])
      .filter((option) => String(option?.name || '').trim())
      .map((option) => [String(option.name).trim(), option])
  );

  // 合并已有维度元数据（id / archivedValues / metaMap），避免批量构建丢弃服务端维度追踪信息
  const normalizedOptions = options.map((option) => {
    const cleanName = String(option.name || '').trim();
    const matched = existingByName.get(cleanName);
    const incomingValues = Array.isArray(option.values) ? option.values : [];
    const mergedValues = matched
      ? [...new Set([...(matched.values || []), ...incomingValues])]
      : [...new Set(incomingValues)];
    return {
      ...(matched || {}),
      id: matched?.id ?? null,
      name: cleanName,
      values: mergedValues,
      inputValue: '',
      archivedValues: Array.isArray(matched?.archivedValues) ? matched.archivedValues : [],
    };
  });

  const nextDimensionNames = normalizedOptions
    .map((option) => String(option.name || '').trim())
    .filter(Boolean);

  const mergedVariants = existingVariants.map((variant) =>
    markVariantCompleteness(variant, nextDimensionNames)
  );
  const existingMap = new Map(
    mergedVariants.map((variant) => [
      buildVariantOptionsKey(variant.options_values),
      variant,
    ])
  );

  for (const variant of variants) {
    const key = buildVariantOptionsKey(variant.options_values);
    if (existingMap.has(key)) continue;
    const optionsValues = variant.options_values || {};
    const normalizedVariant = {
      ...markVariantCompleteness(variant, nextDimensionNames),
      sku: String(variant.sku || ''),
      options_values: optionsValues,
    };
    mergedVariants.push(normalizedVariant);
    existingMap.set(key, normalizedVariant);
  }

  return {
    options: normalizedOptions,
    variants: mergedVariants,
  };
}
