// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../../test/helpers/real-sqlite-d1.js';
import manageOrdersRoutes from '../orders/index.js';
import managePreorderTriageRoutes from '../preorder-triage.js';
import { PreorderVisualTriageService } from '../../../../../services/PreorderVisualTriageService.js';
import { buildPreviousWriteAssertionStatement } from '../../../../../lib/db/assertions.js';
import { AppError } from '../../../errors.js';
import { resolveDataScope } from '../../../_shared/data-scope.js';

const NOW = Date.UTC(2026, 11, 20, 8, 0, 0);

const ST_A = 'store-tri-a';
const ST_B = 'store-tri-b';
const SP_ID = 'sp-tri-1';
const FILE_ID = 'file-tri-1';
const P_ID = 'prod-tri-cand';
const V_ID = 'var-tri-cand';
const SKU = 'SKU-TRI-100';

let db;

const USERS = {
  admin: {
    id: 'u-admin',
    name: 'Admin',
    type: 'user',
    role: 'admin',
    permissions: [],
    assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
  },
  buyer: {
    id: 'u-buyer',
    name: 'Buyer',
    type: 'user',
    role: 'buyer',
    permissions: [],
    assignments: [{ role: 'buyer', scope_type: 'global', scope_id: '*' }],
  },
  buyerWithOrderRead: {
    id: 'u-buyer-r',
    name: 'BuyerRead',
    type: 'user',
    role: 'buyer',
    permissions: ['orders:read'],
    assignments: [{ role: 'buyer', scope_type: 'global', scope_id: '*' }],
  },
  storeManagerA: {
    id: 'u-sm-a',
    name: 'StoreManagerA',
    type: 'user',
    role: 'store_manager',
    permissions: [],
    assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: ST_A }],
  },
  storeManagerB: {
    id: 'u-sm-b',
    name: 'StoreManagerB',
    type: 'user',
    role: 'store_manager',
    permissions: [],
    assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: ST_B }],
  },
};

function createTestApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const user = c.get('testUser');
    if (user) {
      c.set('user', user);
      c.set('dataScope', resolveDataScope(user));
    }
    await next();
  });
  // 测试专用注入用户上下文中间件（放在最外层）
  app.route('/api/manage/orders', manageOrdersRoutes);
  app.route('/api/manage/preorder-triage', managePreorderTriageRoutes);
  app.onError((err, c) => {
    const status = err instanceof AppError ? err.statusCode : 500;
    return c.json(
      { success: false, error: err.message, code: err.code || 'INTERNAL_ERROR' },
      status
    );
  });
  return app;
}

async function requestAs(user, method, path, body = undefined, extraHeaders = {}) {
  const app = createTestApp();
  const tasks = [];
  const executionCtx = {
    waitUntil(promise) {
      tasks.push(Promise.resolve(promise).catch(() => {}));
    },
    passThroughOnException() {},
  };
  const headers = { ...extraHeaders };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  // 通过外层包装路由将 testUser 注入（保持路由内部中间件读取 c.get('user')）
  const wrapper = new Hono();
  wrapper.use('*', async (c, next) => {
    c.set('testUser', user);
    await next();
  });
  wrapper.route('/', app);

  const res = await wrapper.request(
    `http://localhost${path}`,
    init,
    { DB: db, AUTHZ_ENGINE: 'opa' },
    executionCtx
  );
  return { res, tasks, flush: () => Promise.allSettled(tasks) };
}

