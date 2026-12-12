#!/usr/bin/env node
/**
 * Astier de Villatte 官网商品表全量核对、图片高清转码与本地同步计划生成器（只读源库）
 *
 * 用法：
 *   node scripts/upstream-import/build-adv-official-sync-plan.mjs \
 *     [--excel "/Users/bjw/Downloads/Astier-de-Villatte-Products.xlsx"] \
 *     [--zips-dir "/Users/bjw/Downloads"] \
 *     [--db "<local_d1_sqlite_path>"] \
 *     [--out "<scratch_dir>"]
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import readXlsxFile from 'read-excel-file/node';
import {
  CERAMIC_PRICE_OUTLIER_SKUS,
  LOCAL_WRONG_DIMENSION_FIXES,
  MISLABELED_CNY_AS_EUR_SKUS,
  MULTI_COVER_STATIONERY_SKUS,
  NEW_CATEGORIES,
  NEW_PRODUCT_DEFS,
  OFFICIAL_WRONG_DIMENSION_SKUS,
  REAL_DIMENSION_REVIEW_SKUS,
  SERIES_EXACT_OVERRIDES,
  SERIES_SUBSET_MERGE_FROM,
  SERIES_SUBSET_MERGE_TARGET,
  inferMaterialByCategory,
} from './adv-new-items-map.mjs';

const DEFAULT_EXCEL = '/Users/bjw/Downloads/Astier-de-Villatte-Products.xlsx';
const DEFAULT_ZIPS_DIR = '/Users/bjw/Downloads';
const DEFAULT_DB =
  '/Users/bjw/Code/KK-Image/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/b488ee6c99dcbf847dba9c253fb1820e19007d27103d4fc978ef0943adbd4e8f.sqlite';
const DEFAULT_OUT =
  '/Users/bjw/.gemini/antigravity/brain/410fb27b-2112-4690-a329-83593d716ec1/scratch/adv-official-sync';

const EUR_TO_CNY_RATE = 8.39;

const KV_CACHE_KEYS = [
  'cache:gen:api:manage:products',
  'cache:gen:api:manage:categories',
  'cache:gen:api:sales:products',
  'cache:gen:api:v1:products',
];

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[name] = true;
    } else {
      args[name] = next;
      i += 1;
    }
  }
  return args;
}

function deterministicUuid(seed) {
  const hex = crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function formatNumTrimmed(n) {
  const r = round2(n);
  return Number.isInteger(r) ? String(r) : String(r);
}

/**
 * 将官网 mm 尺寸（支持逗号小数如 133,35 x 133,35 x 0 mm、部分缺失维度）转为标准 cm 文本。
 */
function mmToCmDim(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/\bmm\b/gi, '')
    .trim();
  if (!cleaned) return null;
  const parts = cleaned.split(/\s*[x×]\s*/i);
  const nums = [];
  for (const p of parts) {
    const m = p.match(/(\d+(?:\.\d+)?)/);
    if (!m) continue;
    const val = Number.parseFloat(m[1]);
    if (Number.isFinite(val) && val > 0) {
      nums.push(formatNumTrimmed(val / 10));
    }
  }
  if (nums.length === 0) return null;
  return `${nums.join(' × ')} cm`;
}

function parseWeightGrams(otherFeatures) {
  if (!otherFeatures) return null;
  const m = String(otherFeatures).match(/Weight:\s*(\d+(?:\.\d+)?)/i);
  if (!m) return null;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  return `${formatNumTrimmed(val)}g`;
}

function cleanCollection(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const stripped = s.replace(/^the\s+/i, '').replace(/\s+collection$/i, '').trim();
  return stripped || null;
}

function computeRetailPriceCny(eur, isCeramics) {
  const v = Number(eur);
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v < 10) return Math.max(30, Math.round((v * 10) / 10) * 10);
  if (v <= 30) return Math.round((v * 10) / 10) * 10;
  const step = isCeramics ? 100 : 50;
  return Math.round((v * 10) / step) * step;
}

function cleanOfficialDesc(rawDesc) {
  if (!rawDesc) return '';
  const lines = String(rawDesc)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 1 && /^The\s+.+\s+Collection:?\s*$/i.test(lines[0])) {
    lines.shift();
  }
  return lines.join('\n').trim();
}

