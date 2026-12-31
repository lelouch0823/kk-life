// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { OrderCommandService } from '../OrderCommandService.js';
import { OrderRepository } from '../../repositories/OrderRepository.js';
import { buildOrderUpdateVisualTriageStatements } from '../preorder-triage/preorder-triage-events.js';

const NOW = Date.UTC(2026, 11, 20, 8, 0, 0);
let db;
let seq = 0;
const uid = (p) => `${p}-${++seq}`;

async function seedOrderFixture({ lineSpecs = [] } = {}) {
  const sfx = uid('ocu');
  const stId = `st-${sfx}`;
  const spId = `sp-${sfx}`;
  const fileId = `file-${sfx}`;
  await db
    .prepare(
      'INSERT INTO stores (id, code, name, is_active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
    )
    .bind(stId, `C${sfx}`, `更新门店-${stId}`, NOW, NOW)
    .run();
  await db
    .prepare(
      "INSERT INTO salespersons (id, name, password_hash, access_token, store_id, store, is_active, created_at, updated_at) VALUES (?, '销售', 'h', ?, ?, '更新门店', 1, ?, ?)"
    )
    .bind(spId, `tok-${sfx}`, stId, NOW, NOW)
    .run();
  await db
    .prepare(
      "INSERT INTO files (id, name, size, mime_type, storage_key, created_at, is_deleted) VALUES (?, 'a.jpg', 100, 'image/jpeg', ?, ?, 0)"
    )
    .bind(fileId, `files/${sfx}.jpg`, NOW)
    .run();

  const orderId = `ord-${sfx}`;
  await db
    .prepare(
      "INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, main_image_id, quantity, store_id, created_at, updated_at) VALUES (?, ?, ?, '{}', '{}', 'pending', ?, 10, ?, ?, ?)"
    )
    .bind(orderId, `NO-${sfx}`, spId, fileId, stId, NOW, NOW)
    .run();

  for (const line of lineSpecs) {
    await db
      .prepare(
        `INSERT INTO order_lines (id, order_id, product_id, variant_id, unit_price, snapshot_name, snapshot_image, ordered_qty, display_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unprocured', ?, ?)`
      )
      .bind(
        line.id,
        orderId,
        line.productId || null,
        line.variantId || null,
        line.unitPrice ?? null,
        line.name || '订单行',
        line.imageFileId || fileId,
        line.quantity || 2,
        NOW,
        NOW
      )
      .run();
  }
  return { orderId, fileId, storeId: stId };
}

