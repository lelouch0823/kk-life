import { VariantUpstreamCodeRepository } from '../../repositories/VariantUpstreamCodeRepository.js';
import { BadRequestError, ConflictError } from '../../lib/hono/errors.js';
import { cleanRawCodeText, normalizeLookupToken } from '../../../shared/utils/upstream-code-normalizer.js';

const normalizeString = (value) => String(value ?? '').trim();

const buildOptionsSignature = (optionsValues = {}) => {
  const normalized = Object.entries(optionsValues || {})
    .map(([key, value]) => [normalizeString(key), normalizeString(value)])
    .filter(([key, value]) => key && value)
    .sort(([a], [b]) => a.localeCompare(b));
  return normalized.length ? JSON.stringify(Object.fromEntries(normalized)) : '';
};

function scoreVariantCandidate({ inputVariant, inputIndex, candidate, candidateIndex }) {
  let baseScore = 0;
  const inputId = normalizeString(inputVariant?.id);
  const inputSku = normalizeString(inputVariant?.sku);
  const inputSignature = buildOptionsSignature(inputVariant?.options_values || {});

  if (inputId && inputId === normalizeString(candidate?.id)) baseScore += 100;
  if (inputSku && inputSku === normalizeString(candidate?.sku)) baseScore += 40;

  const candidateSignature = buildOptionsSignature(candidate?.options_values || {});
  if (inputSignature && inputSignature === candidateSignature) baseScore += 20;
  const indexScore = inputIndex === candidateIndex ? 5 : 0;

  return {
    totalScore: baseScore + indexScore,
    baseScore,
  };
}

export function hasUpstreamCodesPayload(variants = []) {
  return Array.isArray(variants) && variants.some((v) => Array.isArray(v?.upstream_codes));
}

/**
 * 校验请求体内部以及跨商品是否存在活跃 system_code 冲突
 */
export async function assertNoConflictingUpstreamCodes({
  db,
  variants = [],
  excludeProductId = null,
  upstreamRepo = new VariantUpstreamCodeRepository(db),
}) {
  if (!hasUpstreamCodesPayload(variants)) return;

  const activeSystemCodes = [];
  const seenAcrossVariants = new Map();

  for (let vIdx = 0; vIdx < variants.length; vIdx += 1) {
    const list = variants[vIdx]?.upstream_codes;
    if (!Array.isArray(list)) continue;

    const seenInSameVariant = new Set();
    for (const entry of list) {
      if (!entry || entry.status === 'archived') continue;
      const code = cleanRawCodeText(entry.system_code).normalize('NFKC').trim();
      if (!code) continue;
      const normKey = normalizeLookupToken(code);
      if (!normKey || seenInSameVariant.has(normKey)) continue;
      seenInSameVariant.add(normKey);

      if (seenAcrossVariants.has(normKey)) {
        throw new BadRequestError(
          `同一商品不同规格间不能绑定相同的上游系统款号: ${code}`
        );
      }
      seenAcrossVariants.set(normKey, vIdx);
      activeSystemCodes.push(code);
    }
  }

  if (activeSystemCodes.length === 0) return;

  const conflicts = await upstreamRepo.findConflictingSystemCodes(activeSystemCodes, {
    excludeProductId,
  });
  if (conflicts.length > 0) {
    const sampleCodes = [...new Set(conflicts.map((c) => c.system_code))].slice(0, 5).join(', ');
    throw new ConflictError(`系统款号已被其他商品绑定: ${sampleCodes}`);
  }
}

export function resolveVariantUpstreamSyncTasks({ inputVariants = [], persistedVariants = [] }) {
  const tasks = [];
  const unresolved = [];
  const usedVariantIds = new Set();

  for (let inputIndex = 0; inputIndex < inputVariants.length; inputIndex += 1) {
    const inputVariant = inputVariants[inputIndex];
    if (!Array.isArray(inputVariant?.upstream_codes)) continue;

    const candidates = [];
    for (let candidateIndex = 0; candidateIndex < persistedVariants.length; candidateIndex += 1) {
      const candidate = persistedVariants[candidateIndex];
      const candidateId = normalizeString(candidate?.id);
      if (!candidateId || usedVariantIds.has(candidateId)) continue;
      const score = scoreVariantCandidate({
        inputVariant,
        inputIndex,
        candidate,
        candidateIndex,
      });
      if (score.totalScore > 0) {
        candidates.push({ candidate, ...score });
      }
    }

    if (candidates.length === 0) {
      unresolved.push({
        index: inputIndex,
        reason: 'no_match',
        sku: normalizeString(inputVariant?.sku) || null,
        id: normalizeString(inputVariant?.id) || null,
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
        sku: normalizeString(inputVariant?.sku) || null,
        id: normalizeString(inputVariant?.id) || null,
      });
      continue;
    }

    const targetVariantId = normalizeString(best.candidate?.id);
    usedVariantIds.add(targetVariantId);
    tasks.push({
      variantId: targetVariantId,
      upstreamCodes: inputVariant.upstream_codes,
    });
  }

  return { tasks, unresolved };
}

export async function syncCatalogVariantUpstreamCodes({
  db,
  productId,
  inputVariants = [],
  persistedVariants = [],
  upstreamRepo = new VariantUpstreamCodeRepository(db),
}) {
  if (!hasUpstreamCodesPayload(inputVariants)) {
    return false;
  }

  const { tasks, unresolved } = resolveVariantUpstreamSyncTasks({
    inputVariants,
    persistedVariants,
  });

  if (unresolved.length > 0) {
    throw new BadRequestError(
      `Unable to reconcile variant upstream code targets: ${JSON.stringify(unresolved)}`
    );
  }

  if (tasks.length === 0) return false;

  await upstreamRepo.syncForProductVariants(productId, tasks);
  return true;
}
