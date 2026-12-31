// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import {
  PreorderVisualTriageService,
  resolveTriageScoreThresholds,
} from '../PreorderVisualTriageService.js';
import { resolveVisualSearchConfig } from '../visual-search/config.js';
import { SalesOrderApplicationService } from '../SalesOrderApplicationService.js';
import { OrderCommandService } from '../OrderCommandService.js';
import { OrderStateTransitionService } from '../OrderStateTransitionService.js';
import { OrderRepository } from '../../repositories/OrderRepository.js';
import {
  DOMAIN_OUTBOX_CONSUMER_REGISTRY,
  DOMAIN_OUTBOX_CONSUMERS,
} from '../DomainOutboxConsumers.js';
import { DOMAIN_EVENT_CATALOG } from '../DomainEventCatalog.js';
import { AppError } from '../../lib/hono/errors.js';
import { isPreviousWriteAssertionError } from '../../lib/db/errors.js';

const NOW = Date.UTC(2026, 11, 20, 2, 0, 0);
let db;
let seq = 0;
const uid = (p) => `${p}-${++seq}`;

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function createR2Stub(fileContents = {}) {
  const get = vi.fn(async (key) => {
    const entry = fileContents[key];
    if (!entry) return null;
    const bytes = entry.bytes || JPEG_BYTES;
    return {
      size: entry.size !== undefined ? entry.size : bytes.byteLength,
      body: { cancel: vi.fn(async () => {}) },
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  });
  return { get };
}

async function seedStore(id, name, shareToPeers = 1) {
  await db
    .prepare(
      `INSERT INTO stores (id, code, name, is_active, has_local_inventory, share_inventory_to_peers, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?, ?)`
    )
    .bind(id, id.toUpperCase(), `${name}-${id}`, shareToPeers, NOW, NOW)
    .run();
}

async function seedSalesperson(id, storeId) {
  await db
    .prepare(
      `INSERT INTO salespersons (id, name, password_hash, access_token, store, store_id, is_active, created_at, updated_at)
       VALUES (?, ?, 'hash', ?, '门店', ?, 1, ?, ?)`
    )
    .bind(id, `销售-${id}`, `token-${id}`, storeId, NOW, NOW)
    .run();
}

async function seedFile(id, storageKey = `files/${id}.jpg`, contentHash = null) {
  await db
    .prepare(
      `INSERT INTO files (id, name, size, mime_type, storage_key, content_hash, created_at, updated_at, is_deleted)
       VALUES (?, ?, 1024, 'image/jpeg', ?, ?, ?, ?, 0)`
    )
    .bind(id, `${id}.jpg`, storageKey, contentHash, NOW, NOW)
    .run();
}

async function seedProductWithVariant({
  productId,
  variantId,
  sku,
  price = 1000,
  moq = 5,
  orderStep = 5,
  packSize = 5,
}) {
  await db
    .prepare(
      'INSERT INTO products (id, name, brand, images, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .bind(productId, `商品-${productId}`, 'BrandX', '[]', NOW, NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, moq, order_step, pack_size, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    )
    .bind(variantId, productId, sku, price, 300, moq, orderStep, packSize, NOW, NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO product_projection (product_id, active_variant_count, updated_at)
       VALUES (?, 1, ?)
       ON CONFLICT(product_id) DO UPDATE SET active_variant_count = 1, updated_at = excluded.updated_at`
    )
    .bind(productId, NOW)
    .run();
}

beforeAll(async () => {
  db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
});

afterAll(() => {
  try {
    db.close?.();
  } catch {
    // ignore
  }
});

beforeEach(() => {
  seq += 1000;
});

async function seedOrder({
  orderId,
  orderNo,
  spId,
  storeId,
  status = 'pending',
  lines = [],
  mainImageId = null,
}) {
  const nowMs = NOW;
  await db
    .prepare(
      `INSERT INTO orders (
         id, order_no, salesperson_id, original_data, current_data, status, main_image_id,
         quantity, deadline_date, store_id, summary_name, created_at, updated_at
       ) VALUES (?, ?, ?, '{}', '{}', ?, ?, 1, '2027-01-20', ?, '测试订单', ?, ?)`
    )
    .bind(orderId, orderNo, spId, status, mainImageId, storeId, nowMs, nowMs)
    .run();

  const lineIds = [];
  for (const line of lines) {
    const lineId = line.id || uid('ol');
    lineIds.push(lineId);
    await db
      .prepare(
        `INSERT INTO order_lines (
           id, order_id, product_id, variant_id, snapshot_name, snapshot_sku, snapshot_specs,
           snapshot_image, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty,
           cancelled_qty, display_status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?)`
      )
      .bind(
        lineId,
        orderId,
        line.productId || null,
        line.variantId || null,
        line.name || '订单行',
        line.sku || null,
        JSON.stringify(line.specs || {}),
        line.imageFileId || mainImageId || null,
        line.quantity || 2,
        line.displayStatus || 'unprocured',
        nowMs,
        nowMs
      )
      .run();
  }
  return lineIds;
}

async function createPendingTriageRow({
  resultId = uid('tri'),
  orderId,
  orderLineId,
  imageFileId,
}) {
  await db
    .prepare(
      `INSERT INTO preorder_visual_triage_results (
         id, order_id, order_line_id, image_file_id, status, run_seq, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)`
    )
    .bind(resultId, orderId, orderLineId, imageFileId, NOW, NOW)
    .run();
  return resultId;
}

describe('PreorderVisualTriage registry & order-create same-batch Outbox wiring', () => {
  it('registers preorderVisualTriage consumer and event catalog definition', () => {
    expect(DOMAIN_EVENT_CATALOG.preorder_visual_triage_requested.consumers).toEqual([
      'preorderVisualTriage',
    ]);
    expect(DOMAIN_OUTBOX_CONSUMER_REGISTRY.preorderVisualTriage.stage).toBe(3);
    expect(DOMAIN_OUTBOX_CONSUMER_REGISTRY.preorderVisualTriage.enabled).toBe(true);
    expect(DOMAIN_OUTBOX_CONSUMER_REGISTRY.preorderVisualTriage.replayable).toBe(true);
    expect(typeof DOMAIN_OUTBOX_CONSUMERS.preorderVisualTriage).toBe('function');
  });

  it('SalesOrderApplicationService.prepareCreateBatch writes triage placeholder + outbox + job in the same batch for unbound image lines only', async () => {
    const sfx = uid('sc');
    const stId = `st-${sfx}`;
    const spId = `sp-${sfx}`;
    const fileId = `file-${sfx}`;
    await seedStore(stId, '门店S');
    await seedSalesperson(spId, stId);
    await seedFile(fileId);

    const svc = new SalesOrderApplicationService(db);
    const unboundLine = {
      name: '客户实拍无标外套',
      brand: '',
      category: '',
      series: '',
      sku: '',
      size: 'M',
      color: '黑色',
      material: '',
      remark: '',
      deadline: '2027-01-20',
      quantity: 3,
      productId: null,
      variantId: null,
      unitPrice: 800,
    };
    const prepared = {
      resolvedOrderStoreId: stId,
      isSingleLine: true,
      primaryLine: unboundLine,
      linesWithImages: [{ ...unboundLine, mainImageId: null }],
      headerData: {
        name: unboundLine.name,
        size: 'M',
        color: '黑色',
        material: '',
        remark: '',
        deadline: '2027-01-20',
        brand: '',
        category: '',
        series: '',
        sku: '',
      },
      resolvedHeaderImageId: fileId,
      fileIds: [fileId],
      totalQuantity: 3,
      effectiveVariantId: null,
      lineCount: 1,
    };

    const batch = await svc.prepareCreateBatch({
      salesperson: { id: spId, name: '销售S' },
      data: { fileIds: [fileId], storeId: stId, deadline: '2027-01-20' },
      prepared,
      commandId: uid('cmd'),
      extraStatementSlots: 0,
    });
    expect(batch.statements.length).toBeLessThanOrEqual(100);
    await db.batch(batch.statements);

    const rows = await db
      .prepare('SELECT * FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(batch.orderId)
      .all();
    expect(rows.results.length).toBe(1);
    expect(rows.results[0].status).toBe('pending');
    expect(rows.results[0].image_file_id).toBe(fileId);
    expect(rows.results[0].order_line_id).toBeTruthy();

    const outbox = await db
      .prepare(
        "SELECT * FROM domain_outbox WHERE event_type = 'preorder_visual_triage_requested' AND aggregate_id = ?"
      )
      .bind(batch.orderId)
      .all();
    expect(outbox.results.length).toBe(1);
    const jobs = await db
      .prepare("SELECT * FROM outbox_consumer_jobs WHERE consumer_name = 'preorderVisualTriage'")
      .bind()
      .all();
    expect(jobs.results.some((j) => outbox.results.some((o) => o.id === j.event_id))).toBe(true);
  });

  it('OrderCommandService.prepareManagedOrderCreateBatch writes visual triage event for admin unbound preorder with images', async () => {
    const sfx = uid('ac');
    const stId = `st-${sfx}`;
    const spId = `sp-${sfx}`;
    const fileId = `file-${sfx}`;
    await seedStore(stId, '管理端门店');
    await seedSalesperson(spId, stId);
    await seedFile(fileId);

    const cmdSvc = new OrderCommandService(db);
    const validated = {
      hydratedLines: [
        {
          name: '管理端代客无标款',
          brand: '',
          category: '',
          series: '',
          sku: '',
          size: '',
          color: '',
          material: '',
          remark: '',
          deadline: '',
          quantity: 2,
          productId: null,
          variantId: null,
          unitPrice: 600,
        },
      ],
      primaryLine: { productId: null, variantId: null },
      primaryBinding: null,
      boundSnapshot: {
        name: '管理端代客无标款',
        brand: '',
        category: '',
        series: '',
        sku: '',
        size: '',
        color: '',
        material: '',
      },
      totalQuantity: 2,
      nextStatus: 'pending',
      resolvedMainImageId: fileId,
    };
    const batch = await cmdSvc.prepareManagedOrderCreateBatch(
      { salespersonId: spId, storeId: stId, fileIds: [fileId], remark: '' },
      { id: 'admin-1', name: 'Admin' },
      { validated, extraStatementSlots: 0 }
    );
    await db.batch(batch.statements);

    const { results } = await db
      .prepare('SELECT * FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(batch.orderId)
      .all();
    expect(results.length).toBe(1);
    expect(results[0].status).toBe('pending');
  });
});

describe('PreorderVisualTriageService async consumer confidence tiers & 4 purchase clues', () => {
  it('high confidence (>=0.85) aggregates last/min purchase price, supplier, inventory and cross-store merge clues, never auto-binding', async () => {
    const sfx = uid('hi');
    const st1 = `st1-${sfx}`;
    const st2 = `st2-${sfx}`;
    await seedStore(st1, '一店');
    await seedStore(st2, '二店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, st1);
    const fileId = `file-${sfx}`;
    await seedFile(fileId, `files/${fileId}.jpg`);

    // 候选商品与变体
    const p2 = `p-cand-${sfx}`;
    const v2 = `v-cand-${sfx}`;
    await seedProductWithVariant({ productId: p2, variantId: v2, sku: `SKU-${v2}` });
    await db
      .prepare(
        `INSERT INTO variant_upstream_codes (
           id, product_id, variant_id, system_code, system_code_norm, supplier_code, supplier_name,
           purchase_price, currency, is_primary, sort_order, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'active', ?, ?)`
      )
      .bind(
        uid('vuc'),
        p2,
        v2,
        `CODE-${sfx}`,
        `CODE-${sfx}`,
        'SUP-001',
        '原供应商甲厂',
        320,
        'EUR',
        NOW,
        NOW
      )
      .run();

    // 两次已完成历史采购：较早单价 350，最近单价 380
    for (const [ts, cost, poTag] of [
      [NOW - 86400000 * 10, 350, 'old'],
      [NOW - 86400000 * 2, 380, 'new'],
    ]) {
      const poId = `po-${poTag}-${sfx}`;
      await db
        .prepare(
          `INSERT INTO purchase_orders (id, po_no, status, currency, created_at, updated_at, completed_at)
           VALUES (?, ?, 'completed', 'EUR', ?, ?, ?)`
        )
        .bind(poId, `PO-${poTag}-${sfx}`, ts, ts, ts)
        .run();
      await db
        .prepare(
          `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, unit_cost, received_qty, created_at)
           VALUES (?, ?, ?, ?, 10, ?, 10, ?)`
        )
        .bind(uid('poi'), poId, p2, v2, cost, ts)
        .run();
    }

    // 全局库存与门店现货
    await db
      .prepare(
        'INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES (?, 10, 2, 8, ?)'
      )
      .bind(v2, NOW)
      .run();
    await setPeerStock(st1, v2, 3);
    await setPeerStock(st2, v2, 4);

    // 二店已有同变体待采预订单（其他门店合单线索）
    const otherOrderId = `o-other-${sfx}`;
    await seedOrder({
      orderId: otherOrderId,
      orderNo: `PO-OTHER-${sfx}`,
      spId,
      storeId: st2,
      status: 'confirmed',
      lines: [{ variantId: v2, productId: p2, quantity: 6, name: '同款已绑单' }],
    });
    await db
      .prepare(
        "UPDATE order_lines SET procured_qty = 0, display_status = 'unprocured' WHERE order_id = ?"
      )
      .bind(otherOrderId)
      .run();

    // 本单：无标订单行 L1
    const orderId = `o-self-${sfx}`;
    const [lineId] = await seedOrder({
      orderId,
      orderNo: `ORD-${sfx}`,
      spId,
      storeId: st1,
      status: 'pending',
      mainImageId: fileId,
      lines: [{ name: '客户实拍外套', quantity: 3, imageFileId: fileId, specs: { color: '黑' } }],
    });
    await createPendingTriageRow({ orderId, orderLineId: lineId, imageFileId: fileId });

    const searchSpy = vi.fn(async () => ({
      matches: [
        {
          productRow: { id: p2, name: `商品-${p2}`, brand: 'BrandX', images: '[]' },
          visualMatch: { similarity: 0.91, tier: 'high', matchedFileId: fileId },
        },
      ],
      meta: { cacheHit: true },
    }));
    const r2 = createR2Stub({ [`files/${fileId}.jpg`]: { bytes: JPEG_BYTES } });
    const env = { DB: db, R2_BUCKET: r2 };

    const svc = new PreorderVisualTriageService(db);
    const res = await svc.processOutboxEvent({
      env,
      event: { id: 'evt-hi', payload_json: JSON.stringify({ order_id: orderId }) },
      visualSearchService: { searchByImage: searchSpy },
    });

    expect(res.updated).toBe(1);
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(searchSpy.mock.calls[0][0].quotaScope).toBe('backfill');

    const [dto] = await svc.listByOrderId(orderId);
    expect(dto.status).toBe('ready');
    expect(dto.confidenceTier).toBe('high');
    expect(dto.recommendedAction).toBe('link_history');
    expect(dto.topScore).toBeCloseTo(0.91, 5);
    expect(dto.candidates).toHaveLength(1);
    const c0 = dto.candidates[0];
    expect(c0.productId).toBe(p2);
    expect(c0.variantId).toBe(v2);
    expect(c0.clues.purchase.lastPurchasePrice).toBe(380);
    expect(c0.clues.purchase.minPurchasePrice).toBe(350);
    expect(c0.clues.purchase.supplierName).toBe('原供应商甲厂');
    expect(c0.clues.purchase.supplierCode).toBe('SUP-001');
    expect(c0.clues.inventory.globalAvailable).toBe(8);
    expect(c0.clues.inventory.peerStoreStock).toBe(4); // 仅二店 4，排除本店 3
    expect(c0.clues.merge.orderCount).toBe(1);
    expect(c0.clues.merge.totalUnmetQty).toBe(6);
    expect(c0.clues.merge.sampleOrders[0].orderId).toBe(otherOrderId);
    expect(dto.clues.cacheHit).toBe(true);

    // 绝不自动拍板：订单行依然未绑定 variant
    const lineAfter = await db
      .prepare('SELECT variant_id, product_id FROM order_lines WHERE id = ?')
      .bind(lineId)
      .first();
    expect(lineAfter.variant_id).toBeNull();
    expect(lineAfter.product_id).toBeNull();
  });

  async function setPeerStock(storeId, variantId, onHand) {
    await db
      .prepare(
        `INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(store_id, variant_id) DO UPDATE SET on_hand = excluded.on_hand`
      )
      .bind(storeId, variantId, onHand, NOW)
      .run();
  }

  it('medium (0.65..0.85) and low (<0.65) confidence tiers map to expected actions', async () => {
    const sfx = uid('ml');
    const stId = `st-${sfx}`;
    await seedStore(stId, '门店ML');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, stId);
    const pId = `p-${sfx}`;
    const vId = `v-${sfx}`;
    await seedProductWithVariant({ productId: pId, variantId: vId, sku: `SKU-${vId}` });

    for (const [score, expectedTier, expectedAction] of [
      [0.72, 'medium', 'compare_candidates'],
      [0.5, 'low', 'new_sourcing'],
      [0.3, 'low', 'new_sourcing'],
    ]) {
      const fileId = `file-${score}-${sfx}`;
      await seedFile(fileId, `files/${fileId}.jpg`);
      const orderId = `o-${score}-${sfx}`;
      const [lineId] = await seedOrder({
        orderId,
        orderNo: `ORD-${score}-${sfx}`,
        spId,
        storeId: stId,
        mainImageId: fileId,
        lines: [{ name: '无标行', quantity: 1, imageFileId: fileId }],
      });
      await createPendingTriageRow({ orderId, orderLineId: lineId, imageFileId: fileId });

      const svc = new PreorderVisualTriageService(db);
      await svc.processOutboxEvent({
        env: { DB: db, R2_BUCKET: createR2Stub({ [`files/${fileId}.jpg`]: {} }) },
        event: { id: `evt-${score}`, payload_json: JSON.stringify({ order_id: orderId }) },
        visualSearchService: {
          searchByImage: async () => ({
            matches: [
              {
                productRow: { id: pId, name: `商品-${pId}`, images: '[]' },
                visualMatch: { similarity: score, matchedFileId: fileId },
              },
            ],
            meta: {},
          }),
        },
      });

      const [dto] = await svc.listByOrderId(orderId);
      expect(dto.confidenceTier).toBe(expectedTier);
      expect(dto.recommendedAction).toBe(expectedAction);
      expect(dto.status).toBe('ready');
    }
  });

  it('Fail-Closed degrades index-not-ready, quota-exceeded, missing R2 object, oversized file and invalid image into low/new_sourcing ready rows without throwing', async () => {
    const sfx = uid('fc');
    const stId = `st-${sfx}`;
    await seedStore(stId, '降级门店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, stId);

    const cases = [
      {
        tag: 'idx',
        r2: 'ok',
        searchErr: new AppError('商品视觉索引尚未构建完成', 503, 'VISUAL_SEARCH_INDEX_NOT_READY'),
        expectedReason: 'VISUAL_SEARCH_INDEX_NOT_READY',
      },
      {
        tag: 'quota',
        r2: 'ok',
        searchErr: new AppError('额度已用完', 429, 'VISUAL_SEARCH_QUOTA_EXCEEDED'),
        expectedReason: 'VISUAL_SEARCH_QUOTA_EXCEEDED',
      },
      {
        tag: 'invalid',
        r2: 'ok',
        searchErr: new AppError('仅支持 JPEG、PNG 或 WebP 格式图片', 400, 'INVALID_IMAGE'),
        expectedReason: 'INVALID_IMAGE',
      },
      { tag: 'r2missing', r2: 'missing', searchErr: null, expectedReason: 'R2_OBJECT_MISSING' },
      { tag: 'oversize', r2: 'oversize', searchErr: null, expectedReason: 'IMAGE_TOO_LARGE' },
    ];

    for (const c of cases) {
      const fileId = `file-${c.tag}-${sfx}`;
      await seedFile(fileId, `files/${fileId}.jpg`);
      const orderId = `o-${c.tag}-${sfx}`;
      const [lineId] = await seedOrder({
        orderId,
        orderNo: `ORD-${c.tag}-${sfx}`,
        spId,
        storeId: stId,
        mainImageId: fileId,
        lines: [{ name: '降级测试无标行', quantity: 1, imageFileId: fileId }],
      });
      await createPendingTriageRow({ orderId, orderLineId: lineId, imageFileId: fileId });

      let bodyCancelSpy = null;
      let r2Stub;
      if (c.r2 === 'missing') {
        r2Stub = { get: vi.fn(async () => null) };
      } else if (c.r2 === 'oversize') {
        bodyCancelSpy = vi.fn(async () => {});
        r2Stub = {
          get: vi.fn(async () => ({
            size: 99 * 1024 * 1024,
            body: { cancel: bodyCancelSpy },
            arrayBuffer: async () => JPEG_BYTES.buffer,
          })),
        };
      } else {
        r2Stub = createR2Stub({ [`files/${fileId}.jpg`]: {} });
      }

      const searchSpy = vi.fn(async () => {
        if (c.searchErr) throw c.searchErr;
        return { matches: [], meta: {} };
      });
      const svc = new PreorderVisualTriageService(db);
      const res = await svc.processOutboxEvent({
        env: { DB: db, R2_BUCKET: r2Stub },
        event: { id: `evt-${c.tag}`, payload_json: JSON.stringify({ order_id: orderId }) },
        visualSearchService: { searchByImage: searchSpy },
      });
      expect(res.updated).toBe(1);

      const [dto] = await svc.listByOrderId(orderId);
      expect(dto.status).toBe('ready');
      expect(dto.confidenceTier).toBe('low');
      expect(dto.recommendedAction).toBe('new_sourcing');
      expect(dto.topScore).toBe(0);
      expect(dto.errorMessage).toBe(c.expectedReason);
      expect(dto.candidates).toEqual([]);
      if (c.r2 === 'oversize') {
        expect(bodyCancelSpy).toHaveBeenCalledTimes(1);
        expect(searchSpy).not.toHaveBeenCalled();
      }
    }
  });

  it('skips writing stale consumer results when a manual rerun bumps run_seq during retrieval', async () => {
    const sfx = uid('race');
    const stId = `st-${sfx}`;
    await seedStore(stId, '竞态门店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, stId);
    const fileId = `file-${sfx}`;
    await seedFile(fileId, `files/${fileId}.jpg`);
    const orderId = `o-${sfx}`;
    const [lineId] = await seedOrder({
      orderId,
      orderNo: `ORD-${sfx}`,
      spId,
      storeId: stId,
      mainImageId: fileId,
      lines: [{ name: '竞态无标行', quantity: 1, imageFileId: fileId }],
    });
    const resultId = await createPendingTriageRow({
      orderId,
      orderLineId: lineId,
      imageFileId: fileId,
    });

    const svc = new PreorderVisualTriageService(db);
    // 在视觉检索期间，模拟采购员点击了「手动重跑」（run_seq 变为 2，状态仍为 pending）
    const searchSpy = vi.fn(async () => {
      const rerunBatch = await svc.prepareRerun({ resultId, actorId: 'u1', actorName: 'Admin' });
      await db.batch(rerunBatch.statements);
      return { matches: [], meta: {} };
    });

    const res = await svc.processOutboxEvent({
      env: { DB: db, R2_BUCKET: createR2Stub({ [`files/${fileId}.jpg`]: {} }) },
      event: { id: 'evt-old-run', payload_json: JSON.stringify({ order_id: orderId }) },
      visualSearchService: { searchByImage: searchSpy },
    });

    expect(res.updated).toBe(0);
    const row = await db
      .prepare('SELECT status, run_seq FROM preorder_visual_triage_results WHERE id = ?')
      .bind(resultId)
      .first();
    expect(row.status).toBe('pending');
    expect(row.run_seq).toBe(2);

    // rerun 写入的新 Outbox 事件也已存在（建单外独立 1 条 manual_rerun 事件）
    const outboxRows = await db
      .prepare(
        "SELECT payload_json FROM domain_outbox WHERE event_type = 'preorder_visual_triage_requested' AND aggregate_id = ?"
      )
      .bind(orderId)
      .all();
    expect(
      outboxRows.results.some((r) => JSON.parse(r.payload_json).trigger_source === 'manual_rerun')
    ).toBe(true);
  });
});

describe('PreorderVisualTriageService human link-back, sourcing & concurrency guards', () => {
  async function setupReadyUnboundOrder({ status = 'confirmed', qty = 4 } = {}) {
    const sfx = uid('lk');
    const stId = `st-${sfx}`;
    await seedStore(stId, '回写门店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, stId);
    const fileId = `file-${sfx}`;
    await seedFile(fileId, `files/${fileId}.jpg`);
    const pId = `p-${sfx}`;
    const vId = `v-${sfx}`;
    await seedProductWithVariant({ productId: pId, variantId: vId, sku: `SKU-${sfx}` });
    await db
      .prepare(
        'INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES (?, 20, 1, 19, ?)'
      )
      .bind(vId, NOW)
      .run();

    const orderId = `o-${sfx}`;
    const [lineId] = await seedOrder({
      orderId,
      orderNo: `ORD-${sfx}`,
      spId,
      storeId: stId,
      status,
      mainImageId: fileId,
      lines: [{ name: '客户原描述保留名', quantity: qty, imageFileId: fileId }],
    });
    const resultId = await createPendingTriageRow({
      orderId,
      orderLineId: lineId,
      imageFileId: fileId,
    });
    await db
      .prepare(
        "UPDATE preorder_visual_triage_results SET status = 'ready', confidence_tier = 'high' WHERE id = ?"
      )
      .bind(resultId)
      .run();
    return { orderId, lineId, resultId, productId: pId, variantId: vId };
  }

  it('prepareConfirmLink atomically binds line & order header and recalculates reservations via DemandService', async () => {
    const { orderId, lineId, resultId, productId, variantId } = await setupReadyUnboundOrder({
      status: 'confirmed',
      qty: 4,
    });
    const svc = new PreorderVisualTriageService(db);
    const prepared = await svc.prepareConfirmLink({
      resultId,
      productId,
      variantId,
      note: '与采购单历史款一致',
      actorId: 'admin-link',
      actorName: '主理人',
      commandId: uid('cmd'),
    });
    expect(prepared.statements.length).toBeLessThanOrEqual(98);
    await db.batch(prepared.statements);

    const line = await db.prepare('SELECT * FROM order_lines WHERE id = ?').bind(lineId).first();
    expect(line.variant_id).toBe(variantId);
    expect(line.product_id).toBe(productId);
    expect(line.snapshot_name).toBe('客户原描述保留名');
    const variantRow = await db
      .prepare('SELECT sku FROM product_variants WHERE id = ?')
      .bind(variantId)
      .first();
    expect(line.snapshot_sku).toBe(variantRow.sku);
    // 原无标行 unit_price 为空时回填变体售价（1000）
    expect(Number(line.unit_price)).toBe(1000);

    const order = await db
      .prepare('SELECT product_id, variant_id FROM orders WHERE id = ?')
      .bind(orderId)
      .first();
    expect(order.product_id).toBe(productId);
    expect(order.variant_id).toBe(variantId);

    // 需求预留：原无标行无预留，回写后 confirmed 状态净增 4 件预留
    const inv = await db
      .prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?')
      .bind(variantId)
      .first();
    expect(inv.on_hand).toBe(20);
    expect(inv.reserved).toBe(5); // 1 + 4
    expect(inv.available).toBe(15);
    const lineRes = await db
      .prepare('SELECT held_qty FROM order_line_reservations WHERE order_line_id = ?')
      .bind(lineId)
      .first();
    expect(lineRes.held_qty).toBe(4);
    const ledgerCount = await db
      .prepare(
        'SELECT COUNT(*) AS cnt FROM inventory_ledger WHERE variant_id = ? AND reference_id = ?'
      )
      .bind(variantId, orderId)
      .first();
    expect(ledgerCount.cnt).toBe(1);

    const row = await db
      .prepare(
        'SELECT status, reviewed_by, review_note, resolved_variant_id FROM preorder_visual_triage_results WHERE id = ?'
      )
      .bind(resultId)
      .first();
    expect(row.status).toBe('linked');
    expect(row.reviewed_by).toBe('主理人');
    expect(row.resolved_variant_id).toBe(variantId);

    const tl = await db
      .prepare(
        'SELECT action_type, field_name FROM order_timeline WHERE order_id = ? AND action_type = ?'
      )
      .bind(orderId, 'field_updated')
      .all();
    expect(tl.results.length).toBe(1);

    // 提交后投影刷新函数在真实库上可正常执行
    await svc.demandService.refreshProjectionsByVariantIds(prepared.affectedVariantIds);

    // 二次以相同变体重复提交幂等成功；以不同状态（已 linked）不同变体提交 409 冲突
    const again = await svc.prepareConfirmLink({ resultId, variantId });
    expect(again.responseBody.data.alreadyLinked).toBe(true);
    await expect(svc.prepareConfirmLink({ resultId, variantId: 'other-variant' })).rejects.toThrow(
      /不可关联|已关联|状态/
    );
  });

  it('prepareConfirmLink preserves existing manual unit_price and prepareRerun resolves valid image_file_id without FK drift', async () => {
    const first = await setupReadyUnboundOrder({ status: 'pending', qty: 2 });
    await db
      .prepare('UPDATE order_lines SET unit_price = ? WHERE id = ?')
      .bind(888, first.lineId)
      .run();
    const svc = new PreorderVisualTriageService(db);
    const prepared = await svc.prepareConfirmLink({
      resultId: first.resultId,
      variantId: first.variantId,
    });
    await db.batch(prepared.statements);
    const keptLine = await db
      .prepare('SELECT unit_price FROM order_lines WHERE id = ?')
      .bind(first.lineId)
      .first();
    expect(Number(keptLine.unit_price)).toBe(888);

    const second = await setupReadyUnboundOrder({ status: 'pending', qty: 2 });
    const altFileId = `file-alt-${second.resultId}`;
    await seedFile(altFileId, `files/${altFileId}.jpg`);
    const beforeRerun = await db
      .prepare('SELECT image_file_id FROM preorder_visual_triage_results WHERE id = ?')
      .bind(second.resultId)
      .first();
    // 行图为外链 URL、头图为另一文件时，重跑应优先沿用结果行原有效 image_file_id（不被外链覆盖）
    await db
      .prepare('UPDATE order_lines SET snapshot_image = ? WHERE id = ?')
      .bind('https://example.com/ext.jpg', second.lineId)
      .run();
    await db
      .prepare('UPDATE orders SET main_image_id = ? WHERE id = ?')
      .bind(altFileId, second.orderId)
      .run();
    const rerun = await svc.prepareRerun({ resultId: second.resultId });
    await db.batch(rerun.statements);
    const rowAfter = await db
      .prepare(
        'SELECT image_file_id, status, run_seq FROM preorder_visual_triage_results WHERE id = ?'
      )
      .bind(second.resultId)
      .first();
    expect(rowAfter.image_file_id).toBe(beforeRerun.image_file_id);
    expect(rowAfter.status).toBe('pending');
    expect(rowAfter.run_seq).toBe(2);
  });

  it('rolls back entire batch via changes()=1 assertion when order line was concurrently bound', async () => {
    const { lineId, resultId, productId, variantId } = await setupReadyUnboundOrder({
      status: 'pending',
      qty: 3,
    });
    const svc = new PreorderVisualTriageService(db);
    const prepared = await svc.prepareConfirmLink({ resultId, productId, variantId });

    // 并发他人已将订单行绑定到其它变体（构造另一个变体绑定使 CAS WHERE variant_id IS NULL 命中 0 行）
    const otherP = `p-other-race`;
    const otherV = `v-other-race`;
    await seedProductWithVariant({ productId: otherP, variantId: otherV, sku: `SKU-${otherV}` });
    await db
      .prepare('UPDATE order_lines SET variant_id = ?, product_id = ? WHERE id = ?')
      .bind(otherV, otherP, lineId)
      .run();
    // 此时结果行仍是 ready，第一条 UPDATE 会成功，第二条 order_lines 更新 0 行触发断言整批回滚

    await expect(db.batch(prepared.statements)).rejects.toSatisfy((err) =>
      isPreviousWriteAssertionError(err)
    );

    const lineAfter = await db
      .prepare('SELECT variant_id FROM order_lines WHERE id = ?')
      .bind(lineId)
      .first();
    expect(lineAfter.variant_id).toBe(otherV); // 回滚保持并发方写入
    const rowAfter = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(resultId)
      .first();
    expect(rowAfter.status).toBe('ready'); // 第一条 UPDATE 随整批回滚
  });

  it('confirmSourcing and rerun enforce status guards and write expected side effects', async () => {
    const { orderId, lineId, resultId, productId, variantId } = await setupReadyUnboundOrder({
      status: 'pending',
      qty: 2,
    });
    const svc = new PreorderVisualTriageService(db);

    const sourcing = await svc.prepareConfirmSourcing({
      resultId,
      note: '无匹配历史款，转新款寻源',
      actorId: 'buyer-1',
      actorName: '买手甲',
    });
    await db.batch(sourcing.statements);

    const row1 = await db
      .prepare('SELECT status, review_note FROM preorder_visual_triage_results WHERE id = ?')
      .bind(resultId)
      .first();
    expect(row1.status).toBe('sourcing_confirmed');
    expect(row1.review_note).toBe('无匹配历史款，转新款寻源');
    const lineAfterSourcing = await db
      .prepare('SELECT variant_id FROM order_lines WHERE id = ?')
      .bind(lineId)
      .first();
    expect(lineAfterSourcing.variant_id).toBeNull();

    // sourcing_confirmed 状态不可直接关联历史款
    await expect(svc.prepareConfirmLink({ resultId, productId, variantId })).rejects.toThrow(
      /不可关联/
    );

    // 手动重跑：run_seq 递增、回到 pending，并落新 Outbox 事件与审计时间轴
    const beforeEvents = await db
      .prepare(
        "SELECT id FROM domain_outbox WHERE aggregate_id = ? AND event_type = 'preorder_visual_triage_requested'"
      )
      .bind(orderId)
      .all();
    const beforeIds = new Set((beforeEvents.results || []).map((r) => r.id));
    const rerun = await svc.prepareRerun({
      resultId,
      note: '换图重跑',
      actorId: 'buyer-1',
      actorName: '买手甲',
    });
    await db.batch(rerun.statements);
    const row2 = await db
      .prepare(
        'SELECT status, run_seq, error_message, review_note FROM preorder_visual_triage_results WHERE id = ?'
      )
      .bind(resultId)
      .first();
    expect(row2.status).toBe('pending');
    expect(row2.error_message).toBeNull();
    expect(row2.review_note).toBe('换图重跑');
    const afterEvents = await db
      .prepare(
        "SELECT id, payload_json FROM domain_outbox WHERE aggregate_id = ? AND event_type = 'preorder_visual_triage_requested'"
      )
      .bind(orderId)
      .all();
    const newEvent = (afterEvents.results || []).find((r) => !beforeIds.has(r.id));
    expect(newEvent).toBeTruthy();
    const jobs = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM outbox_consumer_jobs WHERE consumer_name = 'preorderVisualTriage' AND event_id = ?"
      )
      .bind(newEvent.id)
      .first();
    expect(jobs.cnt).toBe(1);
    expect(row2.run_seq).toBe(2);
    expect(orderId).toBeTruthy();
  });

  it('confirmLink multi-line branch keeps order header binding NULL and binds each line independently', async () => {
    const sfx = uid('ml2');
    const stId = `st-${sfx}`;
    await seedStore(stId, '多行门店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, stId);
    const fileId = `file-${sfx}`;
    await seedFile(fileId);
    const pId = `p-${sfx}`;
    const vA = `va-${sfx}`;
    const vB = `vb-${sfx}`;
    await seedProductWithVariant({ productId: pId, variantId: vA, sku: `SKUA-${sfx}` });
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, status, created_at, updated_at) VALUES (?, ?, ?, 1100, 'active', ?, ?)"
      )
      .bind(vB, pId, `SKUB-${sfx}`, NOW, NOW)
      .run();
    for (const [vid, onHand] of [
      [vA, 50],
      [vB, 60],
    ]) {
      await db
        .prepare(
          'INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES (?, ?, 0, ?, ?)'
        )
        .bind(vid, onHand, onHand, NOW)
        .run();
    }
    const orderId = `o-${sfx}`;
    const [line1, line2] = await seedOrder({
      orderId,
      orderNo: `ORD-${sfx}`,
      spId,
      storeId: stId,
      status: 'confirmed',
      mainImageId: fileId,
      lines: [
        { name: '行一', quantity: 3, imageFileId: fileId },
        { name: '行二', quantity: 4, imageFileId: fileId },
      ],
    });
    const r1 = await createPendingTriageRow({ orderId, orderLineId: line1, imageFileId: fileId });
    const r2 = await createPendingTriageRow({ orderId, orderLineId: line2, imageFileId: fileId });
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'ready' WHERE id IN (?, ?)")
      .bind(r1, r2)
      .run();

    const svc = new PreorderVisualTriageService(db);
    const p1 = await svc.prepareConfirmLink({
      resultId: r1,
      variantId: vA,
      actorId: 'u1',
      actorName: '买手一号',
    });
    await db.batch(p1.statements);

    const l1 = await db
      .prepare('SELECT variant_id FROM order_lines WHERE id = ?')
      .bind(line1)
      .first();
    const l2 = await db
      .prepare('SELECT variant_id FROM order_lines WHERE id = ?')
      .bind(line2)
      .first();
    expect(l1.variant_id).toBe(vA);
    expect(l2.variant_id).toBeNull();
    const header1 = await db
      .prepare('SELECT product_id, variant_id FROM orders WHERE id = ?')
      .bind(orderId)
      .first();
    expect(header1.product_id).toBeNull();
    expect(header1.variant_id).toBeNull();
    expect(
      (
        await db
          .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
          .bind(vA)
          .first()
      ).reserved
    ).toBe(3);

    const p2 = await svc.prepareConfirmLink({
      resultId: r2,
      variantId: vB,
      actorId: 'u1',
      actorName: '买手一号',
    });
    await db.batch(p2.statements);
    const l2After = await db
      .prepare('SELECT variant_id FROM order_lines WHERE id = ?')
      .bind(line2)
      .first();
    expect(l2After.variant_id).toBe(vB);
    const header2 = await db
      .prepare('SELECT product_id, variant_id FROM orders WHERE id = ?')
      .bind(orderId)
      .first();
    expect(header2.product_id).toBeNull();
    expect(header2.variant_id).toBeNull();
    expect(
      (
        await db
          .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
          .bind(vB)
          .first()
      ).reserved
    ).toBe(4);
    const r1Row = await db
      .prepare('SELECT reviewed_by FROM preorder_visual_triage_results WHERE id = ?')
      .bind(r1)
      .first();
    expect(r1Row.reviewed_by).toBe('买手一号');
  });
});

describe('PreorderVisualTriage queue DTO, merge clue SQL and lease budget', () => {
  it('returns orderNo/storeName and null line when order_line missing; keeps order_id cascade cleanup only', async () => {
    const sfx = uid('dto');
    const stId = `st-${sfx}`;
    await seedStore(stId, 'DTO门店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, stId);
    const fileId = `file-${sfx}`;
    await seedFile(fileId);
    const orderId = `o-${sfx}`;
    const [lineId] = await seedOrder({
      orderId,
      orderNo: `NO-DTO-${sfx}`,
      spId,
      storeId: stId,
      mainImageId: fileId,
      lines: [{ name: '待删行', imageFileId: fileId }],
    });
    await db
      .prepare('UPDATE orders SET store_name_snapshot = ? WHERE id = ?')
      .bind('DTO门店快照', orderId)
      .run();
    await createPendingTriageRow({ orderId, orderLineId: lineId, imageFileId: fileId });

    const svc = new PreorderVisualTriageService(db);
    const before = await svc.listByOrderId(orderId);
    expect(before[0].orderNo).toBe(`NO-DTO-${sfx}`);
    expect(before[0].storeName).toBe('DTO门店快照');
    expect(before[0].line?.snapshotName).toBe('待删行');

    await db.prepare('DELETE FROM order_lines WHERE id = ?').bind(lineId).run();
    const afterLineDelete = await svc.listByOrderId(orderId);
    expect(afterLineDelete).toHaveLength(1);
    expect(afterLineDelete[0].line).toBeNull();

    await db.prepare('DELETE FROM orders WHERE id = ?').bind(orderId).run();
    expect(await svc.listByOrderId(orderId)).toEqual([]);
  });

  it('enriches each variant option with its own clues and caps variant sampleOrders at 3', async () => {
    const sfx = uid('vclue');
    const st1 = `st1-${sfx}`;
    const st2 = `st2-${sfx}`;
    await seedStore(st1, '本店');
    await seedStore(st2, '他店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, st1);
    const fileId = `file-${sfx}`;
    await seedFile(fileId);
    const pId = `p-${sfx}`;
    const v1 = `v1-${sfx}`;
    const v2 = `v2-${sfx}`;
    await seedProductWithVariant({ productId: pId, variantId: v1, sku: `S1-${sfx}` });
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, status, created_at, updated_at) VALUES (?, ?, ?, 1000, 'active', ?, ?)"
      )
      .bind(v2, pId, `S2-${sfx}`, NOW + 1, NOW + 1)
      .run();
    await db
      .prepare(
        'INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES (?, 10, 2, 8, ?), (?, 30, 5, 25, ?)'
      )
      .bind(v1, NOW, v2, NOW)
      .run();

    // 他店 4 个未满足订单行用于 v2（状态 production 也计入合单）
    const stmts = [];
    for (let i = 0; i < 4; i += 1) {
      const oid = `other-${i}-${sfx}`;
      stmts.push(
        db
          .prepare(
            "INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, store_id, created_at, updated_at) VALUES (?, ?, ?, '{}', '{}', 'production', ?, ?, ?)"
          )
          .bind(oid, `ONO-${i}-${sfx}`, spId, st2, NOW + i, NOW + i),
        db
          .prepare(
            "INSERT INTO order_lines (id, order_id, variant_id, snapshot_name, ordered_qty, cancelled_qty, procured_qty, display_status, created_at, updated_at) VALUES (?, ?, ?, '他店行', 4, 0, 1, 'partially_procured', ?, ?)"
          )
          .bind(`ol-${i}-${sfx}`, oid, v2, NOW + i, NOW + i)
      );
    }
    await db.batch(stmts);

    const orderId = `self-${sfx}`;
    const [lineId] = await seedOrder({
      orderId,
      orderNo: `SELF-${sfx}`,
      spId,
      storeId: st1,
      mainImageId: fileId,
      lines: [{ name: '本单', imageFileId: fileId }],
    });
    await createPendingTriageRow({ orderId, orderLineId: lineId, imageFileId: fileId });

    const svc = new PreorderVisualTriageService(db);
    await svc.processOutboxEvent({
      env: { DB: db, R2_BUCKET: createR2Stub({ [`files/${fileId}.jpg`]: {} }) },
      event: { id: `ev-${sfx}`, payload_json: JSON.stringify({ order_id: orderId }) },
      visualSearchService: {
        searchByImage: vi.fn(async () => ({
          matches: [
            {
              productRow: { id: pId, name: '候选', images: '[]' },
              visualMatch: { similarity: 0.9, matchedFileId: fileId },
            },
          ],
          meta: {},
        })),
      },
    });
    const [dto] = await svc.listByOrderId(orderId);
    const c0 = dto.candidates[0];
    expect(c0.availableQuantity).toBe(8); // 默认变体 v1
    expect(c0.variants).toHaveLength(2);
    const v2Entry = c0.variants.find((v) => v.variantId === v2);
    expect(v2Entry.availableQuantity).toBe(25);
    expect(v2Entry.clues.inventory.globalAvailable).toBe(25);
    expect(v2Entry.clues.merge.orderCount).toBe(4);
    expect(v2Entry.clues.merge.totalUnmetQty).toBe(12);
    expect(v2Entry.clues.merge.sampleOrders.length).toBeLessThanOrEqual(3);
    expect(v2Entry.clues.merge.otherStoreCount).toBe(1);
  });

  it('persists completed image groups and throws PREORDER_TRIAGE_LEASE_BUDGET when wall clock budget is exceeded', async () => {
    const sfx = uid('budget');
    const stId = `st-${sfx}`;
    await seedStore(stId, '预算门店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, stId);
    const fileA = `fileA-${sfx}`;
    const fileB = `fileB-${sfx}`;
    await seedFile(fileA);
    await seedFile(fileB);
    const orderId = `o-${sfx}`;
    const [la, lb] = await seedOrder({
      orderId,
      orderNo: `B-${sfx}`,
      spId,
      storeId: stId,
      lines: [
        { name: 'A', imageFileId: fileA },
        { name: 'B', imageFileId: fileB },
      ],
    });
    const rA = await createPendingTriageRow({
      resultId: `ra-${sfx}`,
      orderId,
      orderLineId: la,
      imageFileId: fileA,
    });
    const rB = await createPendingTriageRow({
      resultId: `rb-${sfx}`,
      orderId,
      orderLineId: lb,
      imageFileId: fileB,
    });

    const realNow = Date.now();
    let clockCalls = 0;
    const clockSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      clockCalls += 1;
      return clockCalls === 1 ? realNow : realNow + 20_000;
    });
    try {
      const svc = new PreorderVisualTriageService(db);
      await expect(
        svc.processOutboxEvent({
          env: {
            DB: db,
            R2_BUCKET: createR2Stub({ [`files/${fileA}.jpg`]: {}, [`files/${fileB}.jpg`]: {} }),
            PREORDER_TRIAGE_BATCH_BUDGET_MS: '10000',
          },
          event: { id: `ev-b-${sfx}`, payload_json: JSON.stringify({ order_id: orderId }) },
          visualSearchService: { searchByImage: vi.fn(async () => ({ matches: [], meta: {} })) },
        })
      ).rejects.toMatchObject({ code: 'PREORDER_TRIAGE_LEASE_BUDGET' });
    } finally {
      clockSpy.mockRestore();
    }

    const aRow = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(rA)
      .first();
    const bRow = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(rB)
      .first();
    expect(aRow.status).toBe('ready');
    expect(bRow.status).toBe('pending');

    // 重投只处理剩余 pending 行，不重复检索已 ready 图片
    const svc2 = new PreorderVisualTriageService(db);
    const searchAgain = vi.fn(async () => ({ matches: [], meta: {} }));
    await svc2.processOutboxEvent({
      env: { DB: db, R2_BUCKET: createR2Stub({ [`files/${fileB}.jpg`]: {} }) },
      event: { id: `ev-b2-${sfx}`, payload_json: JSON.stringify({ order_id: orderId }) },
      visualSearchService: { searchByImage: searchAgain },
    });
    expect(searchAgain).toHaveBeenCalledTimes(1);
    expect(
      (
        await db
          .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
          .bind(rB)
          .first()
      ).status
    ).toBe('ready');
  });
});

describe('PreorderVisualTriageService 状态/归档/超时/合单加固回归', () => {
  async function makeReadyFixture({ status = 'confirmed', qty = 3, extraLines = 0 } = {}) {
    const sfx = uid('hard');
    const stId = `st-h-${sfx}`;
    await seedStore(stId, '加固门店');
    const spId = `sp-h-${sfx}`;
    await seedSalesperson(spId, stId);
    const fileId = `file-h-${sfx}`;
    await seedFile(fileId, `files/${fileId}.jpg`);
    const pId = `p-h-${sfx}`;
    const vId = `v-h-${sfx}`;
    await seedProductWithVariant({ productId: pId, variantId: vId, sku: `SKU-H-${sfx}` });
    await db
      .prepare(
        'INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES (?, 30, 0, 30, ?)'
      )
      .bind(vId, NOW)
      .run();
    const orderId = `o-h-${sfx}`;
    const lineIds = await seedOrder({
      orderId,
      orderNo: `ORD-H-${sfx}`,
      spId,
      storeId: stId,
      status,
      mainImageId: fileId,
      lines: [
        ...Array.from({ length: extraLines }, () => ({ quantity: 1 })),
        { name: '加固无标行', quantity: qty, imageFileId: fileId },
      ],
    });
    const lineId = lineIds.at(-1);
    const resultId = await createPendingTriageRow({
      resultId: `tri-h-${sfx}`,
      orderId,
      orderLineId: lineId,
      imageFileId: fileId,
    });
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'ready' WHERE id = ?")
      .bind(resultId)
      .run();
    return { stId, spId, fileId, pId, vId, orderId, lineId, resultId };
  }

  const clock = { now: () => NOW };

  async function prepareConfirmation(path, order, siblingId) {
    if (path === '管理端编辑') {
      return new OrderCommandService(db, clock).prepareManagedOrderUpdateBatch({
        order,
        finalUpdates: { status: 'confirmed' },
        allowedFields: ['status'],
      });
    }
    const service = new OrderStateTransitionService(db, clock);
    if (path === '批量') {
      const orders = siblingId ? [{ id: siblingId, status: 'pending' }, order] : [order];
      return service.prepareBatchTransition({
        orders,
        ids: orders.map(({ id }) => id),
        targetStatus: 'confirmed',
      });
    }
    return service.prepareSingleTransition({ order, targetStatus: 'confirmed' });
  }

  function expectReservation(f, quantity) {
    expect(db.sqlite.prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?').get(f.vId))
      .toEqual({ reserved: quantity });
    expect(db.sqlite.prepare(
      'SELECT variant_id, held_qty FROM order_line_reservations WHERE order_line_id = ?'
    ).all(f.lineId)).toEqual(quantity ? [{ variant_id: f.vId, held_qty: quantity }] : []);
  }

  it('管理端确认前订单已被删除时返回并发冲突', async () => {
    const order = { id: uid('removed'), status: 'pending' };
    await expect(prepareConfirmation('管理端编辑', order)).rejects.toMatchObject({ statusCode: 409 });
  });

  describe.each(['单笔', '批量', '管理端编辑'])('%s确认与归并同毫秒提交', (path) => {
    async function prepareRace() {
      // 批量用 100 行检验绑定参数预算，绑定非首行，头表规格及行数、总量均不变。
      const f = await makeReadyFixture({ status: 'pending', qty: 2, extraLines: path === '批量' ? 99 : 0 });
      const siblingId = uid('sibling');
      if (path === '批量') {
        await seedOrder({ orderId: siblingId, orderNo: siblingId, spId: f.spId, storeId: f.stId });
      }
      const order = await new OrderRepository(db).findById(f.orderId);
      const confirm = () => prepareConfirmation(path, order, siblingId);
      const triage = new PreorderVisualTriageService(db, clock);
      const link = () => triage.prepareConfirmLink({ resultId: f.resultId, variantId: f.vId });
      return { f, siblingId, confirm, link };
    }

    it('先绑定使旧确认整批回滚，重新准备时不信任调用方旧行', async () => {
      const { f, siblingId, confirm, link } = await prepareRace();
      const stale = await confirm();
      await db.batch((await link()).statements);
      await expect(db.batch(stale.statements)).rejects.toSatisfy(isPreviousWriteAssertionError);
      const header = db.sqlite.prepare('SELECT status, updated_at FROM orders WHERE id = ?');
      expect(header.get(f.orderId)).toEqual({ status: 'pending', updated_at: NOW });
      if (path === '批量') {
        expect(header.get(siblingId).status).toBe('pending');
        expect(db.sqlite.prepare('SELECT id FROM order_timeline WHERE order_id = ?').all(siblingId)).toEqual([]);
      }
      expectReservation(f, 0);
      const retry = await confirm();
      await db.batch(retry.statements);
      expect(header.get(f.orderId).status).toBe('confirmed');
      if (path === '批量') expect(header.get(siblingId).status).toBe('confirmed');
      expectReservation(f, 2);
    });

    it('先确认使旧绑定回滚，重新绑定时按已确认状态预留', async () => {
      const { f, confirm, link } = await prepareRace();
      const stale = await link();
      await db.batch((await confirm()).statements);
      await expect(db.batch(stale.statements)).rejects.toSatisfy(isPreviousWriteAssertionError);
      expect(db.sqlite.prepare('SELECT variant_id FROM order_lines WHERE id = ?').get(f.lineId).variant_id).toBeNull();
      expectReservation(f, 0);
      await db.batch((await link()).statements);
      expectReservation(f, 2);
    });

    it('无行旧订单以头表为准，拒绝同毫秒改量且不向虚拟行写入预留', async () => {
      const f = await makeReadyFixture({ status: 'pending' });
      const id = uid('legacy');
      await seedOrder({ orderId: id, orderNo: id, spId: f.spId, storeId: f.stId });
      db.sqlite.prepare('UPDATE orders SET product_id = ?, variant_id = ? WHERE id = ?')
        .run(f.pId, f.vId, id);
      const order = await new OrderRepository(db).findById(id);
      expect(order.lines).toHaveLength(1);
      const stale = await prepareConfirmation(path, order);
      db.sqlite.prepare('UPDATE orders SET quantity = 4 WHERE id = ?').run(id);
      await expect(db.batch(stale.statements)).rejects.toSatisfy(isPreviousWriteAssertionError);
      const retry = await prepareConfirmation(path, order);
      await db.batch(retry.statements);
      expect(db.sqlite.prepare('SELECT status, quantity FROM orders WHERE id = ?').get(id))
        .toEqual({ status: 'confirmed', quantity: 4 });
      expect(db.sqlite.prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?').get(f.vId))
        .toEqual({ reserved: 4 });
      expect(db.sqlite.prepare('SELECT held_qty FROM order_line_reservations WHERE order_id = ?').all(id))
        .toEqual([]);
    });
  });

  it('行数、规格及总需求不变时也拒绝两行互换订购数量', async () => {
    const f = await makeReadyFixture({ status: 'pending', qty: 2, extraLines: 1 });
    const order = await new OrderRepository(db).findById(f.orderId);
    const stale = await prepareConfirmation('管理端编辑', order);
    db.sqlite.prepare('UPDATE order_lines SET ordered_qty = 3 - ordered_qty WHERE order_id = ?')
      .run(f.orderId);
    await expect(db.batch(stale.statements)).rejects.toSatisfy(isPreviousWriteAssertionError);
    expect(db.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(f.orderId).status).toBe('pending');
  });

  it('prepareConfirmLink rejects void/rejected/fulfilled/delivered orders and production status', async () => {
    for (const status of ['void', 'rejected', 'fulfilled', 'delivered', 'production']) {
      const f = await makeReadyFixture({ status });
      const svc = new PreorderVisualTriageService(db);
      await expect(
        svc.prepareConfirmLink({ resultId: f.resultId, variantId: f.vId })
      ).rejects.toMatchObject({ statusCode: 409 });
    }
  });

  it('prepareConfirmLink keeps alreadyLinked idempotent replay safe even after order becomes void', async () => {
    const f = await makeReadyFixture({ status: 'confirmed' });
    const svc = new PreorderVisualTriageService(db);
    const first = await svc.prepareConfirmLink({ resultId: f.resultId, variantId: f.vId });
    await db.batch(first.statements);

    await db.prepare("UPDATE orders SET status = 'void' WHERE id = ?").bind(f.orderId).run();
    const replay = await svc.prepareConfirmLink({ resultId: f.resultId, variantId: f.vId });
    expect(replay.statements).toEqual([]);
    expect(replay.responseBody.data.alreadyLinked).toBe(true);
  });

  it('prepareConfirmLink rolls back whole batch without dead reservation when order concurrently becomes void', async () => {
    const f = await makeReadyFixture({ status: 'confirmed', qty: 4 });
    const svc = new PreorderVisualTriageService(db);
    const prepared = await svc.prepareConfirmLink({ resultId: f.resultId, variantId: f.vId });

    const sqlTexts = prepared.statements.map((s) => String(s._sql || ''));
    expect(sqlTexts.some((sql) => sql.includes('UPDATE orders') && sql.includes('AND status = ?'))).toBe(
      true
    );
    expect(
      sqlTexts.some(
        (sql) =>
          sql.includes('UPDATE order_lines') &&
          sql.includes("display_status <> 'cancelled'") &&
          sql.includes('COALESCE(cancelled_qty, 0) = 0') &&
          sql.includes('COALESCE(reserved_qty, 0) = 0')
      )
    ).toBe(true);

    // 并发请求把订单 confirmed -> void 并释放原预留
    await db.prepare("UPDATE orders SET status = 'void' WHERE id = ?").bind(f.orderId).run();

    await expect(db.batch(prepared.statements)).rejects.toSatisfy((err) =>
      isPreviousWriteAssertionError(err)
    );

    const triage = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(f.resultId)
      .first();
    expect(triage.status).toBe('ready');
    const line = await db.prepare('SELECT variant_id FROM order_lines WHERE id = ?').bind(f.lineId).first();
    expect(line.variant_id).toBeNull();
    const inv = await db
      .prepare('SELECT on_hand, reserved FROM inventory_balances WHERE variant_id = ?')
      .bind(f.vId)
      .first();
    expect(Number(inv.reserved)).toBe(0);
    const resRows = await db
      .prepare('SELECT COUNT(*) AS cnt FROM order_line_reservations WHERE order_line_id = ?')
      .bind(f.lineId)
      .first();
    expect(Number(resRows.cnt)).toBe(0);
  });

  it('prepareConfirmLink guards cancelled lines via precheck and concurrent SQL update', async () => {
    const f1 = await makeReadyFixture({ status: 'confirmed' });
    const svc = new PreorderVisualTriageService(db);
    await db.prepare('UPDATE order_lines SET cancelled_qty = 1 WHERE id = ?').bind(f1.lineId).run();
    await expect(
      svc.prepareConfirmLink({ resultId: f1.resultId, variantId: f1.vId })
    ).rejects.toMatchObject({ statusCode: 409 });

    const f2 = await makeReadyFixture({ status: 'confirmed' });
    const prepared = await svc.prepareConfirmLink({ resultId: f2.resultId, variantId: f2.vId });
    await db
      .prepare("UPDATE order_lines SET display_status = 'cancelled', cancelled_qty = 3 WHERE id = ?")
      .bind(f2.lineId)
      .run();
    await expect(db.batch(prepared.statements)).rejects.toSatisfy((err) =>
      isPreviousWriteAssertionError(err)
    );
    const row = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(f2.resultId)
      .first();
    expect(row.status).toBe('ready');
  });

  it('confirmSourcing blocks void/terminal orders but keeps sourcing_confirmed idempotent replay; rerun enforces line and order guards', async () => {
    const f1 = await makeReadyFixture({ status: 'void' });
    const svc = new PreorderVisualTriageService(db);
    await expect(svc.prepareConfirmSourcing({ resultId: f1.resultId })).rejects.toMatchObject({
      statusCode: 409,
    });

    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'sourcing_confirmed' WHERE id = ?")
      .bind(f1.resultId)
      .run();
    const replaySrc = await svc.prepareConfirmSourcing({ resultId: f1.resultId });
    expect(replaySrc.responseBody.data.status).toBe('sourcing_confirmed');
    expect(replaySrc.statements).toEqual([]);

    // 已绑定变体的行禁止重跑
    const f2 = await makeReadyFixture({ status: 'pending' });
    await db
      .prepare('UPDATE order_lines SET variant_id = ?, product_id = ? WHERE id = ?')
      .bind(f2.vId, f2.pId, f2.lineId)
      .run();
    await expect(svc.prepareRerun({ resultId: f2.resultId })).rejects.toMatchObject({
      statusCode: 409,
    });

    // 已取消行禁止重跑
    const f3 = await makeReadyFixture({ status: 'pending' });
    await db.prepare('UPDATE order_lines SET cancelled_qty = 1 WHERE id = ?').bind(f3.lineId).run();
    await expect(svc.prepareRerun({ resultId: f3.resultId })).rejects.toMatchObject({
      statusCode: 409,
    });

    // 作废订单禁止重跑
    const f4 = await makeReadyFixture({ status: 'void' });
    await expect(svc.prepareRerun({ resultId: f4.resultId })).rejects.toMatchObject({
      statusCode: 409,
    });

    // 订单行不存在 -> NotFound (404)
    const f5 = await makeReadyFixture({ status: 'pending' });
    await db.prepare('DELETE FROM order_lines WHERE id = ?').bind(f5.lineId).run();
    await expect(svc.prepareRerun({ resultId: f5.resultId })).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('prepareConfirmLink rolls back whole batch via changes()=0 when ordered_qty is concurrently modified on a confirmed order', async () => {
    const f = await makeReadyFixture({ status: 'confirmed', qty: 4 });
    const svc = new PreorderVisualTriageService(db);
    const prepared = await svc.prepareConfirmLink({ resultId: f.resultId, variantId: f.vId });

    // 并发请求在 confirmLink 落库前修改了订单行 ordered_qty（4 -> 7）
    await db.prepare('UPDATE order_lines SET ordered_qty = 7 WHERE id = ?').bind(f.lineId).run();

    await expect(db.batch(prepared.statements)).rejects.toSatisfy((err) =>
      isPreviousWriteAssertionError(err)
    );

    const triage = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(f.resultId)
      .first();
    expect(triage.status).toBe('ready');
    const line = await db
      .prepare('SELECT variant_id, ordered_qty FROM order_lines WHERE id = ?')
      .bind(f.lineId)
      .first();
    expect(line.variant_id).toBeNull();
    expect(Number(line.ordered_qty)).toBe(7);
    const inv = await db
      .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
      .bind(f.vId)
      .first();
    expect(Number(inv.reserved)).toBe(0);
    const resRows = await db
      .prepare('SELECT COUNT(*) AS cnt FROM order_line_reservations WHERE order_line_id = ?')
      .bind(f.lineId)
      .first();
    expect(Number(resRows.cnt)).toBe(0);
  });

  it('prepareConfirmSourcing and prepareRerun enforce SQL-level active order guard on concurrent void/archive while allowing production orders', async () => {
    const svc = new PreorderVisualTriageService(db);

    // 并发作废订单 -> prepareConfirmSourcing SQL 守卫触发 changes()=0 回滚
    const fSrc = await makeReadyFixture({ status: 'confirmed' });
    const preparedSrc = await svc.prepareConfirmSourcing({
      resultId: fSrc.resultId,
      note: '并发作废寻源测试',
    });
    await db.prepare("UPDATE orders SET status = 'void' WHERE id = ?").bind(fSrc.orderId).run();
    await expect(db.batch(preparedSrc.statements)).rejects.toSatisfy((err) =>
      isPreviousWriteAssertionError(err)
    );
    const srcRow = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(fSrc.resultId)
      .first();
    expect(srcRow.status).toBe('ready');

    // 并发归档订单 -> prepareRerun SQL 守卫触发 changes()=0 回滚，且不写入新 Outbox
    const fRerun = await makeReadyFixture({ status: 'pending' });
    const preparedRerun = await svc.prepareRerun({
      resultId: fRerun.resultId,
      note: '并发归档重跑测试',
    });
    await db
      .prepare('UPDATE orders SET archived_at = ? WHERE id = ?')
      .bind(NOW, fRerun.orderId)
      .run();
    await expect(db.batch(preparedRerun.statements)).rejects.toSatisfy((err) =>
      isPreviousWriteAssertionError(err)
    );
    const rerunRow = await db
      .prepare('SELECT status, run_seq FROM preorder_visual_triage_results WHERE id = ?')
      .bind(fRerun.resultId)
      .first();
    expect(rerunRow.status).toBe('ready');
    expect(Number(rerunRow.run_seq)).toBe(1);
    const rerunEvents = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM domain_outbox WHERE aggregate_id = ? AND event_type = 'preorder_visual_triage_requested'"
      )
      .bind(fRerun.orderId)
      .first();
    expect(Number(rerunEvents.cnt)).toBe(0);

    // production 状态属于活跃态（与前置内存校验一致），confirmSourcing 与 rerun 均可正常落库
    const fProd = await makeReadyFixture({ status: 'production' });
    const prodSrc = await svc.prepareConfirmSourcing({ resultId: fProd.resultId });
    await db.batch(prodSrc.statements);
    expect(
      (
        await db
          .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
          .bind(fProd.resultId)
          .first()
      ).status
    ).toBe('sourcing_confirmed');

    const prodRerun = await svc.prepareRerun({ resultId: fProd.resultId });
    await db.batch(prodRerun.statements);
    expect(
      (
        await db
          .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
          .bind(fProd.resultId)
          .first()
      ).status
    ).toBe('pending');
  });

  it('excludes archived orders from queue/list/Outbox consumption and skips bound or cancelled lines in Outbox', async () => {
    const active = await makeReadyFixture({ status: 'pending' });
    const archived = await makeReadyFixture({ status: 'pending' });
    await db.prepare('UPDATE orders SET archived_at = ? WHERE id = ?').bind(NOW, archived.orderId).run();
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'pending' WHERE id = ?")
      .bind(archived.resultId)
      .run();
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'pending' WHERE id = ?")
      .bind(active.resultId)
      .run();

    const svc = new PreorderVisualTriageService(db);
    expect(await svc.listByOrderId(archived.orderId)).toEqual([]);
    const queue = await svc.listQueue({ storeIds: [active.stId, archived.stId], limit: 50 });
    const queueIds = queue.items.map((i) => i.id);
    expect(queueIds).toContain(active.resultId);
    expect(queueIds).not.toContain(archived.resultId);
    const scopedTotal = await svc.listQueue({ storeIds: [archived.stId] });
    expect(scopedTotal.total).toBe(0);

    const searchSpy = vi.fn(async () => ({ matches: [], meta: {} }));
    const archivedRes = await svc.processOutboxEvent({
      env: { DB: db, R2_BUCKET: createR2Stub({ [`files/${archived.fileId}.jpg`]: {} }) },
      event: { id: 'ev-arch', payload_json: JSON.stringify({ order_id: archived.orderId }) },
      visualSearchService: { searchByImage: searchSpy },
    });
    expect(archivedRes).toEqual({
      skipped: true,
      processed: 0,
      reason: 'ORDER_ARCHIVED_OR_MISSING',
    });
    expect(searchSpy).not.toHaveBeenCalled();

    // 已绑定行或已取消行不浪费检索配额
    const bound = await makeReadyFixture({ status: 'pending' });
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'pending' WHERE id = ?")
      .bind(bound.resultId)
      .run();
    await db.prepare('UPDATE order_lines SET variant_id = ? WHERE id = ?').bind(bound.vId, bound.lineId).run();
    expect(await svc._loadPendingResultRows(bound.orderId)).toEqual([]);

    const cancelled = await makeReadyFixture({ status: 'pending' });
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'pending' WHERE id = ?")
      .bind(cancelled.resultId)
      .run();
    await db
      .prepare("UPDATE order_lines SET display_status = 'cancelled', cancelled_qty = 2 WHERE id = ?")
      .bind(cancelled.lineId)
      .run();
    expect(await svc._loadPendingResultRows(cancelled.orderId)).toEqual([]);
  });

  it('merge clues SUM multiple same-variant lines per order and keep NULL store_id orders in samples without counting them as other stores', async () => {
    const f = await makeReadyFixture({ status: 'confirmed' });
    const sfx = uid('mg');
    const stOther = `st-other-${sfx}`;
    await seedStore(stOther, '他店合单');
    const otherOrder = `ord-merge-${sfx}`;
    const nullStoreOrder = `ord-null-store-${sfx}`;
    await seedOrder({
      orderId: otherOrder,
      orderNo: `NO-M-${sfx}`,
      spId: f.spId,
      storeId: stOther,
      status: 'confirmed',
      lines: [
        { variantId: f.vId, productId: f.pId, quantity: 10 },
        { variantId: f.vId, productId: f.pId, quantity: 5 },
      ],
    });
    await db
      .prepare(
        "UPDATE order_lines SET procured_qty = 2, cancelled_qty = 1, display_status = 'partially_procured' WHERE order_id = ? AND ordered_qty = 10"
      )
      .bind(otherOrder)
      .run();
    await db
      .prepare(
        "UPDATE order_lines SET procured_qty = 1, display_status = 'partially_procured' WHERE order_id = ? AND ordered_qty = 5"
      )
      .bind(otherOrder)
      .run();

    await db
      .prepare(
        `INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, store_id, created_at, updated_at)
         VALUES (?, ?, ?, '{}', '{}', 'pending', NULL, ?, ?)`
      )
      .bind(nullStoreOrder, `NO-NS-${sfx}`, f.spId, NOW + 1000, NOW + 1000)
      .run();
    await db
      .prepare(
        `INSERT INTO order_lines (id, order_id, variant_id, product_id, snapshot_name, ordered_qty, display_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, '无门店样本行', 3, 'unprocured', ?, ?)`
      )
      .bind(`ol-ns-${sfx}`, nullStoreOrder, f.vId, f.pId, NOW + 1000, NOW + 1000)
      .run();

    const svc = new PreorderVisualTriageService(db);
    const mergeMap = await svc._loadMergeClueMap([f.vId], f.orderId, f.stId);
    const clue = mergeMap.get(f.vId);
    // otherOrder 未满足 = (10-1-2) + (5-1) = 11，nullStoreOrder = 3 → 合计 14
    expect(clue.totalUnmetQty).toBe(14);
    expect(clue.orderCount).toBe(2);
    expect(clue.otherStoreCount).toBe(1); // COUNT DISTINCT 忽略 NULL store_id
    const sampleOther = clue.sampleOrders.find((s) => s.orderId === otherOrder);
    expect(sampleOther?.quantity).toBe(11); // SUM 而非任意单行 MAX
    expect(clue.sampleOrders.some((s) => s.orderId === nullStoreOrder)).toBe(true);
  });

  it('preserves PREORDER_TRIAGE_SEARCH_TIMEOUT on soft timeout, persists it, and passes executionCtx to searchByImage', async () => {
    const { PREORDER_TRIAGE_ERROR_REASON_CODES } = await import('../PreorderVisualTriageService.js');
    expect(PREORDER_TRIAGE_ERROR_REASON_CODES).toContain('PREORDER_TRIAGE_SEARCH_TIMEOUT');

    const f = await makeReadyFixture({ status: 'pending' });
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'pending' WHERE id = ?")
      .bind(f.resultId)
      .run();
    const svc = new PreorderVisualTriageService(db);
    const config = resolveVisualSearchConfig({});

    const timeoutOutcome = await svc._fetchAndSearchImage({
      env: { R2_BUCKET: createR2Stub({ [`files/${f.fileId}.jpg`]: {} }) },
      file: { id: f.fileId, storage_key: `files/${f.fileId}.jpg` },
      visualSearchService: { searchByImage: () => new Promise(() => {}) },
      config,
      searchTimeoutMs: 20,
    });
    expect(timeoutOutcome.degradedReason).toBe('PREORDER_TRIAGE_SEARCH_TIMEOUT');

    const pendingRow = await db
      .prepare('SELECT id, run_seq FROM preorder_visual_triage_results WHERE id = ?')
      .bind(f.resultId)
      .first();
    await svc._persistTriageOutcome({
      row: pendingRow,
      outcome: {
        contentHash: timeoutOutcome.contentHash,
        candidates: [],
        clues: { degradedReason: timeoutOutcome.degradedReason },
        degradedReason: timeoutOutcome.degradedReason,
      },
      eventId: null,
      thresholds: resolveTriageScoreThresholds({}),
    });
    const afterTimeout = await svc.listByOrderId(f.orderId);
    expect(afterTimeout[0].status).toBe('ready');
    expect(afterTimeout[0].errorMessage).toBe('PREORDER_TRIAGE_SEARCH_TIMEOUT');

    // executionCtx 透传验证
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'pending' WHERE id = ?")
      .bind(f.resultId)
      .run();
    const executionCtx = { waitUntil: vi.fn() };
    const searchSpy = vi.fn(async () => ({ matches: [], meta: {} }));
    await svc.processOutboxEvent({
      env: { DB: db, R2_BUCKET: createR2Stub({ [`files/${f.fileId}.jpg`]: {} }) },
      event: { id: 'ev-ctx', payload_json: JSON.stringify({ order_id: f.orderId }) },
      visualSearchService: { searchByImage: searchSpy },
      executionCtx,
    });
    expect(searchSpy.mock.calls[0][0].executionCtx).toBe(executionCtx);

    // consumer wrapper 同样透传 executionCtx
    const { preorderVisualTriageOutboxEvent } = await import(
      '../consumers/preorder-visual-triage-consumer.js'
    );
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'pending' WHERE id = ?")
      .bind(f.resultId)
      .run();
    const protoSpy = vi
      .spyOn(PreorderVisualTriageService.prototype, 'processOutboxEvent')
      .mockResolvedValueOnce({ skipped: true, processed: 0 });
    await preorderVisualTriageOutboxEvent({
      db,
      env: { DB: db },
      event: { id: 'ev-wrap', aggregate_id: f.orderId },
      executionCtx,
    });
    expect(protoSpy.mock.calls[0][0].executionCtx).toBe(executionCtx);
    protoSpy.mockRestore();
  });
});