async function insertTriageRow({
  resultId,
  orderId,
  lineId,
  imageFileId,
  status,
  reviewedBy = null,
  resolvedVariantId = null,
}) {
  await db
    .prepare(
      `INSERT INTO preorder_visual_triage_results (id, order_id, order_line_id, image_file_id, status, reviewed_by, resolved_variant_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(resultId, orderId, lineId, imageFileId, status, reviewedBy, resolvedVariantId, NOW, NOW)
    .run();
}

describe('OrderCommandService 显式行重写的视觉预审保留与重建', () => {
  beforeAll(() => {
    db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
  });

  afterAll(() => {
    db.close?.();
  });

  it('仅传 lines 变更也执行行重写；保留原行 id 的 linked/sourcing 结论不丢，删除的孤儿行被清理', async () => {
    const lineAId = uid('lineA');
    const lineBId = uid('lineB');
    const removedLineId = uid('lineRemoved');
    const { orderId, fileId } = await seedOrderFixture({
      lineSpecs: [
        { id: lineAId, variantId: null, name: '无标待关联行', quantity: 2 },
        { id: lineBId, variantId: null, name: '无标寻源行', quantity: 3 },
        { id: removedLineId, variantId: null, name: '将被移除行', quantity: 1 },
      ],
    });
    // 给保留的第一行准备一个有效变体并预先标 linked
    const pId = uid('prod');
    const vId = uid('var');
    await db
      .prepare('INSERT INTO products (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .bind(pId, '保留商品', NOW, NOW)
      .run();
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, status, created_at, updated_at) VALUES (?, ?, 'SKU-KEEP', 1000, 'active', ?, ?)"
      )
      .bind(vId, pId, NOW, NOW)
      .run();
    await db
      .prepare('UPDATE order_lines SET product_id = ?, variant_id = ? WHERE id = ?')
      .bind(pId, vId, lineAId)
      .run();
    await insertTriageRow({
      resultId: uid('triA'),
      orderId,
      lineId: lineAId,
      imageFileId: fileId,
      status: 'linked',
      reviewedBy: '买手甲',
    });
    await insertTriageRow({
      resultId: uid('triB'),
      orderId,
      lineId: lineBId,
      imageFileId: fileId,
      status: 'sourcing_confirmed',
      reviewedBy: '买手乙',
    });
    await insertTriageRow({
      resultId: uid('triRemoved'),
      orderId,
      lineId: removedLineId,
      imageFileId: fileId,
      status: 'ready',
    });

    const orderRepo = new OrderRepository(db);
    const order = await orderRepo.findById(orderId);
    const cmdSvc = new OrderCommandService(db);
    // 仅传 lines，不传其他头字段变更
    const prepared = await cmdSvc.prepareManagedOrderUpdateBatch({
      order,
      finalUpdates: {
        lines: [
          {
            id: lineAId,
            productId: pId,
            variantId: vId,
            name: '已绑定行',
            quantity: 2,
            mainImageId: fileId,
          },
          {
            id: lineBId,
            variantId: null,
            name: '保留寻源行改名',
            quantity: 5,
            unitPrice: 450,
            mainImageId: fileId,
          },
        ],
      },
      allowedFields: ['lines'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    expect(prepared.hasMutations).toBe(true);
    expect(prepared.statements.length + 2).toBeLessThanOrEqual(100);
    await db.batch(prepared.statements);

    const rowsA = await db
      .prepare(
        'SELECT status, reviewed_by FROM preorder_visual_triage_results WHERE order_id = ? AND order_line_id = ?'
      )
      .bind(orderId, lineAId)
      .all();
    expect(rowsA.results).toHaveLength(1);
    expect(rowsA.results[0]).toMatchObject({ status: 'linked', reviewed_by: '买手甲' });

    const rowsB = await db
      .prepare(
        'SELECT status, reviewed_by FROM preorder_visual_triage_results WHERE order_id = ? AND order_line_id = ?'
      )
      .bind(orderId, lineBId)
      .all();
    expect(rowsB.results).toHaveLength(1);
    expect(rowsB.results[0]).toMatchObject({ status: 'sourcing_confirmed', reviewed_by: '买手乙' });

    const removedTri = await db
      .prepare('SELECT id FROM preorder_visual_triage_results WHERE order_line_id = ?')
      .bind(removedLineId)
      .all();
    expect(removedTri.results).toHaveLength(0);

    const lineBAfter = await db
      .prepare('SELECT ordered_qty, snapshot_name FROM order_lines WHERE id = ?')
      .bind(lineBId)
      .first();
    expect(Number(lineBAfter.ordered_qty)).toBe(5);
    expect(lineBAfter.snapshot_name).toBe('保留寻源行改名');
  });

  it('原无标行换成新行 id 时清理旧孤儿预审并生成新 pending 占位与新的视觉归并 Outbox 事件', async () => {
    const oldLineId = uid('oldLine');
    const newLineId = uid('newLine');
    const { orderId, fileId } = await seedOrderFixture({
      lineSpecs: [{ id: oldLineId, variantId: null, name: '原无标行', quantity: 2 }],
    });
    await insertTriageRow({
      resultId: uid('triOld'),
      orderId,
      lineId: oldLineId,
      imageFileId: fileId,
      status: 'sourcing_confirmed',
      reviewedBy: '旧结论',
    });

    const orderRepo = new OrderRepository(db);
    const order = await orderRepo.findById(orderId);
    const cmdSvc = new OrderCommandService(db);
    const prepared = await cmdSvc.prepareManagedOrderUpdateBatch({
      order,
      finalUpdates: {
        lines: [
          {
            id: newLineId,
            variantId: null,
            name: '新无标实拍行',
            quantity: 4,
            unitPrice: 520,
            mainImageId: fileId,
          },
        ],
      },
      fileIds: [fileId],
      allowedFields: ['lines'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    expect(prepared.statements.length + 2).toBeLessThanOrEqual(100);
    await db.batch(prepared.statements);

    const oldTri = await db
      .prepare('SELECT id FROM preorder_visual_triage_results WHERE order_line_id = ?')
      .bind(oldLineId)
      .all();
    expect(oldTri.results).toHaveLength(0);

    const newTri = await db
      .prepare(
        'SELECT status, order_line_id FROM preorder_visual_triage_results WHERE order_id = ?'
      )
      .bind(orderId)
      .all();
    expect(newTri.results).toHaveLength(1);
    expect(newTri.results[0]).toMatchObject({ status: 'pending', order_line_id: newLineId });

    const events = await db
      .prepare(
        "SELECT id FROM domain_outbox WHERE aggregate_id = ? AND event_type = 'preorder_visual_triage_requested'"
      )
      .bind(orderId)
      .all();
    expect(events.results.length).toBe(1);
  });

  it('非显式传入 normalizedVariantId 绑定规格时清理非 linked 预审卡且不重建占位', async () => {
    const lineId = uid('nvLine');
    const { orderId, fileId } = await seedOrderFixture({
      lineSpecs: [{ id: lineId, variantId: null, name: '待换标行', quantity: 2 }],
    });
    await insertTriageRow({
      resultId: uid('triNv'),
      orderId,
      lineId,
      imageFileId: fileId,
      status: 'ready',
    });
    const pId = uid('prodNv');
    const vId = uid('varNv');
    await db
      .prepare('INSERT INTO products (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .bind(pId, '换标商品', NOW, NOW)
      .run();
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, status, created_at, updated_at) VALUES (?, ?, 'SKU-NV', 600, 'active', ?, ?)"
      )
      .bind(vId, pId, NOW, NOW)
      .run();

    const orderRepo = new OrderRepository(db);
    const order = await orderRepo.findById(orderId);
    const cmdSvc = new OrderCommandService(db);
    const prepared = await cmdSvc.prepareManagedOrderUpdateBatch({
      order,
      finalUpdates: {},
      payloadProductId: pId,
      normalizedVariantId: vId,
      allowedFields: [],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    expect(prepared.compositeMeta.hasExplicitLines).toBe(false);
    expect(prepared.statements.length + 2).toBeLessThanOrEqual(100);
    await db.batch(prepared.statements);

    const lineAfter = await db
      .prepare('SELECT variant_id FROM order_lines WHERE id = ?')
      .bind(lineId)
      .first();
    expect(lineAfter.variant_id).toBe(vId);
    const tri = await db
      .prepare('SELECT id FROM preorder_visual_triage_results WHERE order_line_id = ?')
      .bind(lineId)
      .all();
    expect(tri.results).toHaveLength(0);
  });

  it('非显式换附件图重建 pending 卡且不再为未变化卡重复发 Outbox 事件', async () => {
    const lineId = uid('chImgLine');
    const { orderId, fileId: fileA } = await seedOrderFixture({
      lineSpecs: [{ id: lineId, variantId: null, name: '换图无标行', quantity: 2 }],
    });
    const resultId = uid('triImg');
    await insertTriageRow({
      resultId,
      orderId,
      lineId,
      imageFileId: fileA,
      status: 'ready',
    });
    const fileB = uid('fileB');
    await db
      .prepare(
        "INSERT INTO files (id, name, size, mime_type, storage_key, created_at, is_deleted) VALUES (?, 'b.jpg', 120, 'image/jpeg', ?, ?, 0)"
      )
      .bind(fileB, `files/${fileB}.jpg`, NOW)
      .run();

    const orderRepo = new OrderRepository(db);
    const cmdSvc = new OrderCommandService(db);
    const order1 = await orderRepo.findById(orderId);
    const p1 = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: order1,
      finalUpdates: {},
      fileIds: [fileB],
      allowedFields: [],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    expect(p1.statements.length + 2).toBeLessThanOrEqual(100);
    await db.batch(p1.statements);

    const rebuilt = await db
      .prepare('SELECT id, status, image_file_id FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(orderId)
      .all();
    expect(rebuilt.results).toHaveLength(1);
    expect(rebuilt.results[0]).toMatchObject({ status: 'pending', image_file_id: fileB });
    expect(rebuilt.results[0].id).not.toBe(resultId); // 旧卡已删除并重建占位

    const events1 = await db
      .prepare(
        "SELECT id FROM domain_outbox WHERE aggregate_id = ? AND event_type = 'preorder_visual_triage_requested'"
      )
      .bind(orderId)
      .all();
    expect(events1.results).toHaveLength(1);

    // 第二次仅改备注，不改图片也不改行：已有 pending 卡保留且不重复发 Outbox
    const order2 = await orderRepo.findById(orderId);
    const p2 = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: order2,
      finalUpdates: { remark: '只改备注不换图' },
      allowedFields: ['remark'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    await db.batch(p2.statements);
    const afterSecond = await db
      .prepare('SELECT id, status, image_file_id FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(orderId)
      .all();
    expect(afterSecond.results).toEqual(rebuilt.results);
    const events2 = await db
      .prepare(
        "SELECT id FROM domain_outbox WHERE aggregate_id = ? AND event_type = 'preorder_visual_triage_requested'"
      )
      .bind(orderId)
      .all();
    expect(events2.results).toHaveLength(1);
  });

  it('buildOrderUpdateVisualTriageStatements 保留仍绑定的 linked 卡，且在预算边界绝不超限（含 98 基础语句边界）', async () => {
    const lineLinked = uid('lLink');
    const lineNew = uid('lNew');
    const lineStale = uid('lStale');
    const pId = uid('prodKeep');
    const vId = uid('varKeep');
    await db
      .prepare('INSERT INTO products (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .bind(pId, '保留商品2', NOW, NOW)
      .run();
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, status, created_at, updated_at) VALUES (?, ?, 'SKU-KEEP2', 1000, 'active', ?, ?)"
      )
      .bind(vId, pId, NOW, NOW)
      .run();

    const { orderId, fileId: fileA } = await seedOrderFixture({
      lineSpecs: [
        { id: lineLinked, productId: pId, variantId: vId, name: '行1', quantity: 1 },
        { id: lineNew, variantId: null, name: '行2', quantity: 1 },
      ],
    });
    await insertTriageRow({
      resultId: uid('triL1'),
      orderId,
      lineId: lineLinked,
      imageFileId: fileA,
      status: 'linked',
      resolvedVariantId: vId,
    });
    const fileB = uid('fileB2');
    await db
      .prepare(
        "INSERT INTO files (id, name, size, mime_type, storage_key, created_at, is_deleted) VALUES (?, 'b2.jpg', 120, 'image/jpeg', ?, ?, 0)"
      )
      .bind(fileB, `files/${fileB}.jpg`, NOW)
      .run();

    const lines = [
      { id: lineLinked, variantId: vId, mainImageId: fileB },
      { id: lineNew, variantId: null, mainImageId: fileB },
    ];
    // 仍处未取消已绑定且变体匹配的 linked 卡即使换图也保留，仅新无标行需要新建占位
    const sync1 = await buildOrderUpdateVisualTriageStatements(db, {
      orderId,
      normalizedLines: lines,
      headerImageId: fileB,
      maxStatementBudget: 20,
      extraStatementSlots: 2,
    });
    expect(sync1.statements).toHaveLength(1); // 仅 1 条新行占位 INSERT（无清理语句）
    expect(sync1.outboxStatements).toHaveLength(2); // outbox 事件 + consumer job

    // 预算不足以容纳占位+Outbox(3条) -> 全部省略且不产生 Outbox
    const sync2 = await buildOrderUpdateVisualTriageStatements(db, {
      orderId,
      normalizedLines: lines,
      headerImageId: fileB,
      maxStatementBudget: 4,
      extraStatementSlots: 2,
    });
    expect(sync2.statements).toHaveLength(0);
    expect(sync2.outboxStatements).toHaveLength(0);

    // 模拟存在待清理孤儿卡且总剩余预算为 0（如 98 条基础语句 + 2 条幂等槽位）-> 安全降级为 0 条，绝不突破 100 触发 400
    await insertTriageRow({
      resultId: uid('triOrphan'),
      orderId,
      lineId: lineStale,
      imageFileId: fileA,
      status: 'ready',
    });
    const syncZeroBudget = await buildOrderUpdateVisualTriageStatements(db, {
      orderId,
      normalizedLines: lines,
      headerImageId: fileB,
      maxStatementBudget: 2,
      extraStatementSlots: 2,
    });
    expect(syncZeroBudget.statements.length + syncZeroBudget.outboxStatements.length).toBe(0);
    expect(syncZeroBudget.orphanedRemovedCount).toBe(0);

    // 预算恰好剩余 1 条（maxStatementBudget=3, extraStatementSlots=2）-> 优先执行 1 条清理语句，省略新建
    const syncOneBudget = await buildOrderUpdateVisualTriageStatements(db, {
      orderId,
      normalizedLines: lines,
      headerImageId: fileB,
      maxStatementBudget: 3,
      extraStatementSlots: 2,
    });
    expect(syncOneBudget.statements).toHaveLength(1);
    expect(syncOneBudget.outboxStatements).toHaveLength(0);
    expect(syncOneBudget.orphanedRemovedCount).toBe(1);
  });

  it('解绑 SKU 后旧 linked 卡被清理并按需为无标实拍行重建 pending 占位与 Outbox；取消行或换绑其他 SKU 也清理旧 linked 卡', async () => {
    const lineId = uid('unbindLine');
    const pId = uid('prodUnbind');
    const v1 = uid('varUnbind1');
    const v2 = uid('varUnbind2');
    await db
      .prepare('INSERT INTO products (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .bind(pId, '解绑测试商品', NOW, NOW)
      .run();
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, status, created_at, updated_at) VALUES (?, ?, 'SKU-UB1', 800, 'active', ?, ?), (?, ?, 'SKU-UB2', 900, 'active', ?, ?)"
      )
      .bind(v1, pId, NOW, NOW, v2, pId, NOW, NOW)
      .run();

    const { orderId, fileId } = await seedOrderFixture({
      lineSpecs: [{ id: lineId, productId: pId, variantId: v1, name: '原已关联行', quantity: 2 }],
    });
    await db
      .prepare('UPDATE orders SET product_id = ?, variant_id = ? WHERE id = ?')
      .bind(pId, v1, orderId)
      .run();
    const oldTriageId = uid('triLinkedOld');
    await insertTriageRow({
      resultId: oldTriageId,
      orderId,
      lineId,
      imageFileId: fileId,
      status: 'linked',
      reviewedBy: '买手甲',
      resolvedVariantId: v1,
    });

    const orderRepo = new OrderRepository(db);
    const cmdSvc = new OrderCommandService(db);
    const order = await orderRepo.findById(orderId);
    // 非显式将订单行解绑回无标
    const prepared = await cmdSvc.prepareManagedOrderUpdateBatch({
      order,
      finalUpdates: {},
      payloadProductId: null,
      normalizedVariantId: null,
      allowedFields: [],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    expect(prepared.hasMutations).toBe(true);
    await db.batch(prepared.statements);

    const triAfterUnbind = await db
      .prepare('SELECT id, status, image_file_id, resolved_variant_id FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(orderId)
      .all();
    expect(triAfterUnbind.results).toHaveLength(1);
    expect(triAfterUnbind.results[0].id).not.toBe(oldTriageId);
    expect(triAfterUnbind.results[0]).toMatchObject({
      status: 'pending',
      image_file_id: fileId,
      resolved_variant_id: null,
    });

    const events = await db
      .prepare(
        "SELECT id FROM domain_outbox WHERE aggregate_id = ? AND event_type = 'preorder_visual_triage_requested'"
      )
      .bind(orderId)
      .all();
    expect(events.results).toHaveLength(1);

    // 换绑为另一个 SKU (v2) 或已取消行：旧 linked(v1) 卡同样必须清理且不重建 pending
    await db
      .prepare("UPDATE preorder_visual_triage_results SET status = 'linked', resolved_variant_id = ? WHERE order_id = ?")
      .bind(v1, orderId)
      .run();
    const rebindSync = await buildOrderUpdateVisualTriageStatements(db, {
      orderId,
      normalizedLines: [{ id: lineId, variantId: v2, mainImageId: fileId }],
      headerImageId: fileId,
      maxStatementBudget: 20,
      extraStatementSlots: 2,
    });
    expect(rebindSync.statements).toHaveLength(1); // 仅 1 条 DELETE，无新建占位
    expect(rebindSync.outboxStatements).toHaveLength(0);

    const cancelSync = await buildOrderUpdateVisualTriageStatements(db, {
      orderId,
      normalizedLines: [
        { id: lineId, variantId: v1, mainImageId: fileId, displayStatus: 'cancelled' },
      ],
      headerImageId: fileId,
      maxStatementBudget: 20,
      extraStatementSlots: 2,
    });
    expect(cancelSync.statements).toHaveLength(1); // 仅 1 条 DELETE
    expect(cancelSync.outboxStatements).toHaveLength(0);
  });

  it('清空附件 fileIds: []、显式行不带图且未传 fileIds 或改外链时清理旧非 linked 预审卡且不重建占位', async () => {
    // 场景 1：非显式更新清空附件 fileIds: []
    const line1 = uid('clearImgLine');
    const { orderId: ord1, fileId: file1 } = await seedOrderFixture({
      lineSpecs: [{ id: line1, variantId: null, name: '清空附件行', quantity: 2 }],
    });
    await db
      .prepare(
        "INSERT INTO order_files (id, order_id, file_id, section, sort_order, added_at) VALUES (?, ?, ?, 'product', 0, ?)"
      )
      .bind(uid('of'), ord1, file1, NOW)
      .run();
    await insertTriageRow({
      resultId: uid('triClear1'),
      orderId: ord1,
      lineId: line1,
      imageFileId: file1,
      status: 'sourcing_confirmed',
    });

    const orderRepo = new OrderRepository(db);
    const cmdSvc = new OrderCommandService(db);
    const order1 = await orderRepo.findById(ord1);
    const p1 = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: order1,
      finalUpdates: {},
      fileIds: [],
      allowedFields: [],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    await db.batch(p1.statements);

    const tri1 = await db
      .prepare('SELECT id FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(ord1)
      .all();
    expect(tri1.results).toHaveLength(0);
    const line1After = await db
      .prepare('SELECT snapshot_image FROM order_lines WHERE id = ?')
      .bind(line1)
      .first();
    expect(line1After.snapshot_image).toBeNull();

    // 场景 2：显式行重写未带 mainImageId 且未传 fileIds（mutations.js 落库 snapshot_image = NULL），旧非 linked 卡同步清理
    const line2 = uid('explicitNoImgLine');
    const { orderId: ord2, fileId: file2 } = await seedOrderFixture({
      lineSpecs: [{ id: line2, variantId: null, name: '显式去图行', quantity: 2 }],
    });
    await insertTriageRow({
      resultId: uid('triClear2'),
      orderId: ord2,
      lineId: line2,
      imageFileId: file2,
      status: 'ready',
    });
    const order2 = await orderRepo.findById(ord2);
    const p2 = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: order2,
      finalUpdates: {
        lines: [{ id: line2, variantId: null, name: '显式去图行', quantity: 3 }],
      },
      allowedFields: ['lines'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    await db.batch(p2.statements);

    const line2After = await db
      .prepare('SELECT snapshot_image FROM order_lines WHERE id = ?')
      .bind(line2)
      .first();
    expect(line2After.snapshot_image).toBeNull();
    const tri2 = await db
      .prepare('SELECT id FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(ord2)
      .all();
    expect(tri2.results).toHaveLength(0);

    // 场景 3：改外链 URL 时清理旧非 linked 卡且不重建
    const line3 = uid('extImgLine');
    const { orderId: ord3, fileId: file3 } = await seedOrderFixture({
      lineSpecs: [{ id: line3, variantId: null, name: '外链行', quantity: 1 }],
    });
    await insertTriageRow({
      resultId: uid('triClear3'),
      orderId: ord3,
      lineId: line3,
      imageFileId: file3,
      status: 'pending',
    });
    const extSync = await buildOrderUpdateVisualTriageStatements(db, {
      orderId: ord3,
      normalizedLines: [
        { id: line3, variantId: null, mainImageId: 'https://cdn.example.com/photo.jpg' },
      ],
      headerImageId: 'https://cdn.example.com/photo.jpg',
      maxStatementBudget: 20,
      extraStatementSlots: 2,
    });
    expect(extSync.statements).toHaveLength(1);
    expect(extSync.outboxStatements).toHaveLength(0);
    await db.batch(extSync.statements);
    const tri3 = await db
      .prepare('SELECT id FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(ord3)
      .all();
    expect(tri3.results).toHaveLength(0);
  });

  it('非显式更新透传行级 cancelled_qty > 0，清理部分取消行的旧非 linked 卡且不重建占位', async () => {
    const lineId = uid('partCancelLine');
    const { orderId, fileId } = await seedOrderFixture({
      lineSpecs: [{ id: lineId, variantId: null, name: '部分取消行', quantity: 5 }],
    });
    await db
      .prepare('UPDATE order_lines SET cancelled_qty = 2 WHERE id = ?')
      .bind(lineId)
      .run();
    await insertTriageRow({
      resultId: uid('triPartCancel'),
      orderId,
      lineId,
      imageFileId: fileId,
      status: 'ready',
    });

    const orderRepo = new OrderRepository(db);
    const cmdSvc = new OrderCommandService(db);
    const order = await orderRepo.findById(orderId);
    const prepared = await cmdSvc.prepareManagedOrderUpdateBatch({
      order,
      finalUpdates: { remark: '仅改备注触发同步' },
      allowedFields: ['remark'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      extraStatementSlots: 2,
    });
    await db.batch(prepared.statements);

    const tri = await db
      .prepare('SELECT id FROM preorder_visual_triage_results WHERE order_id = ?')
      .bind(orderId)
      .all();
    expect(tri.results).toHaveLength(0);
  });
});


describe('更新订单行主键防伪造与创建 Schema 隔离', () => {
  it('OrderLineSchema 创建不接受客户端主键，OrderUpdateLineSchema 更新接受可选 id', async () => {
    const { OrderLineSchema, OrderUpdateLineSchema } =
      await import('../../lib/hono/schemas/order.js');
    expect(OrderLineSchema.safeParse({ id: 'client-picked-id', quantity: 1 }).success).toBe(false);
    expect(OrderUpdateLineSchema.safeParse({ id: 'line-1', quantity: 1 }).success).toBe(true);
  });

  it('prepareUpdateCompositeStatements 拒绝复用其他订单的行主键，原订单行不受影响', async () => {
    const localDb = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const prevDb = db;
      db = localDb;
      try {
        const lA = uid('ownA');
        const lB = uid('foreignB');
        const orderA = await seedOrderFixture({ lineSpecs: [{ id: lA, name: 'A单原行' }] });
        const orderB = await seedOrderFixture({ lineSpecs: [{ id: lB, name: 'B单真实行' }] });
        const orderRepo = new OrderRepository(localDb);
        const order = await orderRepo.findById(orderA.orderId);
        const cmdSvc = new OrderCommandService(localDb);
        const prepared = await cmdSvc.prepareManagedOrderUpdateBatch({
          order,
          finalUpdates: {
            lines: [
              { id: lB, name: '试图占用他单主键的无标行', quantity: 3, mainImageId: orderA.fileId },
            ],
          },
          allowedFields: ['lines'],
          actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
          extraStatementSlots: 2,
        });
        expect(prepared.hasMutations).toBe(true);
        await localDb.batch(prepared.statements);

        const aLines = await localDb
          .prepare('SELECT id FROM order_lines WHERE order_id = ?')
          .bind(orderA.orderId)
          .all();
        expect(aLines.results).toHaveLength(1);
        expect(aLines.results[0].id).not.toBe(lB);

        const bLines = await localDb
          .prepare('SELECT id, snapshot_name FROM order_lines WHERE order_id = ?')
          .bind(orderB.orderId)
          .all();
        expect(bLines.results).toEqual([{ id: lB, snapshot_name: 'B单真实行' }]);
      } finally {
        db = prevDb;
      }
    } finally {
      localDb.close?.();
    }
  });
});
