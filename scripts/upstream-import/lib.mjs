import path from 'node:path';
import {
  cleanProductDisplayName,
  cleanRawCodeText,
  extractCanonicalProductKey,
  hasDirtyNameArtifacts,
  sortUpstreamCodeRecords,
} from '../../shared/utils/upstream-code-normalizer.js';

const SUPPORTED_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
]);

function toPositiveOrZeroNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function normalizeLeadingZeroCode(code) {
  return String(code ?? '')
    .trim()
    .toUpperCase()
    .replace(/([A-Z])0+(\d)/g, '$1$2');
}

/**
 * 从官方图片包目录路径提取法语官方系列字典（如 Ceramiques/Collections/ALX (Alexandre)/... -> ALX: Alexandre）
 *
 * @param {Array<{ relPath: string }>} fileEntries
 * @returns {Map<string, string>}
 */
export function extractCollectionDictionary(fileEntries = []) {
  const dict = new Map();
  const folderRe = /(?:Collections|Parfums)\/([A-Z0-9]{2,6})\s*\(([^)]+)\)/i;
  for (const entry of fileEntries) {
    const normalizedRel = String(entry?.relPath || '').replace(/\\/g, '/');
    const match = normalizedRel.match(folderRe);
    if (match && match[1] && match[2]) {
      dict.set(match[1].trim().toUpperCase(), match[2].trim());
    }
  }
  return dict;
}

/**
 * 根据原厂款号（3位器型码 + 系列码 + 序号，如 TSCALX2 -> ALX）推断官方系列名
 */
export function inferSeriesFromSpu(canonicalSpu, collectionDict = new Map(), rawSeries = '') {
  const existing = String(rawSeries || '').trim();
  if (existing && existing.toUpperCase() !== 'N/A') return existing;
  if (!(collectionDict instanceof Map) || collectionDict.size === 0) return '';

  const upper = String(canonicalSpu || '').trim().toUpperCase();
  if (upper.length >= 6) {
    const mid3 = upper.slice(3, 6);
    if (collectionDict.has(mid3)) {
      return collectionDict.get(mid3) || '';
    }
  }
  return '';
}

/**
 * 从图片文件名主干提取候选原厂款号列表
 * 兼容两套官方图包命名规范：
 * 1. 法国原厂高清图包：
 *    - "BRRLIO1D - [W][2020-09-04]"
 *    - "EDCADV150 - [W][2020-11-12][1-2]"
 *    - "ABJPARB15 [01]"
 *    - "AGENDA2023-02 (Front) - [W][2022-10-17]"
 *    - "PLMGIS1E & ABJPARB25 (allumée)"
 *    - "CRMIMP75-1" / "CRTGRC9_2"
 * 2. 日本官网图包（adv-j_images，更新至 2026）：
 *    - "Alexandre_スーププレート_22cm_ASCALX1_1"
 *    - "ASTIER_de_VILATTE_スウェット_AVR3SWEATADV_M_1"
 *    - "Poilâne_トートバッグ_CABASECRU2-Poil_1"
 *
 * @param {string} stem
 * @returns {{ codes: string[], isCombo: boolean }}
 */
