#!/usr/bin/env node
/**
 * Stage 1: 上游导出表（.xls / .xlsx）清洗、多款号商品归一化与图片包干跑配对报告生成器
 *
 * 用法：
 *   node scripts/upstream-import/clean-and-merge.mjs \
 *     --xls "excel/ADV_PRODUCT_261209(1).xls" \
 *     --images "/Volumes/新加卷/B1OCK/ADV/图片包" \
 *     --out ".upstream-import-out"
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readXlsxFile from 'read-excel-file/node';
import { indexAndMatchImagePack, mergeUpstreamRows } from './lib.mjs';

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

async function loadSpreadsheetRows(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Input spreadsheet not found: ${abs}`);
  }
  const ext = path.extname(abs).toLowerCase();

  if (ext === '.xlsx') {
    const matrix = await readXlsxFile(abs);
    if (!matrix || matrix.length < 2) return [];
    const headers = matrix[0].map((h) => String(h ?? '').trim());
    return matrix.slice(1).map((row) => {
      const obj = {};
      headers.forEach((h, idx) => {
        if (h) obj[h] = row[idx] ?? '';
      });
      return obj;
    });
  }

  // 旧版二进制 BIFF8 .xls：通过隔离的 uv + xlrd 读取为 JSON，不引入高危 npm xlsx 依赖
  const pyScript = `
import json, sys, xlrd
wb = xlrd.open_workbook(sys.argv[1])
sh = wb.sheet_by_index(0)
headers = [str(sh.cell_value(0, c)).strip() for c in range(sh.ncols)]
rows = []
for r in range(1, sh.nrows):
    item = {}
    for c, h in enumerate(headers):
        if not h:
            continue
        v = sh.cell_value(r, c)
        if isinstance(v, float) and v.is_integer():
            v = int(v)
        item[h] = v
    rows.append(item)
sys.stdout.write(json.dumps(rows, ensure_ascii=False))
`;
  const stdout = execFileSync('uv', ['run', '--with', 'xlrd', 'python3', '-c', pyScript, abs], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

function scanDirectoryEntries(rootDir, { sourcePriority = 0, sourceLabel = 'primary' } = {}) {
  const entries = [];
  if (!rootDir || !fs.existsSync(rootDir)) return entries;

  const walk = (currentDir) => {
    for (const dirent of fs.readdirSync(currentDir, { withFileTypes: true })) {
      if (dirent.name.startsWith('._') || dirent.name === '.DS_Store') continue;
      const fullPath = path.join(currentDir, dirent.name);
      if (dirent.isDirectory()) {
        walk(fullPath);
      } else if (dirent.isFile()) {
        const stat = fs.statSync(fullPath);
        entries.push({
          absPath: fullPath,
          relPath: path.relative(rootDir, fullPath),
          fileName: dirent.name,
          size: stat.size,
          sourcePriority,
          sourceLabel,
        });
      }
    }
  };

  walk(rootDir);
  return entries;
}

function escapeCsvCell(val) {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function writeCsv(filePath, headers, rows) {
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) => headers.map((h) => escapeCsvCell(r[h])).join(',')),
  ];
  fs.writeFileSync(filePath, `\uFEFF${lines.join('\n')}\n`, 'utf8');
}

async function main() {
  const args = parseArgs(process.argv);
  const xlsPath = args.xls;
  if (!xlsPath) {
    console.error('Usage: node scripts/upstream-import/clean-and-merge.mjs --xls <path> [--images <dir>] [--out <dir>]');
    process.exit(1);
  }

  const outDir = path.resolve(args.out || '.upstream-import-out');
  fs.mkdirSync(outDir, { recursive: true });

  const imageDirs = [
    ...(args.images ? String(args.images).split(',').map((s) => s.trim()).filter(Boolean) : []),
    ...(args['extra-images']
      ? String(args['extra-images']).split(',').map((s) => s.trim()).filter(Boolean)
      : []),
  ];
  const imageEntries = imageDirs.flatMap((dirPath, idx) =>
    scanDirectoryEntries(path.resolve(dirPath), {
      sourcePriority: idx,
      sourceLabel: `pack_${idx + 1}_${path.basename(path.resolve(dirPath))}`,
    })
  );
  // 先跑一次预提取系列字典
  const preliminaryImg = indexAndMatchImagePack(imageEntries, []);
  const rawRows = await loadSpreadsheetRows(xlsPath);
  const merged = mergeUpstreamRows(rawRows, {
    collectionDict: preliminaryImg.collectionDict,
  });

  const imgMatch = indexAndMatchImagePack(imageEntries, merged.catalog);

  // 将匹配到的图片列表挂载到目录对象上供 Stage 2 & Stage 3 直接消费
  const enrichedCatalog = merged.catalog.map((item) => ({
    ...item,
    matchedImages: imgMatch.matchedBySpu.get(item.spu) || [],
  }));

  const catalogOutPath = path.join(outDir, 'merged-catalog.json');
  fs.writeFileSync(
    catalogOutPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        sourceXls: path.basename(xlsPath),
        mergeStats: merged.stats,
        imageStats: args.images ? imgMatch.stats : null,
        items: enrichedCatalog,
      },
      null,
      2
    ),
    'utf8'
  );

  writeCsv(
    path.join(outDir, 'needs-review.csv'),
    ['rowNumber', 'systemCode', 'supplierCode', 'supplierName', 'rawName', 'canonicalSpu', 'reason'],
    merged.reviewItems
  );

  writeCsv(
    path.join(outDir, 'excluded-missing-factory-code.csv'),
    ['rowNumber', 'systemCode', 'supplierCode', 'supplierName', 'rawName', 'canonicalSpu', 'reason'],
    merged.excludedItems
  );

  if (imageDirs.length > 0) {
    writeCsv(
      path.join(outDir, 'missing-images.csv'),
      ['spu', 'name', 'isStandaloneKintsugi', 'latestYear', 'category', 'sampleUpstreamUrl'],
      imgMatch.missingItems.map((m) => ({
        ...m,
        sampleUpstreamUrl: m.upstreamImageUrls[0] || '',
      }))
    );
  }

  const multiSamples = enrichedCatalog
    .filter((c) => c.upstreamCodeCount >= 3)
    .slice(0, 10)
    .map(
      (c) =>
        `- **${c.spu}**（${c.name}，¥${c.price}，配图 ${c.matchedImages.length} 张）：` +
        c.upstream_codes.map((u) => `\`${u.system_code}\` / \`${u.supplier_code || '—'}\` (${u.year || '-'})`).join('；')
    )
    .join('\n');

  const excludedSummary = merged.excludedItems
    .map((e) => `- \`${e.systemCode}\` / \`${e.supplierCode || '—'}\`（${e.rawName}，原因：\`${e.reason}\`）`)
    .join('\n');

  const reportMd = [
    '# 上游商品款号清洗与归一化核对报告',
    '',
    `- **生成时间**：${new Date().toISOString()}`,
    `- **原始行数**：${merged.stats.inputRows}（有效参与归并 ${merged.stats.activeInputRows} 行，永久剔除缺原厂编码 ${merged.stats.excludedMissingFactoryCodeCount} 行）`,
    `- **归一化后商品总数**：${merged.stats.mergedProductsTotal}（普通商品 ${merged.stats.regularProducts} + 独立金缮作品 ${merged.stats.kintsugiProducts}）`,
    `- **拥有多组款号的商品数**：${merged.stats.multiCodeProducts}`,
    `- **已永久剔除（缺少原厂编码）**：${merged.stats.excludedMissingFactoryCodeCount} 行（详见 \`excluded-missing-factory-code.csv\`）`,
    `- **需人工复核行数**：${merged.stats.needsReviewCount}（详见 \`needs-review.csv\`）`,
    ...(args.images
      ? [
          `- **图片包去重**：原始有效图 ${imgMatch.stats.rawValidImages} 张 -> 去重后唯一图 ${imgMatch.stats.dedupedImages} 张（剔除镜像重复 ${imgMatch.stats.duplicateCopiesRemoved} 张）`,
          `- **自动配图命中**：${imgMatch.stats.matchedProducts} 款商品（共需上传 ${imgMatch.stats.uniqueMatchedImagesToUpload} 张主副图），未命中 ${imgMatch.stats.unmatchedProducts} 款（详见 \`missing-images.csv\`）`,
        ]
      : []),
    '',
    '## 已永久剔除记录（缺少原厂编码）',
    '',
    excludedSummary || '_无_',
    '',
    '## 三码及以上归并抽样（前 10 款）',
    '',
    multiSamples || '_无_',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(outDir, 'merge-report.md'), reportMd, 'utf8');

  console.log(JSON.stringify({ mergeStats: merged.stats, imageStats: args.images ? imgMatch.stats : null, outDir }, null, 2));
}

main().catch((err) => {
  console.error('[clean-and-merge] failed:', err);
  process.exit(1);
});
