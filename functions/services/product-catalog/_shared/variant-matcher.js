/**
 * 商品变体输入与持久化变体对账匹配引擎（CAT-15 单一真源）
 *
 * 统一供 `services/_shared/variant-image-sync.js` 与
 * `services/product-catalog/variant-upstream-codes.js` 复用，
 * 消除重复的 options_values 签名构建、打分与歧义检测逻辑。
 */

export const normalizeVariantMatchString = (value) => String(value ?? '').trim();

export const buildVariantOptionsSignature = (optionsValues = {}) => {
  const normalized = Object.entries(optionsValues || {})
    .map(([key, value]) => [normalizeVariantMatchString(key), normalizeVariantMatchString(value)])
    .filter(([key, value]) => key && value)
    .sort(([a], [b]) => a.localeCompare(b));
  return normalized.length ? JSON.stringify(Object.fromEntries(normalized)) : '';
};

export function scoreVariantCandidate({ inputVariant, inputIndex, candidate, candidateIndex }) {
  let baseScore = 0;
  const inputId = normalizeVariantMatchString(inputVariant?.id);
  const inputSku = normalizeVariantMatchString(inputVariant?.sku);
  const inputSignature = buildVariantOptionsSignature(inputVariant?.options_values || {});

  if (inputId && inputId === normalizeVariantMatchString(candidate?.id)) baseScore += 100;
  if (inputSku && inputSku === normalizeVariantMatchString(candidate?.sku)) baseScore += 40;

  const candidateSignature = buildVariantOptionsSignature(candidate?.options_values || {});
  if (inputSignature && inputSignature === candidateSignature) baseScore += 20;
  const indexScore = inputIndex === candidateIndex ? 5 : 0;

  return {
    totalScore: baseScore + indexScore,
    baseScore,
  };
}

/**
 * 将输入变体列表与已持久化变体列表做无歧义一一对账，生成同步任务与未解析清单。
 *
 * @template TTask
 * @param {{
 *   inputVariants?: Array<Record<string, any>>,
 *   persistedVariants?: Array<Record<string, any>>,
 *   hasPayload: (inputVariant: Record<string, any>) => boolean,
 *   buildTask: (variantId: string, inputVariant: Record<string, any>) => TTask,
 *   allowIndexFallback?: boolean,
 * }} params
 * @returns {{ tasks: TTask[], unresolved: Array<{ index: number, reason: string, sku: string | null, id: string | null }> }}
 */
export function resolveVariantMatchTasks({
  inputVariants = [],
  persistedVariants = [],
  hasPayload,
  buildTask,
  allowIndexFallback = true,
}) {
  const tasks = [];
  const unresolved = [];
  const usedVariantIds = new Set();

  for (let inputIndex = 0; inputIndex < inputVariants.length; inputIndex += 1) {
    const inputVariant = inputVariants[inputIndex];
    if (!hasPayload(inputVariant)) continue;

    const candidates = [];
    for (let candidateIndex = 0; candidateIndex < persistedVariants.length; candidateIndex += 1) {
      const candidate = persistedVariants[candidateIndex];
      const candidateId = normalizeVariantMatchString(candidate?.id);
      if (!candidateId || usedVariantIds.has(candidateId)) continue;
      const score = scoreVariantCandidate({
        inputVariant,
        inputIndex,
        candidate,
        candidateIndex,
      });
      const matched = allowIndexFallback ? score.totalScore > 0 : score.baseScore > 0;
      if (matched) {
        candidates.push({ candidate, ...score });
      }
    }

    if (candidates.length === 0) {
      unresolved.push({
        index: inputIndex,
        reason: 'no_match',
        sku: normalizeVariantMatchString(inputVariant?.sku) || null,
        id: normalizeVariantMatchString(inputVariant?.id) || null,
      });
      continue;
    }

    candidates.sort((a, b) => b.totalScore - a.totalScore);
    const [best, second] = candidates;
    if (
      second &&
      (best.totalScore === second.totalScore ||
        (best.baseScore > 0 && best.baseScore === second.baseScore))
    ) {
      unresolved.push({
        index: inputIndex,
        reason: 'ambiguous_match',
        sku: normalizeVariantMatchString(inputVariant?.sku) || null,
        id: normalizeVariantMatchString(inputVariant?.id) || null,
      });
      continue;
    }

    const targetVariantId = normalizeVariantMatchString(best.candidate?.id);
    usedVariantIds.add(targetVariantId);
    tasks.push(buildTask(targetVariantId, inputVariant));
  }

  return { tasks, unresolved };
}