export function extractCodesFromImageStem(stem) {
  const rawStem = String(stem || '').normalize('NFC').trim();
  const codes = new Set();

  // 分支 A：检测日本官网图包命名（多段下划线前缀描述 + 款号 + 末尾 _图序，至少 3 段）
  if (rawStem.includes('_')) {
    const segs = rawStem.split('_').filter(Boolean);
    const hasTrailingShotIdx = segs.length >= 3 && /^\d{1,2}$/.test(segs[segs.length - 1]);
    if (hasTrailingShotIdx) {
      const coreSegs = segs.slice(0, -1);
      const tail = coreSegs[coreSegs.length - 1];
      const prev = coreSegs[coreSegs.length - 2];
      if (
        ['XS', 'S', 'M', 'L', 'XL', 'XXL'].includes(tail) &&
        /^[A-Z]{3,}[A-Za-z0-9-]{1,24}$/.test(prev)
      ) {
        const baseUpper = prev.toUpperCase();
        codes.add(baseUpper);
        codes.add(`${baseUpper}${tail}`);
        codes.add(`${baseUpper}-${tail}`);
      } else if (/^[A-Z]{3,}[A-Za-z0-9-]{1,24}$/.test(tail)) {
        codes.add(tail.toUpperCase());
      }
      if (codes.size > 0) {
        return { codes: [...codes], isCombo: false };
      }
    }
  }

  // 分支 A2：官方专属试用装图（*_TESTER / *_TESTEUR / *_T），仅绑定到对应 T 尾缀试用装款号，不污染正装商品
  const testerMatch = rawStem.match(/^([A-Za-z0-9-]+)_(?:TESTER|TESTEUR|T)$/i);
  if (testerMatch) {
    const baseUpper = testerMatch[1].toUpperCase();
    codes.add(rawStem.toUpperCase());
    codes.add(`${baseUpper}T`);
    // 法语官方 260g 蜡烛试用装部分图名省写了 10 的 0（如 BGENAP1_TESTEUR -> BGENAP10T）
    const candleTesterShort = baseUpper.match(/^BGE([A-Z]{3})1$/);
    if (candleTesterShort) {
      codes.add(`BGE${candleTesterShort[1]}10T`);
    }
    return { codes: [...codes], isCombo: false };
  }

  // 分支 B：法国原厂高清图包及平铺官方图包命名（款号在头部）
  let base = rawStem.replace(/\s*-\s*\[.*$/u, '').trim();
  base = base.replace(/\s*\[\d+\]\s*$/u, '').trim();
  base = base.replace(/\s*\([^)]*\)\s*$/u, '').trim();

  const parts = base
    .split(/\s*&\s*/u)
    .map((p) => p.trim())
    .filter(Boolean);
  const isCombo = parts.length > 1;

  for (const part of parts) {
    const token = (part.split(/\s+/u)[0] || '').trim().toUpperCase();
    if (!token) continue;
    codes.add(token);

    // 仅剥离明确图序/内视图尾缀（如 _1 / _2 / _INTERIEUR），保留 MOUILLETTES_BOITE 等真实下划线款号
    const noUnderscore = token.replace(/(?:_\d{1,2}|_INTERIEUR)$/i, '');
    if (noUnderscore && noUnderscore !== token) codes.add(noUnderscore);

    const noShotSuffix = noUnderscore.replace(/-[1-9]$/i, '');
    if (noShotSuffix && noShotSuffix !== noUnderscore) codes.add(noShotSuffix);
  }

  return { codes: [...codes], isCombo };
}

/**
 * 计算图片主副图排序权重（值越小越优先成为主图 is_primary = 1）
 */
export function computeImageSortRank(fileName) {
  const fn = String(fileName || '').normalize('NFC');
  let rank = 100;

  // 含 & 的多件组合场景图排在单品图后面
  if (fn.includes('&')) rank += 400;

  // 括号修饰状态降权（背面、带盒、点亮态）
  if (/\((?:back|arrière|arriere)\)/iu.test(fn)) rank += 120;
  if (/\((?:with\s*box|boîte|boite|coffret)\)/iu.test(fn)) rank += 150;
  if (/\((?:allum[ée]e?|lit)\)/iu.test(fn)) rank += 90;
  if (/_interieur/iu.test(fn)) rank += 130;
  if (/\(front\)/iu.test(fn)) rank -= 20;

  // 解析 [1-3] / [2-3] 或 [01] / [02] 或 _2 或 -2 序号
  const bracketSeq = fn.match(/\[(\d+)-\d+\]/);
  if (bracketSeq) {
    rank += (Number.parseInt(bracketSeq[1], 10) - 1) * 15;
  } else {
    const singleBracket = fn.match(/\[0*(\d+)\]/);
    if (singleBracket) {
      rank += (Number.parseInt(singleBracket[1], 10) - 1) * 15;
    } else {
      const underscoreSeq = fn.match(/_(\d+)\.[^.]+$/);
      if (underscoreSeq) {
        rank += (Number.parseInt(underscoreSeq[1], 10) - 1) * 15;
      }
    }
  }

  return rank;
}

