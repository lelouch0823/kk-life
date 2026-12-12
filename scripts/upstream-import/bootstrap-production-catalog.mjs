#!/usr/bin/env node
/**
 * 正式环境单通道全量建库（Astier de Villatte 商品目录 + 图库）
 *
 * 背景：生产库（kk-life-db）为 0 商品 / 0 文件空库。若依次执行
 * sync-to-cf-wrangler.mjs（基线 1,894 款）+ apply-adv-catalog-governance.mjs（治理），
 * 会产生双倍写入、逐行 products_fts_au 删插与两次 FTS5 全表 rebuild，极易撞穿
 * D1 免费额度（每日 10 万行写入）。
 *
 * 本脚本做法（终态与已核验的“基线 + 治理”流水线逐行等价）：
 * 1. 在内存 SQLite 中依次执行 scripts/init-database.sql → 基线 SQL（复用
 *    sync-to-cf-wrangler.mjs 的 buildD1SqlStatements）→ 治理 SQL（调用
 *    apply-adv-catalog-governance.mjs 的 --dump-sql-only，生产作用域、零远端调用），得到终态；
 * 2. 仅导出终态中相对空库新增的业务行，生成单通道 INSERT OR IGNORE（按外键拓扑排序）。
 *    products / files 的 FTS5 由既有 AFTER INSERT 触发器自动写入，无需 rebuild；
 *    blobs.ref_count 已在终态中按活跃 files 精确计算，无需全表 UPDATE；
 *    软删除 files 与无活跃引用的 blobs 不导出；
 * 3. 在全新内存库按 init-database.sql 回放导出语句，逐表逐行比对 + 业务不变量校验；
 * 4. 远端执行：R2 上传活跃图片（断点续传）→ D1 分块写入（≤80 条/块，断点续传）→ 刷新 KV 代际键。
 *
 * 安全红线：
 * - 默认 --dry-run（仅构建 + 校验 + 输出统计，零远端调用）；
 * - 远端写入必须同时传入 --remote --env production --confirm-remote；
 * - 远端目标库已有商品或文件、且无本脚本断点记录时拒绝执行（防止混写非空库）；
 * - 全程不写 inventory_ledger，新变体库存一律为 0。
 *
 * 用法：
 *   node scripts/upstream-import/bootstrap-production-catalog.mjs                 # dry-run
 *   node scripts/upstream-import/bootstrap-production-catalog.mjs --remote --env production --confirm-remote [--r2-concurrency 16]
 *   预算：--max-estimated-writes <N>（按 D1 计费口径估算，商品边界停止，可断点续跑）
 *   可选：--plan <json> --catalog <json> --images-manifest <json> --sql-dir <dir> --skip-r2 --skip-d1 --skip-kv
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildD1SqlStatements } from './sync-to-cf-wrangler.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..', '..');

const DEFAULT_CATALOG = path.join(ROOT, '.upstream-import-out/merged-catalog.json');
const DEFAULT_MANIFEST = path.join(ROOT, '.upstream-import-out/compressed-images/image-manifest.json');
const STATE_DIR = path.join(ROOT, '.upstream-import-out');
const GOVERNANCE_SCRIPT = path.join(ROOT, 'scripts/upstream-import/apply-adv-catalog-governance.mjs');
const INIT_SQL = path.join(ROOT, 'scripts/init-database.sql');

export function resolvePlanPath(explicitPath, env = process.env) {
  const raw = String(explicitPath || env?.BOOTSTRAP_PLAN_PATH || '').trim();
  if (!raw) {
    throw new Error(
      'Missing governance plan path: pass --plan <path> or set BOOTSTRAP_PLAN_PATH environment variable.'
    );
  }
  return path.resolve(raw);
}

export function isRemoteTargetNonEmpty(remoteCounts = {}) {
  return (
    Number(remoteCounts?.products || 0) > 0 ||
    Number(remoteCounts?.files || 0) > 0 ||
    Number(remoteCounts?.categories || 0) > 0
  );
}

const ENV_BUCKETS = { production: 'kk-life-storage' };
const MAX_STATEMENTS_PER_CHUNK = 80;
const EXPECTED = { categories: 41, activeProducts: 2127 };
const FTS_PROBES = ['宏伟小屋', 'Soup', 'AGENDA2027'];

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

function log(message) {
  process.stderr.write(`[bootstrap-prod] ${message}\n`);
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function createSchemaDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(fs.readFileSync(INIT_SQL, 'utf8'));
  return db;
}

function execEach(db, statements, label) {
  for (let i = 0; i < statements.length; i += 1) {
    try {
      db.exec(statements[i]);
    } catch (error) {
      throw new Error(`${label} statement #${i + 1} failed: ${error.message}\n${statements[i].slice(0, 400)}`);
    }
  }
}

function buildBaselineStatements({ catalogPath, manifestPath, nowMs }) {
  const items = JSON.parse(fs.readFileSync(catalogPath, 'utf8')).items || [];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).entries || {};
  const uniqueEntriesByHash = new Map();
  for (const product of items) {
    for (const img of product.matchedImages || []) {
      const entry = manifest[img.relPath];
      if (entry?.sha256 && !uniqueEntriesByHash.has(entry.sha256)) {
        uniqueEntriesByHash.set(entry.sha256, entry);
      }
    }
  }
  const uniqueEntries = [...uniqueEntriesByHash.values()];
  const { statements } = buildD1SqlStatements({ items, manifest, uniqueEntries, nowMs });
  // 基线末尾的 FTS rebuild 在终态构建中保留无妨（内存库），导出阶段不会携带
  return { statements, uniqueEntries, itemsCount: items.length };
}

function dumpGovernanceStatements({ planPath }) {
  const sqlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-prod-governance-'));
  const result = spawnSync(
    process.execPath,
    [
      GOVERNANCE_SCRIPT,
      '--remote',
      '--env',
      'production',
      '--dry-run',
      '--dump-sql-only',
      '--plan',
      planPath,
      '--sql-dir',
      sqlDir,
    ],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  if (result.status !== 0) {
    throw new Error(`governance --dump-sql-only failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  const summary = JSON.parse(result.stdout);
  if (summary.dryRun !== true || summary.mode !== 'dry-run') {
    throw new Error(`unexpected governance dump mode: ${JSON.stringify(summary).slice(0, 200)}`);
  }
  const files = fs.readdirSync(sqlDir).filter((f) => f.endsWith('.sql')).sort();
  const statements = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(sqlDir, file), 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim()) statements.push(line);
    }
  }
  fs.rmSync(sqlDir, { recursive: true, force: true });
  return { statements, summary };
}

function listBusinessTables(db) {
  const rows = db
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`
    )
    .all();
  const virtual = rows.filter((r) => /^CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql)).map((r) => r.name);
  const shadowPrefixes = virtual.map((name) => `${name}_`);
  return rows
    .map((r) => r.name)
    .filter((name) => !virtual.includes(name))
    .filter((name) => !shadowPrefixes.some((prefix) => name.startsWith(prefix)))
    .filter((name) => name !== 'd1_migrations' && !name.startsWith('_cf_'));
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((c) => c.name);
}

function rowKey(columns, row) {
  return JSON.stringify(columns.map((c) => (typeof row[c] === 'bigint' ? row[c].toString() : row[c])));
}

function topoSortTables(db, tables) {
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const t of tables) {
    for (const fk of db.prepare(`PRAGMA foreign_key_list(${quoteIdent(t)})`).all()) {
      if (fk.table !== t && deps.has(fk.table)) deps.get(t).add(fk.table);
    }
  }
  const ordered = [];
  const visiting = new Set();
  const done = new Set();
  const visit = (t) => {
    if (done.has(t)) return;
    if (visiting.has(t)) throw new Error(`foreign key cycle detected at ${t}`);
    visiting.add(t);
    for (const d of deps.get(t)) visit(d);
    visiting.delete(t);
    done.add(t);
    ordered.push(t);
  };
  [...tables].sort().forEach(visit);
  return ordered;
}

/** 自引用外键（如 categories.parent_id、folders.parent_id）按父先子后排序 */
function orderSelfReferencingRows(db, table, rows) {
  const selfFks = db
    .prepare(`PRAGMA foreign_key_list(${quoteIdent(table)})`)
    .all()
    .filter((fk) => fk.table === table);
  if (selfFks.length === 0) return rows;
  const { from, to } = selfFks[0];
  const pending = [...rows];
  const placed = new Set();
  const present = new Set(rows.map((r) => r[to]));
  const ordered = [];
  while (pending.length > 0) {
    const before = pending.length;
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const parent = pending[i][from];
      if (parent === null || parent === undefined || placed.has(parent) || !present.has(parent)) {
        ordered.push(pending[i]);
        placed.add(pending[i][to]);
        pending.splice(i, 1);
      }
    }
    if (pending.length === before) throw new Error(`self-reference cycle in ${table}`);
  }
  return ordered;
}