async function seedOrderWithUnboundLine({
  tag,
  storeId = ST_A,
  orderStatus = 'pending',
  lineStatus = null,
}) {
  const orderId = `order-${tag}`;
  const lineId = `line-${tag}`;
  await db
    .prepare(
      `INSERT INTO orders (
         id, order_no, salesperson_id, original_data, current_data, status, main_image_id,
         quantity, deadline_date, store_id, summary_name, created_at, updated_at
       ) VALUES (?, ?, ?, '{}', '{}', ?, ?, 2, '2027-01-15', ?, '测试无标单', ?, ?)`
    )
    .bind(orderId, `NO-${tag}`, SP_ID, orderStatus, FILE_ID, storeId, NOW, NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO order_lines (
         id, order_id, product_id, variant_id, snapshot_name, snapshot_sku, ordered_qty,
         display_status, created_at, updated_at
       ) VALUES (?, ?, NULL, NULL, '无标手工行', NULL, 2, ?, ?, ?)`
    )
    .bind(lineId, orderId, lineStatus || 'unprocured', NOW, NOW)
    .run();
  return { orderId, lineId };
}

async function insertReadyTriageRow({ resultId, orderId, lineId, similarity = 0.9 }) {
  const candidate = {
    productId: P_ID,
    variantId: V_ID,
    name: '候选历史外套',
    sku: SKU,
    similarity,
    variants: [{ variantId: V_ID, sku: SKU, options: {}, moq: 1, orderStep: 1, packSize: 1 }],
    clues: {
      purchase: { lastPurchasePrice: 380, minPurchasePrice: 350, supplierName: '保密供应商甲' },
      inventory: { globalAvailable: 5, peerStoreStock: 2 },
      merge: { orderCount: 0, otherStoreCount: 0, totalUnmetQty: 0, sampleOrders: [] },
    },
  };
  await db
    .prepare(
      `INSERT INTO preorder_visual_triage_results (
         id, order_id, order_line_id, image_file_id, content_hash, confidence_tier, recommended_action,
         top_score, candidates_json, clues_json, status, run_seq, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'hash-x', 'high', 'link_history', ?, ?, '{}', 'ready', 1, ?, ?)`
    )
    .bind(resultId, orderId, lineId, FILE_ID, similarity, JSON.stringify([candidate]), NOW, NOW)
    .run();
}

beforeAll(async () => {
  db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });

  for (const [id, name] of [
    [ST_A, 'A门店'],
    [ST_B, 'B门店'],
  ]) {
    await db
      .prepare(
        `INSERT INTO stores (id, code, name, is_active, has_local_inventory, share_inventory_to_peers, created_at, updated_at)
         VALUES (?, ?, ?, 1, 1, 1, ?, ?)`
      )
      .bind(id, id.toUpperCase(), name, NOW, NOW)
      .run();
  }
  await db
    .prepare(
      `INSERT INTO salespersons (id, name, password_hash, access_token, store_id, store, created_at, updated_at)
       VALUES (?, '销售甲', 'h', 'tok-tri-1', ?, 'A门店', ?, ?)`
    )
    .bind(SP_ID, ST_A, NOW, NOW)
    .run();
  await db
    .prepare(
      'INSERT INTO files (id, name, storage_key, mime_type, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, 0)'
    )
    .bind(FILE_ID, 'photo.jpg', 'tri/photo.jpg', 'image/jpeg', NOW)
    .run();
  await db
    .prepare(
      'INSERT INTO products (id, name, brand, images, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .bind(P_ID, '历史款外套', 'BrandY', '[]', NOW, NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, moq, order_step, pack_size, status, created_at, updated_at)
       VALUES (?, ?, ?, 1200, 1, 1, 1, 'active', ?, ?)`
    )
    .bind(V_ID, P_ID, SKU, NOW, NOW)
    .run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  try {
    db.close?.();
  } catch {
    // ignore
  }
});