/**
 * 扫描一个或多个按优先级排列的图片包文件元数据列表：
 * 1. 过滤 ._* / .DS_Store / Thumbs.db 与非图片扩展名
 * 2. 每个图包内部跨 Tout / Collections / Types 镜像目录按文件名去重（同名保留字节数最大的最高清原图）
 * 3. 多图包按 sourcePriority（0=主高清图包，1=补充官网图包）分级补位：
 *    主图包命中时优先采用主图包高清图（避免两套白底图重复挂载），主图包缺图时自动由副图包无缝补齐
 */
export function indexAndMatchImagePack(fileEntries = [], catalog = []) {
  const bySourceAndName = new Map();
  let rawValidImages = 0;
  let rawTotalBytes = 0;

  for (const item of fileEntries) {
    const fileName = path.basename(String(item?.relPath || item?.fileName || ''));
    if (!fileName || fileName.startsWith('._') || fileName === '.DS_Store' || fileName === 'Thumbs.db') {
      continue;
    }
    const ext = path.extname(fileName).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) continue;

    const size = Number(item.size || 0);
    const sourcePriority = Number(item.sourcePriority || 0);
    const sourceLabel = item.sourceLabel || `source_${sourcePriority}`;
    rawValidImages += 1;
    rawTotalBytes += size;

    const dedupeKey = `${sourcePriority}::${fileName.normalize('NFC').toLowerCase()}`;
    const existing = bySourceAndName.get(dedupeKey);
    const preferCurrent =
      !existing ||
      size > existing.size ||
      (size === existing.size && String(item.relPath || '').includes('/Tout/'));

    if (preferCurrent) {
      bySourceAndName.set(dedupeKey, {
        ...item,
        sourcePriority,
        sourceLabel,
        uniqueKey: `${sourcePriority}::${item.relPath}`,
        fileName,
        stem: path.basename(fileName, path.extname(fileName)),
        ext,
        size,
      });
    }
  }

  const dedupedImages = [...bySourceAndName.values()];
  const dedupedBytes = dedupedImages.reduce((sum, img) => sum + img.size, 0);
  const collectionDict = extractCollectionDictionary(fileEntries);

  // 按 sourcePriority 分桶建立索引，确保高优先级图包完整命中时不混入低优先级重复白底图
  const priorityLevels = [...new Set(dedupedImages.map((img) => img.sourcePriority))].sort(
    (a, b) => a - b
  );
  const buckets = new Map();
  for (const level of priorityLevels) {
    buckets.set(level, { exact: new Map(), zeroNorm: new Map() });
  }

  const pushToMap = (map, key, img) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(img);
  };

  for (const img of dedupedImages) {
    const bucket = buckets.get(img.sourcePriority);
    const { codes } = extractCodesFromImageStem(img.stem);
    for (const code of codes) {
      pushToMap(bucket.exact, code, img);
      pushToMap(bucket.zeroNorm, normalizeLeadingZeroCode(code), img);
    }
  }

  const matchedBySpu = new Map();
  const matchedBySourceCount = {};
  const missingItems = [];
  const uniqueMatchedFiles = new Set();

  // CAT-BUG-04：记录目录中所有真实存在的独立 SPU（含去尾短横线形态），
  // 严禁前导零异款对（如 ASPPGG01 vs ASPPGG1）在缺图时通过 allowZeroNorm 跨款误偷对方图片
  const catalogSpuSet = new Set();
  for (const item of catalog) {
    const rawSpu = String(item?.spu || '').trim().toUpperCase();
    if (!rawSpu) continue;
    catalogSpuSet.add(rawSpu);
    const noHyphen = rawSpu.replace(/-+$/, '');
    if (noHyphen) catalogSpuSet.add(noHyphen);
  }

  const findInBuckets = (lookupKeys, allowZeroNorm, selfKeys = lookupKeys) => {
    const selfKeySet = new Set(selfKeys);
    for (const level of priorityLevels) {
      const bucket = buckets.get(level);
      for (const key of lookupKeys) {
        const exactHit = bucket.exact.get(key);
        if (exactHit && exactHit.length > 0) {
          return { candidates: exactHit, source: exactHit[0].sourceLabel };
        }
      }
      if (allowZeroNorm) {
        for (const key of lookupKeys) {
          const zeroNormKey = normalizeLeadingZeroCode(key);
          if (zeroNormKey && !selfKeySet.has(zeroNormKey) && catalogSpuSet.has(zeroNormKey)) {
            continue;
          }
          const zeroHit = bucket.zeroNorm.get(zeroNormKey);
          if (zeroHit && zeroHit.length > 0) {
            const safeZeroHit = zeroHit.filter((img) => {
              const { codes } = extractCodesFromImageStem(img.stem);
              return !codes.some((code) => !selfKeySet.has(code) && catalogSpuSet.has(code));
            });
            if (safeZeroHit.length > 0) {
              return { candidates: safeZeroHit, source: safeZeroHit[0].sourceLabel };
            }
          }
        }
      }
    }
    return { candidates: [], source: null };
  };

  for (const product of catalog) {
    const spu = String(product.spu || '').trim().toUpperCase();
    const isKintsugi = Boolean(product.isStandaloneKintsugi);

    // 第一轮：精确款号 + 清理尾缀短横线（如 PLTALX3- / TSSSRN160-）及非卖品 -FM 标记
    const primaryKeys = [spu];
    const trimmedHyphen = spu.replace(/-+$/, '');
    if (trimmedHyphen && trimmedHyphen !== spu) {
      primaryKeys.push(trimmedHyphen);
    }
    if (!isKintsugi && spu.endsWith('-FM') && spu.length > 5) {
      primaryKeys.push(spu.slice(0, -3));
    }

    let { candidates: chosenCandidates, source: chosenSource } = findInBuckets(
      primaryKeys,
      !isKintsugi
    );

    // 第二轮（严格限定显式「试用装/TESTER」商品）：若三包均无专属 _TESTER/_T 图，再回退到同款正装图
    if (
      chosenCandidates.length === 0 &&
      !isKintsugi &&
      /试用装|TESTER/i.test(String(product.name || ''))
    ) {
      const testerSkuMatch = trimmedHyphen.match(/^([A-Z]{3,}\d+)T$/);
      if (testerSkuMatch) {
        const fallback = findInBuckets([testerSkuMatch[1]], true);
        chosenCandidates = fallback.candidates;
        chosenSource = fallback.source;
      }
    }

    const uniqueCandidatesMap = new Map();
    for (const img of chosenCandidates) {
      uniqueCandidatesMap.set(img.uniqueKey, img);
    }
    const sorted = [...uniqueCandidatesMap.values()].sort((a, b) => {
      const rankDiff = computeImageSortRank(a.fileName) - computeImageSortRank(b.fileName);
      if (rankDiff !== 0) return rankDiff;
      return a.fileName.localeCompare(b.fileName);
    });

    if (sorted.length > 0) {
      if (chosenSource) {
        matchedBySourceCount[chosenSource] = (matchedBySourceCount[chosenSource] || 0) + 1;
      }
      const formatted = sorted.map((img, idx) => {
        uniqueMatchedFiles.add(img.uniqueKey);
        return {
          relPath: `${img.sourceLabel}/${img.relPath}`,
          absPath: img.absPath || null,
          sourceLabel: img.sourceLabel,
          fileName: img.fileName,
          ext: img.ext,
          size: img.size,
          is_primary: idx === 0 ? 1 : 0,
          sort_order: idx,
        };
      });
      matchedBySpu.set(spu, formatted);
    } else {
      missingItems.push({
        spu,
        name: product.name,
        isStandaloneKintsugi: Boolean(product.isStandaloneKintsugi),
        latestYear: product.latestYear || '',
        category: product.category || '',
        upstreamImageUrls: product.upstreamImageUrls || [],
      });
    }
  }

  return {
    matchedBySpu,
    missingItems,
    collectionDict,
    stats: {
      rawValidImages,
      rawTotalBytes,
      dedupedImages: dedupedImages.length,
      dedupedBytes,
      duplicateCopiesRemoved: rawValidImages - dedupedImages.length,
      matchedProducts: matchedBySpu.size,
      matchedBySource: matchedBySourceCount,
      unmatchedProducts: missingItems.length,
      uniqueMatchedImagesToUpload: uniqueMatchedFiles.size,
    },
  };
}

