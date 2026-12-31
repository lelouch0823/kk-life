import { test, expect } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { API, IDS, USERS } from './fixtures.mjs';
import { createAdminSession, d1All, drainOutbox, runSeed, uniqueKey, waitFor } from './api-helpers';

/**
 * 子任务 1 阶段二人工动作「并发竞争」接口级压力测试
 * 覆盖：同规格并发确认 / 不同规格并发确认 / 确认 vs 转寻源 / 确认 vs 重跑 /
 *       同 Idempotency-Key 并发重放 / 多行订单并发确认（需求预留不丢失）。
 *
 * 期望不变量：同一预审结果行只能被一个写动作提交成功（至多一个 200 非 alreadyLinked），
 * 其余为 409 或幂等重放 200（alreadyLinked:true），绝不出现 5xx、双写、重复时间线或重复审计。
 */

test.describe.configure({ mode: 'serial' });

const RUN_TAG = `race-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const tag = (label: string) => `${RUN_TAG}:${label}`;

let admin: APIRequestContext;
let buyer: APIRequestContext;

interface PostResult {
  status: number;
  json: any;
  text: string;
}

async function postJson(
  ctx: APIRequestContext,
  url: string,
  data: Record<string, unknown>,
  idempotencyKey?: string
): Promise<PostResult> {
  const headers: Record<string, string> = {};
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await ctx.post(url, { data, headers });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status(), json, text };
}

function triageRow(resultId: string) {
  return d1All<any>(
    `SELECT status, resolved_product_id, resolved_variant_id, reviewed_by, review_note, run_seq, trigger_event_id,
            confidence_tier, recommended_action, error_message
     FROM preorder_visual_triage_results WHERE id='${resultId}'`
  )[0];
}

function orderLine(lineId: string) {
  return d1All<any>(
    `SELECT product_id, variant_id, unit_price, snapshot_sku FROM order_lines WHERE id='${lineId}'`
  )[0];
}

function orderHeader(orderId: string) {
  return d1All<any>(
    `SELECT product_id, variant_id, summary_sku FROM orders WHERE id='${orderId}'`
  )[0];
}

function timelineRows(orderId: string) {
  return d1All<any>(
    `SELECT action_type, field_name, old_value, new_value, comment FROM order_timeline WHERE order_id='${orderId}'`
  );
}

function auditRowsForResult(resultId: string, action: string) {
  return d1All<any>(
    `SELECT action, result, metadata_json FROM audit_logs
     WHERE domain='preorder-triage' AND action='${action}'
       AND metadata_json LIKE '%${resultId}%' AND metadata_json LIKE '%${RUN_TAG}%'`
  );
}

async function waitForAudit(resultId: string, action: string, expected = 1) {
  await waitFor(() => auditRowsForResult(resultId, action).length >= expected, 8000);
  // 给 waitUntil 异步审计落库留出收敛窗口，确保不会出现第二条延迟写入
  await new Promise((r) => setTimeout(r, 400));
  return auditRowsForResult(resultId, action);
}

function expectNoServerError(results: PostResult[]) {
  for (const r of results) {
    expect(r.status, `unexpected 5xx: ${r.text.slice(0, 300)}`).toBeLessThan(500);
    expect(r.status).not.toBe(0);
  }
}

test.beforeAll(async () => {
  runSeed();
  admin = await createAdminSession(USERS.admin);
  buyer = await createAdminSession(USERS.buyer);
});

test.afterAll(async () => {
  await Promise.all([admin, buyer].filter(Boolean).map((c) => c.dispose()));
});

test.describe('预审人工动作并发竞争', () => {
  test('同规格并发确认（不同幂等键）：仅一次真实写入，另一次为 409 或幂等 alreadyLinked', async () => {
    const resultId = IDS.triageHigh;
    const body = { productId: IDS.prodCandA, variantId: IDS.varCandAS };
    const [r1, r2] = await Promise.all([
      postJson(
        buyer,
        API.manageTriageConfirm(resultId),
        { ...body, note: tag('并发确认-买手') },
        uniqueKey('race-same-buyer')
      ),
      postJson(
        admin,
        API.manageTriageConfirm(resultId),
        { ...body, note: tag('并发确认-管理员') },
        uniqueKey('race-same-admin')
      ),
    ]);
    const results = [r1, r2];
    expectNoServerError(results);

    for (const r of results) {
      expect([200, 409], `unexpected status ${r.status}: ${r.text.slice(0, 200)}`).toContain(
        r.status
      );
    }
    const success = results.filter((r) => r.status === 200);
    expect(success.length).toBeGreaterThanOrEqual(1);
    const realWrites = success.filter((r) => r.json?.data?.alreadyLinked === false);
    expect(realWrites).toHaveLength(1);
    // 若另一方也返回 200，则必须标记为幂等重放 alreadyLinked:true
    for (const r of success) {
      if (r.json?.data?.alreadyLinked !== false) {
        expect(r.json?.data?.alreadyLinked).toBe(true);
      }
    }

    const winnerNote = realWrites[0] === r1 ? tag('并发确认-买手') : tag('并发确认-管理员');
    const row = triageRow(resultId);
    expect(row.status).toBe('linked');
    expect(row.resolved_variant_id).toBe(IDS.varCandAS);
    expect(row.review_note).toBe(winnerNote);

    const line = orderLine('seed-line-vision-high');
    expect(line.variant_id).toBe(IDS.varCandAS);
    expect(line.product_id).toBe(IDS.prodCandA);
    expect(Number(line.unit_price)).toBe(899);
    const header = orderHeader(IDS.orderVisionHigh);
    expect(header.product_id).toBe(IDS.prodCandA);
    expect(header.variant_id).toBe(IDS.varCandAS);

    // 仅一次时间线字段更新、仅一条成功审计
    const timeline = timelineRows(IDS.orderVisionHigh).filter(
      (t) => t.action_type === 'field_updated' && t.field_name === 'variant_id'
    );
    expect(timeline).toHaveLength(1);
    expect(timeline[0].new_value).toBe('CAND-A-S');

    const audit = await waitForAudit(resultId, 'order.preorder_triage.link');
    expect(audit).toHaveLength(1);
  });

  test('不同规格并发确认：恰有一个 200、另一个 409，数据库只落胜者的规格', async () => {
    const resultId = IDS.triageAltVariant;
    const variants = [
      { variantId: IDS.varCandAS, note: tag('并发不同规格-S'), ctx: buyer },
      { variantId: IDS.varCandAM, note: tag('并发不同规格-M'), ctx: admin },
    ];
    const results = await Promise.all(
      variants.map((v) =>
        postJson(
          v.ctx,
          API.manageTriageConfirm(resultId),
          { productId: IDS.prodCandA, variantId: v.variantId, note: v.note },
          uniqueKey('race-diff-variant')
        )
      )
    );
    expectNoServerError(results);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);

    const winnerIdx = results.findIndex((r) => r.status === 200);
    const winner = variants[winnerIdx];
    const row = triageRow(resultId);
    expect(row.status).toBe('linked');
    expect(row.resolved_variant_id).toBe(winner.variantId);
    expect(row.review_note).toBe(winner.note);

    const line = orderLine('seed-line-vision-alt');
    expect(line.variant_id).toBe(winner.variantId);
    const header = orderHeader('seed-order-vision-alt');
    expect(header.variant_id).toBe(winner.variantId);

    const timeline = timelineRows('seed-order-vision-alt');
    expect(timeline).toHaveLength(1);
    expect(timeline[0].field_name).toBe('variant_id');

    const audit = await waitForAudit(resultId, 'order.preorder_triage.link');
    expect(audit).toHaveLength(1);
  });

  test('确认关联 vs 确认寻源并发：恰有一个成功，订单行与状态、审计一致', async () => {
    const resultId = IDS.triageSourcing;
    const [linkRes, sourcingRes] = await Promise.all([
      postJson(
        buyer,
        API.manageTriageConfirm(resultId),
        { productId: IDS.prodCandA, variantId: IDS.varCandAS, note: tag('并发关联') },
        uniqueKey('race-src-link')
      ),
      postJson(
        admin,
        API.manageTriageSourcing(resultId),
        { note: tag('并发转寻源') },
        uniqueKey('race-src-sourcing')
      ),
    ]);
    const results = [linkRes, sourcingRes];
    expectNoServerError(results);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);

    const linkWon = linkRes.status === 200;
    const winnerStatus = linkWon ? 'linked' : 'sourcing_confirmed';
    const row = triageRow(resultId);
    expect(row.status).toBe(winnerStatus);

    const line = orderLine('seed-line-vision-sourcing');
    const header = orderHeader(IDS.orderVisionSourcing);
    const timeline = timelineRows(IDS.orderVisionSourcing);
    expect(timeline).toHaveLength(1);

    if (linkWon) {
      expect(row.resolved_variant_id).toBe(IDS.varCandAS);
      expect(line.variant_id).toBe(IDS.varCandAS);
      expect(header.variant_id).toBe(IDS.varCandAS);
      expect(timeline[0]).toMatchObject({ action_type: 'field_updated', field_name: 'variant_id' });
      expect(await waitForAudit(resultId, 'order.preorder_triage.link')).toHaveLength(1);
      expect(auditRowsForResult(resultId, 'order.preorder_triage.sourcing')).toHaveLength(0);
    } else {
      expect(row.resolved_variant_id).toBeNull();
      expect(line.variant_id).toBeNull();
      expect(header.variant_id).toBeNull();
      expect(timeline[0].action_type).toBe('comment');
      expect(await waitForAudit(resultId, 'order.preorder_triage.sourcing')).toHaveLength(1);
      expect(auditRowsForResult(resultId, 'order.preorder_triage.link')).toHaveLength(0);
    }
  });

  test('确认关联 vs 手动重跑并发：败者 409，胜者落库一致且不残留半状态', async () => {
    const resultId = IDS.triageRerun;
    const [confirmRes, rerunRes] = await Promise.all([
      postJson(
        buyer,
        API.manageTriageConfirm(resultId),
        { productId: IDS.prodCandC, variantId: IDS.varCandCS, note: tag('并发重跑-关联') },
        uniqueKey('race-rerun-confirm')
      ),
      postJson(
        admin,
        API.manageTriageRerun(resultId),
        { note: tag('并发重跑-重跑') },
        uniqueKey('race-rerun-rerun')
      ),
    ]);
    const results = [confirmRes, rerunRes];
    expectNoServerError(results);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);

    const confirmWon = confirmRes.status === 200;
    const row = triageRow(resultId);
    const line = orderLine('seed-line-vision-rerun');
    const header = orderHeader(IDS.orderVisionRerun);
    const timeline = timelineRows(IDS.orderVisionRerun);
    expect(timeline).toHaveLength(1);

    if (confirmWon) {
      expect(row.status).toBe('linked');
      expect(row.resolved_variant_id).toBe(IDS.varCandCS);
      expect(Number(row.run_seq)).toBe(1);
      expect(row.review_note).toBe(tag('并发重跑-关联'));
      expect(line.variant_id).toBe(IDS.varCandCS);
      expect(header.variant_id).toBe(IDS.varCandCS);
      expect(timeline[0]).toMatchObject({ action_type: 'field_updated', field_name: 'variant_id' });
      expect(
        d1All<any>(
          `SELECT id FROM domain_outbox WHERE aggregate_id='${IDS.orderVisionRerun}' AND event_type='preorder_visual_triage_requested'`
        )
      ).toHaveLength(0);
      expect(await waitForAudit(resultId, 'order.preorder_triage.link')).toHaveLength(1);
      expect(auditRowsForResult(resultId, 'order.preorder_triage.rerun')).toHaveLength(0);
    } else {
      // 重跑胜出：状态回 pending、run_seq+1、写入新的 Outbox 事件；订单行必须保持未绑定
      expect(line.variant_id).toBeNull();
      expect(header.variant_id).toBeNull();
      expect(row.resolved_variant_id).toBeNull();
      expect(timeline[0].action_type).toBe('comment');
      expect(
        d1All<any>(
          `SELECT id FROM domain_outbox WHERE aggregate_id='${IDS.orderVisionRerun}' AND event_type='preorder_visual_triage_requested'`
        ).length
      ).toBeGreaterThanOrEqual(1);

      // 显式消费 Outbox，确认最终收敛为 ready、run_seq=2，旧结果未被覆盖
      await drainOutbox();
      const ready = await waitFor(() => {
        const r = triageRow(resultId);
        return r && r.status === 'ready' && Number(r.run_seq) === 2 ? r : null;
      });
      expect(ready.confidence_tier).toBe('low');
      expect(ready.recommended_action).toBe('new_sourcing');
      expect(ready.review_note).toBe(tag('并发重跑-重跑'));
      expect(ready.error_message).toBeTruthy();
      expect(ready.trigger_event_id).toBeTruthy();
      expect(
        d1All<any>(
          `SELECT status, run_seq, review_note, error_message FROM preorder_visual_triage_results WHERE id='${resultId}'`
        )[0]
      ).toMatchObject({ status: 'ready', run_seq: 2, review_note: tag('并发重跑-重跑') });
      expect(await waitForAudit(resultId, 'order.preorder_triage.rerun')).toHaveLength(1);
      expect(auditRowsForResult(resultId, 'order.preorder_triage.link')).toHaveLength(0);
    }
  });

  test('相同 Idempotency-Key 并发确认：只写一次，返回同一结果或 409 in-flight', async () => {
    const resultId = IDS.triageBjScope;
    const key = uniqueKey('race-idem');
    const data = { productId: IDS.prodCandA, variantId: IDS.varCandAS, note: tag('幂等并发确认') };
    const [r1, r2] = await Promise.all([
      postJson(buyer, API.manageTriageConfirm(resultId), data, key),
      postJson(buyer, API.manageTriageConfirm(resultId), data, key),
    ]);
    const results = [r1, r2];
    expectNoServerError(results);
    for (const r of results) {
      // 200 = 首次执行或已提交重放；409 = 并发在途冲突；400 = replayReservedCommand 在途分支（共享模块既有约定，消息必含处理中/请勿重复提交）
      expect([200, 400, 409]).toContain(r.status);
      if (r.status === 400) {
        expect(r.json?.error || '').toMatch(/正在处理中|请勿重复提交/);
      }
    }
    const ok = results.filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of ok) {
      expect(r.json?.success).toBe(true);
      expect(r.json?.data).toMatchObject({
        resultId,
        status: 'linked',
        resolvedVariantId: IDS.varCandAS,
        alreadyLinked: false,
      });
    }
    if (ok.length === 2) {
      expect(ok[0].json).toEqual(ok[1].json);
    }

    const row = triageRow(resultId);
    expect(row.status).toBe('linked');
    expect(row.resolved_variant_id).toBe(IDS.varCandAS);
    expect(row.review_note).toBe(tag('幂等并发确认'));
    expect(orderLine('seed-line-bj-scope').variant_id).toBe(IDS.varCandAS);
    expect(orderHeader(IDS.orderBjScope).variant_id).toBe(IDS.varCandAS);

    const timeline = timelineRows(IDS.orderBjScope).filter((t) => t.field_name === 'variant_id');
    expect(timeline).toHaveLength(1);
    const audit = await waitForAudit(resultId, 'order.preorder_triage.link');
    expect(audit).toHaveLength(1);
    // 幂等命令记录只有一条，且为 committed
    const idemRows = d1All<any>(
      `SELECT idempotency_key, status FROM command_idempotency WHERE idempotency_key='${key}'`
    );
    expect(idemRows.length).toBe(1);
    expect(idemRows[0].status).toBe('committed');
  });

  test('多行订单两行并发确认到同一规格：两行都成功、预留累加为 2、审计各一条', async () => {
    const [r1, r2] = await Promise.all([
      postJson(
        buyer,
        API.manageTriageConfirm(IDS.triageMulti1),
        { productId: IDS.prodCandB, variantId: IDS.varCandBS, note: tag('并发多行-1') },
        uniqueKey('race-multi-1')
      ),
      postJson(
        admin,
        API.manageTriageConfirm(IDS.triageMulti2),
        { productId: IDS.prodCandB, variantId: IDS.varCandBS, note: tag('并发多行-2') },
        uniqueKey('race-multi-2')
      ),
    ]);
    expectNoServerError([r1, r2]);
    // 两行是不同结果行与不同订单行：正常应全部成功；若实现保守串行化为 409 也记录在断言中（不允许半成功）
    const okCount = [r1, r2].filter((r) => r.status === 200).length;
    expect(okCount, `results: ${r1.status}/${r2.status}`).toBe(2);

    const l1 = orderLine('seed-line-multi-1');
    const l2 = orderLine('seed-line-multi-2');
    expect(l1.variant_id).toBe(IDS.varCandBS);
    expect(l2.variant_id).toBe(IDS.varCandBS);
    expect(Number(l1.unit_price)).toBe(1099);
    expect(Number(l2.unit_price)).toBe(1099);

    const header = orderHeader(IDS.orderVisionMulti);
    // 多行订单头表绑定列必须保持 NULL
    expect(header.product_id).toBeNull();
    expect(header.variant_id).toBeNull();

    const row1 = triageRow(IDS.triageMulti1);
    const row2 = triageRow(IDS.triageMulti2);
    expect(row1.status).toBe('linked');
    expect(row2.status).toBe('linked');

    // 库存预留：两行各 1 件，合并到同一变体应为 2（无丢失更新）
    const [bal] = d1All<any>(
      `SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id='${IDS.varCandBS}'`
    );
    expect(Number(bal.on_hand)).toBe(12);
    expect(Number(bal.reserved)).toBe(2);
    expect(Number(bal.available)).toBe(10);

    // 两行各一条 field_updated 时间线
    const timeline = timelineRows(IDS.orderVisionMulti).filter(
      (t) => t.action_type === 'field_updated' && t.field_name === 'variant_id'
    );
    expect(timeline).toHaveLength(2);

    const audit1 = await waitForAudit(IDS.triageMulti1, 'order.preorder_triage.link');
    const audit2 = await waitForAudit(IDS.triageMulti2, 'order.preorder_triage.link');
    expect(audit1).toHaveLength(1);
    expect(audit2).toHaveLength(1);
  });
});