function computeExport(finalDb, initDb) {
  const tables = listBusinessTables(finalDb);
  const ordered = topoSortTables(finalDb, tables);
  const activeFileHashes = new Set(
    finalDb
      .prepare(
        `SELECT DISTINCT content_hash FROM files WHERE COALESCE(is_deleted, 0) = 0 AND content_hash IS NOT NULL`
      )
      .all()
      .map((r) => r.content_hash)
  );

  const exportPlan = [];
  const skipped = { softDeletedFiles: 0, orphanBlobs: 0, changedInitRows: [] };
  for (const table of ordered) {
    const columns = tableColumns(finalDb, table);
    const initKeys = new Set(
      initDb.prepare(`SELECT * FROM ${quoteIdent(table)}`).all().map((r) => rowKey(columns, r))
    );
    const finalRows = finalDb.prepare(`SELECT * FROM ${quoteIdent(table)}`).all();
    if (initKeys.size > 0) {
      // init 自带默认行若被流水线改写或删除，INSERT OR IGNORE 无法表达 → 记录并在校验中失败
      const finalKeys = new Set(finalRows.map((r) => rowKey(columns, r)));
      const changed = [...initKeys].filter((k) => !finalKeys.has(k)).length;
      if (changed > 0) skipped.changedInitRows.push({ table, initRows: initKeys.size, changed });
    }
    let rows = finalRows.filter((r) => !initKeys.has(rowKey(columns, r)));
    if (rows.length === 0) continue;
    if (table === 'files') {
      const before = rows.length;
      rows = rows.filter((r) => Number(r.is_deleted || 0) === 0);
      skipped.softDeletedFiles = before - rows.length;
    }
    if (table === 'blobs') {
      const before = rows.length;
      rows = rows.filter((r) => activeFileHashes.has(r.content_hash));
      skipped.orphanBlobs = before - rows.length;
    }
    if (table === 'variant_images') {
      // 先插主图，避免主图修复触发器产生额外 UPDATE 与 updated_at 漂移
      rows.sort((a, b) => Number(b.is_primary || 0) - Number(a.is_primary || 0));
    }
    rows = orderSelfReferencingRows(finalDb, table, rows);
    exportPlan.push({ table, columns, rows });
  }
  return { exportPlan, skipped };
}

