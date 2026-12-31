// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { OrderCommandService } from '../OrderCommandService.js';
import { OrderRepository } from '../../repositories/OrderRepository.js';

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
}) {
  await db
    .prepare(
      `INSERT INTO preorder_visual_triage_results (id, order_id, order_line_id, image_file_id, status, reviewed_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(resultId, orderId, lineId, imageFileId, status, reviewedBy, NOW, NOW)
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
