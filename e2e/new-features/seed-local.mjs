#!/usr/bin/env node
/**
 * 本地全场景种子数据脚本（新功能 E2E/API 验证专用，隔离库幂等可重复执行）
 *
 * 安全红线：
 *   - 必须显式传入环境变量 `ALLOW_DESTRUCTIVE_E2E_SEED=1`（由 `pnpm test:e2e:new-features` 自动注入）；
 *   - 只写入独立持久化目录（默认 `.wrangler/state-e2e`），硬拒绝写入开发者默认 `.wrangler/state`；
 *   - 自动对目标隔离目录执行本地 D1 迁移，不依赖 `.dev.vars`（密码胡椒默认取 e2e-env.mjs）。
 *
 * 用法（推荐）：`pnpm test:e2e:new-features`；或 `ALLOW_DESTRUCTIVE_E2E_SEED=1 node e2e/new-features/seed-local.mjs`。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { hashPassword } from '../../functions/api/utils/id.js';
import { USERS, STORES, IDS, FIELD_KEYS } from './fixtures.mjs';
import {
  PASSWORD_PEPPER,
  PERSIST_DIR,
  ROOT,
  assertIsolatedPersistDir,
  runWrangler,
} from './e2e-env.mjs';

if (process.env.ALLOW_DESTRUCTIVE_E2E_SEED !== '1') {
  throw new Error(
    '拒绝执行破坏性 E2E 种子：必须显式设置 ALLOW_DESTRUCTIVE_E2E_SEED=1。推荐通过 `pnpm test:e2e:new-features` 运行（自动隔离持久化目录）。'
  );
}

assertIsolatedPersistDir(PERSIST_DIR);
process.chdir(ROOT);

const PEPPER = PASSWORD_PEPPER;

const NOW = Date.now();
const DAY = 86400 * 1000;

function q(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function jq(obj) {
  return q(JSON.stringify(obj));
}

function ins(table, row) {
  const cols = Object.keys(row);
  return `INSERT OR REPLACE INTO ${table} (${cols.map((c) => (c === 'key' ? '"key"' : c === 'value' ? '"value"' : c === 'updatedAt' ? '"updatedAt"' : c)).join(', ')}) VALUES (${cols.map((c) => q(row[c])).join(', ')});`;
}

const lines = [];
const push = (s) => lines.push(s);

// ── 清理旧 seed 数据（外键安全顺序） ──
push('PRAGMA foreign_keys = OFF;');
// 运行态业务表全量重置（本脚本为本地 E2E 专用库：清除历次测试建单/确认/重跑产生的订单、预审、Outbox、需求投影与幂等记录）
push('DELETE FROM outbox_consumer_jobs;');
push('DELETE FROM domain_outbox;');
push('DELETE FROM order_line_allocations;');
push('DELETE FROM order_line_reservations;');
push('DELETE FROM order_returns;');
push('DELETE FROM order_shipments;');
push('DELETE FROM order_files;');
push('DELETE FROM payments;');
push('DELETE FROM order_payloads;');
push('DELETE FROM order_timeline;');
push('DELETE FROM preorder_visual_triage_results;');
push('DELETE FROM inventory_events;');
push('DELETE FROM inventory_ledger;');
push('DELETE FROM store_inventory_ledger;');
push('DELETE FROM order_lines;');
push('DELETE FROM orders;');
push('DELETE FROM order_summary_projection;');
push('DELETE FROM variant_demand_projection;');
push('DELETE FROM command_idempotency;');
push("DELETE FROM purchase_order_items WHERE po_id LIKE 'seed-%' OR id LIKE 'seed-%';");
push("DELETE FROM purchase_orders WHERE id LIKE 'seed-%';");
push("DELETE FROM variant_upstream_codes WHERE id LIKE 'seed-%';");
push("DELETE FROM procurement_intel_sources WHERE id LIKE 'seed-%';");
push("DELETE FROM inventory_balances WHERE variant_id LIKE 'seed-%';");
push(
  "DELETE FROM store_inventory_balances WHERE store_id LIKE 'seed-%' OR variant_id LIKE 'seed-%';"
);
push("DELETE FROM product_projection WHERE product_id LIKE 'seed-%';");
push("DELETE FROM product_variants WHERE id LIKE 'seed-%';");
push("DELETE FROM products WHERE id LIKE 'seed-%';");
push("DELETE FROM files WHERE id LIKE 'seed-%';");
// 用户/角色/销售锚点使用 UPSERT 保留行（不删 users，避免级联清空 E2E 会话）
push("DELETE FROM stores WHERE id LIKE 'seed-%';");
push(
  'DELETE FROM SystemSettings WHERE "key" LIKE \'inventory.cross_store%\' OR "key" LIKE \'procurement.default_lead%\';'
);

// ── 门店 ──
for (const s of Object.values(STORES)) {
  push(
    ins('stores', {
      id: s.id,
      code: s.code,
      name: s.name,
      is_active: s.active,
      has_local_inventory: s.localInventory,
      allow_cross_store_inventory_view: s.allowCrossStore,
      share_inventory_to_peers: s.shared,
      sort_order: 0,
      created_at: NOW,
      updated_at: NOW,
    })
  );
}

// ── 系统设置 ──
push(
  ins('SystemSettings', {
    key: FIELD_KEYS.crossStoreVisibility,
    value: 'exact_quantity',
    category: 'inventory',
    description: '测试默认：跨店库存精确可见',
    updatedAt: NOW,
  })
);
push(
  ins('SystemSettings', {
    key: FIELD_KEYS.leadTimeDays,
    value: '7',
    category: 'procurement',
    description: '测试默认采购前置期 7 天',
    updatedAt: NOW,
  })
);

// ── 用户 / 角色 / 销售锚点 ──
for (const u of Object.values(USERS)) {
  const hash = await hashPassword(u.password, PEPPER);
  push(
    `INSERT INTO users (id, username, password_hash, name, role, permissions, created_at, updated_at, token_version, is_active, must_change_password, primary_store_id, is_owner)
     VALUES (${q(u.id)}, ${q(u.username)}, ${q(hash)}, ${q(u.name)}, ${q(u.role)}, ${jq(u.directPermissions || [])}, ${q(NOW)}, ${q(NOW)}, 1, 1, 0, ${q(u.storeId || null)}, 0)
     ON CONFLICT(id) DO UPDATE SET
       username = excluded.username,
       password_hash = excluded.password_hash,
       name = excluded.name,
       role = excluded.role,
       permissions = excluded.permissions,
       updated_at = excluded.updated_at,
       is_active = 1,
       primary_store_id = excluded.primary_store_id,
       is_owner = excluded.is_owner;`
  );
  push(
    `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, granted_by, created_at)
     VALUES (${q('seed-ura-' + u.id)}, ${q(u.id)}, ${q(u.assignment.role)}, ${q(u.assignment.scopeType)}, ${q(u.assignment.scopeId)}, 'seed-script', ${q(NOW)})
     ON CONFLICT(id) DO UPDATE SET
       role = excluded.role,
       scope_type = excluded.scope_type,
       scope_id = excluded.scope_id;`
  );
}

for (const [spId, u, storeLabel] of [
  [USERS.salesSz.salespersonId, USERS.salesSz, '深圳万象城店'],
  [USERS.salesBj.salespersonId, USERS.salesBj, '北京朝阳店'],
]) {
  const spHash = await hashPassword(u.password, PEPPER);
  push(
    `INSERT INTO salespersons (id, name, store, phone, access_token, password_hash, is_active, created_at, updated_at, user_id, store_id)
     VALUES (${q(spId)}, ${q(u.name)}, ${q(storeLabel)}, '13800000000', ${q('seed-token-' + u.username)}, ${q(spHash)}, 1, ${q(NOW)}, ${q(NOW)}, ${q(u.id)}, ${q(u.storeId)})
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       store = excluded.store,
       access_token = excluded.access_token,
       password_hash = excluded.password_hash,
       is_active = 1,
       updated_at = excluded.updated_at,
       user_id = excluded.user_id,
       store_id = excluded.store_id;`
  );
}

// ── 文件（R2 对象在脚本外上传）──
const FILE_ROWS = [
  { id: IDS.fileVision1, name: '客户实拍-黑大衣.png', key: 'seed/vision-1.png', size: 0 },
  { id: IDS.fileVision2, name: '客户实拍-低置信.png', key: 'seed/vision-2.png', size: 0 },
  { id: IDS.fileVision3, name: '客户实拍-中置信.png', key: 'seed/vision-3.png', size: 0 },
  { id: IDS.fileVision4, name: '客户实拍-重跑.png', key: 'seed/vision-4.png', size: 0 },
  { id: IDS.fileMulti1, name: '多行实拍-1.png', key: 'seed/vision-1.png', size: 0 },
  { id: IDS.fileMulti2, name: '多行实拍-2.png', key: 'seed/vision-2.png', size: 0 },
  { id: IDS.fileCapped, name: '封顶实拍-1.png', key: 'seed/vision-3.png', size: 0 },
  { id: IDS.fileCandA, name: '候选A.png', key: 'seed/vision-1.png', size: 0 },
  { id: IDS.fileCandB, name: '候选B.png', key: 'seed/vision-2.png', size: 0 },
  { id: IDS.fileCandC, name: '候选C.png', key: 'seed/vision-3.png', size: 0 },
];
for (const f of FILE_ROWS) {
  push(
    ins('files', {
      id: f.id,
      name: f.name,
      original_name: f.name,
      size: 1024,
      mime_type: 'image/png',
      storage_key: f.key,
      created_at: NOW,
      is_public: 0,
      created_by: USERS.salesSz.salespersonId,
      updated_at: NOW,
      status: 'normal',
      is_deleted: 0,
    })
  );
}

// ── 商品与变体 ──
const PRODUCT_ROWS = [
  {
    id: IDS.prodBasic,
    name: '黑色双面羊毛大衣',
    spu: 'SEED-SPU-BASIC',
    product_code: 'SEED-PC-BASIC',
    slug: 'seed-black-wool-coat',
    category: '羊毛大衣',
    brand: 'MaisonTest',
    series: 'Winter24',
    images: [IDS.fileCandA],
  },
  {
    id: IDS.prodInfeasible,
    name: '冲突约束测试外套',
    spu: 'SEED-SPU-INF',
    product_code: 'SEED-PC-INF',
    slug: 'seed-infeasible-coat',
    category: '外套',
    brand: 'ConflictBrand',
    series: 'Test',
    images: [IDS.fileCandC],
  },
  {
    id: IDS.prodArchivedOnly,
    name: '活跃归档混合商品',
    spu: 'SEED-SPU-ARCH',
    product_code: 'SEED-PC-ARCH',
    slug: 'seed-mixed-archive-product',
    category: '针织衫',
    brand: 'ArchiveBrand',
    series: 'Test',
    images: [IDS.fileCandC],
  },
  {
    id: IDS.prodCandA,
    name: '历史款双排扣羊毛大衣',
    spu: 'SEED-SPU-CANDA',
    product_code: 'SEED-PC-CANDA',
    slug: 'seed-history-coat-a',
    category: '羊毛大衣',
    brand: 'MaisonTest',
    series: 'Archive22',
    images: [IDS.fileCandA],
  },
  {
    id: IDS.prodCandB,
    name: '历史款系带羊绒大衣',
    spu: 'SEED-SPU-CANDB',
    product_code: 'SEED-PC-CANDB',
    slug: 'seed-history-coat-b',
    category: '羊毛大衣',
    brand: 'MaisonTest',
    series: 'Archive23',
    images: [IDS.fileCandB],
  },
  {
    id: IDS.prodCandC,
    name: '历史款短款毛呢外套',
    spu: 'SEED-SPU-CANDC',
    product_code: 'SEED-PC-CANDC',
    slug: 'seed-history-coat-c',
    category: '羊毛大衣',
    brand: 'AutreMaison',
    series: 'Archive21',
    images: [IDS.fileCandC],
  },
];
for (const p of PRODUCT_ROWS) {
  push(
    ins('products', {
      id: p.id,
      name: p.name,
      spu: p.spu,
      product_code: p.product_code,
      slug: p.slug,
      category: p.category,
      brand: p.brand,
      series: p.series,
      description: p.name,
      images: JSON.stringify(p.images),
      specifications: '{}',
      options: '{}',
      created_at: NOW,
      updated_at: NOW,
      currency: 'CNY',
    })
  );
}

const VARIANT_ROWS = [
  // 故意让 archived 变体创建时间最早：若聚合漏掉 status='active' 过滤，代表变体会错选成 archived（moq=6）
  {
    id: IDS.varBasicArchived,
    product_id: IDS.prodBasic,
    sku: 'MT-COAT-XL-OLD',
    price: 1499,
    cost_price: 150,
    stock_quantity: 1000,
    options_values: { 颜色: '黑', 尺码: 'XL' },
    status: 'archived',
    moq: 6,
    order_step: 6,
    pack_size: 6,
    variant_code: 'SEED-VC-BASIC-XL',
    image_id: IDS.fileCandA,
    created_at: NOW - 3000,
    updated_at: NOW - 3000,
  },
  {
    id: IDS.varBasicS,
    product_id: IDS.prodBasic,
    sku: 'MT-COAT-S',
    price: 1299,
    cost_price: 120,
    stock_quantity: 10,
    options_values: { 颜色: '黑', 尺码: 'S' },
    status: 'active',
    moq: 12,
    order_step: 6,
    pack_size: 12,
    variant_code: 'SEED-VC-BASIC-S',
    image_id: IDS.fileCandA,
    created_at: NOW - 2000,
    updated_at: NOW - 2000,
  },
  {
    id: IDS.varBasicM,
    product_id: IDS.prodBasic,
    sku: 'MT-COAT-M',
    price: 1399,
    cost_price: 135,
    stock_quantity: 33,
    options_values: { 颜色: '黑', 尺码: 'M' },
    status: 'active',
    moq: 24,
    order_step: 12,
    pack_size: 12,
    variant_code: 'SEED-VC-BASIC-M',
    image_id: IDS.fileCandA,
    created_at: NOW - 1000,
    updated_at: NOW - 1000,
  },
  {
    id: IDS.varInfeasible,
    product_id: IDS.prodInfeasible,
    sku: 'CF-COAT-ONE',
    price: 599,
    cost_price: 200,
    stock_quantity: 0,
    options_values: { 颜色: '灰' },
    status: 'active',
    moq: 5,
    order_step: 6,
    pack_size: 4,
    variant_code: 'SEED-VC-INF',
    image_id: IDS.fileCandC,
  },
  {
    id: IDS.varArchivedActive,
    product_id: IDS.prodArchivedOnly,
    sku: 'AR-ACTIVE-1',
    price: 399,
    cost_price: 150,
    stock_quantity: 6,
    options_values: { 尺码: 'M' },
    status: 'active',
    moq: 6,
    order_step: 3,
    pack_size: 6,
    variant_code: 'SEED-VC-ARCH-ACT',
    image_id: IDS.fileCandC,
  },
  {
    id: IDS.varArchivedHidden,
    product_id: IDS.prodArchivedOnly,
    sku: 'AR-OLD-2',
    price: 499,
    cost_price: 180,
    stock_quantity: 900,
    options_values: { 尺码: 'L' },
    status: 'archived',
    moq: 4,
    order_step: 4,
    pack_size: 4,
    variant_code: 'SEED-VC-ARCH-OLD',
    image_id: IDS.fileCandC,
  },
  {
    id: IDS.varCandAS,
    product_id: IDS.prodCandA,
    sku: 'CAND-A-S',
    price: 899,
    cost_price: 260,
    stock_quantity: 40,
    options_values: { 颜色: '黑', 尺码: 'S' },
    status: 'active',
    moq: 5,
    order_step: 5,
    pack_size: 5,
    variant_code: 'SEED-VC-CANDA-S',
    image_id: IDS.fileCandA,
  },
  {
    id: IDS.varCandAM,
    product_id: IDS.prodCandA,
    sku: 'CAND-A-M',
    price: 999,
    cost_price: 320,
    stock_quantity: 18,
    options_values: { 颜色: '黑', 尺码: 'M' },
    status: 'active',
    moq: 10,
    order_step: 5,
    pack_size: 5,
    variant_code: 'SEED-VC-CANDA-M',
    image_id: IDS.fileCandA,
  },
  {
    id: IDS.varCandBS,
    product_id: IDS.prodCandB,
    sku: 'CAND-B-S',
    price: 1099,
    cost_price: 310,
    stock_quantity: 12,
    options_values: { 尺码: 'S' },
    status: 'active',
    moq: 4,
    order_step: 4,
    pack_size: 4,
    variant_code: 'SEED-VC-CANDB-S',
    image_id: IDS.fileCandB,
  },
  {
    id: IDS.varCandBM,
    product_id: IDS.prodCandB,
    sku: 'CAND-B-M',
    price: 1199,
    cost_price: 340,
    stock_quantity: 7,
    options_values: { 尺码: 'M' },
    status: 'active',
    moq: 8,
    order_step: 4,
    pack_size: 4,
    variant_code: 'SEED-VC-CANDB-M',
    image_id: IDS.fileCandB,
  },
  {
    id: IDS.varCandCS,
    product_id: IDS.prodCandC,
    sku: 'CAND-C-S',
    price: 799,
    cost_price: 230,
    stock_quantity: 5,
    options_values: { 尺码: 'S' },
    status: 'active',
    moq: 3,
    order_step: 3,
    pack_size: 3,
    variant_code: 'SEED-VC-CANDC-S',
    image_id: IDS.fileCandC,
  },
  {
    id: IDS.varCandD,
    product_id: IDS.prodCandC,
    sku: 'CAND-D-S',
    price: 499,
    cost_price: 200,
    stock_quantity: 0,
    options_values: { 尺码: 'S' },
    status: 'active',
    moq: 1,
    order_step: 1,
    pack_size: 1,
    variant_code: 'SEED-VC-CANDD-S',
    image_id: IDS.fileCandC,
  },
];
for (const v of VARIANT_ROWS) {
  push(
    ins('product_variants', {
      ...v,
      options_values: JSON.stringify(v.options_values),
      created_at: v.created_at ?? NOW,
      updated_at: v.updated_at ?? NOW,
    })
  );
}

// ── 商品投影 product_projection（ProductRepository 状态/价格/库存读取真源）──
const PROJECTION_ROWS = [
  {
    product_id: IDS.prodBasic,
    min_price: 1299,
    min_cost_price: 120,
    total_stock: 43,
    total_available: 38,
    active_variant_count: 2,
  },
  {
    product_id: IDS.prodInfeasible,
    min_price: 599,
    min_cost_price: 200,
    total_stock: 0,
    total_available: 0,
    active_variant_count: 1,
  },
  {
    product_id: IDS.prodArchivedOnly,
    min_price: 399,
    min_cost_price: 150,
    total_stock: 6,
    total_available: 6,
    active_variant_count: 1,
  },
  {
    product_id: IDS.prodCandA,
    min_price: 899,
    min_cost_price: 260,
    total_stock: 58,
    total_available: 51,
    active_variant_count: 2,
  },
  {
    product_id: IDS.prodCandB,
    min_price: 1099,
    min_cost_price: 310,
    total_stock: 19,
    total_available: 19,
    active_variant_count: 2,
  },
  {
    product_id: IDS.prodCandC,
    min_price: 499,
    min_cost_price: 200,
    total_stock: 5,
    total_available: 5,
    active_variant_count: 2,
  },
];
for (const proj of PROJECTION_ROWS) {
  push(
    ins('product_projection', {
      ...proj,
      min_alert_threshold: 10,
      is_boutique_vm: 0,
      recommended_weight: 30,
      updated_at: NOW,
    })
  );
}

// ── 库存余额 ──
const BALANCES = [
  [IDS.varBasicS, 10, 0],
  [IDS.varBasicM, 33, 5],
  [IDS.varBasicArchived, 1000, 0],
  [IDS.varInfeasible, 0, 0],
  [IDS.varArchivedActive, 6, 0],
  [IDS.varArchivedHidden, 900, 0],
  [IDS.varCandAS, 40, 5],
  [IDS.varCandAM, 18, 2],
  [IDS.varCandBS, 12, 0],
  [IDS.varCandBM, 7, 0],
  [IDS.varCandCS, 5, 0],
  [IDS.varCandD, 0, 0],
];
for (const [variantId, onHand, reserved] of BALANCES) {
  push(
    ins('inventory_balances', {
      variant_id: variantId,
      on_hand: onHand,
      reserved,
      available: onHand - reserved,
      updated_at: NOW,
    })
  );
}

// 门店库存（跨店可调拨线索：仅 store-bj 应可见）
const STORE_BALANCES = [
  [STORES.sz.id, IDS.varBasicM, 2],
  [STORES.bj.id, IDS.varBasicM, 8],
  [STORES.sh.id, IDS.varBasicM, 15], // share_inventory_to_peers=0，不应计入
  [STORES.off.id, IDS.varBasicM, 9], // 停用门店，不应计入
  [STORES.bj.id, IDS.varBasicArchived, 5], // 归档变体他店共享库存：验证预检不泄露归档变体跨店现货
  [STORES.bj.id, IDS.varCandAS, 9],
  [STORES.sz.id, IDS.varCandAM, 4],
];
for (const [storeId, variantId, onHand] of STORE_BALANCES) {
  push(
    ins('store_inventory_balances', {
      store_id: storeId,
      variant_id: variantId,
      on_hand: onHand,
      updated_at: NOW,
    })
  );
}

// ── 采购单与明细 ──
const PO_ROWS = [
  {
    id: IDS.poDoneOld,
    po_no: 'SEED-PO-001',
    status: 'completed',
    completed_at: NOW - 20 * DAY,
    created_at: NOW - 40 * DAY,
    updated_at: NOW - 20 * DAY,
  },
  {
    id: IDS.poDoneRecent,
    po_no: 'SEED-PO-002',
    status: 'completed',
    completed_at: NOW - 5 * DAY,
    created_at: NOW - 20 * DAY,
    updated_at: NOW - 5 * DAY,
  },
  {
    id: IDS.poShipping,
    po_no: 'SEED-PO-003',
    status: 'shipping',
    completed_at: null,
    created_at: NOW - 8 * DAY,
    updated_at: NOW - 3 * DAY,
  },
  {
    id: IDS.poUiDraft,
    po_no: 'SEED-PO-004',
    status: 'draft',
    completed_at: null,
    created_at: NOW - 2 * DAY,
    updated_at: NOW - 1 * DAY,
  },
  {
    id: IDS.poUiOrdered,
    po_no: 'SEED-PO-005',
    status: 'ordered',
    completed_at: null,
    created_at: NOW - 4 * DAY,
    updated_at: NOW - 2 * DAY,
  },
];
for (const po of PO_ROWS) {
  push(ins('purchase_orders', { ...po, currency: 'CNY' }));
}
const PO_ITEM_ROWS = [
  {
    id: 'seed-poi-done-old-1',
    po_id: IDS.poDoneOld,
    product_id: IDS.prodBasic,
    variant_id: IDS.varBasicM,
    quantity: 10,
    unit_cost: 120,
    received_qty: 10,
    cancelled_qty: 0,
    display_status: 'received',
    snapshot_name: '黑色双面羊毛大衣',
    snapshot_sku: 'MT-COAT-M',
    created_at: NOW - 40 * DAY,
  },
  {
    id: 'seed-poi-done-recent-1',
    po_id: IDS.poDoneRecent,
    product_id: IDS.prodBasic,
    variant_id: IDS.varBasicM,
    quantity: 8,
    unit_cost: 135,
    received_qty: 8,
    cancelled_qty: 0,
    display_status: 'received',
    snapshot_name: '黑色双面羊毛大衣',
    snapshot_sku: 'MT-COAT-M',
    created_at: NOW - 20 * DAY,
  },
  {
    id: 'seed-poi-shipping-1',
    po_id: IDS.poShipping,
    product_id: IDS.prodBasic,
    variant_id: IDS.varBasicM,
    quantity: 30,
    unit_cost: 140,
    received_qty: 5,
    cancelled_qty: 0,
    display_status: 'partially_received',
    snapshot_name: '黑色双面羊毛大衣',
    snapshot_sku: 'MT-COAT-M',
    created_at: NOW - 8 * DAY,
  },
  {
    id: 'seed-poi-ui-draft-1',
    po_id: IDS.poUiDraft,
    product_id: IDS.prodBasic,
    variant_id: IDS.varBasicM,
    quantity: 24,
    unit_cost: 130,
    received_qty: 0,
    cancelled_qty: 0,
    display_status: 'open',
    snapshot_name: '黑色双面羊毛大衣',
    snapshot_sku: 'MT-COAT-M',
    created_at: NOW - 2 * DAY,
  },
  {
    id: 'seed-poi-ui-draft-2',
    po_id: IDS.poUiDraft,
    product_id: IDS.prodCandA,
    variant_id: IDS.varCandAS,
    quantity: 10,
    unit_cost: 300,
    received_qty: 0,
    cancelled_qty: 0,
    display_status: 'open',
    snapshot_name: '历史款双排扣羊毛大衣',
    snapshot_sku: 'CAND-A-S',
    created_at: NOW - 2 * DAY,
  },
  {
    id: 'seed-poi-ui-ordered-1',
    po_id: IDS.poUiOrdered,
    product_id: IDS.prodBasic,
    variant_id: IDS.varBasicM,
    quantity: 12,
    unit_cost: 132,
    received_qty: 0,
    cancelled_qty: 0,
    display_status: 'open',
    snapshot_name: '黑色双面羊毛大衣',
    snapshot_sku: 'MT-COAT-M',
    created_at: NOW - 4 * DAY,
  },
  {
    id: 'seed-poi-canda-old',
    po_id: IDS.poDoneOld,
    product_id: IDS.prodCandA,
    variant_id: IDS.varCandAS,
    quantity: 10,
    unit_cost: 260,
    received_qty: 10,
    cancelled_qty: 0,
    display_status: 'received',
    snapshot_name: '历史款双排扣羊毛大衣',
    snapshot_sku: 'CAND-A-S',
    created_at: NOW - 40 * DAY,
  },
  {
    id: 'seed-poi-canda-recent',
    po_id: IDS.poDoneRecent,
    product_id: IDS.prodCandA,
    variant_id: IDS.varCandAS,
    quantity: 5,
    unit_cost: 300,
    received_qty: 5,
    cancelled_qty: 0,
    display_status: 'received',
    snapshot_name: '历史款双排扣羊毛大衣',
    snapshot_sku: 'CAND-A-S',
    created_at: NOW - 20 * DAY,
  },
  {
    id: 'seed-poi-canda-m-old',
    po_id: IDS.poDoneOld,
    product_id: IDS.prodCandA,
    variant_id: IDS.varCandAM,
    quantity: 6,
    unit_cost: 320,
    received_qty: 6,
    cancelled_qty: 0,
    display_status: 'received',
    snapshot_name: '历史款双排扣羊毛大衣',
    snapshot_sku: 'CAND-A-M',
    created_at: NOW - 40 * DAY,
  },
  {
    id: 'seed-poi-canda-m-recent',
    po_id: IDS.poDoneRecent,
    product_id: IDS.prodCandA,
    variant_id: IDS.varCandAM,
    quantity: 4,
    unit_cost: 350,
    received_qty: 4,
    cancelled_qty: 0,
    display_status: 'received',
    snapshot_name: '历史款双排扣羊毛大衣',
    snapshot_sku: 'CAND-A-M',
    created_at: NOW - 20 * DAY,
  },
];
for (const item of PO_ITEM_ROWS) push(ins('purchase_order_items', item));

// ── 供应商上游编码 ──
const VUC_ROWS = [
  {
    id: 'seed-vuc-basic-m',
    product_id: IDS.prodBasic,
    variant_id: IDS.varBasicM,
    system_code: 'MT-COAT-M',
    supplier_code: 'SUP-MILAN-01',
    supplier_name: '米兰买手总代',
    year: '2026',
    currency: 'EUR',
    purchase_price: 132,
    is_primary: 1,
    sort_order: 0,
  },
  {
    id: 'seed-vuc-canda-s',
    product_id: IDS.prodCandA,
    variant_id: IDS.varCandAS,
    system_code: 'CAND-A-S',
    supplier_code: 'IT-ATELIER-01',
    supplier_name: '意大利工坊',
    year: '2026',
    currency: 'EUR',
    purchase_price: 290,
    is_primary: 1,
    sort_order: 0,
  },
  {
    id: 'seed-vuc-canda-m',
    product_id: IDS.prodCandA,
    variant_id: IDS.varCandAM,
    system_code: 'CAND-A-M',
    supplier_code: 'IT-ATELIER-02',
    supplier_name: '意大利工坊',
    year: '2026',
    currency: 'EUR',
    purchase_price: 340,
    is_primary: 1,
    sort_order: 0,
  },
];
for (const v of VUC_ROWS) {
  push(
    ins('variant_upstream_codes', {
      ...v,
      system_code_norm: v.system_code.toUpperCase(),
      supplier_code_norm: v.supplier_code.toUpperCase(),
      status: 'active',
      created_at: NOW,
      updated_at: NOW,
    })
  );
}

// ── 订单辅助 ──
function orderRow({
  id,
  no,
  store,
  status = 'pending',
  salesperson = USERS.salesSz.salespersonId,
  deadline = null,
  quantity = 1,
  createdAt = NOW - 2 * DAY,
}) {
  return ins('orders', {
    id,
    order_no: no,
    salesperson_id: salesperson,
    quantity,
    original_data: '{}',
    current_data: JSON.stringify({ deadline }),
    status,
    created_at: createdAt,
    updated_at: createdAt,
    summary_name: '种子订单',
    store_id: store.id,
    store_name_snapshot: store.name,
    deadline_date: deadline,
  });
}

function lineRow({
  id,
  orderId,
  variantId = null,
  productId = null,
  name,
  sku = null,
  image = null,
  qty = 1,
  unitPrice = null,
  displayStatus = 'unprocured',
  procuredQty = 0,
  createdAt = NOW - 2 * DAY,
}) {
  return ins('order_lines', {
    id,
    order_id: orderId,
    product_id: productId,
    variant_id: variantId,
    snapshot_name: name,
    snapshot_sku: sku,
    snapshot_specs: '{}',
    snapshot_image: image,
    ordered_qty: qty,
    procured_qty: procuredQty,
    received_qty: 0,
    reserved_qty: 0,
    shipped_qty: 0,
    cancelled_qty: 0,
    display_status: displayStatus,
    unit_price: unitPrice,
    created_at: createdAt,
    updated_at: createdAt,
  });
}

// ── 阶段二视觉归并订单与订单行 ──
push(orderRow({ id: IDS.orderVisionHigh, no: 'SEED-ORD-VH', store: STORES.sz }));
push(
  lineRow({
    id: 'seed-line-vision-high',
    orderId: IDS.orderVisionHigh,
    name: '客户实拍黑色长款大衣',
    sku: null,
    image: IDS.fileVision1,
    qty: 2,
  })
);

push(orderRow({ id: 'seed-order-vision-alt', no: 'SEED-ORD-VALT', store: STORES.sz }));
push(
  lineRow({
    id: 'seed-line-vision-alt',
    orderId: 'seed-order-vision-alt',
    name: '客户实拍待选规格大衣',
    sku: null,
    image: IDS.fileVision2,
    qty: 3,
  })
);

push(orderRow({ id: IDS.orderVisionSourcing, no: 'SEED-ORD-VS', store: STORES.sz }));
push(
  lineRow({
    id: 'seed-line-vision-sourcing',
    orderId: IDS.orderVisionSourcing,
    name: '客户实拍低相似度外套',
    sku: null,
    image: IDS.fileVision3,
    qty: 1,
  })
);

push(orderRow({ id: IDS.orderVisionRerun, no: 'SEED-ORD-VR', store: STORES.sz }));
push(
  lineRow({
    id: 'seed-line-vision-rerun',
    orderId: IDS.orderVisionRerun,
    name: '客户实拍待重跑大衣',
    sku: null,
    image: IDS.fileVision4,
    qty: 1,
  })
);

push(orderRow({ id: IDS.orderVisionPending, no: 'SEED-ORD-VP', store: STORES.sz }));
push(
  lineRow({
    id: 'seed-line-vision-pending',
    orderId: IDS.orderVisionPending,
    name: '客户实拍检索中大衣',
    sku: null,
    image: IDS.fileVision1,
    qty: 1,
  })
);

push(orderRow({ id: IDS.orderVisionCapped, no: 'SEED-ORD-VC', store: STORES.sz, quantity: 6 }));
for (let i = 1; i <= 6; i += 1) {
  push(
    lineRow({
      id: `seed-line-capped-${i}`,
      orderId: IDS.orderVisionCapped,
      name: `封顶测试无标行-${i}`,
      image: IDS.fileCapped,
      qty: 1,
    })
  );
}

push(
  orderRow({
    id: IDS.orderVisionMulti,
    no: 'SEED-ORD-VM',
    store: STORES.sz,
    status: 'confirmed',
    quantity: 2,
  })
);
push(
  lineRow({
    id: 'seed-line-multi-1',
    orderId: IDS.orderVisionMulti,
    name: '多行订单无标实拍-1',
    image: IDS.fileMulti1,
    qty: 1,
  })
);
push(
  lineRow({
    id: 'seed-line-multi-2',
    orderId: IDS.orderVisionMulti,
    name: '多行订单无标实拍-2',
    image: IDS.fileMulti2,
    qty: 1,
  })
);

push(
  orderRow({
    id: IDS.orderBjScope,
    no: 'SEED-ORD-BJ',
    store: STORES.bj,
    salesperson: USERS.salesBj.salespersonId,
  })
);
push(
  lineRow({
    id: 'seed-line-bj-scope',
    orderId: IDS.orderBjScope,
    name: '北京门店无标实拍',
    image: IDS.fileVision1,
    qty: 1,
  })
);

push(orderRow({ id: 'seed-order-linked-demo', no: 'SEED-ORD-LD', store: STORES.sz }));
push(
  lineRow({
    id: 'seed-line-linked-demo',
    orderId: 'seed-order-linked-demo',
    name: '已关联历史款展示行',
    sku: 'CAND-A-S',
    image: IDS.fileVision1,
    qty: 1,
    variantId: IDS.varCandAS,
    productId: IDS.prodCandA,
    unitPrice: 899,
    displayStatus: 'unprocured',
  })
);

// ── 合单线索 / 动销 / 需求历史订单 ──
push(
  orderRow({
    id: IDS.orderMergeBj,
    no: 'SEED-MERGE-BJ',
    store: STORES.bj,
    status: 'confirmed',
    salesperson: USERS.salesBj.salespersonId,
    createdAt: NOW - 3 * DAY,
  })
);
push(
  lineRow({
    id: 'seed-line-merge-bj',
    orderId: IDS.orderMergeBj,
    variantId: IDS.varCandAS,
    productId: IDS.prodCandA,
    name: '合单线索-北京待采',
    sku: 'CAND-A-S',
    qty: 8,
    displayStatus: 'unprocured',
  })
);

push(
  orderRow({
    id: IDS.orderMergeSz,
    no: 'SEED-MERGE-SZ',
    store: STORES.sz,
    status: 'confirmed',
    createdAt: NOW - 4 * DAY,
  })
);
push(
  lineRow({
    id: 'seed-line-merge-sz',
    orderId: IDS.orderMergeSz,
    variantId: IDS.varCandAS,
    productId: IDS.prodCandA,
    name: '合单线索-深圳待采',
    sku: 'CAND-A-S',
    qty: 2,
    displayStatus: 'unprocured',
  })
);

push(
  orderRow({
    id: IDS.orderDemandConfirmed,
    no: 'SEED-DEMAND-SZ',
    store: STORES.sz,
    status: 'confirmed',
    createdAt: NOW - 6 * DAY,
  })
);
push(
  lineRow({
    id: 'seed-line-demand-sz',
    orderId: IDS.orderDemandConfirmed,
    variantId: IDS.varBasicM,
    productId: IDS.prodBasic,
    name: '未满足需求-黑色大衣M',
    sku: 'MT-COAT-M',
    qty: 4,
    displayStatus: 'unprocured',
  })
);

push(
  orderRow({
    id: IDS.orderHistorySz,
    no: 'SEED-HIST-SZ',
    store: STORES.sz,
    status: 'delivered',
    createdAt: NOW - 100 * DAY,
  })
);
push(
  lineRow({
    id: 'seed-line-hist-sz',
    orderId: IDS.orderHistorySz,
    variantId: IDS.varBasicM,
    productId: IDS.prodBasic,
    name: '历史动销-深圳',
    sku: 'MT-COAT-M',
    qty: 50,
    displayStatus: 'completed',
    procuredQty: 50,
  })
);

push(
  orderRow({
    id: IDS.orderHistoryBj,
    no: 'SEED-HIST-BJ',
    store: STORES.bj,
    status: 'delivered',
    salesperson: USERS.salesBj.salespersonId,
    createdAt: NOW - 100 * DAY,
  })
);
push(
  lineRow({
    id: 'seed-line-hist-bj',
    orderId: IDS.orderHistoryBj,
    variantId: IDS.varBasicM,
    productId: IDS.prodBasic,
    name: '历史动销-北京',
    sku: 'MT-COAT-M',
    qty: 20,
    displayStatus: 'completed',
    procuredQty: 20,
  })
);

// ── 动销事件（order_shipment 负数计销量）──
const EVENT_ROWS = [
  // var-basic-m：全站 30d=20、60d=40；深圳门店 30d=20、60d=20；90 天前/正数/非shipment 不计
  {
    id: 'seed-ev-1',
    variant_id: IDS.varBasicM,
    event_type: 'order_shipment',
    delta: -5,
    source_id: IDS.orderHistorySz,
    at: NOW - 5 * DAY,
  },
  {
    id: 'seed-ev-2',
    variant_id: IDS.varBasicM,
    event_type: 'order_shipment',
    delta: -15,
    source_id: IDS.orderHistorySz,
    at: NOW - 20 * DAY,
  },
  {
    id: 'seed-ev-3',
    variant_id: IDS.varBasicM,
    event_type: 'order_shipment',
    delta: -20,
    source_id: IDS.orderHistoryBj,
    at: NOW - 45 * DAY,
  },
  {
    id: 'seed-ev-4',
    variant_id: IDS.varBasicM,
    event_type: 'order_shipment',
    delta: -100,
    source_id: IDS.orderHistorySz,
    at: NOW - 90 * DAY,
  },
  {
    id: 'seed-ev-5',
    variant_id: IDS.varBasicM,
    event_type: 'order_shipment',
    delta: 3,
    source_id: IDS.orderHistorySz,
    at: NOW - 6 * DAY,
  },
  {
    id: 'seed-ev-6',
    variant_id: IDS.varBasicM,
    event_type: 'order_return_restock',
    delta: -7,
    source_id: IDS.orderHistorySz,
    at: NOW - 7 * DAY,
  },
  // var-basic-s：30d=8、60d=8
  {
    id: 'seed-ev-7',
    variant_id: IDS.varBasicS,
    event_type: 'order_shipment',
    delta: -8,
    source_id: IDS.orderHistorySz,
    at: NOW - 10 * DAY,
  },
  // var-basic-archived：500 件，验证商品级聚合排除归档变体后不计入
  {
    id: 'seed-ev-8',
    variant_id: IDS.varBasicArchived,
    event_type: 'order_shipment',
    delta: -500,
    source_id: IDS.orderHistorySz,
    at: NOW - 10 * DAY,
  },
];
for (const e of EVENT_ROWS) {
  push(
    ins('inventory_events', {
      id: e.id,
      variant_id: e.variant_id,
      event_type: e.event_type,
      quantity_delta: e.delta,
      source_type: 'order',
      source_id: e.source_id,
      occurred_at: e.at,
      created_at: e.at,
    })
  );
}

// ── 候选线索 JSON（与服务端 _enrichLineCandidates 结构一致）──
const clues = ({
  last,
  min,
  supplierName,
  supplierCode,
  upstream,
  onHand,
  reserved,
  available,
  peerStock,
  orderCount,
  otherStoreCount,
  totalUnmetQty,
  samples,
}) => ({
  purchase: {
    lastPurchasePrice: last,
    minPurchasePrice: min,
    currency: 'EUR',
    supplierName,
    supplierCode,
    upstreamPurchasePrice: upstream,
  },
  inventory: {
    globalOnHand: onHand,
    globalReserved: reserved,
    globalAvailable: available,
    peerStoreStock: peerStock,
  },
  merge: { orderCount, otherStoreCount, totalUnmetQty, sampleOrders: samples },
});

const mergeSamplesA_S = [
  {
    orderId: IDS.orderMergeBj,
    orderNo: 'SEED-MERGE-BJ',
    storeId: STORES.bj.id,
    storeName: STORES.bj.name,
    quantity: 8,
  },
  {
    orderId: IDS.orderMergeSz,
    orderNo: 'SEED-MERGE-SZ',
    storeId: STORES.sz.id,
    storeName: STORES.sz.name,
    quantity: 2,
  },
];

const candA_S_Clues = clues({
  last: 300,
  min: 260,
  supplierName: '意大利工坊',
  supplierCode: 'IT-ATELIER-01',
  upstream: 290,
  onHand: 40,
  reserved: 5,
  available: 35,
  peerStock: 9,
  orderCount: 2,
  otherStoreCount: 1,
  totalUnmetQty: 10,
  samples: mergeSamplesA_S,
});
const candA_M_Clues = clues({
  last: 350,
  min: 320,
  supplierName: '意大利工坊',
  supplierCode: 'IT-ATELIER-02',
  upstream: 340,
  onHand: 18,
  reserved: 2,
  available: 16,
  peerStock: 4,
  orderCount: 1,
  otherStoreCount: 1,
  totalUnmetQty: 3,
  samples: [
    {
      orderId: IDS.orderMergeBj,
      orderNo: 'SEED-MERGE-BJ',
      storeId: STORES.bj.id,
      storeName: STORES.bj.name,
      quantity: 3,
    },
  ],
});
const candB_S_Clues = clues({
  last: 310,
  min: 280,
  supplierName: '米兰买手总代',
  supplierCode: 'SUP-MILAN-01',
  upstream: 300,
  onHand: 12,
  reserved: 0,
  available: 12,
  peerStock: 0,
  orderCount: 0,
  otherStoreCount: 0,
  totalUnmetQty: 0,
  samples: [],
});
const candB_M_Clues = clues({
  last: 340,
  min: 315,
  supplierName: '米兰买手总代',
  supplierCode: 'SUP-MILAN-02',
  upstream: 330,
  onHand: 7,
  reserved: 0,
  available: 7,
  peerStock: 0,
  orderCount: 0,
  otherStoreCount: 0,
  totalUnmetQty: 0,
  samples: [],
});
const candC_S_Clues = clues({
  last: 230,
  min: 210,
  supplierName: '巴黎代理',
  supplierCode: 'FR-AGENT-01',
  upstream: 220,
  onHand: 5,
  reserved: 0,
  available: 5,
  peerStock: 0,
  orderCount: 0,
  otherStoreCount: 0,
  totalUnmetQty: 0,
  samples: [],
});

function makeCandidate({ productId, defaultVariantId, variants, similarity }) {
  const first = variants[0];
  return {
    productId,
    variantId: defaultVariantId,
    name: first.name,
    brand: first.brand,
    series: first.series,
    category: '羊毛大衣',
    sku: first.sku,
    imageFileId: first.imageFileId,
    imageUrl: `/file/${first.imageFileId}`,
    similarity,
    availableQuantity: first.clues.inventory.globalAvailable,
    moq: first.moq,
    orderStep: first.orderStep,
    packSize: first.packSize,
    variants: variants.map((v) => ({
      variantId: v.variantId,
      sku: v.sku,
      options: v.options,
      moq: v.moq,
      orderStep: v.orderStep,
      packSize: v.packSize,
      clues: v.clues,
      availableQuantity: v.clues.inventory.globalAvailable,
    })),
    clues: first.clues,
  };
}

const candA = makeCandidate({
  productId: IDS.prodCandA,
  defaultVariantId: IDS.varCandAS,
  similarity: 0.92,
  variants: [
    {
      variantId: IDS.varCandAS,
      sku: 'CAND-A-S',
      name: '历史款双排扣羊毛大衣',
      brand: 'MaisonTest',
      series: 'Archive22',
      imageFileId: IDS.fileCandA,
      options: { 颜色: '黑', 尺码: 'S' },
      moq: 5,
      orderStep: 5,
      packSize: 5,
      clues: candA_S_Clues,
    },
    {
      variantId: IDS.varCandAM,
      sku: 'CAND-A-M',
      name: '历史款双排扣羊毛大衣',
      brand: 'MaisonTest',
      series: 'Archive22',
      imageFileId: IDS.fileCandA,
      options: { 颜色: '黑', 尺码: 'M' },
      moq: 10,
      orderStep: 5,
      packSize: 5,
      clues: candA_M_Clues,
    },
  ],
});
const candB = makeCandidate({
  productId: IDS.prodCandB,
  defaultVariantId: IDS.varCandBS,
  similarity: 0.78,
  variants: [
    {
      variantId: IDS.varCandBS,
      sku: 'CAND-B-S',
      name: '历史款系带羊绒大衣',
      brand: 'MaisonTest',
      series: 'Archive23',
      imageFileId: IDS.fileCandB,
      options: { 尺码: 'S' },
      moq: 4,
      orderStep: 4,
      packSize: 4,
      clues: candB_S_Clues,
    },
    {
      variantId: IDS.varCandBM,
      sku: 'CAND-B-M',
      name: '历史款系带羊绒大衣',
      brand: 'MaisonTest',
      series: 'Archive23',
      imageFileId: IDS.fileCandB,
      options: { 尺码: 'M' },
      moq: 8,
      orderStep: 4,
      packSize: 4,
      clues: candB_M_Clues,
    },
  ],
});
const candC = makeCandidate({
  productId: IDS.prodCandC,
  defaultVariantId: IDS.varCandCS,
  similarity: 0.69,
  variants: [
    {
      variantId: IDS.varCandCS,
      sku: 'CAND-C-S',
      name: '历史款短款毛呢外套',
      brand: 'AutreMaison',
      series: 'Archive21',
      imageFileId: IDS.fileCandC,
      options: { 尺码: 'S' },
      moq: 3,
      orderStep: 3,
      packSize: 3,
      clues: candC_S_Clues,
    },
  ],
});

// ── 预审结果（三档 / 多变体 / 已关联 / pending / 多行 / 门店越权 / 封顶）──
function triageRow({
  id,
  orderId,
  lineId,
  imageFileId,
  contentHash,
  tier,
  action,
  topScore,
  candidates,
  cluesObj,
  status = 'ready',
  errorMessage = null,
  reviewedBy = null,
  reviewedAt = null,
  resolvedProductId = null,
  resolvedVariantId = null,
  createdAt = NOW - 2 * DAY,
}) {
  return ins('preorder_visual_triage_results', {
    id,
    order_id: orderId,
    order_line_id: lineId,
    image_file_id: imageFileId,
    content_hash: contentHash,
    confidence_tier: tier,
    recommended_action: action,
    top_score: topScore,
    candidates_json: JSON.stringify(candidates),
    clues_json: JSON.stringify(cluesObj || {}),
    status,
    run_seq: 1,
    attempt_count: 0,
    error_message: errorMessage,
    reviewed_by: reviewedBy,
    reviewed_at: reviewedAt,
    review_note: null,
    resolved_product_id: resolvedProductId,
    resolved_variant_id: resolvedVariantId,
    created_at: createdAt,
    updated_at: createdAt,
  });
}

push(
  triageRow({
    id: IDS.triageHigh,
    orderId: IDS.orderVisionHigh,
    lineId: 'seed-line-vision-high',
    imageFileId: IDS.fileVision1,
    contentHash: 'seed-hash-vision-1',
    tier: 'high',
    action: 'link_history',
    topScore: 0.92,
    candidates: [candA, { ...candB, similarity: 0.77 }],
    cluesObj: {
      cacheHit: false,
      degradedReason: null,
      sameImageOrderCount: 1,
      sameImageOrders: [{ orderId: IDS.orderMergeBj, orderNo: 'SEED-MERGE-BJ' }],
    },
  })
);
push(
  triageRow({
    id: IDS.triageAltVariant,
    orderId: 'seed-order-vision-alt',
    lineId: 'seed-line-vision-alt',
    imageFileId: IDS.fileVision2,
    contentHash: 'seed-hash-vision-2',
    tier: 'high',
    action: 'link_history',
    topScore: 0.9,
    candidates: [candA],
    cluesObj: { cacheHit: false, degradedReason: null },
  })
);
push(
  triageRow({
    id: IDS.triageSourcing,
    orderId: IDS.orderVisionSourcing,
    lineId: 'seed-line-vision-sourcing',
    imageFileId: IDS.fileVision3,
    contentHash: 'seed-hash-vision-3',
    tier: 'medium',
    action: 'compare_candidates',
    topScore: 0.71,
    candidates: [candA, candB, candC],
    cluesObj: { cacheHit: false, degradedReason: null },
  })
);
push(
  triageRow({
    id: IDS.triageRerun,
    orderId: IDS.orderVisionRerun,
    lineId: 'seed-line-vision-rerun',
    imageFileId: IDS.fileVision4,
    contentHash: 'seed-hash-vision-4',
    tier: 'low',
    action: 'new_sourcing',
    topScore: 0.31,
    candidates: [candC],
    cluesObj: { cacheHit: false, degradedReason: 'VISUAL_PROVIDER_UPSTREAM_ERROR' },
    errorMessage: 'VISUAL_PROVIDER_UPSTREAM_ERROR',
  })
);
push(
  triageRow({
    id: IDS.triagePending,
    orderId: IDS.orderVisionPending,
    lineId: 'seed-line-vision-pending',
    imageFileId: IDS.fileVision1,
    contentHash: 'seed-hash-vision-pending',
    tier: 'low',
    action: 'new_sourcing',
    topScore: 0,
    candidates: [],
    cluesObj: {},
    status: 'pending',
  })
);
push(
  triageRow({
    id: IDS.triageCapped,
    orderId: IDS.orderVisionCapped,
    lineId: 'seed-line-capped-1',
    imageFileId: IDS.fileCapped,
    contentHash: 'seed-hash-capped-1',
    tier: 'low',
    action: 'new_sourcing',
    topScore: 0,
    candidates: [],
    cluesObj: {},
    status: 'pending',
  })
);
push(
  triageRow({
    id: IDS.triageMulti1,
    orderId: IDS.orderVisionMulti,
    lineId: 'seed-line-multi-1',
    imageFileId: IDS.fileMulti1,
    contentHash: 'seed-hash-multi-1',
    tier: 'high',
    action: 'link_history',
    topScore: 0.91,
    candidates: [candB],
    cluesObj: {},
  })
);
push(
  triageRow({
    id: IDS.triageMulti2,
    orderId: IDS.orderVisionMulti,
    lineId: 'seed-line-multi-2',
    imageFileId: IDS.fileMulti2,
    contentHash: 'seed-hash-multi-2',
    tier: 'high',
    action: 'link_history',
    topScore: 0.88,
    candidates: [candB],
    cluesObj: {},
  })
);
push(
  triageRow({
    id: IDS.triageBjScope,
    orderId: IDS.orderBjScope,
    lineId: 'seed-line-bj-scope',
    imageFileId: IDS.fileVision1,
    contentHash: 'seed-hash-bj-scope',
    tier: 'high',
    action: 'link_history',
    topScore: 0.93,
    candidates: [candA],
    cluesObj: {},
  })
);
push(
  triageRow({
    id: IDS.triageLinkedHistory,
    orderId: 'seed-order-linked-demo',
    lineId: 'seed-line-linked-demo',
    imageFileId: IDS.fileVision1,
    contentHash: 'seed-hash-linked-demo',
    tier: 'high',
    action: 'link_history',
    topScore: 0.95,
    candidates: [candA],
    cluesObj: {},
    status: 'linked',
    reviewedBy: '种子买手',
    reviewedAt: NOW - 1 * DAY,
    resolvedProductId: IDS.prodCandA,
    resolvedVariantId: IDS.varCandAS,
  })
);

// ── 海外关注源 ──
push(
  ins('procurement_intel_sources', {
    id: IDS.srcBasic,
    product_id: IDS.prodBasic,
    brand: null,
    name: 'Maison Test 官方页',
    url: 'https://example.com/maison-basic',
    language: 'en',
    is_enabled: 1,
    sort_order: 0,
    notes: '种子关注源',
    created_at: NOW,
    updated_at: NOW,
  })
);

push('PRAGMA foreign_keys = ON;');

// ── 隔离目录迁移（按 migrations/*.sql 指纹 + 真实 .sqlite 存在校验）+ 种子 SQL（每次重置）──
function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function hasMatchingFile(dir, predicate) {
  if (!fs.existsSync(dir)) return false;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isFile() && predicate(entry.name, fullPath)) return true;
    if (entry.isDirectory() && hasMatchingFile(fullPath, predicate)) return true;
  }
  return false;
}

function computeMigrationsFingerprint() {
  const migrationsDir = path.join(ROOT, 'migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const digest = crypto.createHash('sha256');
  for (const file of files) {
    const fileHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(migrationsDir, file)))
      .digest('hex');
    digest.update(`${file}:${fileHash}\n`);
  }
  return {
    files,
    sha256: digest.digest('hex'),
  };
}

const v3Dir = path.join(PERSIST_DIR, 'v3');
fs.mkdirSync(v3Dir, { recursive: true });
const migrationsMarker = path.join(v3Dir, '.e2e-migrations-complete');
const migrationsFingerprint = computeMigrationsFingerprint();
const migrationsStamp = readJsonFileSafe(migrationsMarker);
const d1Dir = path.join(v3Dir, 'd1');
const hasD1Sqlite = hasMatchingFile(
  d1Dir,
  (name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite'
);
const migrationsUpToDate =
  hasD1Sqlite &&
  migrationsStamp &&
  migrationsStamp.sha256 === migrationsFingerprint.sha256 &&
  Array.isArray(migrationsStamp.files) &&
  migrationsStamp.files.length === migrationsFingerprint.files.length &&
  migrationsStamp.files.every((file, idx) => file === migrationsFingerprint.files[idx]);

if (!migrationsUpToDate) {
  runWrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', PERSIST_DIR], {
    stdio: ['ignore', 'inherit', 'inherit'],
    timeout: 180_000,
  });
  fs.writeFileSync(
    migrationsMarker,
    JSON.stringify(
      {
        files: migrationsFingerprint.files,
        sha256: migrationsFingerprint.sha256,
        appliedAt: Date.now(),
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-e2e-'));
try {
  const sqlPath = path.join(tmpDir, 'seed.sql');
  fs.writeFileSync(sqlPath, lines.join('\n') + '\n', 'utf8');
  console.log(`[seed] persist=${PERSIST_DIR}, sql rows: ${lines.length}`);

  // 生成最小 PNG 并上传隔离 R2（按 r2Keys + 图片字节 SHA-256 指纹 + v3/r2 真实文件校验）
  const r2Keys = [
    'seed/vision-1.png',
    'seed/vision-2.png',
    'seed/vision-3.png',
    'seed/vision-4.png',
  ];
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC',
    'base64'
  );
  const sortedR2Keys = [...r2Keys].sort();
  const imageSha256 = crypto.createHash('sha256').update(pngBytes).digest('hex');
  const r2Sha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify({ r2Keys: sortedR2Keys, imageSha256 }))
    .digest('hex');

  const r2Marker = path.join(v3Dir, '.e2e-r2-uploaded');
  const r2Stamp = readJsonFileSafe(r2Marker);
  const r2Dir = path.join(v3Dir, 'r2');
  const hasR2Objects =
    hasMatchingFile(
      path.join(r2Dir, 'kk-life-storage-dev', 'blobs'),
      (name) => !name.startsWith('.')
    ) || hasMatchingFile(r2Dir, (name) => !name.startsWith('.') && !name.includes('.sqlite'));
  const r2UpToDate =
    hasR2Objects &&
    r2Stamp &&
    r2Stamp.sha256 === r2Sha256 &&
    r2Stamp.imageSha256 === imageSha256 &&
    Array.isArray(r2Stamp.r2Keys) &&
    r2Stamp.r2Keys.length === sortedR2Keys.length &&
    r2Stamp.r2Keys.every((key, idx) => key === sortedR2Keys[idx]);

  if (!r2UpToDate) {
    const pngPath = path.join(tmpDir, 'seed-image.png');
    fs.writeFileSync(pngPath, pngBytes);
    for (const key of r2Keys) {
      runWrangler(
        [
          'r2',
          'object',
          'put',
          `kk-life-storage-dev/${key}`,
          '--local',
          '--persist-to',
          PERSIST_DIR,
          '--file',
          pngPath,
          '--content-type',
          'image/png',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      );
    }
    fs.writeFileSync(
      r2Marker,
      JSON.stringify(
        {
          r2Keys: sortedR2Keys,
          imageSha256,
          sha256: r2Sha256,
          uploadedAt: Date.now(),
        },
        null,
        2
      ) + '\n',
      'utf8'
    );
    console.log(`[seed] uploaded ${r2Keys.length} R2 objects (${pngBytes.byteLength} bytes each)`);
  }

  runWrangler(['d1', 'execute', 'DB', '--local', '--persist-to', PERSIST_DIR, '--file', sqlPath], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  console.log('[seed] done');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