function buildInsertStatements(exportPlan) {
  const statements = [];
  for (const { table, columns, rows } of exportPlan) {
    const colSql = columns.map(quoteIdent).join(', ');
    for (const row of rows) {
      statements.push(
        `INSERT OR IGNORE INTO ${quoteIdent(table)} (${colSql}) VALUES (${columns
          .map((c) => sqlLiteral(row[c]))
          .join(', ')});`
      );
    }
  }
  return statements;
}

const PRODUCT_SCOPED_TABLES = [
  'products',
  'product_variants',
  'inventory_balances',
  'product_categories',
  'product_projection',
  'variant_images',
  'variant_upstream_codes',
];

function insertSql(table, columns, row) {
  return `INSERT OR IGNORE INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')}) VALUES (${columns
    .map((c) => sqlLiteral(row[c]))
    .join(', ')});`;
}

/**
 * 按“全局前置表 → 按商品完整分组”组织语句：
 * 任一商品的 products/variants/balances/categories/projection/images/upstream_codes
 * 始终位于同一分块，写入预算耗尽时在商品边界停止，线上不会出现半截商品。
 */
function buildStatementGroups(exportPlan, writeCostByTable) {
  const byTable = new Map(exportPlan.map((p) => [p.table, p]));
  const groups = [];
  for (const { table, columns, rows } of exportPlan) {
    if (PRODUCT_SCOPED_TABLES.includes(table)) continue;
    for (const row of rows) {
      groups.push({ kind: 'global', table, statements: [insertSql(table, columns, row)], cost: writeCostByTable[table] || 1 });
    }
  }
  const variantToProduct = new Map((byTable.get('product_variants')?.rows || []).map((v) => [v.id, v.product_id]));
  const productOf = (table, row) => {
    if (table === 'products') return row.id;
    if (row.product_id) return row.product_id;
    if (row.variant_id) return variantToProduct.get(row.variant_id);
    return undefined;
  };
  const productGroups = new Map();
  for (const p of byTable.get('products')?.rows || []) {
    productGroups.set(p.id, { kind: 'product', productId: p.id, statements: [], cost: 0 });
  }
  for (const table of PRODUCT_SCOPED_TABLES) {
    const plan = byTable.get(table);
    if (!plan) continue;
    for (const row of plan.rows) {
      const pid = productOf(table, row);
      const group = productGroups.get(pid);
      if (!group) throw new Error(`cannot resolve product for ${table} row ${JSON.stringify(row).slice(0, 120)}`);
      group.statements.push(insertSql(table, plan.columns, row));
      group.cost += writeCostByTable[table] || 1;
    }
  }
  groups.push(...productGroups.values());
  return groups;
}

