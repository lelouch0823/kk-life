// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import {
  PreorderRuleCheckService,
  computeRemainingCalendarDays,
  normalizeDeadlineDate,
} from '../PreorderRuleCheckService.js';
import { PREORDER_LEAD_TIME_SETTING_KEY } from '../PreorderRuleCheckService.js';
import { CROSS_STORE_VISIBILITY_SETTING_KEY } from '../StoreInventoryService.js';

const FIXED_NOW = Date.UTC(2026, 11, 31, 4, 0, 0); // 2026-12-31 12:00 UTC+8

let db;
let service;
let seq = 0;
const uid = (p) => `${p}-${++seq}`;

async function seedStore({
  id,
  name,
  isActive = 1,
  hasLocal = 1,
  allowPeerView = null,
  shareToPeers = 1,
  sortOrder = 0,
}) {
  await db
    .prepare(
      `INSERT INTO stores (id, code, name, is_active, has_local_inventory, allow_cross_store_inventory_view, share_inventory_to_peers, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      id.toUpperCase(),
      name,
      isActive,
      hasLocal,
      allowPeerView,
      shareToPeers,
      sortOrder,
      FIXED_NOW,
      FIXED_NOW
    )
    .run();
}

async function seedVariant({
  productId,
  variantId,
  moq = 10,
  orderStep = 5,
  packSize = 10,
  specifications = null,
}) {
  await db
    .prepare(
      'INSERT OR IGNORE INTO products (id, name, specifications, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
    .bind(productId, `商品-${productId}`, specifications, FIXED_NOW, FIXED_NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, moq, order_step, pack_size, status, created_at, updated_at)
       VALUES (?, ?, ?, 100, ?, ?, ?, 'active', ?, ?)`
    )
    .bind(variantId, productId, `SKU-${variantId}`, moq, orderStep, packSize, FIXED_NOW, FIXED_NOW)
    .run();
}

async function setStoreStock(storeId, variantId, onHand) {
  await db
    .prepare(
      `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(store_id, variant_id) DO UPDATE SET on_hand = excluded.on_hand, updated_at = excluded.updated_at`
    )
    .bind(storeId, variantId, onHand, FIXED_NOW)
    .run();
}

beforeAll(async () => {
  db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
});

afterAll(() => {
  try {
    db.close?.();
  } catch {
    // node:sqlite close handled by helper
  }
});

let savedLeadTimeSetting = null;
let savedVisibilitySetting = null;

async function readSettingRow(key) {
  return (
    (await db
      .prepare(
        'SELECT "key", "value", category, description, "updatedAt" FROM SystemSettings WHERE "key" = ?'
      )
      .bind(key)
      .first()) || null
  );
}

async function restoreSettingRow(row, key) {
  if (!row) {
    await db.prepare('DELETE FROM SystemSettings WHERE "key" = ?').bind(key).run();
    return;
  }
  await db
    .prepare(
      `INSERT INTO SystemSettings ("key", "value", category, description, "updatedAt")
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT("key") DO UPDATE SET "value" = excluded."value", category = excluded.category,
         description = excluded.description, "updatedAt" = excluded."updatedAt"`
    )
    .bind(row.key, row.value, row.category, row.description, row.updatedAt)
    .run();
}

beforeEach(async () => {
  service = new PreorderRuleCheckService(db, { now: () => FIXED_NOW });
  savedLeadTimeSetting = await readSettingRow(PREORDER_LEAD_TIME_SETTING_KEY);
  savedVisibilitySetting = await readSettingRow(CROSS_STORE_VISIBILITY_SETTING_KEY);
  seq += 1000;
});

afterEach(async () => {
  await restoreSettingRow(savedLeadTimeSetting, PREORDER_LEAD_TIME_SETTING_KEY);
  await restoreSettingRow(savedVisibilitySetting, CROSS_STORE_VISIBILITY_SETTING_KEY);
});

