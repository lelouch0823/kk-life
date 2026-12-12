import { projectInventoryBalances } from '../../functions/services/InventoryService.js';

export function reconcileInventoryBalances(ledgerRows = [], persistedBalances = []) {
  const ledgerByVariant = new Map();

  for (const row of ledgerRows) {
    const variantId = String(row?.variant_id || '').trim();
    if (!variantId) continue;
    if (!ledgerByVariant.has(variantId)) ledgerByVariant.set(variantId, []);
    ledgerByVariant.get(variantId).push(row);
  }

  const persistedByVariant = new Map();
  const variantIds = [];
  const seen = new Set();

  for (const balance of persistedBalances) {
    const variantId = String(balance?.variant_id || '').trim();
    if (!variantId) continue;
    persistedByVariant.set(variantId, balance);
    if (!seen.has(variantId)) {
      seen.add(variantId);
      variantIds.push(variantId);
    }
  }

  // 遍历 persistedBalances 与 ledgerTotals 的变体 ID 并集，避免漏报仅有台账但缺失余额行的变体
  for (const variantId of ledgerByVariant.keys()) {
    if (!seen.has(variantId)) {
      seen.add(variantId);
      variantIds.push(variantId);
    }
  }

  return variantIds.map((variantId) => {
    const balance = persistedByVariant.get(variantId);
    const expected = projectInventoryBalances(ledgerByVariant.get(variantId) || []);
    const actual = {
      on_hand: Number(balance?.on_hand || 0),
      reserved: Number(balance?.reserved || 0),
      available: Number(balance?.available || 0),
    };

    return {
      variant_id: variantId,
      matches:
        Boolean(balance) &&
        actual.on_hand === expected.on_hand &&
        actual.reserved === expected.reserved &&
        actual.available === expected.available,
      expected,
      actual,
    };
  });
}