export function packGroups(groups, maxStatements = MAX_STATEMENTS_PER_CHUNK) {
  const safeMax =
    Number.isInteger(maxStatements) && maxStatements > 0
      ? Math.min(maxStatements, MAX_STATEMENTS_PER_CHUNK)
      : MAX_STATEMENTS_PER_CHUNK;
  const chunks = [];
  let current = { statements: [], cost: 0, products: 0 };

  for (const group of groups) {
    const groupStatements = Array.isArray(group?.statements) ? group.statements : [];
    const groupCost = Number(group?.cost || 0);
    if (groupStatements.length === 0) continue;

    // 保护单个商品语句数超过 MAX_STATEMENTS_PER_CHUNK（80）的情况：
    // 先落盘当前块，再按外键先后顺序拆分为严格 <= safeMax 的连续子块，绝不突破 D1 batch 上限
    if (groupStatements.length > safeMax) {
      if (current.statements.length > 0) {
        chunks.push(current);
        current = { statements: [], cost: 0, products: 0 };
      }
      const totalStmts = groupStatements.length;
      for (let offset = 0; offset < totalStmts; offset += safeMax) {
        const slice = groupStatements.slice(offset, offset + safeMax);
        const isLastSlice = offset + safeMax >= totalStmts;
        chunks.push({
          statements: slice,
          cost: (groupCost * slice.length) / totalStmts,
          products: group.kind === 'product' && isLastSlice ? 1 : 0,
        });
      }
      continue;
    }

    if (current.statements.length > 0 && current.statements.length + groupStatements.length > safeMax) {
      chunks.push(current);
      current = { statements: [], cost: 0, products: 0 };
    }
    current.statements.push(...groupStatements);
    current.cost += groupCost;
    if (group.kind === 'product') current.products += 1;
  }

  if (current.statements.length > 0) chunks.push(current);
  return chunks;
}