describe('PreorderRuleCheckService pure date helpers', () => {
  it('normalizes YYYY-MM-DD and computes CN calendar days deterministically', () => {
    expect(normalizeDeadlineDate('2027-01-05T12:30:00Z')).toBe('2027-01-05');
    expect(normalizeDeadlineDate('2026-12-31T16:30:00Z')).toBe('2027-01-01');
    expect(normalizeDeadlineDate('2027-02-30')).toBeNull();
    expect(normalizeDeadlineDate('2026-02-30')).toBeNull();
    expect(normalizeDeadlineDate('')).toBeNull();
    expect(computeRemainingCalendarDays('2026-12-31', FIXED_NOW)).toBe(0);
    expect(computeRemainingCalendarDays('2027-01-07', FIXED_NOW)).toBe(7);
    expect(computeRemainingCalendarDays('2026-12-29', FIXED_NOW)).toBe(-2);
  });
});

describe('PreorderRuleCheckService cross-store transfer visibility & cost isolation', () => {
  it('global manage scope sees shareable peer stores excluding current store and non-sharing stores, with zero cost/supplier fields', async () => {
    const suffix = uid('s1');
    const stA = `store-a-${suffix}`;
    const stB = `store-b-${suffix}`;
    const stC = `store-c-${suffix}`;
    const stD = `store-d-${suffix}`;
    await seedStore({ id: stA, name: 'A店', hasLocal: 1, shareToPeers: 1 });
    await seedStore({ id: stB, name: 'B店', hasLocal: 1, shareToPeers: 1 });
    await seedStore({ id: stC, name: 'C店(不共享)', hasLocal: 1, shareToPeers: 0 });
    await seedStore({ id: stD, name: 'D店(非本地库存)', hasLocal: 0, shareToPeers: 1 });

    const pid = `prod-${suffix}`;
    const vid = `var-${suffix}`;
    await seedVariant({ productId: pid, variantId: vid, moq: 1, orderStep: 1, packSize: 1 });
    await setStoreStock(stA, vid, 3);
    await setStoreStock(stB, vid, 8);
    await setStoreStock(stC, vid, 20);
    await setStoreStock(stD, vid, 50);

    const res = await service.evaluateLines({
      lines: [{ key: 'l1', variantId: vid, productId: pid, quantity: 2 }],
      storeId: stA,
      scope: { mode: 'global', storeIds: null, canViewCost: true },
      viewerStoreIds: [],
    });

    const transfer = res.lines[0].transfer;
    expect(transfer.status).toBe('available');
    expect(transfer.visibilityMode).toBe('exact_quantity');
    expect(transfer.peerStoreCount).toBe(1);
    expect(transfer.totalAvailableQty).toBe(8);
    expect(transfer.stores).toEqual([
      { storeId: stB, storeName: 'B店', storeCode: stB.toUpperCase(), inStock: true, onHand: 8 },
    ]);
    expect(res.summary.transferableLineCount).toBe(1);
    expect(JSON.stringify(res)).not.toMatch(
      /cost_price|costPrice|supplier|purchasePrice|lastPurchasePrice/i
    );
  });

  it('respects anchor store allow_cross_store_inventory_view = 0 (fail-closed off)', async () => {
    const suffix = uid('s2');
    const stA = `store-anchor-${suffix}`;
    const stB = `store-peer-${suffix}`;
    await seedStore({ id: stA, name: '锚点店', hasLocal: 1, allowPeerView: 0, shareToPeers: 1 });
    await seedStore({ id: stB, name: '友店', hasLocal: 1, allowPeerView: 1, shareToPeers: 1 });
    await db
      .prepare(
        `INSERT INTO SystemSettings ("key", "value", category, description, "updatedAt")
         VALUES (?, 'exact_quantity', 'inventory', 'test', ?)
         ON CONFLICT("key") DO UPDATE SET "value" = 'exact_quantity', "updatedAt" = excluded."updatedAt"`
      )
      .bind(CROSS_STORE_VISIBILITY_SETTING_KEY, FIXED_NOW)
      .run();

    const pid = `prod-${suffix}`;
    const vid = `var-${suffix}`;
    await seedVariant({ productId: pid, variantId: vid });
    await setStoreStock(stB, vid, 9);

    const res = await service.evaluateLines({
      lines: [{ key: 'l1', variantId: vid, productId: pid, quantity: 1 }],
      storeId: stA,
      scope: null,
      viewerStoreIds: [stA],
    });

    expect(res.lines[0].transfer.status).toBe('not_visible');
    expect(res.lines[0].transfer.visibilityMode).toBe('off');
    expect(res.lines[0].transfer.stores).toEqual([]);
  });

  it('respects availability_only mode by hiding exact peer quantities', async () => {
    const suffix = uid('s3');
    const stA = `store-anchor-${suffix}`;
    const stB = `store-peer-${suffix}`;
    await seedStore({ id: stA, name: '锚点店B', hasLocal: 1, allowPeerView: 1, shareToPeers: 1 });
    await seedStore({ id: stB, name: '友店B', hasLocal: 1, allowPeerView: 1, shareToPeers: 1 });
    await db
      .prepare(
        `INSERT INTO SystemSettings ("key", "value", category, description, "updatedAt")
         VALUES (?, 'availability_only', 'inventory', 'test', ?)
         ON CONFLICT("key") DO UPDATE SET "value" = 'availability_only', "updatedAt" = excluded."updatedAt"`
      )
      .bind(CROSS_STORE_VISIBILITY_SETTING_KEY, FIXED_NOW)
      .run();

    const pid = `prod-${suffix}`;
    const vid = `var-${suffix}`;
    await seedVariant({ productId: pid, variantId: vid });
    await setStoreStock(stB, vid, 15);

    const res = await service.evaluateLines({
      lines: [{ key: 'l1', variantId: vid, productId: pid, quantity: 1 }],
      storeId: stA,
      scope: null,
      viewerStoreIds: [stA],
    });

    const transfer = res.lines[0].transfer;
    expect(transfer.status).toBe('available');
    expect(transfer.visibilityMode).toBe('availability_only');
    expect(transfer.peerStoreCount).toBe(1);
    expect(transfer.totalAvailableQty).toBeNull();
    expect(transfer.stores[0].inStock).toBe(true);
    expect(transfer.stores[0].onHand).toBeNull();
  });

  it('returns true network peerStoreCount and totalAvailableQty when >10 peer stores have stock, capping stores at 10 ordered by on_hand DESC then sort_order ASC', async () => {
    const suffix = uid('s12');
    const stAnchor = `store-anchor-${suffix}`;
    await seedStore({
      id: stAnchor,
      name: `锚点店-${suffix}`,
      hasLocal: 1,
      allowPeerView: 1,
      shareToPeers: 1,
      sortOrder: 0,
    });

    const pid = `prod-${suffix}`;
    const vid = `var-${suffix}`;
    await seedVariant({ productId: pid, variantId: vid, moq: 1, orderStep: 1, packSize: 1 });
    await setStoreStock(stAnchor, vid, 99); // 本店不计入他店

    // 构造 12 家有货友店：前 4 家库存同为 10，特意让名称字母顺序与 sort_order 相反以验证外层 ORDER BY rn ASC 保留 sort_order 顺序
    const peerSpecs = [
      { idx: 1, name: 'Z-优先店1', onHand: 10, sortOrder: 1 },
      { idx: 2, name: 'Y-优先店2', onHand: 10, sortOrder: 2 },
      { idx: 3, name: 'X-优先店3', onHand: 10, sortOrder: 3 },
      { idx: 4, name: 'W-优先店4', onHand: 10, sortOrder: 4 },
      { idx: 5, name: 'A-高库存店', onHand: 25, sortOrder: 50 },
      { idx: 6, name: 'B-次高库存店', onHand: 15, sortOrder: 40 },
      { idx: 7, name: 'C-门店7', onHand: 8, sortOrder: 7 },
      { idx: 8, name: 'D-门店8', onHand: 7, sortOrder: 8 },
      { idx: 9, name: 'E-门店9', onHand: 6, sortOrder: 9 },
      { idx: 10, name: 'F-门店10', onHand: 5, sortOrder: 10 },
      { idx: 11, name: 'G-截断店11', onHand: 4, sortOrder: 11 },
      { idx: 12, name: 'H-截断店12', onHand: 3, sortOrder: 12 },
    ];
    for (const spec of peerSpecs) {
      const sid = `store-p${spec.idx}-${suffix}`;
      await seedStore({
        id: sid,
        name: spec.name,
        hasLocal: 1,
        allowPeerView: 1,
        shareToPeers: 1,
        sortOrder: spec.sortOrder,
      });
      await setStoreStock(sid, vid, spec.onHand);
    }

    const expectedTotalQty = peerSpecs.reduce((sum, s) => sum + s.onHand, 0); // 113

    const resExact = await service.evaluateLines({
      lines: [{ key: 'l1', variantId: vid, productId: pid, quantity: 1 }],
      storeId: stAnchor,
      scope: { mode: 'global', storeIds: null, canViewCost: true },
      viewerStoreIds: [],
    });
    const transferExact = resExact.lines[0].transfer;
    expect(transferExact.status).toBe('available');
    expect(transferExact.peerStoreCount).toBe(12);
    expect(transferExact.totalAvailableQty).toBe(expectedTotalQty);
    expect(transferExact.stores).toHaveLength(10);
    // 验证排序严格遵循 on_hand DESC, sort_order ASC（同为 10 件的 4 家店按 sortOrder 1->2->3->4 排列，而非字母 W->X->Y->Z）
    expect(transferExact.stores.map((s) => s.storeName)).toEqual([
      'A-高库存店',
      'B-次高库存店',
      'Z-优先店1',
      'Y-优先店2',
      'X-优先店3',
      'W-优先店4',
      'C-门店7',
      'D-门店8',
      'E-门店9',
      'F-门店10',
    ]);

    // availability_only 模式同样保留全网 12 家真实门店数，不泄露总件数和单店件数
    await db
      .prepare(
        `INSERT INTO SystemSettings ("key", "value", category, description, "updatedAt")
         VALUES (?, 'availability_only', 'inventory', 'test', ?)
         ON CONFLICT("key") DO UPDATE SET "value" = 'availability_only', "updatedAt" = excluded."updatedAt"`
      )
      .bind(CROSS_STORE_VISIBILITY_SETTING_KEY, FIXED_NOW)
      .run();
    const resAvail = await service.evaluateLines({
      lines: [{ key: 'l1', variantId: vid, productId: pid, quantity: 1 }],
      storeId: stAnchor,
      scope: null,
      viewerStoreIds: [stAnchor],
    });
    expect(resAvail.lines[0].transfer.peerStoreCount).toBe(12);
    expect(resAvail.lines[0].transfer.totalAvailableQty).toBeNull();
    expect(resAvail.lines[0].transfer.stores).toHaveLength(10);
    expect(resAvail.lines[0].transfer.stores.every((s) => s.onHand === null && s.inStock)).toBe(
      true
    );
  });
});