/**
 * 将上游导出表原始行列表清洗并归并为唯一商品目录
 *
 * @param {Array<Record<string, any>>} rawRows
 * @param {{ collectionDict?: Map<string, string> }} [options]
 */
export function mergeUpstreamRows(rawRows = [], { collectionDict = new Map() } = {}) {
  const groups = new Map();
  const reviewItems = [];
  const excludedItems = [];

  for (let idx = 0; idx < rawRows.length; idx += 1) {
    const row = rawRows[idx] || {};
    const systemCode = cleanRawCodeText(row['款号'] ?? row.system_code);
    const supplierCode = cleanRawCodeText(row['供应商款号'] ?? row.supplier_code);
    const supplierName = cleanRawCodeText(row['供应商'] ?? row.supplier_name);
    const rawName = cleanRawCodeText(row['品名'] ?? row.name);

    const keyInfo = extractCanonicalProductKey({
      supplierCode,
      systemCode,
      productName: rawName,
      supplierName,
    });

    // 永久业务规则：缺少原厂编码的脏旧记录（如未嵌入原厂码的 P21 临时号、供应商款号误填内部系统款号 LS*/AST* 或为空）
    // 一律剔除不入主档，仅输出到 excluded-missing-factory-code.csv 留档审计
    if (keyInfo.missingFactoryCode) {
      excludedItems.push({
        rowNumber: idx + 2,
        systemCode,
        supplierCode,
        supplierName,
        rawName,
        canonicalSpu: keyInfo.canonicalSpu,
        reason: keyInfo.reviewReason || 'missing_factory_code',
      });
      continue;
    }

    const groupKey = keyInfo.isStandaloneKintsugi
      ? `KINTSUGI::${keyInfo.canonicalSpu || systemCode}`
      : `REGULAR::${keyInfo.canonicalSpu}`;

    if (keyInfo.needsManualReview) {
      reviewItems.push({
        rowNumber: idx + 2,
        systemCode,
        supplierCode,
        supplierName,
        rawName,
        canonicalSpu: keyInfo.canonicalSpu,
        reason: keyInfo.reviewReason,
      });
    }

    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        canonicalSpu: keyInfo.canonicalSpu,
        isStandaloneKintsugi: keyInfo.isStandaloneKintsugi,
        rows: [],
      });
    }

    groups.get(groupKey).rows.push({
      rawRow: row,
      systemCode,
      supplierCode,
      supplierName,
      rawName,
      brand: cleanRawCodeText(row['品牌'] ?? row.brand) || 'ASTIER DE VILLATTE',
      categoryMajor: cleanRawCodeText(row['大类'] ?? row.category),
      categoryMinor: cleanRawCodeText(row['小类'] ?? row.subcategory),
      rawSeries: cleanRawCodeText(row['系列'] ?? row.series),
      year: cleanRawCodeText(row['年份'] ?? row.year),
      currency: cleanRawCodeText(row['币种'] ?? row.currency) || 'CNY',
      purchasePrice: toPositiveOrZeroNumber(row['采购价'] ?? row.purchase_price),
      standardPrice: toPositiveOrZeroNumber(row['标准价'] ?? row.standard_price),
      imageUrl: cleanRawCodeText(row['图片链接'] ?? row.image_url),
      availableFlag: cleanRawCodeText(row['可用'] ?? '是') !== '否',
      modifiedTime: Number(row['修改时间'] || 0) || 0,
    });
  }

  const catalog = [];
  let multiCodeProductCount = 0;
  let kintsugiCount = 0;

  for (const group of groups.values()) {
    const spu = group.canonicalSpu;
    if (group.isStandaloneKintsugi) kintsugiCount += 1;

    // 对组内记录排序：可用 -> 年份倒序 -> 修改时间倒序 -> 干净品名优先
    const orderedRows = [...group.rows].sort((a, b) => {
      if (a.availableFlag !== b.availableFlag) return a.availableFlag ? -1 : 1;
      const yDiff = (Number.parseInt(b.year, 10) || 0) - (Number.parseInt(a.year, 10) || 0);
      if (yDiff !== 0) return yDiff;
      const cleanDiff =
        (hasDirtyNameArtifacts(a.rawName) ? 0 : 1) - (hasDirtyNameArtifacts(b.rawName) ? 0 : 1);
      if (cleanDiff !== 0) return cleanDiff;
      return b.modifiedTime - a.modifiedTime;
    });

    // 挑选最佳展示品名：优先无脏后缀的最新年份记录，再做尾巴清洗
    const cleanestRow = orderedRows.find((r) => !hasDirtyNameArtifacts(r.rawName)) || orderedRows[0];
    const cleanName = cleanProductDisplayName(cleanestRow.rawName, spu) || spu;

    const upstreamCodes = sortUpstreamCodeRecords(
      orderedRows.map((r, idx) => ({
        system_code: r.systemCode,
        supplier_code: r.supplierCode || null,
        supplier_name: r.supplierName || null,
        year: r.year || null,
        currency: r.currency || 'CNY',
        purchase_price: r.purchasePrice,
        standard_price: r.standardPrice,
        is_primary: idx === 0,
        sort_order: idx,
        status: r.availableFlag ? 'active' : 'archived',
      }))
    ).map((item, idx) => ({
      ...item,
      is_primary: idx === 0,
      sort_order: idx,
    }));

    if (upstreamCodes.length > 1) {
      multiCodeProductCount += 1;
    }

    const head = orderedRows[0];
    const primaryPrice =
      orderedRows.find((r) => r.standardPrice && r.standardPrice > 0)?.standardPrice ??
      head.standardPrice ??
      0;
    const primaryCost =
      orderedRows.find((r) => r.purchasePrice && r.purchasePrice > 0)?.purchasePrice ?? 0;

    const category = head.categoryMinor || head.categoryMajor || '生活方式';
    const series = group.isStandaloneKintsugi
      ? '金缮作品'
      : inferSeriesFromSpu(spu, collectionDict, head.rawSeries);

    const upstreamImageUrls = [
      ...new Set(orderedRows.map((r) => r.imageUrl).filter(Boolean)),
    ];

    catalog.push({
      spu,
      name: cleanName,
      brand: head.brand,
      category,
      series,
      isStandaloneKintsugi: group.isStandaloneKintsugi,
      latestYear: head.year || null,
      price: primaryPrice,
      cost_price: primaryCost,
      upstreamCodeCount: upstreamCodes.length,
      upstream_codes: upstreamCodes,
      upstreamImageUrls,
    });
  }

  catalog.sort((a, b) => a.spu.localeCompare(b.spu));

  return {
    catalog,
    reviewItems,
    excludedItems,
    stats: {
      inputRows: rawRows.length,
      activeInputRows: rawRows.length - excludedItems.length,
      excludedMissingFactoryCodeCount: excludedItems.length,
      mergedProductsTotal: catalog.length,
      regularProducts: catalog.length - kintsugiCount,
      kintsugiProducts: kintsugiCount,
      multiCodeProducts: multiCodeProductCount,
      needsReviewCount: reviewItems.length,
    },
  };
}