/** 按 D1 计费口径估算每表单行写入：1（表）+ 命中的索引数（部分索引按实际命中均摊）+ FTS 影子写入 */
function estimateWriteCostByTable(db, exportPlan) {
  const cost = {};
  for (const { table, rows } of exportPlan) {
    const n = rows.length || 1;
    let writes = n;
    for (const ix of db.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all()) {
      const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(ix.name)?.sql;
      const partial = sql && /\bWHERE\b([\s\S]*)$/i.exec(sql);
      writes += partial
        ? db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(table)} WHERE ${partial[1].replace(/;\s*$/, '')}`).get().c
        : n;
    }
    if (table === 'products' || table === 'files') writes += n * 2; // FTS5 docsize + data 段摊销
    cost[table] = writes / n;
  }
  return cost;
}

function collectInvariants(db) {
  const one = (sql) => db.prepare(sql).get();
  const fts = {};
  for (const probe of FTS_PROBES) {
    fts[probe] = one(
      `SELECT COUNT(*) AS n FROM products_fts WHERE products_fts MATCH '"${probe.replace(/"/g, '""')}"*'`
    ).n;
  }
  return {
    categories: one(`SELECT COUNT(*) AS n FROM categories`).n,
    products: one(`SELECT COUNT(*) AS n FROM products`).n,
    activeProducts: one(`SELECT COUNT(*) AS n FROM product_projection WHERE active_variant_count > 0`).n,
    projectionMismatch: one(`SELECT COUNT(*) AS n FROM products p LEFT JOIN product_projection pp ON pp.product_id = p.id
      WHERE COALESCE(pp.active_variant_count, 0) <> (SELECT COUNT(*) FROM product_variants v WHERE v.product_id = p.id AND v.status = 'active')`).n,
    unclassifiedActive: one(`SELECT COUNT(*) AS n FROM products p JOIN product_projection pp ON pp.product_id = p.id
      WHERE pp.active_variant_count > 0 AND (p.category IS NULL OR TRIM(p.category) = '' OR p.category NOT IN (SELECT name FROM categories))`).n,
    activeWithoutProductCategories: one(`SELECT COUNT(*) AS n FROM products p JOIN product_projection pp ON pp.product_id = p.id
      WHERE pp.active_variant_count > 0 AND NOT EXISTS (SELECT 1 FROM product_categories pc WHERE pc.product_id = p.id)`).n,
    variants: one(`SELECT COUNT(*) AS n FROM product_variants`).n,
    nonZeroInventory: one(`SELECT COUNT(*) AS n FROM inventory_balances WHERE on_hand <> 0 OR reserved <> 0 OR available <> 0`).n,
    nonZeroStockQuantity: one(`SELECT COUNT(*) AS n FROM product_variants WHERE COALESCE(stock_quantity, 0) <> 0`).n,
    variantsWithoutBalance: one(`SELECT COUNT(*) AS n FROM product_variants v WHERE NOT EXISTS (SELECT 1 FROM inventory_balances b WHERE b.variant_id = v.id)`).n,
    ledgerRows: one(`SELECT COUNT(*) AS n FROM inventory_ledger`).n,
    activeFiles: one(`SELECT COUNT(*) AS n FROM files WHERE COALESCE(is_deleted, 0) = 0`).n,
    blobs: one(`SELECT COUNT(*) AS n FROM blobs`).n,
    blobRefMismatch: one(`SELECT COUNT(*) AS n FROM blobs b
      WHERE b.ref_count <> (SELECT COUNT(*) FROM files f WHERE f.content_hash = b.content_hash AND COALESCE(f.is_deleted, 0) = 0)`).n,
    activeFilesWithoutBlob: one(`SELECT COUNT(*) AS n FROM files f WHERE COALESCE(f.is_deleted, 0) = 0 AND f.content_hash IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM blobs b WHERE b.content_hash = f.content_hash)`).n,
    danglingProductImages: one(`SELECT COUNT(*) AS n FROM products p, json_each(COALESCE(p.images, '[]')) j
      WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.id = j.value AND COALESCE(f.is_deleted, 0) = 0)`).n,
    danglingVariantImages: one(`SELECT COUNT(*) AS n FROM variant_images vi
      WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.id = vi.image_id AND COALESCE(f.is_deleted, 0) = 0)`).n,
    filesFtsRows: one(`SELECT COUNT(*) AS n FROM files_fts`).n,
    productsFtsRows: one(`SELECT COUNT(*) AS n FROM products_fts`).n,
    fts,
  };
}

function assertInvariants(inv, label) {
  const failures = [];
  if (inv.categories !== EXPECTED.categories) failures.push(`categories=${inv.categories}`);
  if (inv.activeProducts !== EXPECTED.activeProducts) failures.push(`activeProducts=${inv.activeProducts}`);
  for (const key of [
    'projectionMismatch',
    'unclassifiedActive',
    'activeWithoutProductCategories',
    'nonZeroInventory',
    'nonZeroStockQuantity',
    'variantsWithoutBalance',
    'ledgerRows',
    'blobRefMismatch',
    'activeFilesWithoutBlob',
    'danglingProductImages',
    'danglingVariantImages',
  ]) {
    if (inv[key] !== 0) failures.push(`${key}=${inv[key]}`);
  }
  for (const [probe, n] of Object.entries(inv.fts)) {
    if (!(n > 0)) failures.push(`fts(${probe})=${n}`);
  }
  if (inv.productsFtsRows !== inv.products) failures.push(`productsFtsRows=${inv.productsFtsRows}≠products=${inv.products}`);
  if (failures.length > 0) {
    throw new Error(`${label} invariant check failed: ${failures.join(', ')}`);
  }
}

function replayAndCompare(statements, exportPlan) {
  const replayDb = createSchemaDb();
  const seedDb = createSchemaDb();
  execEach(replayDb, statements, 'replay');
  const mismatches = [];
  for (const { table, columns, rows } of exportPlan) {
    const expected = new Set(rows.map((r) => rowKey(columns, r)));
    for (const seeded of seedDb.prepare(`SELECT * FROM ${quoteIdent(table)}`).all()) {
      expected.add(rowKey(columns, seeded));
    }
    const actualRows = replayDb.prepare(`SELECT * FROM ${quoteIdent(table)}`).all();
    const actual = new Set(actualRows.map((r) => rowKey(columns, r)));
    let missing = 0;
    for (const key of expected) if (!actual.has(key)) missing += 1;
    let extra = 0;
    for (const key of actual) if (!expected.has(key)) extra += 1;
    if (missing || extra) mismatches.push({ table, expected: expected.size, actual: actual.size, missing, extra });
  }
  const invariants = collectInvariants(replayDb);
  const writeCostByTable = estimateWriteCostByTable(replayDb, exportPlan);
  replayDb.close();
  seedDb.close();
  return { mismatches, invariants, writeCostByTable };
}


function resolveWranglerBin() {
  const localBin = path.join(ROOT, 'node_modules/.bin/wrangler');
  return fs.existsSync(localBin) ? localBin : 'wrangler';
}

function runWrangler(args, { capture = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveWranglerBin(), args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: 'true' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      if (capture) stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`wrangler ${args.slice(0, 4).join(' ')} exited ${code}: ${(stderr || stdout).slice(-800)}`));
    });
  });
}

async function withRetry(fn, retries, label) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      // D1 额度耗尽（7500）属于不可重试错误，立即中止
      if (/code:\s*7500|row write limit/i.test(String(error?.message))) throw error;
      if (attempt < retries) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw new Error(`${label} failed after ${retries} attempts: ${lastError?.message}`);
}

function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

async function remoteScalarCounts(envName) {
  const { stdout } = await runWrangler([
    'd1',
    'execute',
    'DB',
    '--env',
    envName,
    '--remote',
    '--json',
    '--command',
    'SELECT (SELECT COUNT(*) FROM products) AS products, (SELECT COUNT(*) FROM files) AS files, (SELECT COUNT(*) FROM categories) AS categories',
  ]);
  return JSON.parse(stdout)[0].results[0];
}

async function uploadR2({ bucket, objects, envName, concurrency }) {
  const checkpointPath = path.join(STATE_DIR, `bootstrap-r2-${envName}-${bucket}.json`);
  const uploaded = readJson(checkpointPath, {});
  const pending = objects.filter((o) => !uploaded[o.key]);
  log(`R2 ${bucket}: ${objects.length} objects, ${objects.length - pending.length} already uploaded, ${pending.length} pending`);
  let cursor = 0;
  let completed = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const obj = pending[cursor];
      cursor += 1;
      await withRetry(
        () =>
          runWrangler(
            ['r2', 'object', 'put', `${bucket}/${obj.key}`, '--file', obj.path, '--content-type', obj.mimeType, '--remote'],
            { capture: false }
          ),
        4,
        `r2 put ${obj.key}`
      );
      uploaded[obj.key] = true;
      completed += 1;
      if (completed % 50 === 0) writeJson(checkpointPath, uploaded);
      if (completed % 200 === 0 || completed === pending.length) {
        log(`R2 ${bucket}: uploaded ${completed}/${pending.length}`);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
  } finally {
    writeJson(checkpointPath, uploaded);
  }
  return { total: objects.length, newlyUploaded: completed };
}

async function applyD1({ chunks, envName, sqlDir, maxEstimatedWrites }) {
  const checkpointPath = path.join(STATE_DIR, `bootstrap-d1-${envName}.json`);
  const state = readJson(checkpointPath, { applied: {}, rowsWritten: 0 });
  fs.mkdirSync(sqlDir, { recursive: true });
  let rowsWrittenThisRun = 0;
  let estimatedThisRun = 0;
  let productsThisRun = 0;
  let stoppedByBudget = false;
  for (let i = 0; i < chunks.length; i += 1) {
    const name = `prod_chunk_${String(i + 1).padStart(4, '0')}.sql`;
    if (state.applied[name]) continue;
    if (Number.isFinite(maxEstimatedWrites) && estimatedThisRun + chunks[i].cost > maxEstimatedWrites) {
      stoppedByBudget = true;
      log(`D1 ${envName}: estimated-write budget ${maxEstimatedWrites} reached before ${name}; stopping at product boundary (resume later).`);
      break;
    }
    const file = path.join(sqlDir, name);
    fs.writeFileSync(file, `${chunks[i].statements.join('\n')}\n`, 'utf8');
    const { stdout } = await withRetry(
      () => runWrangler(['d1', 'execute', 'DB', '--env', envName, '--remote', '--yes', '--json', '--file', file]),
      3,
      `d1 ${name}`
    );
    let written = 0;
    try {
      const parsed = JSON.parse(stdout);
      for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
        written += Number(entry?.meta?.rows_written || 0);
      }
    } catch {
      // wrangler 输出非 JSON 时不影响写入结果，仅缺失统计
    }
    rowsWrittenThisRun += written;
    estimatedThisRun += chunks[i].cost;
    productsThisRun += chunks[i].products;
    state.applied[name] = true;
    state.rowsWritten = Number(state.rowsWritten || 0) + written;
    writeJson(checkpointPath, state);
    if ((i + 1) % 25 === 0 || i + 1 === chunks.length) {
      log(`D1 ${envName}: chunk ${i + 1}/${chunks.length} applied (rows_written so far ${state.rowsWritten})`);
    }
  }
  const appliedTotal = Object.keys(state.applied).length;
  return {
    chunks: chunks.length,
    appliedTotal,
    complete: appliedTotal === chunks.length,
    stoppedByBudget,
    productsThisRun,
    estimatedWritesThisRun: Math.round(estimatedThisRun),
    rowsWrittenThisRun,
    rowsWrittenTotal: state.rowsWritten,
    checkpointPath,
  };
}

async function bumpKv({ keys, envName, nowMs }) {
  for (const key of keys) {
    await withRetry(
      () => runWrangler(['kv', 'key', 'put', key, String(nowMs), '--binding', 'KV', '--env', envName, '--remote']),
      3,
      `kv ${key}`
    );
  }
  return keys.length;
}

export async function buildProductionBootstrap({
  planPath,
  catalogPath = DEFAULT_CATALOG,
  manifestPath = DEFAULT_MANIFEST,
  nowMs = Date.now(),
} = {}) {
  const resolvedPlanPath = resolvePlanPath(planPath);
  const plan = JSON.parse(fs.readFileSync(resolvedPlanPath, 'utf8'));
  const baseline = buildBaselineStatements({ catalogPath, manifestPath, nowMs });
  const governance = dumpGovernanceStatements({ planPath: resolvedPlanPath });

  const initDb = createSchemaDb();
  const finalDb = createSchemaDb();
  execEach(finalDb, baseline.statements, 'baseline');
  execEach(finalDb, governance.statements, 'governance');
  const finalInvariants = collectInvariants(finalDb);
  assertInvariants(finalInvariants, 'final(in-memory)');

  const { exportPlan, skipped } = computeExport(finalDb, initDb);
  if (skipped.changedInitRows.length > 0) {
    throw new Error(`pipeline modified schema-seeded rows: ${JSON.stringify(skipped.changedInitRows)}`);
  }
  const flatStatements = buildInsertStatements(exportPlan);
  const replay = replayAndCompare(flatStatements, exportPlan);
  if (replay.mismatches.length > 0) {
    throw new Error(`replay mismatch: ${JSON.stringify(replay.mismatches)}`);
  }
  assertInvariants(replay.invariants, 'replay(single-pass)');
  const groups = buildStatementGroups(exportPlan, replay.writeCostByTable);
  const statements = groups.flatMap((g) => g.statements);
  // 按商品分组后的最终顺序再回放一次，确保外键顺序与终态一致
  const groupedReplay = replayAndCompare(statements, exportPlan);
  if (groupedReplay.mismatches.length > 0) {
    throw new Error(`grouped replay mismatch: ${JSON.stringify(groupedReplay.mismatches)}`);
  }
  assertInvariants(groupedReplay.invariants, 'replay(grouped)');
  const chunks = packGroups(groups, MAX_STATEMENTS_PER_CHUNK);
  const estimatedRowsWritten = Math.round(chunks.reduce((s, c) => s + c.cost, 0));

  // 活跃图片 → 本地压缩文件映射（基线 manifest + 治理计划）
  const pathByHash = new Map();
  for (const entry of baseline.uniqueEntries) pathByHash.set(entry.sha256, entry);
  for (const blob of plan.uniqueImageBlobs || []) {
    pathByHash.set(blob.sha256, { compressedPath: blob.compressedPath, mimeType: blob.mimeType });
  }
  const r2Objects = finalDb
    .prepare(
      `SELECT DISTINCT storage_key AS key, content_hash AS hash, mime_type AS mimeType FROM files
       WHERE COALESCE(is_deleted, 0) = 0 AND storage_key IS NOT NULL`
    )
    .all()
    .map((r) => {
      const source = pathByHash.get(r.hash) || pathByHash.get(r.key);
      return { key: r.key, path: source?.compressedPath, mimeType: r.mimeType || source?.mimeType || 'image/webp' };
    });
  const missingLocal = r2Objects.filter((o) => !o.path || !fs.existsSync(o.path));
  if (missingLocal.length > 0) {
    throw new Error(`missing local image files for ${missingLocal.length} R2 objects, e.g. ${missingLocal[0].key}`);
  }

  const rowsByTable = Object.fromEntries(exportPlan.map((p) => [p.table, p.rows.length]));
  finalDb.close();
  initDb.close();

  return {
    plan,
    statements,
    chunks,
    r2Objects,
    stats: {
      baselineItems: baseline.itemsCount,
      baselineStatements: baseline.statements.length,
      governanceStatements: governance.statements.length,
      pipelineStatementsAvoided: baseline.statements.length + governance.statements.length,
      singlePassInsertStatements: statements.length,
      rowsByTable,
      skipped,
      // 估算：每行主表写入 + FTS 影子写入（products/files 各约 1 行 docsize + 若干索引段），不含二级索引
      estimatedRowsWritten,
      productChunks: chunks.filter((c) => c.products > 0).length,
      globalEstimatedRowsWritten: Math.round(chunks.filter((c) => c.products === 0).reduce((s, c) => s + c.cost, 0)),
      r2Objects: r2Objects.length,
      invariants: groupedReplay.invariants,
      writeCostByTable: Object.fromEntries(
        Object.entries(replay.writeCostByTable).map(([k, v]) => [k, Number(v.toFixed(2))])
      ),
    },
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const isRemote = Boolean(args.remote);
  const dryRun = Boolean(args['dry-run']) || !isRemote;
  const envName = String(args.env || '').trim();

  if (isRemote && !dryRun) {
    if (envName !== 'production' || !args['confirm-remote']) {
      log('[SECURITY GUARD] Refusing remote write without explicit --remote --env production --confirm-remote.');
      process.exit(1);
    }
  }

  const nowMs = Date.now();
  const started = Date.now();
  const build = await buildProductionBootstrap({
    planPath: resolvePlanPath(args.plan),
    catalogPath: path.resolve(String(args.catalog || DEFAULT_CATALOG)),
    manifestPath: path.resolve(String(args['images-manifest'] || DEFAULT_MANIFEST)),
    nowMs,
  });
  log(`build + replay validation passed in ${Date.now() - started}ms`);

  const sqlDir = path.resolve(String(args['sql-dir'] || path.join(os.tmpdir(), 'bootstrap-prod-sql')));
  if (dryRun) {
    if (args['dump-sql']) {
      fs.mkdirSync(sqlDir, { recursive: true });
      build.chunks.forEach((c, i) =>
        fs.writeFileSync(path.join(sqlDir, `prod_chunk_${String(i + 1).padStart(4, '0')}.sql`), `${c.statements.join('\n')}\n`)
      );
    }
    console.log(JSON.stringify({ dryRun: true, d1Chunks: build.chunks.length, ...build.stats }, null, 2));
    return;
  }

  const d1Checkpoint = readJson(path.join(STATE_DIR, `bootstrap-d1-${envName}.json`), { applied: {} });
  const resumed = Object.keys(d1Checkpoint.applied || {}).length > 0;
  const remoteBefore = await remoteScalarCounts(envName);
  log(`remote ${envName} before: ${JSON.stringify(remoteBefore)} (resume=${resumed})`);
  if (!resumed && isRemoteTargetNonEmpty(remoteBefore)) {
    log('[SAFETY] Remote target is not empty (products/files/categories > 0) and no bootstrap checkpoint exists; refusing to mix-write.');
    process.exit(1);
  }

  const bucket = String(args.bucket || ENV_BUCKETS[envName]);
  const concurrency = Math.min(Math.max(Number.parseInt(String(args['r2-concurrency'] || '16'), 10) || 16, 1), 24);

  const r2Result = args['skip-r2']
    ? { skipped: true }
    : await uploadR2({ bucket, objects: build.r2Objects, envName, concurrency });
  const maxEstimatedWrites = args['max-estimated-writes'] ? Number(args['max-estimated-writes']) : Infinity;
  const d1Result = args['skip-d1']
    ? { skipped: true }
    : await applyD1({ chunks: build.chunks, envName, sqlDir, maxEstimatedWrites });
  // 仅在 D1 全部写完时刷新 KV 代际键（半程暂停时暂不刷新）
  const kvBumped =
    args['skip-kv'] || (d1Result && d1Result.complete === false)
      ? 0
      : await bumpKv({ keys: build.plan.kvCacheGenerationKeys || [], envName, nowMs });
  const remoteAfter = await remoteScalarCounts(envName);

  console.log(
    JSON.stringify(
      {
        dryRun: false,
        env: envName,
        bucket,
        remoteBefore,
        remoteAfter,
        r2Result,
        d1Result,
        kvBumped,
        durationMs: Date.now() - started,
        stats: build.stats,
      },
      null,
      2
    )
  );
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectExecution) {
  main().catch((error) => {
    console.error('[bootstrap-prod] failed:', error);
    process.exit(1);
  });
}
