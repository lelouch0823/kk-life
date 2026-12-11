/**
 * 商品上游款号（系统款号 × 供应商款号）清洗、归一化与检索匹配纯工具函数。
 * 保持纯逻辑，严禁依赖前端框架或 Cloudflare Workers 运行时对象。
 */

const KINTSUGI_SUPPLIER_KEYWORDS = ['杭州半未'];
const KINTSUGI_CODE_SUFFIX_RE = /(?:^|[-_!！])JS(?:\d+|-\d+)?$/i;
const KINTSUGI_NAME_PREFIX_RE = /^金缮作品/u;
const LEGACY_P21_CODE_RE = /^P21\d{8,}/i;
const EMBEDDED_FACTORY_CODE_IN_NAME_RE = /([A-Z]{3,}[A-Z0-9]{2,})\s*[-－]\s*AST\d+/i;
/**
 * 上游 ERP 内部系统款号模式（伯俊系统自动生成，不是品牌原厂编码）：
 * 如 AST20000188、LS23113、0P5MU2040、OP5NU5520、OQ6NU2620、BQ0ADVM005U
 */
export const INTERNAL_SYSTEM_CODE_RE =
  /^(?:AST\d{5,}|LS\d{4,}|(?:0P|OP|OQ)\d[A-Z0-9]{5,}|BQ0[A-Z0-9]+)$/i;

/**
 * 判断编码是否属于上游 ERP 内部系统款号（而非原厂编码）
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isInternalSystemCode(raw) {
  const normalized = cleanRawCodeText(raw).normalize('NFKC').trim().toUpperCase();
  return Boolean(normalized) && INTERNAL_SYSTEM_CODE_RE.test(normalized);
}

/**
 * 经实测上游导出表（伯俊 ERP）验证的人工批次/供应商绕重后缀：
 * - 年份与批次后缀：-22, ！22, !22, -222, -23, ！23, -24, -25, ！25, -26, -27, -1, -2, -OLD, -S
 * - 渠道主体后缀：-DL（北京/上海本源栋梁）, -D
 */
export const UPSTREAM_DIRTY_SUFFIX_RE =
  /[-！!](?:222|22|23|24|25|26|27|1|2|DL|D|OLD|S)$/i;

/**
 * 归一化检索词与索引列：
 * 1. Unicode NFKC 标准化（将全角字母、数字、感叹号等转为半角等价形态）
 * 2. Trim + 转大写
 * 3. 剥离所有空白与常见连接/分隔标点，实现 tscalx2!22 === TSCALX2！22 === TSCALX222
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeLookupToken(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/[\s\-_!！/\\·.,;:|'"`~()[\]{}]+/g, '');
}

/**
 * 规范化原始款号展示文本（保留原始连接符如 -DL / ！22，仅清理首尾空白与控制字符）
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanRawCodeText(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .replace(/\p{Cc}+/gu, '')
    .trim();
}

/**
 * 判定是否为金缮修复孤品（必须保持独立商品，绝不与普通新品合并）
 *
 * @param {{ supplierName?: unknown, supplierCode?: unknown, productName?: unknown }} row
 * @returns {boolean}
 */
export function isStandaloneKintsugiRow(row = {}) {
  const supplierName = String(row.supplierName ?? '').trim();
  const supplierCode = cleanRawCodeText(row.supplierCode).normalize('NFKC').replace(/[-－]+$/u, '');
  const productName = String(row.productName ?? '').trim();

  if (KINTSUGI_SUPPLIER_KEYWORDS.some((kw) => supplierName.includes(kw))) {
    return true;
  }
  if (KINTSUGI_CODE_SUFFIX_RE.test(supplierCode)) {
    return true;
  }
  // CAT-BUG-01：仅品名以「金缮作品」开头才判为金缮修复孤品，严禁因品名中间含「金缮」（如 Sacai 金缮拼贴纹大盘、装饰勺金缮款）误判
  if (KINTSUGI_NAME_PREFIX_RE.test(productName)) {
    return true;
  }
  return false;
}