describe('GET /api/manage/orders/:id/precheck RBAC & field isolation', () => {
  it('enforces orders:read OPA permission, store scope and hides stage-2 cost/supplier clues from store_manager', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({ tag: 'rbac1', storeId: ST_A });
    await insertReadyTriageRow({ resultId: 'res-rbac1', orderId, lineId });

    // 1. buyer 未直授 orders:read -> 403
    const rBuyer = await requestAs(USERS.buyer, 'GET', `/api/manage/orders/${orderId}/precheck`);
    expect(rBuyer.res.status).toBe(403);

    // 2. buyer 直授 orders:read -> 200 且可查看视觉预审（buyer canViewCost=true）
    const rBuyerR = await requestAs(
      USERS.buyerWithOrderRead,
      'GET',
      `/api/manage/orders/${orderId}/precheck`
    );
    expect(rBuyerR.res.status).toBe(200);
    const jBuyerR = await rBuyerR.res.json();
    expect(jBuyerR.data.visualTriageVisible).toBe(true);
    expect(jBuyerR.data.visualTriage).toHaveLength(1);
    expect(jBuyerR.data.visualTriage[0].candidates[0].clues.purchase.supplierName).toBe(
      '保密供应商甲'
    );

    // 3. store_manager 在管辖门店 -> 200，仅返回阶段一规则，绝不下发阶段二底价/供应商
    const rSmA = await requestAs(
      USERS.storeManagerA,
      'GET',
      `/api/manage/orders/${orderId}/precheck`
    );
    expect(rSmA.res.status).toBe(200);
    const jSmA = await rSmA.res.json();
    expect(jSmA.data.visualTriage).toBeNull();
    expect(jSmA.data.visualTriageVisible).toBe(false);
    expect(jSmA.data.lines.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(jSmA.data)).not.toContain('保密供应商甲');
    expect(JSON.stringify(jSmA.data)).not.toContain('lastPurchasePrice');

    // 4. store_manager B 访问 A 店订单 -> 403 越权拦截
    const rSmB = await requestAs(
      USERS.storeManagerB,
      'GET',
      `/api/manage/orders/${orderId}/precheck`
    );
    expect(rSmB.res.status).toBe(403);
  });
});