describe('PreorderRuleCheckService MOQ and deadline rules', () => {
  it('validates MOQ/step/pack from DB and produces suggestedQuantity plus soft warning summary', async () => {
    const suffix = uid('mq');
    const stA = `store-mq-${suffix}`;
    await seedStore({ id: stA, name: 'MOQ门店', hasLocal: 1 });
    const pid = `prod-${suffix}`;
    const vid = `var-${suffix}`;
    await seedVariant({ productId: pid, variantId: vid, moq: 10, orderStep: 5, packSize: 10 });

    const warnRes = await service.evaluateLines({
      lines: [
        { key: 'l1', variantId: vid, productId: pid, quantity: 12 },
        { key: 'l2', variantId: null, quantity: 3 },
        { key: 'l3', variantId: vid, productId: pid, quantity: 10, displayStatus: 'cancelled' },
      ],
      storeId: stA,
      deadline: '2027-01-20',
      scope: { mode: 'global' },
    });

    expect(warnRes.lines[0].quantityRule.status).toBe('warning');
    expect(warnRes.lines[0].quantityRule.reasonCode).toBe('MOQ_STEP_PACK_MISMATCH');
    expect(warnRes.lines[0].quantityRule.suggestedQuantity).toBe(20);
    expect(warnRes.lines[0].quantityRule.constraintsFeasible).toBe(true);
    expect(warnRes.lines[1].quantityRule.status).toBe('skipped');
    expect(warnRes.lines[1].quantityRule.reasonCode).toBe('UNBOUND_LINE');
    expect(warnRes.lines[2].quantityRule.status).toBe('skipped');
    expect(warnRes.lines[2].quantityRule.reasonCode).toBe('CANCELLED_LINE');

    // l1 触发 MOQ warning；l1 与 l2 deadline = 2027-01-20（20 天）为 ok，l3 已取消不计入预警
    expect(warnRes.summary.moqWarningCount).toBe(1);
    expect(warnRes.summary.warningCount).toBe(1);
    expect(warnRes.summary.maxSeverity).toBe('warning');
    expect(warnRes.summary.hasWarnings).toBe(true);

    const okRes = await service.evaluateLines({
      lines: [{ key: 'l1', variantId: vid, quantity: 20 }],
      deadline: '2027-01-20',
      scope: { mode: 'global' },
    });
    expect(okRes.lines[0].quantityRule.status).toBe('ok');
    expect(okRes.summary.warningCount).toBe(0);
    expect(okRes.summary.maxSeverity).toBe('ok');
  });

  it('classifies deadline redline/warning/ok and resolves lead time priority (product spec > setting > default 7)', async () => {
    const suffix = uid('dl');
    const pid = `prod-${suffix}`;
    const vid = `var-${suffix}`;
    await seedVariant({ productId: pid, variantId: vid, moq: 1, orderStep: 1, packSize: 1 });

    // 默认前置期 7 天
    const r1 = await service.evaluateLines({
      lines: [
        { key: 'overdue', variantId: vid, quantity: 1, deadline: '2026-12-30' },
        { key: 'today', variantId: vid, quantity: 1, deadline: '2026-12-31' },
        { key: 'tight', variantId: vid, quantity: 1, deadline: '2027-01-07' },
        { key: 'ok', variantId: vid, quantity: 1, deadline: '2027-01-15' },
        { key: 'none', variantId: vid, quantity: 1, deadline: '' },
      ],
      deadline: '',
      scope: { mode: 'global' },
    });
    expect(r1.defaultLeadTimeDays).toBe(7);
    expect(r1.lines.map((l) => l.deadline.status)).toEqual([
      'redline',
      'redline',
      'warning',
      'ok',
      'unknown',
    ]);
    expect(r1.lines[0].deadline.reasonCode).toBe('DEADLINE_PASSED');
    expect(r1.lines[1].deadline.reasonCode).toBe('INSUFFICIENT_LEAD_TIME');
    expect(r1.lines[2].deadline.reasonCode).toBe('TIGHT_LEAD_TIME');
    expect(r1.summary.redlineCount).toBe(2);

    // SystemSettings 覆盖为 10 天
    await db
      .prepare(
        `INSERT INTO SystemSettings ("key", "value", category, description, "updatedAt")
         VALUES (?, '10', 'procurement', 'test', ?)
         ON CONFLICT("key") DO UPDATE SET "value" = '10', "updatedAt" = excluded."updatedAt"`
      )
      .bind(PREORDER_LEAD_TIME_SETTING_KEY, FIXED_NOW)
      .run();

    const r2 = await service.evaluateLines({
      lines: [{ key: 'k', variantId: vid, quantity: 1, deadline: '2027-01-08' }],
      scope: { mode: 'global' },
    });
    expect(r2.lines[0].deadline.leadTimeDays).toBe(10);
    expect(r2.lines[0].deadline.leadTimeSource).toBe('setting');
    expect(r2.lines[0].deadline.status).toBe('redline'); // 8 天 < 10 天

    // 商品 specifications lead_time_days 覆盖最高优先
    const pid2 = `prod-spec-${suffix}`;
    const vid2 = `var-spec-${suffix}`;
    await seedVariant({
      productId: pid2,
      variantId: vid2,
      moq: 1,
      orderStep: 1,
      packSize: 1,
      specifications: JSON.stringify({ lead_time_days: 3 }),
    });
    const r3 = await service.evaluateLines({
      lines: [{ key: 'k2', variantId: vid2, quantity: 1, deadline: '2027-01-03' }],
      scope: { mode: 'global' },
    });
    expect(r3.lines[0].deadline.leadTimeDays).toBe(3);
    expect(r3.lines[0].deadline.leadTimeSource).toBe('product_spec');
    expect(r3.lines[0].deadline.status).toBe('warning'); // 恰好等于前置期但无缓冲天数，触发 TIGHT_LEAD_TIME

    const r4 = await service.evaluateLines({
      lines: [{ key: 'k3', variantId: vid2, quantity: 1, deadline: '2027-01-06' }],
      scope: { mode: 'global' },
    });
    expect(r4.lines[0].deadline.leadTimeDays).toBe(3);
    expect(r4.lines[0].deadline.status).toBe('ok'); // 6 天 >= 3 + ceil(1.5) = 5 天缓冲线
  });

  it('marks infeasible MOQ/step/pack combinations without a fabricated suggested number', async () => {
    const suffix = uid('inf');
    const pid = `prod-${suffix}`;
    const vid = `var-${suffix}`;
    await seedVariant({ productId: pid, variantId: vid, moq: 5, orderStep: 6, packSize: 4 });
    const res = await service.evaluateLines({
      lines: [{ key: 'bad', variantId: vid, quantity: 1 }],
      scope: { mode: 'global' },
    });
    expect(res.lines[0].quantityRule.status).toBe('warning');
    expect(res.lines[0].quantityRule.suggestedQuantity).toBeNull();
    expect(res.lines[0].quantityRule.constraintsFeasible).toBe(false);
    expect(res.lines[0].quantityRule.message).toBe('MOQ/步长/箱规组合无整数解，请调整商品约束');
  });

  it('distinguishes INVALID_DEADLINE from NO_DEADLINE and reports 100-line truncation summary fields', async () => {
    const invalid = await service.evaluateLines({
      lines: [{ key: 'bad-date', quantity: 1, deadline: '2026-02-30' }],
      scope: { mode: 'global' },
    });
    expect(invalid.lines[0].deadline.status).toBe('unknown');
    expect(invalid.lines[0].deadline.reasonCode).toBe('INVALID_DEADLINE');
    expect(invalid.lines[0].deadline.message).toContain('日期格式无效');

    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({ key: `k${i}`, quantity: 1 }));
    const r51 = await service.evaluateLines({ lines: fiftyOne, scope: { mode: 'global' } });
    expect(r51.lines).toHaveLength(51);
    expect(r51.summary.totalLines).toBe(51);
    expect(r51.summary.totalInputLines).toBe(51);
    expect(r51.summary.truncated).toBe(false);

    const oneOhOne = Array.from({ length: 101 }, (_, i) => ({ key: `k${i}`, quantity: 1 }));
    const r101 = await service.evaluateLines({ lines: oneOhOne, scope: { mode: 'global' } });
    expect(r101.lines).toHaveLength(100);
    expect(r101.summary.totalLines).toBe(100);
    expect(r101.summary.totalInputLines).toBe(101);
    expect(r101.summary.truncated).toBe(true);
  });

  it('caps SystemSettings lead time at 365 days consistently with shared helper', async () => {
    await db
      .prepare(
        `INSERT INTO SystemSettings ("key", "value", category, description, "updatedAt")
         VALUES (?, '{"value":"500"}', 'procurement', 'test', ?)
         ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"`
      )
      .bind(PREORDER_LEAD_TIME_SETTING_KEY, FIXED_NOW)
      .run();
    const loaded = await service._loadDefaultLeadTimeDays();
    expect(loaded).toEqual({ days: 365, source: 'setting' });
  });
});

