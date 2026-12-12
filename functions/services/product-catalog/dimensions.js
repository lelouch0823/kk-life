import { hasOwnMeta, normalizeMeta } from './batch-import.js';

const normalizeDimensionName = (name) =>
  String(name || '')
    .trim()
    .toLowerCase();

export async function syncProductCatalogDimensions({
  productId,
  incomingDimensions = [],
  replaceMissing = false,
  dimensionRepo,
}) {
  if (!Array.isArray(incomingDimensions)) {
    return dimensionRepo.listByProduct(productId);
  }

  const existing = await dimensionRepo.listByProduct(productId);
  const existingById = new Map(existing.map((item) => [item.id, item]));
  const existingByName = new Map(
    existing
      .filter((item) => item?.status !== 'archived')
      .map((item) => [normalizeDimensionName(item?.name), item])
      .filter(([key]) => key)
  );

  // replaceMissing 模式：先计算将被保留的维度 ID，优先归档移出维度再创建/激活新维度，避免 3 维度触发器必败
  const plannedKeepIds = new Set();
  const plannedEntries = [];
  for (let index = 0; index < incomingDimensions.length; index += 1) {
    const incoming = incomingDimensions[index] || {};
    const name = String(incoming.name || '').trim();
    if (!name) continue;

    const incomingId = String(incoming.id || '').trim();
    let matchedId = null;
    if (incomingId && existingById.has(incomingId)) {
      matchedId = incomingId;
    } else {
      const matchedDimension = existingByName.get(normalizeDimensionName(name));
      if (matchedDimension?.id) {
        matchedId = matchedDimension.id;
      }
    }
    if (matchedId) {
      plannedKeepIds.add(matchedId);
    }
    plannedEntries.push({ incoming, name, index, matchedId });
  }

  if (replaceMissing) {
    for (const dimension of existing) {
      const dimensionId = String(dimension?.id || '').trim();
      if (!dimensionId || plannedKeepIds.has(dimensionId) || dimension?.status === 'archived') {
        continue;
      }
      for (const value of dimension.values || []) {
        const valueId = String(value?.id || '').trim();
        if (!valueId || value?.status === 'archived') continue;
        await dimensionRepo.archiveValue(productId, valueId);
      }
      await dimensionRepo.archiveDimension(productId, dimensionId);
    }
  }

  for (const { incoming, name, index, matchedId } of plannedEntries) {
    let dimension = null;
    if (matchedId) {
      dimension = await dimensionRepo.updateDimension(productId, matchedId, {
        name,
        sort_order: index,
      });
    } else {
      dimension = await dimensionRepo.createDimension(productId, {
        name,
        sort_order: index,
      });
    }

    const current = existingById.get(dimension.id) || { values: [] };
    const existingValuesMap = new Map();
    for (const item of current.values || []) {
      const normalizedKey = normalizeDimensionName(item?.value);
      if (normalizedKey && !existingValuesMap.has(normalizedKey)) {
        existingValuesMap.set(normalizedKey, item);
      }
    }
    const incomingVals = (incoming.values || [])
      .map((value) => (typeof value === 'string' ? { value } : value))
      .filter((value) => value.value);
    const incomingValueKeys = new Set();

    for (const item of incomingVals) {
      const valueLabel = String(item.value).trim();
      const valueKey = normalizeDimensionName(valueLabel);
      if (!valueLabel || !valueKey) continue;
      incomingValueKeys.add(valueKey);
      const shouldSyncMeta = hasOwnMeta(item);

      if (!existingValuesMap.has(valueKey)) {
        const payload = { value: valueLabel };
        if (shouldSyncMeta) payload.meta = item.meta;
        const createdValue = await dimensionRepo.addValue(productId, dimension.id, payload);
        existingValuesMap.set(valueKey, {
          id: createdValue?.id,
          value: valueLabel,
          status: 'active',
          meta: shouldSyncMeta ? normalizeMeta(item.meta) : null,
        });
      } else {
        const existingRec = existingValuesMap.get(valueKey);
        // 若同名规格值处于 archived 状态，先恢复为 active，避免永久滞留归档态
        if (
          existingRec.status === 'archived' &&
          existingRec.id &&
          typeof dimensionRepo.restoreValue === 'function'
        ) {
          await dimensionRepo.restoreValue(productId, existingRec.id);
          existingRec.status = 'active';
        }
        if (shouldSyncMeta) {
          const newMetaStr = normalizeMeta(item.meta);
          const oldMetaStr = existingRec.meta || null;

          if (newMetaStr !== oldMetaStr && existingRec.id) {
            await dimensionRepo.updateValueMeta(productId, dimension.id, existingRec.id, item.meta);
            existingRec.meta = newMetaStr;
          }
        }
      }
    }

    if (replaceMissing) {
      for (const existingValue of current.values || []) {
        const valueId = String(existingValue?.id || '').trim();
        const valueKey = normalizeDimensionName(existingValue?.value);
        if (!valueId || !valueKey || existingValue?.status === 'archived') continue;
        if (incomingValueKeys.has(valueKey)) continue;
        await dimensionRepo.archiveValue(productId, valueId);
      }
    }
  }

  return dimensionRepo.listByProduct(productId);
}
