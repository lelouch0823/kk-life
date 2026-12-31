import { test, expect } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { API, IDS, USERS } from './fixtures.mjs';
import {
  createAdminSession,
  createSalesSession,
  d1All,
  d1Exec,
  drainOutbox,
  runSeed,
  uniqueKey,
  waitFor,
} from './api-helpers';

/**
 * 外部审查报告已确认后端问题的真实 HTTP + D1 回归测试（运行于隔离 E2E 持久化库）：
 * 覆盖：confirmLink 终态/作废/取消行守卫、归档订单不进队列且不被 Outbox 消费、
 * sourcing_confirmed 不误报预算裁剪且幂等重放不重复审计、prepareRerun 行绑定/孤儿守卫、
 * 归档变体阶段一预检跳过、组合角色 buyer(global)+store_manager(store) 意见卡查询。
 */

test.describe.configure({ mode: 'serial' });

let admin: APIRequestContext;
let buyer: APIRequestContext;
let salesSz: APIRequestContext;

test.beforeAll(async () => {
  runSeed();
  admin = await createAdminSession(USERS.admin);
  buyer = await createAdminSession(USERS.buyer);
  salesSz = await createSalesSession(USERS.salesSz);
});

test.afterAll(async () => {
  d1Exec("DELETE FROM user_role_assignments WHERE id='e2e-extra-sm-bj'");
  await Promise.all([admin, buyer, salesSz].filter(Boolean).map((c) => c.dispose()));
});