describe('/api/manage/preorder-triage endpoints with real OPA & idempotent atomic batch', () => {
  it('buyer with products:manage can list triage even without orders:read; store_manager cannot read cost-bearing clues', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({ tag: 'list1', storeId: ST_A });
    await insertReadyTriageRow({ resultId: 'res-list1', orderId, lineId });

    const rBuyer = await requestAs(
      USERS.buyer,
      'GET',
      `/api/manage/preorder-triage?orderId=${encodeURIComponent(orderId)}`
    );
    expect(rBuyer.res.status).toBe(200);
    const jBuyer = await rBuyer.res.json();
    expect(jBuyer.data.items.some((i) => i.id === 'res-list1')).toBe(true);

    const rSm = await requestAs(
      USERS.storeManagerA,
      'GET',
      `/api/manage/preorder-triage?orderId=${orderId}`
    );
    expect(rSm.res.status).toBe(403);
  });

  it('blocks store_manager from confirm (403) and allows buyer to atomically link SKU, record audit and idempotently replay', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({
      tag: 'confirm1',
      storeId: ST_A,
      orderStatus: 'confirmed',
    });
    await insertReadyTriageRow({ resultId: 'res-confirm1', orderId, lineId });

    const rSm = await requestAs(
      USERS.storeManagerA,
      'POST',
      '/api/manage/preorder-triage/res-confirm1/confirm',
      {
        productId: P_ID,
        variantId: V_ID,
      }
    );
    expect(rSm.res.status).toBe(403);
    await rSm.flush();

    const body = { productId: P_ID, variantId: V_ID, note: '买手肉眼确认同款' };
    const rConfirm = await requestAs(
      USERS.buyer,
      'POST',
      '/api/manage/preorder-triage/res-confirm1/confirm',
      body,
      { 'Idempotency-Key': 'idem-tri-confirm-1' }
    );
    expect(rConfirm.res.status).toBe(200);
    const jConfirm = await rConfirm.res.json();
    expect(jConfirm.success).toBe(true);
    expect(jConfirm.data.status).toBe('linked');
    await rConfirm.flush();

    const lineAfter = await db
      .prepare('SELECT variant_id, product_id FROM order_lines WHERE id = ?')
      .bind(lineId)
      .first();
    expect(lineAfter.variant_id).toBe(V_ID);
    expect(lineAfter.product_id).toBe(P_ID);

    const auditRow = await db
      .prepare(
        "SELECT action, result, domain FROM audit_logs WHERE action = 'order.preorder_triage.link' ORDER BY created_at DESC LIMIT 1"
      )
      .first();
    expect(auditRow).toBeTruthy();
    expect(auditRow.result).toBe('success');
    expect(auditRow.domain).toBe('preorder-triage');

    // 同幂等键重放 -> 200 不重复执行
    const rReplay = await requestAs(
      USERS.buyer,
      'POST',
      '/api/manage/preorder-triage/res-confirm1/confirm',
      body,
      { 'Idempotency-Key': 'idem-tri-confirm-1' }
    );
    expect(rReplay.res.status).toBe(200);
    await rReplay.flush();

    // 不同幂等键对已 linked 行换其他变体提交 -> 409 冲突（先构造另一个 active variant）
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, status, created_at, updated_at)
         VALUES ('var-tri-cand-2', ?, 'SKU-TRI-101', 1200, 'active', ?, ?)`
      )
      .bind(P_ID, NOW, NOW)
      .run();
    const rConflict = await requestAs(
      USERS.buyer,
      'POST',
      '/api/manage/preorder-triage/res-confirm1/confirm',
      { productId: P_ID, variantId: 'var-tri-cand-2' },
      { 'Idempotency-Key': 'idem-tri-confirm-2' }
    );
    expect(rConflict.res.status).toBe(409);
    await rConflict.flush();
  });

  it('supports rerun (enqueues new outbox job + audit) and confirm-sourcing (status sourcing_confirmed + audit)', async () => {
    const { orderId: orderR, lineId: lineR } = await seedOrderWithUnboundLine({
      tag: 'rerun1',
      storeId: ST_A,
    });
    await insertReadyTriageRow({ resultId: 'res-rerun1', orderId: orderR, lineId: lineR });

    const rRerun = await requestAs(
      USERS.admin,
      'POST',
      '/api/manage/preorder-triage/res-rerun1/rerun',
      {}
    );
    expect(rRerun.res.status).toBe(200);
    const jRerun = await rRerun.res.json();
    expect(jRerun.data.status).toBe('pending');
    await rRerun.flush();

    const jobs = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM outbox_consumer_jobs j
         JOIN domain_outbox e ON e.id = j.event_id
         WHERE j.consumer_name = 'preorderVisualTriage' AND e.aggregate_id = ?`
      )
      .bind(orderR)
      .first();
    expect(Number(jobs.cnt)).toBeGreaterThanOrEqual(1);

    const auditRerun = await db
      .prepare("SELECT action FROM audit_logs WHERE action = 'order.preorder_triage.rerun' LIMIT 1")
      .first();
    expect(auditRerun).toBeTruthy();

    // 确认寻源
    const { orderId: orderS, lineId: lineS } = await seedOrderWithUnboundLine({
      tag: 'src1',
      storeId: ST_A,
    });
    await insertReadyTriageRow({ resultId: 'res-src1', orderId: orderS, lineId: lineS });
    const rSrc = await requestAs(
      USERS.buyer,
      'POST',
      '/api/manage/preorder-triage/res-src1/confirm-sourcing',
      {
        note: '已联系新供应商',
      }
    );
    expect(rSrc.res.status).toBe(200);
    await rSrc.flush();

    const rowS = await db
      .prepare('SELECT status, review_note FROM preorder_visual_triage_results WHERE id = ?')
      .bind('res-src1')
      .first();
    expect(rowS.status).toBe('sourcing_confirmed');
    expect(rowS.review_note).toBe('已联系新供应商');

    const lineSAfter = await db
      .prepare('SELECT variant_id FROM order_lines WHERE id = ?')
      .bind(lineS)
      .first();
    expect(lineSAfter.variant_id).toBeNull();

    const auditSrc = await db
      .prepare(
        "SELECT action FROM audit_logs WHERE action = 'order.preorder_triage.sourcing' LIMIT 1"
      )
      .first();
    expect(auditSrc).toBeTruthy();
  });

  it('maps CAS previous-write assertion failure to HTTP 409 via route mapBatchError', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({
      tag: 'cas409',
      storeId: ST_A,
      orderStatus: 'confirmed',
    });
    const resultId = 'res-cas409';
    await insertReadyTriageRow({ resultId, orderId, lineId });

    vi.spyOn(PreorderVisualTriageService.prototype, 'prepareConfirmLink').mockResolvedValueOnce({
      statements: [
        db
          .prepare(
            "UPDATE preorder_visual_triage_results SET status = 'linked' WHERE id = ? AND status = 'non_existent'"
          )
          .bind(resultId),
        buildPreviousWriteAssertionStatement(db),
      ],
      responseBody: {
        success: true,
        data: { resultId, orderId, status: 'linked', resolvedVariantId: V_ID },
      },
      conflictMessage: '并发冲突测试',
    });

    const r = await requestAs(
      USERS.buyer,
      'POST',
      `/api/manage/preorder-triage/${resultId}/confirm`,
      { productId: P_ID, variantId: V_ID },
      { 'Idempotency-Key': 'idem-cas-409' }
    );
    expect(r.res.status).toBe(409);
    const body = await r.res.json();
    expect(body.success).not.toBe(true);
    await r.flush();
    // 断言回滚保证整条 batch 未写入 linked
    const row = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(resultId)
      .first();
    expect(row.status).toBe('ready');
  });

  it('returns queue contract fields orderNo/storeName and empty result for unknown orderId', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({ tag: 'queueDto', storeId: ST_A });
    await db
      .prepare('UPDATE orders SET store_name_snapshot = ? WHERE id = ?')
      .bind('A店展示名', orderId)
      .run();
    await insertReadyTriageRow({ resultId: 'res-queue-dto', orderId, lineId });

    const r = await requestAs(USERS.buyer, 'GET', `/api/manage/preorder-triage?orderId=${orderId}`);
    expect(r.res.status).toBe(200);
    const j = await r.res.json();
    expect(j.success).toBe(true);
    expect(j.data.page).toBe(1);
    expect(j.data.limit).toBe(20);
    expect(j.data.total).toBe(1);
    const item = j.data.items.find((i) => i.id === 'res-queue-dto');
    expect(item.orderNo).toBe('NO-queueDto');
    expect(item.storeName).toBe('A店展示名');
    expect(item.line).toMatchObject({ snapshotName: '无标手工行', orderedQty: 2 });

    const missing = await requestAs(
      USERS.buyer,
      'GET',
      '/api/manage/preorder-triage?orderId=ord-not-exist'
    );
    expect(missing.res.status).toBe(200);
    const mj = await missing.res.json();
    expect(mj.data).toEqual({ items: [], total: 0, page: 1, limit: 20 });
  });

  it('archived orders return empty queue by orderId and are excluded from unscoped list', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({ tag: 'archQ', storeId: ST_A });
    const resultId = 'res-archQ';
    await insertReadyTriageRow({ resultId, orderId, lineId });

    const before = await requestAs(USERS.buyer, 'GET', `/api/manage/preorder-triage?orderId=${orderId}`);
    expect(before.res.status).toBe(200);
    expect((await before.res.json()).data.total).toBe(1);

    await db.prepare('UPDATE orders SET archived_at = ? WHERE id = ?').bind(NOW, orderId).run();
    const after = await requestAs(USERS.buyer, 'GET', `/api/manage/preorder-triage?orderId=${orderId}`);
    expect(after.res.status).toBe(200);
    expect((await after.res.json()).data).toEqual({
      items: [],
      total: 0,
      page: 1,
      limit: 20,
    });

    const allQueue = await requestAs(USERS.buyer, 'GET', '/api/manage/preorder-triage?limit=50');
    const allItems = (await allQueue.res.json()).data.items;
    expect(allItems.some((i) => i.id === resultId)).toBe(false);
  });

  it('maps inventory reservation CHECK constraint failure to HTTP 409 instead of 500', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({
      tag: 'invCheck',
      storeId: ST_A,
      orderStatus: 'confirmed',
    });
    const resultId = 'res-invCheck';
    await insertReadyTriageRow({ resultId, orderId, lineId });

    vi.spyOn(PreorderVisualTriageService.prototype, 'prepareConfirmLink').mockResolvedValueOnce({
      statements: [
        db
          .prepare(
            `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
             VALUES (?, 10, -1, 11, ?)
             ON CONFLICT(variant_id) DO UPDATE SET reserved = -1`
          )
          .bind(V_ID, NOW),
      ],
      responseBody: {
        success: true,
        data: { resultId, orderId, status: 'linked', resolvedVariantId: V_ID },
      },
      conflictMessage: '库存预留冲突或预审状态已变化',
    });

    const r = await requestAs(
      USERS.buyer,
      'POST',
      `/api/manage/preorder-triage/${resultId}/confirm`,
      { productId: P_ID, variantId: V_ID },
      { 'Idempotency-Key': 'idem-inv-check-409' }
    );
    expect(r.res.status).toBe(409);
    await r.flush();
    const row = await db
      .prepare('SELECT status FROM preorder_visual_triage_results WHERE id = ?')
      .bind(resultId)
      .first();
    expect(row.status).toBe('ready');
  });

  it('precheck summary does not count sourcing_confirmed cards as budget-capped untracked lines', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({ tag: 'capSrc', storeId: ST_A });
    await db.prepare('UPDATE order_lines SET snapshot_image = ? WHERE id = ?').bind(FILE_ID, lineId).run();
    await insertReadyTriageRow({ resultId: 'res-capSrc', orderId, lineId });
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'sourcing_confirmed' WHERE id = ?")
      .bind('res-capSrc')
      .run();

    const r1 = await requestAs(USERS.admin, 'GET', `/api/manage/orders/${orderId}/precheck`);
    expect(r1.res.status).toBe(200);
    const j1 = await r1.res.json();
    expect(j1.data.visualTriageSummary).toEqual({
      untrackedUnboundImageLines: 0,
      capped: false,
    });

    // 新增一条没有任何预审卡的无标带图行 -> 仍会被识别为预算裁剪
    await db
      .prepare(
        `INSERT INTO order_lines (id, order_id, snapshot_name, snapshot_image, ordered_qty, display_status, created_at, updated_at)
         VALUES ('line-capSrc-2', ?, '无卡无标行', ?, 1, 'unprocured', ?, ?)`
      )
      .bind(orderId, FILE_ID, NOW, NOW)
      .run();
    const r2 = await requestAs(USERS.admin, 'GET', `/api/manage/orders/${orderId}/precheck`);
    expect(r2.res.status).toBe(200);
    const j2 = await r2.res.json();
    expect(j2.data.visualTriageSummary).toEqual({
      untrackedUnboundImageLines: 1,
      capped: true,
    });
  });

  it('precheck summary skips cancelled unbound image lines so capped remains false', async () => {
    const { orderId, lineId } = await seedOrderWithUnboundLine({
      tag: 'capCancelled',
      storeId: ST_A,
      lineStatus: 'cancelled',
    });
    await db
      .prepare('UPDATE order_lines SET snapshot_image = ?, cancelled_qty = 2 WHERE id = ?')
      .bind(FILE_ID, lineId)
      .run();

    // 追加一条仅部分取消（cancelled_qty > 0、display_status 非 cancelled）的无标带图行，同样不误报 capped
    await db
      .prepare(
        `INSERT INTO order_lines (id, order_id, snapshot_name, snapshot_image, ordered_qty, cancelled_qty, display_status, created_at, updated_at)
         VALUES ('line-capCancelled-partial', ?, '部分取消无标行', ?, 4, 1, 'unprocured', ?, ?)`
      )
      .bind(orderId, FILE_ID, NOW, NOW)
      .run();

    const r = await requestAs(USERS.admin, 'GET', `/api/manage/orders/${orderId}/precheck`);
    expect(r.res.status).toBe(200);
    const j = await r.res.json();
    expect(j.data.visualTriageSummary).toEqual({
      untrackedUnboundImageLines: 0,
      capped: false,
    });
  });
});
