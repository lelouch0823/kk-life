import { VariantUpstreamCodeRepository } from '../../repositories/VariantUpstreamCodeRepository.js';
import { BadRequestError, ConflictError } from '../../lib/hono/errors.js';
import { cleanRawCodeText, normalizeLookupToken } from '../../../shared/utils/upstream-code-normalizer.js';
import { resolveVariantMatchTasks } from './_shared/variant-matcher.js';

export function hasUpstreamCodesPayload(variants = []) {
  return Array.isArray(variants) && variants.some((v) => Array.isArray(v?.upstream_codes));
}

/**
 * 校验请求体内部以及跨商品/跨变体是否存在活跃 system_code 冲突。
 *
 * CAT-06: 优先按 `excludeVariantIds`（仅排除本次显式更新上游码的目标变体）精准查重，
 * 避免用粗粒度 `excludeProductId` 放行与同商品未修改兄弟变体的码冲突。
 */
export async function assertNoConflictingUpstreamCodes({
  db,
  variants = [],
  excludeProductId = null,
  excludeVariantIds = null,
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

  const hasExplicitVariantExclusion = Array.isArray(excludeVariantIds);
  const queryOptions = hasExplicitVariantExclusion
    ? { excludeVariantIds }
    : { excludeProductId };
  const conflicts = await upstreamRepo.findConflictingSystemCodes(activeSystemCodes, queryOptions);
  if (conflicts.length > 0) {
    const sampleCodes = [...new Set(conflicts.map((c) => c.system_code))].slice(0, 5).join(', ');
    throw new ConflictError(`系统款号已被其他商品或规格绑定: ${sampleCodes}`);
  }
}

export function resolveVariantUpstreamSyncTasks({
  inputVariants = [],
  persistedVariants = [],
  allowIndexFallback = true,
}) {
  return resolveVariantMatchTasks({
    inputVariants,
    persistedVariants,
    hasPayload: (inputVariant) => Array.isArray(inputVariant?.upstream_codes),
    buildTask: (variantId, inputVariant) => ({
      variantId,
      upstreamCodes: inputVariant.upstream_codes,
    }),
    allowIndexFallback,
  });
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