/**
 * 从单行上游记录提取归并用的原厂真实基础款号（canonicalSpu）
 *
 * @param {{
 *   supplierCode?: unknown,
 *   systemCode?: unknown,
 *   productName?: unknown,
 *   supplierName?: unknown
 * }} row
 * @returns {{
 *   canonicalSpu: string,
 *   isStandaloneKintsugi: boolean,
 *   extractedFromName: boolean,
 *   strippedDirtySuffix: boolean,
 *   missingFactoryCode: boolean,
 *   needsManualReview: boolean,
 *   reviewReason: string | null
 * }}
 */
export function extractCanonicalProductKey(row = {}) {
  const rawSupplierCode = cleanRawCodeText(row.supplierCode);
  const rawSystemCode = cleanRawCodeText(row.systemCode);
  const productName = String(row.productName ?? '').trim();
  const normalizedSupplierCode = rawSupplierCode.normalize('NFKC').trim().toUpperCase();
  const normalizedSystemCode = rawSystemCode.normalize('NFKC').trim().toUpperCase();

  // 规则 1：金缮孤品硬隔离，保留其完整款号独立建档（仅清理末尾孤立短横线）
  if (isStandaloneKintsugiRow(row)) {
    const rawKintsugiSpu = normalizedSupplierCode || normalizedSystemCode;
    const kintsugiSpu = rawKintsugiSpu.replace(/[-－]+$/u, '').trim() || rawKintsugiSpu;
    return {
      canonicalSpu: kintsugiSpu,
      isStandaloneKintsugi: true,
      extractedFromName: false,
      strippedDirtySuffix: kintsugiSpu !== rawKintsugiSpu,
      missingFactoryCode: !kintsugiSpu,
      needsManualReview: !kintsugiSpu,
      reviewReason: kintsugiSpu ? null : 'missing_kintsugi_code',
    };
  }

  // 规则 2：早期 P2109... 临时供应商款号，尝试从品名（如 碗碟ASPCHO5-AST20000065）反提原厂款号；
  // 若品名无原厂款号则标记 missingFactoryCode=true，后续导入流水线永久剔除不入库
  if (LEGACY_P21_CODE_RE.test(normalizedSupplierCode)) {
    const match = productName.normalize('NFKC').toUpperCase().match(EMBEDDED_FACTORY_CODE_IN_NAME_RE);
    if (match && match[1]) {
      return {
        canonicalSpu: match[1].trim().toUpperCase(),
        isStandaloneKintsugi: false,
        extractedFromName: true,
        strippedDirtySuffix: false,
        missingFactoryCode: false,
        needsManualReview: false,
        reviewReason: null,
      };
    }
    const fallback = normalizedSystemCode || normalizedSupplierCode;
    return {
      canonicalSpu: fallback,
      isStandaloneKintsugi: false,
      extractedFromName: false,
      strippedDirtySuffix: false,
      missingFactoryCode: true,
      needsManualReview: true,
      reviewReason: 'legacy_p21_code_without_embedded_spu',
    };
  }

  // 规则 3：缺失供应商原厂款号，或供应商款号列被误填为上游内部系统款号（如 LS23113），
  // 一律标记 missingFactoryCode=true，永久剔除不再入库
  if (!normalizedSupplierCode) {
    return {
      canonicalSpu: normalizedSystemCode,
      isStandaloneKintsugi: false,
      extractedFromName: false,
      strippedDirtySuffix: false,
      missingFactoryCode: true,
      needsManualReview: true,
      reviewReason: normalizedSystemCode ? 'missing_supplier_factory_code' : 'empty_codes',
    };
  }

  // 规则 4：剥离上游人工追加的年份/供应商脏后缀与末尾孤立短横线（CAT-BUG-02，如 TSSSRN160- / PLTALX3-）
  const baseSource = rawSupplierCode.normalize('NFKC').trim().toUpperCase();
  const trimmedSource = baseSource.replace(/[-－]+$/u, '').trim();
  const stripped = trimmedSource
    .replace(UPSTREAM_DIRTY_SUFFIX_RE, '')
    .replace(/[-－]+$/u, '')
    .trim();
  const canonicalSpu = (stripped || trimmedSource || baseSource).normalize('NFKC').toUpperCase();

  if (
    INTERNAL_SYSTEM_CODE_RE.test(canonicalSpu) ||
    (normalizedSystemCode &&
      canonicalSpu === normalizedSystemCode &&
      INTERNAL_SYSTEM_CODE_RE.test(normalizedSupplierCode))
  ) {
    return {
      canonicalSpu,
      isStandaloneKintsugi: false,
      extractedFromName: false,
      strippedDirtySuffix: canonicalSpu !== baseSource.normalize('NFKC').toUpperCase(),
      missingFactoryCode: true,
      needsManualReview: true,
      reviewReason: 'supplier_code_is_internal_system_code',
    };
  }

  return {
    canonicalSpu,
    isStandaloneKintsugi: false,
    extractedFromName: false,
    strippedDirtySuffix: canonicalSpu !== baseSource.normalize('NFKC').toUpperCase(),
    missingFactoryCode: false,
    needsManualReview: false,
    reviewReason: null,
  };
}

