#!/usr/bin/env node
/**
 * 修订《AdV_24款调价清单_含库存系统款号_20261211.xlsx》生成脚本
 *
 * 核对四方数据源：
 *   1. 原版调价清单备份（Sheet 1: 调价汇总(24款) + Sheet 2: 库存系统款号明细）
 *   2. 公司 ERP 系统导出表 excel/ADV_PRODUCT_261209(1).xls（表 1）
 *   3. 品牌官方 Sept 09 RRP CNY 表 excel/Astier de Villatte_Sept 09-Complet_Version_RRP_CNY.xlsx（表 2）
 *   4. 本地 D1 SQLite 数据库（当前 41 细类树与 SPU/款号映射真源）
 *
 * 输出：
 *   - Sheet 1: 调价汇总(24款) — 更新二级细类为当前数据库 41 细类树最新名称
 *   - Sheet 2: 库存系统款号明细(逐条查改) — 修正 2 处次款号原价误抄（AST20000115、0P5MU6230），28/28 与表 1 一致
 *   - Sheet 3: 历史次款号老价清查(193条) — 193 条可用=是且 ERP 标价 != 官方 RRP 的历史次款号清单（覆盖 186 个 SPU）
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import readXlsxFile from 'read-excel-file/node';
import writeExcelFile from 'write-excel-file/node';

const DEFAULT_BACKUP_SRC =
  '/Users/bjw/.gemini/antigravity/brain/410fb27b-2112-4690-a329-83593d716ec1/scratch/adv-official-sync-prod/backup/AdV_24款调价清单_原版备份_20261211.xlsx';
const DEFAULT_OUT_XLSX = 'excel/AdV_24款调价清单_含库存系统款号_20261211.xlsx';
const DEFAULT_ERP_XLS = 'excel/ADV_PRODUCT_261209(1).xls';
const DEFAULT_RRP_XLSX = 'excel/Astier de Villatte_Sept 09-Complet_Version_RRP_CNY.xlsx';
const DEFAULT_DB_PATH =
  '.wrangler/state/v3/d1/miniflare-D1DatabaseObject/b488ee6c99dcbf847dba9c253fb1820e19007d27103d4fc978ef0943adbd4e8f.sqlite';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function loadErpXlsRows(xlsPath) {
  const abs = path.resolve(xlsPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`ERP .xls 文件不存在: ${abs}`);
  }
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

function makeHeaderRow(labels) {
  return labels.map((label) => ({
    value: label,
    type: String,
    fontWeight: 'bold',
    backgroundColor: '#1F2937',
    textColor: '#FFFFFF',
    align: 'center',
    alignVertical: 'center',
    height: 24,
  }));
}

function makeDirectionCell(directionText) {
  const text = String(directionText || '');
  if (text.includes('归零')) {
    return {
      value: text,
      type: String,
      fontWeight: 'bold',
      textColor: '#991B1B',
      backgroundColor: '#FEE2E2',
      align: 'center',
    };
  }
  if (text.includes('无需改动')) {
    return {
      value: text,
      type: String,
      textColor: '#374151',
      backgroundColor: '#F3F4F6',
      align: 'center',
    };
  }
  if (text === '上调') {
    return {
      value: text,
      type: String,
      fontWeight: 'bold',
      textColor: '#9A3412',
      backgroundColor: '#FFEDD5',
      align: 'center',
    };
  }
  if (text === '下调') {
    return {
      value: text,
      type: String,
      fontWeight: 'bold',
      textColor: '#065F46',
      backgroundColor: '#D1FAE5',
      align: 'center',
    };
  }
  return { value: text, type: String, align: 'center' };
}

function buildCurrencyCell(value, { bold = false, bg = null } = {}) {
  const cell = {
    value: Number(value),
    type: Number,
    format: '#,##0',
    align: 'right',
  };
  if (bold) cell.fontWeight = 'bold';
  if (bg) cell.backgroundColor = bg;
  return cell;
}

function buildDiffCell(value, { bg = null } = {}) {
  const cell = {
    value: Number(value),
    type: Number,
    format: '+#,##0;-#,##0;0',
    align: 'right',
  };
  if (bg) cell.backgroundColor = bg;
  return cell;
}

function buildPctCell(value, { bg = null } = {}) {
  const cell = {
    value: Number(value),
    type: Number,
    format: '0.0%',
    align: 'right',
  };
  if (bg) cell.backgroundColor = bg;
  return cell;
}

function buildSheet1(rawSheet1, dbCatBySpu) {
  const headers = rawSheet1[0].map((cell) => String(cell ?? '').trim());
  const dataRows = rawSheet1.slice(1).filter((row) => row.some((v) => v !== null && v !== ''));
  if (dataRows.length !== 24) {
    throw new Error(`Sheet 1 行数异常，预期 24，实际 ${dataRows.length}`);
  }

  const output = [makeHeaderRow(headers)];
  let catUpdatedCount = 0;

  for (const row of dataRows) {
    const seq = Number(row[0]);
    const primaryCode = String(row[1] ?? '').trim();
    const allCodes = String(row[2] ?? '').trim();
    const spu = String(row[3] ?? '').trim().toUpperCase();
    const cnName = String(row[4] ?? '').trim();
    const enName = String(row[5] ?? '').trim();
    const oldCat = String(row[6] ?? '').trim();
    const dbCat = dbCatBySpu.get(spu);
    if (!dbCat) {
      throw new Error(`Sheet 1 SPU ${spu} 在本地 DB 中未找到当前分类`);
    }
    if (dbCat !== oldCat) {
      catUpdatedCount += 1;
    }

    const oldPrice = Number(row[7]);
    const targetPrice = Number(row[8]);
    const diff = Number(row[9]);
    const pct = Number(row[10]);
    const direction = String(row[11] ?? '').trim();
    const codeCount = Number(row[12]);

    output.push([
      { value: seq, type: Number, align: 'center' },
      { value: primaryCode, type: String },
      { value: allCodes, type: String },
      { value: spu, type: String },
      { value: cnName, type: String },
      { value: enName, type: String },
      { value: dbCat, type: String, align: 'center' },
      buildCurrencyCell(oldPrice),
      buildCurrencyCell(targetPrice, { bold: true }),
      buildDiffCell(diff),
      buildPctCell(pct),
      makeDirectionCell(direction),
      { value: codeCount, type: Number, align: 'center' },
    ]);
  }

  const columns = [
    { width: 7 },
    { width: 16 },
    { width: 26 },
    { width: 16 },
    { width: 26 },
    { width: 34 },
    { width: 20 },
    { width: 16 },
    { width: 22 },
    { width: 13 },
    { width: 11 },
    { width: 14 },
    { width: 15 },
  ];

  return { data: output, columns, catUpdatedCount };
}

function buildSheet2(rawSheet2, t1ByCode) {
  const headers = rawSheet2[0].map((cell) => String(cell ?? '').trim());
  const dataRows = rawSheet2.slice(1).filter((row) => row.some((v) => v !== null && v !== ''));
  if (dataRows.length !== 28) {
    throw new Error(`Sheet 2 行数异常，预期 28，实际 ${dataRows.length}`);
  }

  const output = [makeHeaderRow(headers)];
  const fixedCodes = [];

  for (const row of dataRows) {
    const seq = Number(row[0]);
    const systemCode = String(row[1] ?? '').trim();
    const codeUpper = systemCode.toUpperCase();
    const spu = String(row[2] ?? '').trim().toUpperCase();
    const isPrimary = String(row[3] ?? '').trim();
    const supplierCode = String(row[4] ?? '').trim();
    const supplier = String(row[5] ?? '').trim();
    const year = String(row[6] ?? '').trim();
    const cnName = String(row[7] ?? '').trim();
    let oldPrice = Number(row[8]);
    const targetPrice = Number(row[9]);
    let diff = Number(row[10]);
    let pct = Number(row[11]);
    let direction = String(row[12] ?? '').trim();
    let remark = row[13] === null || row[13] === undefined ? '' : String(row[13]).trim();

    const erpRow = t1ByCode.get(codeUpper);
    if (!erpRow) {
      throw new Error(`Sheet 2 款号 ${systemCode} 在表 1 ERP 导出中不存在`);
    }
    const erpStdPrice = Number(erpRow['标准价']);
    let highlightBg = null;

    if (codeUpper === 'AST20000115') {
      oldPrice = erpStdPrice;
      diff = targetPrice - oldPrice;
      pct = oldPrice > 0 ? diff / oldPrice : 0;
      direction = diff > 0 ? '上调' : diff < 0 ? '下调' : '无需改动';
      remark = '已核实ERP原价为¥780（原表误抄主款号¥1280），实为上调+¥120';
      highlightBg = '#FEF3C7';
      fixedCodes.push(codeUpper);
    } else if (codeUpper === '0P5MU6230') {
      oldPrice = erpStdPrice;
      diff = targetPrice - oldPrice;
      pct = 0;
      direction = `无需改动(原已¥${oldPrice})`;
      remark = '已核实ERP原价已为¥800（原表误抄主款号¥870），核对确认即可';
      highlightBg = '#FEF3C7';
      fixedCodes.push(codeUpper);
    }

    if (oldPrice !== erpStdPrice) {
      throw new Error(
        `Sheet 2 款号 ${systemCode} 原零售价 (${oldPrice}) 与表 1 ERP 标准价 (${erpStdPrice}) 不一致`
      );
    }

    const rowStyle = highlightBg ? { backgroundColor: highlightBg } : {};
    output.push([
      { value: seq, type: Number, align: 'center', ...rowStyle },
      { value: systemCode, type: String, ...rowStyle },
      { value: spu, type: String, ...rowStyle },
      { value: isPrimary, type: String, align: 'center', ...rowStyle },
      { value: supplierCode, type: String, ...rowStyle },
      { value: supplier, type: String, ...rowStyle },
      { value: year, type: String, align: 'center', ...rowStyle },
      { value: cnName, type: String, ...rowStyle },
      buildCurrencyCell(oldPrice, { bold: Boolean(highlightBg), bg: highlightBg }),
      buildCurrencyCell(targetPrice, { bold: true, bg: highlightBg }),
      buildDiffCell(diff, { bg: highlightBg }),
      buildPctCell(pct, { bg: highlightBg }),
      makeDirectionCell(direction),
      { value: remark || null, type: String, wrap: true, ...rowStyle },
    ]);
  }

  const columns = [
    { width: 7 },
    { width: 24 },
    { width: 16 },
    { width: 12 },
    { width: 22 },
    { width: 24 },
    { width: 8 },
    { width: 26 },
    { width: 16 },
    { width: 22 },
    { width: 13 },
    { width: 11 },
    { width: 20 },
    { width: 48 },
  ];

  return { data: output, columns, fixedCodes };
}

function buildSheet3({ vucs, t1ByCode, t2ByRef, excludedSpus, excludedCodes }) {
  const seenCodes = new Set();
  const candidates = [];

  for (const row of vucs) {
    const systemCode = String(row.system_code ?? '').trim();
    const codeUpper = systemCode.toUpperCase();
    const spu = String(row.spu ?? '').trim().toUpperCase();
    if (!codeUpper || !spu || seenCodes.has(codeUpper)) continue;
    if (excludedCodes.has(codeUpper) || excludedSpus.has(spu)) continue;

    const rrp = t2ByRef.get(spu);
    if (rrp === undefined) continue;
    if (String(row.product_name ?? '').includes('非卖品') && Number(row.main_price) === 0) {
      continue;
    }

    const erpRow = t1ByCode.get(codeUpper);
    if (!erpRow) continue;
    const avail = String(erpRow['可用'] ?? '').trim();
    if (avail !== '是') continue;

    const erpPrice = Number(erpRow['标准价']);
    if (!Number.isFinite(erpPrice) || Math.round(erpPrice) === Math.round(rrp)) continue;

    seenCodes.add(codeUpper);
    const year = String(erpRow['年份'] || row.year || '').trim();
    const diff = rrp - erpPrice;
    const pct = erpPrice > 0 ? diff / erpPrice : 0;

    candidates.push({
      systemCode,
      spu,
      mainPrice: Number(row.main_price),
      supplierCode: String(erpRow['供应商款号'] || row.supplier_code || '').trim(),
      supplierName: String(erpRow['供应商'] || row.supplier_name || '').trim(),
      year,
      productName: String(row.product_name ?? '').trim(),
      category: String(row.category ?? '').trim(),
      erpPrice,
      rrp,
      diff,
      pct,
      direction: diff > 0 ? '上调' : '下调',
      avail,
    });
  }

  candidates.sort((a, b) => {
    const yearCmp = Number(b.year || 0) - Number(a.year || 0);
    if (yearCmp !== 0) return yearCmp;
    const spuCmp = a.spu.localeCompare(b.spu);
    if (spuCmp !== 0) return spuCmp;
    return a.systemCode.localeCompare(b.systemCode);
  });

  const headers = [
    '序号',
    '库存系统款号(system_code)',
    '原厂款号(SPU)',
    '主款号现行价(CNY)',
    '供应商编码(supplier_code)',
    '供应商',
    '年份',
    '商品中文名',
    '二级细类',
    'ERP当前标价(CNY)',
    '官方RRP目标价(CNY)',
    '差额(CNY)',
    '涨跌幅',
    '调价方向',
    'ERP可用状态',
  ];

  const output = [makeHeaderRow(headers)];
  candidates.forEach((item, index) => {
    output.push([
      { value: index + 1, type: Number, align: 'center' },
      { value: item.systemCode, type: String },
      { value: item.spu, type: String },
      buildCurrencyCell(item.mainPrice),
      { value: item.supplierCode, type: String },
      { value: item.supplierName, type: String },
      { value: item.year, type: String, align: 'center' },
      { value: item.productName, type: String },
      { value: item.category, type: String, align: 'center' },
      buildCurrencyCell(item.erpPrice),
      buildCurrencyCell(item.rrp, { bold: true }),
      buildDiffCell(item.diff),
      buildPctCell(item.pct),
      makeDirectionCell(item.direction),
      { value: item.avail, type: String, align: 'center' },
    ]);
  });

  const uniqueSpus = new Set(candidates.map((x) => x.spu)).size;
  const byYear = {};
  for (const item of candidates) {
    byYear[item.year] = (byYear[item.year] || 0) + 1;
  }

  const columns = [
    { width: 7 },
    { width: 24 },
    { width: 16 },
    { width: 18 },
    { width: 22 },
    { width: 22 },
    { width: 8 },
    { width: 28 },
    { width: 14 },
    { width: 18 },
    { width: 18 },
    { width: 13 },
    { width: 11 },
    { width: 12 },
    { width: 13 },
  ];

  return { data: output, columns, count: candidates.length, uniqueSpus, byYear };
}

async function main() {
  const args = parseArgs(process.argv);
  const srcPath = path.resolve(args.src || DEFAULT_BACKUP_SRC);
  const outPath = path.resolve(args.out || DEFAULT_OUT_XLSX);
  const xlsPath = path.resolve(args.xls || DEFAULT_ERP_XLS);
  const rrpPath = path.resolve(args.rrp || DEFAULT_RRP_XLSX);
  const dbPath = path.resolve(args.db || DEFAULT_DB_PATH);

  const srcSheets = await readXlsxFile(srcPath, { getSheets: true });
  const rawSheet1 = srcSheets.find((s) => s.sheet === '调价汇总(24款)')?.data;
  const rawSheet2 = srcSheets.find((s) => s.sheet === '库存系统款号明细(逐条查改)')?.data;
  if (!rawSheet1 || !rawSheet2) {
    throw new Error(`源工作簿缺少目标 Sheet: ${srcPath}`);
  }

  const t1Rows = loadErpXlsRows(xlsPath);
  const t1ByCode = new Map();
  for (const row of t1Rows) {
    const code = String(row['款号'] ?? '').trim().toUpperCase();
    if (code) t1ByCode.set(code, row);
  }

  const t2Sheets = await readXlsxFile(rrpPath, { getSheets: true });
  const t2Rows = t2Sheets[0]?.data || [];
  const t2ByRef = new Map();
  for (const row of t2Rows.slice(1)) {
    const ref = String(row[3] ?? '').trim().toUpperCase();
    const rrp = Number(row[11]);
    if (ref && Number.isFinite(rrp)) {
      t2ByRef.set(ref, rrp);
    }
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const dbCatBySpu = new Map();
  for (const row of db
    .prepare("SELECT UPPER(spu) AS spu, category FROM products WHERE UPPER(brand) = 'ASTIER DE VILLATTE'")
    .all()) {
    dbCatBySpu.set(row.spu, row.category);
  }

  const vucs = db
    .prepare(
      `SELECT vuc.system_code, vuc.supplier_code, vuc.supplier_name, vuc.year, vuc.is_primary,
              p.spu AS spu, p.name AS product_name, p.category AS category, pv.price AS main_price
       FROM variant_upstream_codes vuc
       JOIN products p ON p.id = vuc.product_id
       JOIN product_variants pv ON pv.id = vuc.variant_id
       WHERE UPPER(p.brand) = 'ASTIER DE VILLATTE'`
    )
    .all();
  db.close();

  const excludedSpus = new Set(
    rawSheet1
      .slice(1)
      .map((r) => String(r[3] ?? '').trim().toUpperCase())
      .filter(Boolean)
  );
  const excludedCodes = new Set(
    rawSheet2
      .slice(1)
      .map((r) => String(r[1] ?? '').trim().toUpperCase())
      .filter(Boolean)
  );

  const sheet1 = buildSheet1(rawSheet1, dbCatBySpu);
  const sheet2 = buildSheet2(rawSheet2, t1ByCode);
  const sheet3 = buildSheet3({ vucs, t1ByCode, t2ByRef, excludedSpus, excludedCodes });

  if (sheet3.count !== 193 || sheet3.uniqueSpus !== 186) {
    throw new Error(
      `Sheet 3 清查条数不符预期 (预期 193 条 / 186 SPU，实际 ${sheet3.count} 条 / ${sheet3.uniqueSpus} SPU)`
    );
  }

  await writeExcelFile(
    [
      {
        sheet: '调价汇总(24款)',
        data: sheet1.data,
        columns: sheet1.columns,
        stickyRowsCount: 1,
      },
      {
        sheet: '库存系统款号明细(逐条查改)',
        data: sheet2.data,
        columns: sheet2.columns,
        stickyRowsCount: 1,
      },
      {
        sheet: '历史次款号老价清查(193条)',
        data: sheet3.data,
        columns: sheet3.columns,
        stickyRowsCount: 1,
      },
    ],
    {
      fontFamily: 'PingFang SC',
      fontSize: 11,
    }
  ).toFile(outPath);

  console.log(
    JSON.stringify(
      {
        output: outPath,
        sheet1Rows: sheet1.data.length - 1,
        sheet1CategoryUpdated: sheet1.catUpdatedCount,
        sheet2Rows: sheet2.data.length - 1,
        sheet2FixedCodes: sheet2.fixedCodes,
        sheet3Rows: sheet3.count,
        sheet3UniqueSpus: sheet3.uniqueSpus,
        sheet3ByYear: sheet3.byYear,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