function mergeDescriptionIdempotent({ oldDesc, material, series, officialName, officialDesc, isEmptySpec }) {
  const cleanedOfficial = cleanOfficialDesc(officialDesc);
  const current = String(oldDesc || '').trim();
  const isGeneric =
    !current || /^Astier de Villatte 巴黎手工典藏作品。/.test(current);

  let basePrefix = current;
  if (isEmptySpec || isGeneric) {
    const parts = [material || '巴黎手工黑陶 · 经典乳白釉'];
    if (series) parts.push(`Collection: ${series}.`);
    if (officialName) parts.push(`Official Reference: ${officialName}.`);
    basePrefix = parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  if (!cleanedOfficial || cleanedOfficial.length <= 20) {
    return basePrefix;
  }

  const probe = cleanedOfficial.slice(0, 48);
  if (basePrefix.includes(probe)) {
    return basePrefix;
  }
  return `${basePrefix}\n\n${cleanedOfficial}`;
}

function extractCoverLabel(spu, productName) {
  let label = String(productName || '').trim();
  const prefixes = [
    /^Agenda\s+2027\s*/i,
    /^Large\s+Monogramme\s+Notepad\s*/i,
    /^Small\s+Monogramme\s+Notepad\s*/i,
    /^Monogramme\s+Notepad\s*/i,
    /^Medium\s+Notebook\s*/i,
    /^Monogramme\s+Notebook\s*/i,
    /^Wes\s+Anderson\s+Letter\s+Paper\s+Notepad\s*/i,
  ];
  for (const re of prefixes) {
    label = label.replace(re, '').trim();
  }
  // 转换多组括号 "(F:...) (B:...)" -> "F:... / B:..."，单括号 "(Blue)" -> "Blue"
  const groups = [...label.matchAll(/\(([^)]+)\)/g)].map((m) => m[1].trim());
  if (groups.length === 1) {
    label = groups[0];
  } else if (groups.length > 1) {
    label = groups.join(' / ');
  }
  label = label.replace(/\s+/g, ' ').trim();
  if (!label) label = `${spu}`;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function buildOptionsSignature(optionsValues) {
  const entries = Object.entries(optionsValues || {})
    .filter(([k, v]) => String(k).trim() && v !== null && v !== undefined && String(v).trim() !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries(entries));
}

function ensureImagesFromZips({ zipsDir, outDir, webpCacheDir, requiredFileNames }) {
  const zipFiles = fs
    .readdirSync(zipsDir)
    .filter((f) => /^Astier-de-Villatte-Images-part-\d+\.zip$/i.test(f))
    .sort()
    .map((f) => path.join(zipsDir, f));

  if (zipFiles.length === 0) {
    throw new Error(`No Astier-de-Villatte-Images-part-*.zip found in ${zipsDir}`);
  }

  const rawDir = path.join(outDir, 'raw_zip_images');
  const webpDir = path.join(outDir, 'webp_images');
  const manifestPath = path.join(outDir, 'webp_manifest.json');
  const jobsPath = path.join(outDir, 'webp_jobs.json');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(webpDir, { recursive: true });

  const cacheManifestPath = webpCacheDir ? path.join(webpCacheDir, 'webp_manifest.json') : null;
  const cacheManifest =
    cacheManifestPath && fs.existsSync(cacheManifestPath)
      ? JSON.parse(fs.readFileSync(cacheManifestPath, 'utf8'))
      : {};
  const ownManifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : {};
  const prevManifest = { ...cacheManifest, ...ownManifest };

  fs.writeFileSync(
    jobsPath,
    JSON.stringify({
      zipFiles,
      rawDir,
      webpDir,
      requiredFileNames: [...requiredFileNames].sort(),
      prevManifest,
      maxEdge: 1600,
      quality: 82,
    }),
    'utf8'
  );

  const pyScript = `import concurrent.futures, hashlib, json, os, sys, zipfile
from PIL import Image, ImageOps

def convert_one(args):
    fn, raw_dir, webp_name, webp_path, max_edge, quality = args
    raw_path = os.path.join(raw_dir, fn)
    with Image.open(raw_path) as im:
        im = ImageOps.exif_transpose(im)
        if im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info):
            bg = Image.new('RGB', im.size, (255, 255, 255))
            rgba = im.convert('RGBA')
            bg.paste(rgba, mask=rgba.split()[3])
            im = bg
        elif im.mode != 'RGB':
            im = im.convert('RGB')
        w, h = im.size
        if max(w, h) > max_edge:
            im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
        nw, nh = im.size
        im.save(webp_path, format='WEBP', quality=quality, method=4)
    with open(webp_path, 'rb') as f:
        data = f.read()
    sha = hashlib.sha256(data).hexdigest()
    return fn, {
        'rawFileName': fn,
        'webpFileName': webp_name,
        'webpPath': webp_path,
        'sha256': sha,
        'size': len(data),
        'width': nw,
        'height': nh,
        'mimeType': 'image/webp',
    }

def main():
    with open(sys.argv[1], 'r', encoding='utf-8') as f:
        cfg = json.load(f)

    zip_files = cfg['zipFiles']
    raw_dir = cfg['rawDir']
    webp_dir = cfg['webpDir']
    required = set(cfg['requiredFileNames'])
    prev_manifest = cfg.get('prevManifest', {})
    max_edge = int(cfg.get('maxEdge', 1600))
    quality = int(cfg.get('quality', 82))

    zip_index = {}
    for zp in zip_files:
        with zipfile.ZipFile(zp, 'r') as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                bn = os.path.basename(info.filename)
                if bn.lower().endswith(('.jpg', '.jpeg', '.png', '.webp')):
                    zip_index[bn] = (zp, info.filename)

    missing = sorted(fn for fn in required if fn not in zip_index)
    if missing:
        raise RuntimeError(f"Missing {len(missing)} required image(s) in ZIPs: {missing[:10]}")

    manifest = {}
    pending = []
    for fn in sorted(required):
        stem = os.path.splitext(fn)[0]
        webp_name = f"adv2026_{stem}.webp"
        webp_path = os.path.join(webp_dir, webp_name)
        prev = prev_manifest.get(fn)
        prev_webp = prev.get('webpPath') if prev else None
        if prev and prev_webp and os.path.exists(prev_webp) and os.path.getsize(prev_webp) > 0 and prev.get('sha256'):
            manifest[fn] = prev
        else:
            pending.append((fn, zip_index[fn][0], zip_index[fn][1], webp_name, webp_path))

    by_zip = {}
    for item in pending:
        by_zip.setdefault(item[1], []).append(item)

    for zp, items in by_zip.items():
        with zipfile.ZipFile(zp, 'r') as zf:
            for fn, _, member, webp_name, webp_path in items:
                raw_path = os.path.join(raw_dir, fn)
                if not os.path.exists(raw_path) or os.path.getsize(raw_path) == 0:
                    with open(raw_path, 'wb') as out_f:
                        out_f.write(zf.read(member))

    if pending:
        tasks = [(fn, raw_dir, webp_name, webp_path, max_edge, quality) for (fn, _, _, webp_name, webp_path) in pending]
        workers = min(8, os.cpu_count() or 4)
        with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as ex:
            for fn, entry in ex.map(convert_one, tasks, chunksize=16):
                manifest[fn] = entry

    with open(sys.argv[2], 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)

    print(json.dumps({'zipTotalImages': len(zip_index), 'requiredImages': len(required), 'newlyConverted': len(pending), 'cachedReused': len(required) - len(pending)}))

if __name__ == '__main__':
    main()
`;

  const pyPath = path.join(outDir, '_convert_webp.py');
  fs.writeFileSync(pyPath, pyScript, 'utf8');
  const res = execFileSync('python3', [pyPath, jobsPath, manifestPath], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    summary: JSON.parse(res.trim().split('\n').pop()),
    manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
  };
}

function evaluateCostPlan({ dbProducts, upstreamsByVariant, excelBySku }) {
  const costCleanups = [];
  const stats = {
    rule1_invertedFixed: 0,
    rule2_mislabeledCnyFixed: 0,
    rule3_eurConverted: 0,
    rule3_byYear: {},
    rule4_suggestedPurchaseFilled: 0,
    skippedKintsugi: 0,
    skippedLegacyCnyInEur: 0,
  };
  const finalCostByVariantId = new Map();

  for (const p of dbProducts) {
    const spu = String(p.spu || '').trim().toUpperCase();
    const price = Number(p.price || 0);
    const oldCost = Number(p.cost_price || 0);
    const ups = upstreamsByVariant.get(p.variant_id) || [];
    const primaryUp = ups.find((u) => u.is_primary === 1) || ups[0] || null;
    const exRows = excelBySku.get(spu) || [];
    const ex = exRows[0] || null;

    let newCost = oldCost;
    let reason = null;

    const isKintsugi = p.category === '金缮孤品' || spu.includes('-JS');
    if (isKintsugi) {
      stats.skippedKintsugi += 1;
    } else if (oldCost > 0 && price > 0 && oldCost > price) {
      // 规则 1：cost_price > price 成本倒挂低价文具与物料（含本地独有试香纸/配饰）
      const eurUp = ups.find((u) => u.currency === 'EUR' && Number(u.purchase_price) > 0);
      if (eurUp) {
        const candidateCost = round2(Number(eurUp.purchase_price) * EUR_TO_CNY_RATE);
        if (candidateCost < price) {
          newCost = candidateCost;
          reason = `rule1_inverted(${oldCost}->${newCost},eur=${eurUp.purchase_price})`;
          stats.rule1_invertedFixed += 1;
        }
      } else if (ex) {
        throw new Error(`Rule 1 failed: no EUR upstream purchase_price for inverted SKU ${spu}`);
      }
    } else if (MISLABELED_CNY_AS_EUR_SKUS.has(spu) && oldCost > 0) {
      // 规则 2：2 件误标 CNY 的实为 EUR 进价
      newCost = round2(oldCost * EUR_TO_CNY_RATE);
      reason = `rule2_mislabeled_cny(${oldCost}->${newCost})`;
      stats.rule2_mislabeledCnyFixed += 1;
    } else if (primaryUp && primaryUp.currency === 'EUR' && oldCost > 0) {
      // 规则 3：主上游码标为 EUR 的进价清洗
      const yr = String(primaryUp.year || '');
      let shouldConvert = false;
      if (['2025', '2026', '2027'].includes(yr)) {
        if (ex && ex.priceEur > 0) {
          shouldConvert = oldCost < ex.priceEur * 0.85;
        } else if (price > 0) {
          shouldConvert = oldCost / price < 0.2;
        } else {
          shouldConvert = oldCost < 500;
        }
      } else if (['2022', '2023'].includes(yr)) {
        if (ex && ex.priceEur > 0) {
          shouldConvert = oldCost < ex.priceEur * 0.85;
        } else {
          shouldConvert = price > 0 && oldCost / price < 0.2;
        }
      }

      if (shouldConvert) {
        newCost = round2(oldCost * EUR_TO_CNY_RATE);
        reason = `rule3_eur_${yr}(${oldCost}->${newCost})`;
        stats.rule3_eurConverted += 1;
        stats.rule3_byYear[yr] = (stats.rule3_byYear[yr] || 0) + 1;
      } else {
        stats.skippedLegacyCnyInEur += 1;
      }
    }

    let suggestedPurchasePrice = Number(p.suggested_purchase_price || 0);
    let updateSuggested = false;
    if (newCost <= 0 && ex && ex.priceExclTax > 0) {
      suggestedPurchasePrice = round2(ex.priceExclTax * 0.5 * EUR_TO_CNY_RATE);
      updateSuggested = true;
      stats.rule4_suggestedPurchaseFilled += 1;
    }

    // 严格成本守卫断言
    if (ex && price > 0 && newCost >= price) {
      throw new Error(`Cost assertion failed for ${spu}: finalCost=${newCost} >= price=${price} (${reason || 'unchanged'})`);
    }
    if (reason && price > 0 && newCost >= price) {
      throw new Error(`Converted cost assertion failed for ${spu}: finalCost=${newCost} >= price=${price} (${reason})`);
    }

    finalCostByVariantId.set(p.variant_id, { newCost, suggestedPurchasePrice });
    if (reason || updateSuggested) {
      costCleanups.push({
        variantId: p.variant_id,
        spu,
        name: p.name,
        price,
        oldCost,
        newCost,
        updateCost: Boolean(reason),
        suggestedPurchasePrice,
        updateSuggested,
        reason: reason || 'rule4_suggested_only',
      });
    }
  }

  return { costCleanups, finalCostByVariantId, costStats: stats };
}

async function main() {
  const args = parseArgs(process.argv);
  const excelPath = path.resolve(String(args.excel || DEFAULT_EXCEL));
  const zipsDir = path.resolve(String(args['zips-dir'] || DEFAULT_ZIPS_DIR));
  const dbPath = path.resolve(String(args.db || DEFAULT_DB));
  const outDir = path.resolve(String(args.out || DEFAULT_OUT));
  const webpCacheDir = args['webp-cache'] ? path.resolve(String(args['webp-cache'])) : null;
  fs.mkdirSync(outDir, { recursive: true });

  // 1. 读取官网 Excel
  const sheets = await readXlsxFile(excelPath, { getSheets: true });
  const prodSheet = sheets.find((s) => s.sheet.startsWith('Products'));
  if (!prodSheet) throw new Error(`Products sheet not found in ${excelPath}`);

  const excelRows = prodSheet.data.slice(1).map((r) => ({
    sku: String(r[0] ?? '').trim(),
    productId: Number(r[1]),
    name: String(r[2] ?? '').trim(),
    primaryCat: String(r[4] ?? '').trim(),
    secondaryCat: String(r[5] ?? '').trim(),
    collection: String(r[8] ?? '').trim(),
    priceEur: r[9] !== null && r[9] !== '' ? Number(r[9]) : 0,
    priceExclTax: r[11] !== null && r[11] !== '' ? Number(r[11]) : 0,
    availability: String(r[14] ?? '').trim(),
    qty: r[15] !== null && r[15] !== '' ? Number(r[15]) : 0,
    availableForOrder: String(r[16] ?? '').trim(),
    dimensions: String(r[17] ?? '').trim(),
    otherFeatures: String(r[18] ?? '').trim(),
    desc: String(r[21] ?? '').trim(),
    url: String(r[22] ?? '').trim(),
    imageCount: Number(r[23] ?? 0),
    localImages: String(r[24] ?? '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  }));

  const excelBySku = new Map();
  for (const r of excelRows) {
    const k = r.sku.toUpperCase();
    if (!excelBySku.has(k)) excelBySku.set(k, []);
    excelBySku.get(k).push(r);
  }

  // 2. 只读加载本地 D1
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const dbProducts = db
    .prepare(
      `SELECT p.*, v.id AS variant_id, v.sku AS v_sku, v.price, v.cost_price, v.stock_quantity,
              v.image_id, v.status AS v_status, v.supplier_sku, v.moq, v.pack_size, v.order_step,
              v.alert_threshold, v.suggested_purchase_price
       FROM products p
       JOIN product_variants v ON v.product_id = p.id
       WHERE UPPER(p.brand) LIKE '%ASTIER%'`
    )
    .all();

  const upstreamsByVariant = new Map();
  for (const u of db
    .prepare(`SELECT * FROM variant_upstream_codes ORDER BY is_primary DESC, year DESC, sort_order ASC`)
    .all()) {
    if (!upstreamsByVariant.has(u.variant_id)) upstreamsByVariant.set(u.variant_id, []);
    upstreamsByVariant.get(u.variant_id).push(u);
  }

  const existingFilesById = new Map();
  const existingFileByHash = new Map();
  for (const f of db.prepare(`SELECT id, name, size, content_hash, is_deleted FROM files`).all()) {
    existingFilesById.set(f.id, f);
    if (f.content_hash && (!existingFileByHash.has(f.content_hash) || f.is_deleted === 0)) {
      existingFileByHash.set(f.content_hash, f);
    }
  }
  const existingBlobs = new Set(
    db
      .prepare(`SELECT content_hash FROM blobs`)
      .all()
      .map((r) => r.content_hash)
  );
  const existingCategoriesByName = new Map(
    db
      .prepare(`SELECT id, name FROM categories`)
      .all()
      .map((r) => [r.name, r.id])
  );
  db.close();

  const dbBySku = new Map(dbProducts.map((p) => [String(p.spu || '').trim().toUpperCase(), p]));

  // 3. 计算成本清洗方案（先于多变体克隆，确保子变体继承清洗后的成本）
  const { costCleanups, finalCostByVariantId, costStats } = evaluateCostPlan({
    dbProducts,
    upstreamsByVariant,
    excelBySku,
  });

  // 4. 收集需要高清提取与转码的图片文件名
  const requiredImages = new Set();
  for (const [k, rows] of excelBySku.entries()) {
    const p = dbBySku.get(k);
    if (!p || MULTI_COVER_STATIONERY_SKUS.has(k)) {
      for (const r of rows) r.localImages.forEach((fn) => requiredImages.add(fn));
      continue;
    }
    const ex = rows[0];
    let imgs = [];
    try {
      imgs = JSON.parse(p.images || '[]');
    } catch {
      imgs = [];
    }
    const fileObjs = imgs.map((id) => existingFilesById.get(id)).filter((f) => f && f.is_deleted === 0);
    const onlyAdv2026 =
      fileObjs.length > 0 && fileObjs.every((f) => String(f.name || '').startsWith('adv2026_'));
    if (!onlyAdv2026 || fileObjs.length < ex.localImages.length) {
      ex.localImages.forEach((fn) => requiredImages.add(fn));
    }
  }

  const { summary: imageConvertSummary, manifest: imageManifest } = ensureImagesFromZips({
    zipsDir,
    outDir,
    webpCacheDir,
    requiredFileNames: requiredImages,
  });

  // 5. 构建 CAS Blob/File 列表
  const uniqueImageBlobsMap = new Map();
  const resolveFileForRawName = (rawFileName) => {
    const entry = imageManifest[rawFileName];
    if (!entry) throw new Error(`Missing converted image manifest entry: ${rawFileName}`);
    const existing = existingFileByHash.get(entry.sha256);
    if (existing && existing.is_deleted === 0 && existingBlobs.has(entry.sha256)) {
      return { fileId: existing.id, sha256: entry.sha256, reused: true };
    }
    const fileId = deterministicUuid(`file:${entry.sha256}`);
    if (!uniqueImageBlobsMap.has(entry.sha256)) {
      uniqueImageBlobsMap.set(entry.sha256, {
        sha256: entry.sha256,
        fileId,
        fileName: entry.webpFileName,
        webpPath: entry.webpPath,
        size: entry.size,
        width: entry.width,
        height: entry.height,
        mimeType: 'image/webp',
      });
    }
    return { fileId, sha256: entry.sha256, reused: false };
  };

  // 6. 构建 88 件官网新增商品
  const newProducts88 = [];
  for (const [k, rows] of excelBySku.entries()) {
    if (dbBySku.has(k)) continue;
    if (rows.length !== 1) {
      throw new Error(`Unexpected duplicate SKU in unmatched Excel rows: ${k}`);
    }
    const ex = rows[0];
    const def = NEW_PRODUCT_DEFS[k];
    if (!def) {
      throw new Error(`Missing curated definition in NEW_PRODUCT_DEFS for SKU: ${k}`);
    }
    const series = cleanCollection(ex.collection) || def.series || null;
    const dim = def.fixedDimension || mmToCmDim(ex.dimensions);
    const isCeramics = ex.primaryCat === 'Ceramics';
    const price = computeRetailPriceCny(ex.priceEur, isCeramics);
    const suggestedPurchasePrice =
      ex.priceExclTax > 0 ? round2(ex.priceExclTax * 0.5 * EUR_TO_CNY_RATE) : 0;

    const specs = {
      官方原名: ex.name,
      材质工艺: def.material,
      ...(dim ? { 尺寸: dim } : {}),
      '官网参考价(EUR)': ex.priceEur,
      '官网未税价(EUR)': round2(ex.priceExclTax),
      官网ID: ex.productId,
      官网链接: ex.url,
    };
    const weight = parseWeightGrams(ex.otherFeatures);
    if (weight) specs['重量'] = weight;

    const fileIds = [];
    const seenFids = new Set();
    for (const fn of ex.localImages) {
      const { fileId } = resolveFileForRawName(fn);
      if (!seenFids.has(fileId)) {
        seenFids.add(fileId);
        fileIds.push(fileId);
      }
    }

    const description = mergeDescriptionIdempotent({
      oldDesc: '',
      material: def.material,
      series,
      officialName: ex.name,
      officialDesc: ex.desc,
      isEmptySpec: true,
    });

    newProducts88.push({
      spu: k,
      name: def.name,
      minorCategoryName: def.category,
      categoryIds: [def.categoryId],
      series,
      price,
      suggestedPurchasePrice,
      specifications: specs,
      description,
      fileIds,
      eur: ex.priceEur,
      availability: ex.availability,
    });
  }
  if (newProducts88.length !== 88) {
    throw new Error(`Expected 88 new products, got ${newProducts88.length}`);
  }

  // 7. 构建 1,429 件存量商品更新 & 7 个多封面文具多变体升级
  const existingUpdates = [];
  const multiVariantUpgrades = [];
  const reportStats = {
    emptySpecFilled: 0,
    weightFilled: 0,
    seriesFilled: 0,
    seriesUpdated: 0,
    dimFixedLocalError: 0,
    dimKeptOfficialError: 0,
    dimReviewFlagged: 0,
    descEnriched: 0,
    imagesUpgraded: 0,
    imagesAddedExtra: 0,
  };
  const dimReviewList = [];
  const ceramicPriceOutliers = [];
  const zeroPriceBodyCareList = [];

  for (const [k, rows] of excelBySku.entries()) {
    const p = dbBySku.get(k);
    if (!p) continue;
    const ex = rows[0];
    const isMultiCover = MULTI_COVER_STATIONERY_SKUS.has(k);

    let oldSpecs = {};
    try {
      oldSpecs = JSON.parse(p.specifications || '{}');
    } catch {
      oldSpecs = {};
    }
    const isEmptySpec = Object.keys(oldSpecs).filter((key) => oldSpecs[key] !== null && String(oldSpecs[key]).trim() !== '').length === 0;
    const nextSpecs = { ...oldSpecs };

    if (isEmptySpec) {
      reportStats.emptySpecFilled += 1;
      if (!nextSpecs['材质工艺']) {
        nextSpecs['材质工艺'] = inferMaterialByCategory(p.category);
      }
    }

    // 名称 / 分类 / 规格特殊处理
    let nextName = null;
    let nextCategory = null;
    let nextCategoryIds = null;

    if (k === 'PCHDRAWINGS') {
      nextName = 'Lou Doillon《Drawings》画册（配亚麻收纳袋）';
      nextCategory = '艺术画册';
      nextCategoryIds = ['cat_st_book', 'cat_ac_bag'];
      nextSpecs['官方原名'] = 'Drawings, Lou Doillon (with Pouch)';
      nextSpecs['尺寸'] = '31 × 22 × 1.7 cm';
      nextSpecs['材质工艺'] = '艺术画册配 100% 欧洲亚麻拉链收纳袋';
    } else if (k === 'ASPJHN103') {
      // 白名单保护：严禁改 name / 官方原名 / 尺寸
      nextSpecs['官网备注'] = '官网英文站当前标题误标为 Coupelle Cerf-volant cœur，经原图核实为宽边螺旋字母盘，已保留本地名称';
    } else if (!isMultiCover) {
      nextSpecs['官方原名'] = ex.name;
    } else if (!nextSpecs['官方原名']) {
      nextSpecs['官方原名'] = String(ex.name || '').replace(/\s*\([^)]*\)/g, '').trim();
    }

    // 尺寸策略
    if (LOCAL_WRONG_DIMENSION_FIXES[k]) {
      nextSpecs['尺寸'] = LOCAL_WRONG_DIMENSION_FIXES[k];
      reportStats.dimFixedLocalError += 1;
    } else if (REAL_DIMENSION_REVIEW_SKUS.has(k)) {
      const refCm = mmToCmDim(ex.dimensions);
      if (refCm) nextSpecs['官网参考尺寸'] = refCm;
      reportStats.dimReviewFlagged += 1;
      dimReviewList.push({
        sku: k,
        name: p.name,
        localDim: nextSpecs['尺寸'] || '',
        officialRaw: ex.dimensions,
        officialRefCm: refCm || '',
      });
    } else if (OFFICIAL_WRONG_DIMENSION_SKUS.has(k)) {
      reportStats.dimKeptOfficialError += 1;
    } else if (!nextSpecs['尺寸']) {
      const parsedCm = mmToCmDim(ex.dimensions);
      if (parsedCm) nextSpecs['尺寸'] = parsedCm;
    }

    // 重量补充
    const weight = parseWeightGrams(ex.otherFeatures);
    if (weight && !nextSpecs['重量']) {
      nextSpecs['重量'] = weight;
      reportStats.weightFilled += 1;
    }

    // 官网元数据沉淀
    nextSpecs['官网参考价(EUR)'] = ex.priceEur;
    nextSpecs['官网未税价(EUR)'] = round2(ex.priceExclTax);
    nextSpecs['官网ID'] = ex.productId;
    nextSpecs['官网链接'] = ex.url;
    if (isMultiCover) {
      nextSpecs['多款式数量'] = rows.length;
    }
    if (ex.availableForOrder !== 'Yes') {
      nextSpecs['官网状态'] = '暂不可订购';
    }
    if (Number(p.price || 0) <= 0 && ex.priceEur > 0) {
      const sugCny = computeRetailPriceCny(ex.priceEur, ex.primaryCat === 'Ceramics');
      nextSpecs['建议国内参考价(CNY)'] = sugCny;
      zeroPriceBodyCareList.push({
        sku: k,
        name: p.name,
        eur: ex.priceEur,
        suggestedCny: sugCny,
        salesStatus: nextSpecs['销售状态'] || '',
      });
    }

    if (CERAMIC_PRICE_OUTLIER_SKUS.has(k)) {
      ceramicPriceOutliers.push({
        sku: k,
        name: p.name,
        localPriceCny: Number(p.price || 0),
        officialEur: ex.priceEur,
        ratio: round2(Number(p.price || 0) / ex.priceEur),
        suggested10x: computeRetailPriceCny(ex.priceEur, true),
      });
    }

    // 系列纠偏与补齐
    let nextSeries = p.series ? String(p.series).trim() : null;
    const exCol = cleanCollection(ex.collection);
    if (SERIES_EXACT_OVERRIDES[k]) {
      const target = SERIES_EXACT_OVERRIDES[k];
      if (!nextSeries) reportStats.seriesFilled += 1;
      else if (nextSeries !== target) reportStats.seriesUpdated += 1;
      nextSeries = target;
    } else if (
      nextSeries &&
      exCol &&
      SERIES_SUBSET_MERGE_FROM.has(nextSeries) &&
      SERIES_SUBSET_MERGE_TARGET.has(exCol)
    ) {
      nextSeries = exCol;
      reportStats.seriesUpdated += 1;
    } else if (!nextSeries && exCol) {
      nextSeries = exCol;
      reportStats.seriesFilled += 1;
    }

    // 描述提质（7 个多封面选最长正文）
    const bestOfficialDesc = rows.reduce((best, r) => (r.desc.length > best.length ? r.desc : best), ex.desc);
    const nextDescription = mergeDescriptionIdempotent({
      oldDesc: p.description,
      material: nextSpecs['材质工艺'],
      series: nextSeries,
      officialName: nextSpecs['官方原名'] || ex.name,
      officialDesc: bestOfficialDesc,
      isEmptySpec,
    });
    if (nextDescription !== String(p.description || '').trim()) {
      reportStats.descEnriched += 1;
    }

    // 图片更新（单行匹配商品）
    let imageOverrideFileIds = null;
    if (!isMultiCover) {
      let oldFileIds = [];
      try {
        oldFileIds = JSON.parse(p.images || '[]');
      } catch {
        oldFileIds = [];
      }
      const oldValidFileObjs = oldFileIds
        .map((id) => existingFilesById.get(id))
        .filter((f) => f && f.is_deleted === 0);
      const alreadyAllAdv2026 =
        oldValidFileObjs.length > 0 &&
        oldValidFileObjs.every((f) => String(f.name || '').startsWith('adv2026_'));

      if (!alreadyAllAdv2026 || oldValidFileObjs.length < ex.localImages.length) {
        const officialFileIds = [];
        const seen = new Set();
        for (const fn of ex.localImages) {
          const { fileId } = resolveFileForRawName(fn);
          if (!seen.has(fileId)) {
            seen.add(fileId);
            officialFileIds.push(fileId);
          }
        }
        const merged = [...officialFileIds];
        if (oldValidFileObjs.length > officialFileIds.length) {
          for (let idx = 1; idx < oldValidFileObjs.length; idx += 1) {
            const f = oldValidFileObjs[idx];
            if (merged.length >= 8) break;
            if (!seen.has(f.id) && Number(f.size || 0) >= 25 * 1024) {
              seen.add(f.id);
              merged.push(f.id);
            }
          }
        }
        imageOverrideFileIds = merged;
        if (!alreadyAllAdv2026) reportStats.imagesUpgraded += 1;
        if (officialFileIds.length > oldValidFileObjs.length) reportStats.imagesAddedExtra += 1;
      }
    } else {
      // 7 个多封面文具多变体升级
      const dimId = deterministicUuid(`dim:${k}:cover`);
      const usedLabels = new Map();
      const variants = [];
      const primaryCoverImages = [];
      const secondaryCoverImages = [];
      const costInfo = finalCostByVariantId.get(p.variant_id) || {
        newCost: Number(p.cost_price || 0),
        suggestedPurchasePrice: Number(p.suggested_purchase_price || 0),
      };

      rows.forEach((r, idx) => {
        let label = extractCoverLabel(k, r.name);
        const count = usedLabels.get(label) || 0;
        usedLabels.set(label, count + 1);
        if (count > 0) {
          label = `${label} (#${r.productId})`;
        }
        const dimValId = deterministicUuid(`dimval:${k}:${r.productId}`);
        const optionsObj = { [dimId]: label };
        const signature = buildOptionsSignature(optionsObj);
        const coverFileIds = [];
        const seenCoverFids = new Set();
        for (const fn of r.localImages) {
          const { fileId } = resolveFileForRawName(fn);
          if (!seenCoverFids.has(fileId)) {
            seenCoverFids.add(fileId);
            coverFileIds.push(fileId);
          }
        }
        if (coverFileIds[0]) primaryCoverImages.push(coverFileIds[0]);
        for (let i = 1; i < coverFileIds.length; i += 1) secondaryCoverImages.push(coverFileIds[i]);

        variants.push({
          isPrimaryExisting: idx === 0,
          variantId: idx === 0 ? p.variant_id : deterministicUuid(`variant:${k}:${r.productId}`),
          sku: idx === 0 ? k : `${k}-${r.productId}`,
          supplierSku: k,
          price: Number(p.price || 0),
          costPrice: costInfo.newCost,
          suggestedPurchasePrice: costInfo.suggestedPurchasePrice,
          moq: Number(p.moq || 1),
          packSize: Number(p.pack_size || 1),
          orderStep: Number(p.order_step || 1),
          alertThreshold: Number(p.alert_threshold || 5),
          dimValId,
          label,
          sortOrder: idx,
          optionsValuesJson: signature,
          variantSignature: signature,
          fileIds: coverFileIds,
        });
      });

      const allProductFileIds = [];
      const seenProd = new Set();
      for (const fid of [...primaryCoverImages, ...secondaryCoverImages]) {
        if (!seenProd.has(fid)) {
          seenProd.add(fid);
          allProductFileIds.push(fid);
        }
      }
      imageOverrideFileIds = allProductFileIds;
      reportStats.imagesUpgraded += 1;
      reportStats.imagesAddedExtra += 1;

      multiVariantUpgrades.push({
        productId: p.id,
        spu: k,
        name: p.name,
        dimensionId: dimId,
        dimensionName: '封面款式',
        variants,
        allProductFileIds,
      });
    }

    existingUpdates.push({
      spu: k,
      productId: p.id,
      variantId: p.variant_id,
      nextName,
      nextCategory,
      nextCategoryIds,
      nextSeries,
      specifications: nextSpecs,
      description: nextDescription,
      imageOverrideFileIds: isMultiCover ? null : imageOverrideFileIds,
    });
  }

  // 8. 补充检查所有 categoryId 是否有效
  const validCatIds = new Set([
    ...existingCategoriesByName.values(),
    ...NEW_CATEGORIES.map((c) => c.id),
  ]);
  for (const np of newProducts88) {
    for (const cid of np.categoryIds) {
      if (!validCatIds.has(cid)) throw new Error(`Invalid categoryId ${cid} on ${np.spu}`);
    }
  }

  const plan = {
    generatedAt: new Date().toISOString(),
    sourceExcel: excelPath,
    sourceDb: dbPath,
    newCategories: NEW_CATEGORIES,
    uniqueImageBlobs: [...uniqueImageBlobsMap.values()],
    existingUpdates,
    multiVariantUpgrades,
    newProducts88,
    costCleanups,
    kvCacheGenerationKeys: KV_CACHE_KEYS,
    summary: {
      excelRows: excelRows.length,
      excelUniqueSkus: excelBySku.size,
      existingMatchedProducts: existingUpdates.length,
      multiCoverProductsUpgraded: multiVariantUpgrades.length,
      newChildVariantsAdded: multiVariantUpgrades.reduce((s, m) => s + m.variants.length - 1, 0),
      newProducts88: newProducts88.length,
      uniqueNewImageBlobsToUpload: uniqueImageBlobsMap.size,
      imageConvertSummary,
      reportStats,
      costStats,
    },
  };

  const planPath = path.join(outDir, 'adv_official_sync_plan.json');
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');

  // 9. 生成核对审计报告 Markdown
  const reportLines = [
    '# Astier de Villatte 本地数据库官网同步核对报告',
    '',
    `- 生成时间：${plan.generatedAt}`,
    `- 官网数据表：\`${excelPath}\`（1,568 行 / 1,517 唯一 SKU）`,
    `- 本地目标库：\`${dbPath}\``,
    '',
    '## 1. 同步规模汇总',
    `- 匹配存量更新商品：**${existingUpdates.length}** 件（补全空规格 **${reportStats.emptySpecFilled}** 件、重量 **${reportStats.weightFilled}** 件、空系列 **${reportStats.seriesFilled}** 件、系列纠偏/统一 **${reportStats.seriesUpdated}** 件、描述提质 **${reportStats.descEnriched}** 件）`,
    `- 多封面同 SKU 升级多变体：**${multiVariantUpgrades.length}** 件（累计 58 变体，净增 **${plan.summary.newChildVariantsAdded}** 个子变体）`,
    `- 官网新增导入商品：**${newProducts88.length}** 件（新增 3 个二级分类：\`圣诞挂饰\`、\`餐巾桌布\`、\`丝巾方巾\`）`,
    `- 高清图片升级：新转码 WebP **${imageConvertSummary.requiredImages}** 张，去重后新增 blob **${uniqueImageBlobsMap.size}** 个（存量升级 **${reportStats.imagesUpgraded}** 件、增补多图 **${reportStats.imagesAddedExtra}** 件）`,
    `- 成本清洗：倒挂修复 **${costStats.rule1_invertedFixed}** 件、CNY误标EUR折算 **${costStats.rule2_mislabeledCnyFixed}** 件、EUR批发价折算CNY **${costStats.rule3_eurConverted}** 件（保留 49 件历史实际 CNY 与 22 件金缮工费）、补全建议采购价 **${costStats.rule4_suggestedPurchaseFilled}** 件`,
    '',
    '## 2. 《AdV_24款调价清单_含库存系统款号_20261211.xlsx》四方核验结论',
    '- **目标价核验**：24 款中前 23 款目标零售价与本地 DB 及 `Sept 09 RRP` 100% 一致；第 24 款 `SCLCLNA1D`（非卖品底座）本地已归零，与全库非卖品口径一致。',
    '- **整理错误 1（次款号原价误抄）**：Sheet 2 第 3 行 `AST20000115`（`ASCNPT3`）表内原价写 `1280`（下调），实际 `ADV_PRODUCT_261209(1).xls` 原标准价为 **`780`**（实为上调 +120）。',
    '- **整理错误 2（次款号原价误抄）**：Sheet 2 第 6 行 `0P5MU6230`（`ASCROM1`）表内原价写 `870`（下调），实际 ERP 原标准价已是 **`800`**（无需改动）。',
    '- **口径差异**：Sheet 1 二级细类沿用了旧版合并命名（如 `深盘与汤盘`、`平盘与甜品盘`），本地库已按 41 细类树拆分（`汤盘`/`餐盘`/`甜品盘` 等）。',
    '',
    '## 3. 尺寸核对保护与待实物复核清单（16 件）',
    '> 本地已保护 2 件明显误录修正（`PMGBSR200`、`ASCMRG1`），保留 15 件官网错标尺寸与 52 件官网缺维度尺寸；以下 16 件保留本地尺寸并将官网换算值写入 `specifications["官网参考尺寸"]`，建议抽样复核实物：',
    '',
    '| SKU | 商品名 | 本地尺寸 | 官网原始尺寸 | 官网换算参考 |',
    '|---|---|---|---|---|',
    ...dimReviewList.map((d) => `| \`${d.sku}\` | ${d.name} | ${d.localDim} | ${d.officialRaw} | ${d.officialRefCm} |`),
    '',
    '## 4. 核心陶瓷零售价偏差复核清单（10 件，本次不自动调价）',
    '| SKU | 商品名 | 本地售价(CNY) | 官网含税(EUR) | 倍率 | 按10x参考(CNY) |',
    '|---|---|---:|---:|---:|---:|',
    ...ceramicPriceOutliers.map(
      (c) => `| \`${c.sku}\` | ${c.name} | ${c.localPriceCny} | ${c.officialEur} | ${c.ratio}x | ${c.suggested10x} |`
    ),
    '',
    '## 5. 暂不在国内销售但官网正常在售商品（6 件，本地售价仍为 0）',
    '| SKU | 商品名 | 官网含税(EUR) | 建议参考售价(CNY) | 本地销售状态 |',
    '|---|---|---:|---:|---|',
    ...zeroPriceBodyCareList.map(
      (z) => `| \`${z.sku}\` | ${z.name} | ${z.eur} | ${z.suggestedCny} | ${z.salesStatus} |`
    ),
    '',
  ];

  const reportPath = path.join(outDir, 'adv_sync_audit_report.md');
  fs.writeFileSync(reportPath, reportLines.join('\n'), 'utf8');

  console.log(JSON.stringify({ planPath, reportPath, summary: plan.summary }, null, 2));
}

main().catch((err) => {
  console.error('[build-adv-official-sync-plan] failed:', err);
  process.exit(1);
});