/**
 * 清洗上游拼接脏尾巴的商品名称：
 * - "海豚香插！ENCDPH0-25" -> "海豚香插"
 * - "小心形盘-LS24347！CPBCOR1-25" -> "小心形盘"
 * - "碗碟ASPCHO5-AST20000065" -> "碗碟"
 *
 * @param {unknown} rawName
 * @param {string} [canonicalSpu='']
 * @returns {string}
 */
export function cleanProductDisplayName(rawName, canonicalSpu = '') {
  const original = String(rawName ?? '').trim();
  if (!original) return '';

  let cleaned = original
    // 剥离 ！ 或 ! 后面紧跟的英文款号尾巴（如 ！ENCDPH0-25 / !AST20000207）
    .replace(/\s*[！!]\s*[A-Za-z0-9][A-Za-z0-9\-_!！.]*$/u, '')
    // 剥离末尾 -AST20000065 / -LS24347 等上游内部单号尾巴
    .replace(/\s*[-－]\s*(?:AST|LS|OQ|OP|0P)\d[A-Za-z0-9]*$/iu, '')
    // CAT-BUG-03：剥离末尾 -ADV20240501 等批次码尾巴
    .replace(/\s*[-－]\s*ADV\d{6,10}$/iu, '')
    // CAT-BUG-03：剥离香水容量+试用装+款号拼接尾巴，保留「（试用装）」语义供下游试用装识别与展示
    .replace(/\s*[-－]\s*\d+(?:\.\d+)?\s*(?:ml|ML)?\s*(试用装)\s*[-－]\s*[A-Z]{3,}[A-Z0-9.]*$/iu, '（$1）')
    // CAT-BUG-03：剥离末尾重复的香水容量+SPU 脏尾巴（如 -150-EDCGCH150 / -1.5-ECHMNT1.5）
    .replace(/\s*[-－]\s*\d+(?:\.\d+)?\s*(?:ml|ML)?\s*[-－]\s*[A-Z]{3,}[A-Z0-9.]*$/iu, '')
    .trim();

  if (canonicalSpu) {
    const escaped = canonicalSpu.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 剥离末尾直接以 -<canonicalSpu> 结尾的冗余款号尾巴
    cleaned = cleaned.replace(new RegExp(`\\s*[-－]\\s*${escaped}$`, 'iu'), '').trim();
    // 若仅剩 "碗碟ASPCHO5" 这类前缀品名拼原厂款号，剥离末尾原厂款号保留中文主体
    const prefixConcatRe = new RegExp(`^([\\u4e00-\\u9fff][^A-Za-z0-9]*)${escaped}$`, 'iu');
    const m = cleaned.match(prefixConcatRe);
    if (m && m[1] && m[1].trim()) {
      cleaned = m[1].trim();
    }
  }

  return cleaned || original;
}

/**
 * 判断一条品名是否包含上游拼接编码痕迹（用于在多行合一时优先挑选最干净的中文品名）
 *
 * @param {unknown} rawName
 * @returns {boolean}
 */
export function hasDirtyNameArtifacts(rawName) {
  const s = String(rawName ?? '').trim();
  if (!s) return true;
  if (/[！!][A-Za-z0-9]/.test(s)) return true;
  if (/(?:AST|LS)\d{4,}/i.test(s)) return true;
  if (/[-－]ADV\d{6,10}$/i.test(s)) return true;
  if (/[-－]\d+(?:\.\d+)?\s*(?:ml|ML)?(?:试用装)?\s*[-－][A-Z]{3,}[A-Z0-9.]*$/i.test(s)) return true;
  if (/[\u4e00-\u9fff][A-Z]{3,}[A-Z0-9]{2,}/u.test(s)) return true;
  return false;
}