test.describe('审查修复回归（真实 API + D1）', () => {
  test('sourcing_confirmed 后 unbounded 带图行不误报 capped，幂等重放不再重复写审计', async () => {
    const runTag = `reg-src-${Date.now()}`;
    const firstNote = `${runTag}-first`;
    const secondNote = `${runTag}-repeat`;
    const res = await buyer.post(API.manageTriageSourcing(IDS.triageSourcing), {
      data: { note: firstNote },
      headers: { 'Idempotency-Key': uniqueKey('reg-src-1') },
    });
    expect(res.status()).toBe(200);

    const pc = await admin.get(API.managePrecheck(IDS.orderVisionSourcing));
    expect(pc.status()).toBe(200);
    const summary = ((await pc.json()) as any).data.visualTriageSummary;
    expect(summary).toMatchObject({ untrackedUnboundImageLines: 0, capped: false });

    // 轮询等待首次审计异步落库，避免竞态假阴性
    await waitFor(() => {
      const count = Number(
        d1All<any>(
          `SELECT COUNT(*) AS c FROM audit_logs
           WHERE domain='preorder-triage' AND action='order.preorder_triage.sourcing'
             AND metadata_json LIKE '%${firstNote}%'`
        )[0]?.c ?? 0
      );
      return count >= 1 ? count : null;
    }, 10000);
    const outboxCountBefore = Number(
      d1All<any>(
        `SELECT COUNT(*) AS c FROM domain_outbox
         WHERE aggregate_type='order' AND aggregate_id='${IDS.orderVisionSourcing}'`
      )[0].c
    );
    expect(outboxCountBefore).toBeGreaterThanOrEqual(1);

    // 幂等重放（不同幂等键、同结果行已是 sourcing_confirmed）：短路 200 且不重复写审计/Outbox
    const repeat = await buyer.post(API.manageTriageSourcing(IDS.triageSourcing), {
      data: { note: secondNote },
      headers: { 'Idempotency-Key': uniqueKey('reg-src-2') },
    });
    expect(repeat.status()).toBe(200);
    await new Promise((r) => setTimeout(r, 700));

    const outboxCountAfter = Number(
      d1All<any>(
        `SELECT COUNT(*) AS c FROM domain_outbox
         WHERE aggregate_type='order' AND aggregate_id='${IDS.orderVisionSourcing}'`
      )[0].c
    );
    expect(outboxCountAfter).toBe(outboxCountBefore);
    const auditCount = d1All<any>(
      `SELECT COUNT(*) AS c FROM audit_logs
       WHERE domain='preorder-triage' AND action='order.preorder_triage.sourcing'
         AND metadata_json LIKE '%${runTag}%'`
    )[0].c;
    expect(Number(auditCount)).toBe(1);
    const secondAuditCount = d1All<any>(
      `SELECT COUNT(*) AS c FROM audit_logs
       WHERE domain='preorder-triage' AND action='order.preorder_triage.sourcing'
         AND metadata_json LIKE '%${secondNote}%'`
    )[0].c;
    expect(Number(secondAuditCount)).toBe(0);
  });

  test('confirmLink 拒绝 void/fulfilled 终态订单与已取消行，且不产生部分绑定', async () => {
    d1Exec(`UPDATE orders SET status='void' WHERE id='seed-order-vision-alt'`);
    const voidRes = await buyer.post(API.manageTriageConfirm(IDS.triageAltVariant), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAS },
      headers: { 'Idempotency-Key': uniqueKey('reg-void') },
    });
    expect(voidRes.status()).toBe(409);
    expect(
      d1All<any>(
        `SELECT status FROM preorder_visual_triage_results WHERE id='${IDS.triageAltVariant}'`
      )[0].status
    ).toBe('ready');
    expect(
      d1All<any>(`SELECT variant_id FROM order_lines WHERE id='seed-line-vision-alt'`)[0].variant_id
    ).toBeNull();

    const reservedBeforeFulfilled = Number(
      d1All<any>(`SELECT reserved FROM inventory_balances WHERE variant_id='${IDS.varCandAS}'`)[0]
        .reserved
    );
    d1Exec(`UPDATE orders SET status='fulfilled' WHERE id='${IDS.orderBjScope}'`);
    const fulRes = await buyer.post(API.manageTriageConfirm(IDS.triageBjScope), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAS },
      headers: { 'Idempotency-Key': uniqueKey('reg-ful') },
    });
    expect(fulRes.status()).toBe(409);
    expect(
      d1All<any>(
        `SELECT status FROM preorder_visual_triage_results WHERE id='${IDS.triageBjScope}'`
      )[0].status
    ).toBe('ready');
    expect(
      d1All<any>(`SELECT variant_id FROM order_lines WHERE id='seed-line-bj-scope'`)[0].variant_id
    ).toBeNull();
    expect(
      Number(
        d1All<any>(`SELECT reserved FROM inventory_balances WHERE variant_id='${IDS.varCandAS}'`)[0]
          .reserved
      )
    ).toBe(reservedBeforeFulfilled);

    const reservedBeforeCancel = Number(
      d1All<any>(`SELECT reserved FROM inventory_balances WHERE variant_id='${IDS.varCandAS}'`)[0]
        .reserved
    );
    d1Exec(`UPDATE orders SET status='confirmed' WHERE id='${IDS.orderVisionHigh}'`);
    d1Exec(
      `UPDATE order_lines SET display_status='cancelled', cancelled_qty=1 WHERE id='seed-line-vision-high'`
    );
    const cancelRes = await buyer.post(API.manageTriageConfirm(IDS.triageHigh), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAS },
      headers: { 'Idempotency-Key': uniqueKey('reg-cancel-line') },
    });
    expect(cancelRes.status()).toBe(409);
    expect(
      d1All<any>(`SELECT variant_id FROM order_lines WHERE id='seed-line-vision-high'`)[0]
        .variant_id
    ).toBeNull();
    expect(
      Number(
        d1All<any>(`SELECT reserved FROM inventory_balances WHERE variant_id='${IDS.varCandAS}'`)[0]
          .reserved
      )
    ).toBe(reservedBeforeCancel);
  });

  test('prepareRerun 拒绝已绑定规格行与已删除孤儿行（不触发检索事件）', async () => {
    // 行已被其他编辑绑定变体，但预审行仍处于 ready
    const boundBefore = d1All<any>(
      `SELECT status, run_seq FROM preorder_visual_triage_results WHERE id='${IDS.triageRerun}'`
    )[0];
    d1Exec(
      `UPDATE order_lines SET product_id='${IDS.prodCandC}', variant_id='${IDS.varCandCS}' WHERE id='seed-line-vision-rerun'`
    );
    const boundRerun = await admin.post(API.manageTriageRerun(IDS.triageRerun), {
      data: { note: '已绑定行重跑应拒绝' },
      headers: { 'Idempotency-Key': uniqueKey('reg-rerun-bound') },
    });
    expect(boundRerun.status()).toBe(409);
    const [row] = d1All<any>(
      `SELECT status, run_seq FROM preorder_visual_triage_results WHERE id='${IDS.triageRerun}'`
    );
    expect(row.status).toBe('ready');
    expect(Number(row.run_seq)).toBe(Number(boundBefore.run_seq));

    // 孤儿行（0132 已去掉 order_line_id FK，行被删但预审卡还在）：严格 404 且不新增检索事件/run_seq
    const orphanBefore = d1All<any>(
      `SELECT status, run_seq FROM preorder_visual_triage_results WHERE id='${IDS.triagePending}'`
    )[0];
    const orphanOutboxBefore = Number(
      d1All<any>(
        `SELECT COUNT(*) AS c FROM domain_outbox
         WHERE aggregate_id='${IDS.orderVisionPending}'
           AND event_type='preorder_visual_triage_requested'`
      )[0].c
    );
    d1Exec(`DELETE FROM order_lines WHERE id='seed-line-vision-pending'`);
    const orphanRerun = await admin.post(API.manageTriageRerun(IDS.triagePending), {
      data: { note: '孤儿行重跑应拒绝' },
      headers: { 'Idempotency-Key': uniqueKey('reg-rerun-orphan') },
    });
    expect(orphanRerun.status()).toBe(404);
    const orphanAfter = d1All<any>(
      `SELECT status, run_seq FROM preorder_visual_triage_results WHERE id='${IDS.triagePending}'`
    )[0];
    expect(Number(orphanAfter.run_seq)).toBe(Number(orphanBefore.run_seq));
    expect(orphanAfter.status).toBe(orphanBefore.status);
    const orphanOutboxAfter = Number(
      d1All<any>(
        `SELECT COUNT(*) AS c FROM domain_outbox
         WHERE aggregate_id='${IDS.orderVisionPending}'
           AND event_type='preorder_visual_triage_requested'`
      )[0].c
    );
    expect(orphanOutboxAfter).toBe(orphanOutboxBefore);
  });

  test('归档订单不进视觉队列，且 Outbox 视觉消费者跳过归档订单不消耗 AI 检索', async () => {
    const now = Date.now();
    d1Exec(`UPDATE orders SET archived_at=${now} WHERE id='${IDS.orderVisionCapped}'`);

    const queueRes = await buyer.get(`${API.manageTriage}?page=1&limit=50`);
    expect(queueRes.status()).toBe(200);
    const items = ((await queueRes.json()) as any).data.items || [];
    expect(items.map((i: any) => i.id)).not.toContain(IDS.triageCapped);

    const byOrder = await buyer.get(`${API.manageTriage}?orderId=${IDS.orderVisionCapped}`);
    expect(byOrder.status()).toBe(200);
    const byOrderData = ((await byOrder.json()) as any).data;
    expect(byOrderData.items).toHaveLength(0);
    expect(byOrderData.total).toBe(0);

    // 直接向 Outbox 放入该归档订单的视觉检索事件并显式 drain：消费者必须跳过、不改预审行
    const beforeRow = d1All<any>(
      `SELECT updated_at, attempt_count, run_seq FROM preorder_visual_triage_results WHERE id='${IDS.triageCapped}'`
    )[0];
    const eventId = 'e2e-outbox-arch-event';
    const jobId = 'e2e-outbox-arch-job';
    d1Exec(`DELETE FROM outbox_consumer_jobs WHERE id='${jobId}'`);
    d1Exec(`DELETE FROM domain_outbox WHERE id='${eventId}'`);
    const payload = JSON.stringify({
      order_id: IDS.orderVisionCapped,
      result_id: IDS.triageCapped,
      requested_at: now,
    });
    d1Exec(
      `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, event_version, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
       VALUES ('${eventId}', 'cmd-${eventId}', 1, 'preorder_visual_triage_requested', 1, 'order', '${IDS.orderVisionCapped}', 'corr-${eventId}', 'idem-${eventId}', '${payload}', ${now}, ${now})`
    );
    d1Exec(
      `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, created_at, updated_at)
       VALUES ('${jobId}', 'preorderVisualTriage', '${eventId}', 'pending', 0, ${now}, ${now}, ${now})`
    );

    await drainOutbox();
    const settledJob = await waitFor(() => {
      const [job] = d1All<any>(`SELECT status FROM outbox_consumer_jobs WHERE id='${jobId}'`);
      return job && ['published', 'failed'].includes(job.status) ? job : null;
    }, 10000);
    expect(settledJob.status).toBe('published');
    const afterRow = d1All<any>(
      `SELECT updated_at, attempt_count, run_seq, status FROM preorder_visual_triage_results WHERE id='${IDS.triageCapped}'`
    )[0];
    expect(Number(afterRow.updated_at)).toBe(Number(beforeRow.updated_at));
    expect(Number(afterRow.attempt_count)).toBe(Number(beforeRow.attempt_count));
    expect(afterRow.status).toBe('pending');
  });

  test('阶段一预检跳过非 active（已归档）变体，不给出 MOQ 建议与跨店现货', async () => {
    const res = await salesSz.post(API.salesPrecheck, {
      data: {
        storeId: 'seed-store-sz',
        lines: [
          { key: 'archived-var', variantId: IDS.varBasicArchived, quantity: 10, deadline: '' },
          { key: 'active-var', variantId: IDS.varBasicM, quantity: 9, deadline: '' },
        ],
      },
    });
    expect(res.status()).toBe(200);
    const lines = ((await res.json()) as any).data.lines;
    const archivedLine = lines.find((l: any) => l.lineKey === 'archived-var');
    const activeLine = lines.find((l: any) => l.lineKey === 'active-var');
    expect(archivedLine.quantityRule.status).toBe('skipped');
    expect(archivedLine.quantityRule.reasonCode).toBe('VARIANT_NOT_FOUND');
    expect(archivedLine.quantityRule.suggestedQuantity).toBeNull();
    expect(archivedLine.transfer.status).toBe('not_applicable');
    // 同请求里的正常活跃变体不受影响
    expect(activeLine.quantityRule.status).toBe('warning');
    expect(activeLine.quantityRule.suggestedQuantity).toBe(24);
  });

  test('组合角色 buyer(global) + store_manager(store) 查询意见卡不被写作用域误拦', async () => {
    d1Exec("DELETE FROM user_role_assignments WHERE id='e2e-extra-sm-bj'");
    d1Exec(
      `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, granted_by, created_at)
       VALUES ('e2e-extra-sm-bj', '${USERS.buyer.id}', 'store_manager', 'store', 'seed-store-bj', 'seed-script', ${Date.now()})`
    );
    try {
      // 不传 storeId：products:manage 来自 buyer(global)，action scope 应为 global
      const res = await buyer.get(`${API.advice}?variantId=${IDS.varBasicM}`);
      const resText = await res.text();
      expect(res.status(), `combined role advice failed: ${resText.slice(0, 200)}`).toBe(200);
      const body = JSON.parse(resText) as any;
      expect(body.success).toBe(true);
      expect(body.data.baseline).toBeTruthy();

      // 指定另一门店 storeId 也不会因兼任店长角色而被错误收窄
      const withStore = await buyer.get(
        `${API.advice}?variantId=${IDS.varBasicM}&storeId=seed-store-sz`
      );
      expect(withStore.status()).toBe(200);
    } finally {
      d1Exec("DELETE FROM user_role_assignments WHERE id='e2e-extra-sm-bj'");
    }
  });
});