describe('PreorderRuleCheckService 非活跃变体与非卖品隔离', () => {
  it('archived variants skip MOQ and transfer suggestions without producing summary warnings', async () => {
    const suffix = uid('arch');
    const stA = `store-arch-${suffix}`;
    const stB = `store-arch-peer-${suffix}`;
    await seedStore({ id: stA, name: '归档本店', hasLocal: 1 });
    await seedStore({ id: stB, name: '归档他店', hasLocal: 1 });
    const pid = `prod-arch-${suffix}`;
    const vid = `var-arch-${suffix}`;
    await seedVariant({ productId: pid, variantId: vid, moq: 20, orderStep: 10, packSize: 20 });
    await setStoreStock(stB, vid, 50);
    await db.prepare("UPDATE product_variants SET status = 'archived' WHERE id = ?").bind(vid).run();

    const res = await service.evaluateLines({
      lines: [{ key: 'a1', variantId: vid, productId: pid, quantity: 3, deadline: '2027-01-20' }],
      storeId: stA,
      deadline: '2027-01-20',
      scope: { mode: 'global' },
    });
    const line = res.lines[0];
    expect(line.quantityRule.status).toBe('skipped');
    expect(line.quantityRule.reasonCode).toBe('VARIANT_NOT_FOUND');
    expect(line.quantityRule.suggestedQuantity).toBeNull();
    expect(line.transfer.status).toBe('not_applicable');
    expect(line.transfer.stores).toEqual([]);
    expect(res.summary.moqWarningCount).toBe(0);
    expect(res.summary.warningCount).toBe(0);
    expect(res.summary.transferableLineCount).toBe(0);
    expect(res.summary.checkedLines).toBe(0);
  });

  it('non-sellable category or is_boutique_vm flagged products are treated as non-linkable variants', async () => {
    const suffix = uid('ns');
    const stA = `store-ns-${suffix}`;
    await seedStore({ id: stA, name: '非卖本店', hasLocal: 1 });
    const pCat = `prod-ns-cat-${suffix}`;
    const vCat = `var-ns-cat-${suffix}`;
    await seedVariant({ productId: pCat, variantId: vCat, moq: 12 });
    await db.prepare('UPDATE products SET category = ? WHERE id = ?').bind('专柜物料与试用装', pCat).run();

    const pVm = `prod-ns-vm-${suffix}`;
    const vVm = `var-ns-vm-${suffix}`;
    await seedVariant({ productId: pVm, variantId: vVm, moq: 12 });
    await db
      .prepare(
        'INSERT INTO product_projection (product_id, active_variant_count, is_boutique_vm, updated_at) VALUES (?, 1, 1, ?)'
      )
      .bind(pVm, FIXED_NOW)
      .run();

    const res = await service.evaluateLines({
      lines: [
        { key: 'cat', variantId: vCat, productId: pCat, quantity: 2 },
        { key: 'vm', variantId: vVm, productId: pVm, quantity: 2 },
      ],
      storeId: stA,
      scope: { mode: 'global' },
    });
    expect(res.lines.map((l) => l.quantityRule.reasonCode)).toEqual([
      'VARIANT_NOT_FOUND',
      'VARIANT_NOT_FOUND',
    ]);
    expect(res.lines.every((l) => l.quantityRule.status === 'skipped')).toBe(true);
    expect(res.summary.warningCount).toBe(0);
  });
});

describe('预审降级错误码白名单与双语词典契约', () => {
  it('keeps backend reason code whitelist exactly equal to zh-CN and en errorReason keys', async () => {
    const { PREORDER_TRIAGE_ERROR_REASON_CODES } =
      await import('../PreorderVisualTriageService.js');
    const zh = (await import('../../../src/locales/zh-CN/order.js')).default;
    const en = (await import('../../../src/locales/en/order.js')).default;
    const whitelist = [...PREORDER_TRIAGE_ERROR_REASON_CODES].sort();
    expect(Object.keys(zh.precheck.errorReason).sort()).toEqual(whitelist);
    expect(Object.keys(en.precheck.errorReason).sort()).toEqual(whitelist);
  });
});