/**
 * 对同一商品下的多组上游款号进行确定性排序：
 * 1. status === 'active' 优先于 'archived'
 * 2. is_primary === 1 / true 置顶
 * 3. 年份数值倒序（2026 -> 2025 -> 2022）
 * 4. sort_order 升序
 * 5. 无脏后缀的原厂款号优先，最后按 system_code 字典序稳定兜底
 *
 * @template {Record<string, any>} T
 * @param {T[]} records
 * @returns {T[]}
 */
export function sortUpstreamCodeRecords(records = []) {
  if (!Array.isArray(records)) return [];
  return [...records].sort((a, b) => {
    const aActive = (a?.status || 'active') === 'active' ? 1 : 0;
    const bActive = (b?.status || 'active') === 'active' ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;

    const aPrimary = a?.is_primary === true || Number(a?.is_primary) === 1 ? 1 : 0;
    const bPrimary = b?.is_primary === true || Number(b?.is_primary) === 1 ? 1 : 0;
    if (aPrimary !== bPrimary) return bPrimary - aPrimary;

    const aYear = Number.parseInt(String(a?.year ?? ''), 10) || 0;
    const bYear = Number.parseInt(String(b?.year ?? ''), 10) || 0;
    if (aYear !== bYear) return bYear - aYear;

    const aOrder = Number.isFinite(Number(a?.sort_order)) ? Number(a.sort_order) : 0;
    const bOrder = Number.isFinite(Number(b?.sort_order)) ? Number(b.sort_order) : 0;
    if (aOrder !== bOrder) return aOrder - bOrder;

    const aClean = !UPSTREAM_DIRTY_SUFFIX_RE.test(String(a?.supplier_code ?? '')) ? 1 : 0;
    const bClean = !UPSTREAM_DIRTY_SUFFIX_RE.test(String(b?.supplier_code ?? '')) ? 1 : 0;
    if (aClean !== bClean) return bClean - aClean;

    return String(a?.system_code ?? '').localeCompare(String(b?.system_code ?? ''));
  });
}

/**
 * 在已排序的上游款号列表中定位用户搜索词命中的记录，并标识是否位于折叠区（index >= 1）
 *
 * @param {Array<Record<string, any>>} sortedRecords
 * @param {unknown} rawQuery
 * @returns {{
 *   id: string | null,
 *   code: string,
 *   field: 'system_code' | 'supplier_code',
 *   index: number,
 *   isFolded: boolean
 * } | null}
 */
export function findMatchedUpstreamCode(sortedRecords = [], rawQuery = '') {
  const queryNorm = normalizeLookupToken(rawQuery);
  if (!queryNorm || !Array.isArray(sortedRecords) || sortedRecords.length === 0) {
    return null;
  }

  // 第一遍优先精确匹配，第二遍前缀/子串包含匹配
  for (const exact of [true, false]) {
    for (let idx = 0; idx < sortedRecords.length; idx += 1) {
      const item = sortedRecords[idx];
      if (!item || (item.status && item.status !== 'active')) continue;

      const sysCode = cleanRawCodeText(item.system_code);
      const sysNorm = item.system_code_norm || normalizeLookupToken(sysCode);
      if (sysNorm && (exact ? sysNorm === queryNorm : sysNorm.includes(queryNorm))) {
        return {
          id: item.id ?? null,
          code: sysCode,
          field: 'system_code',
          index: idx,
          isFolded: idx >= 1,
        };
      }

      const supCode = cleanRawCodeText(item.supplier_code);
      const supNorm = item.supplier_code_norm || normalizeLookupToken(supCode);
      if (supNorm && (exact ? supNorm === queryNorm : supNorm.includes(queryNorm))) {
        return {
          id: item.id ?? null,
          code: supCode,
          field: 'supplier_code',
          index: idx,
          isFolded: idx >= 1,
        };
      }
    }
  }

  return null;
}
