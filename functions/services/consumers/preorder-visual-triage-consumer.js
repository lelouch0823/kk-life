/**
 * DomainOutbox 消费者 — 预订单无标实拍图视觉归并（preorderVisualTriage）
 *
 * 在 Stage 3 消费 `preorder_visual_triage_requested` 领域事件，业务编排在
 * `PreorderVisualTriageService.processOutboxEvent`：
 * - 内部对视觉索引未就绪、配额超限、图片损坏/超限等故障做 Fail-Closed 降级落库；
 * - 幂等安全：以 (id, status='pending', run_seq) CAS 守卫回写，重放不会覆盖人工结论或新一次重跑结果。
 */

import { PreorderVisualTriageService } from '../PreorderVisualTriageService.js';

export async function preorderVisualTriageOutboxEvent({ db, env, event, executionCtx = undefined }) {
  if (!db || !env) return { skipped: true, reason: 'missing_runtime_context' };
  const service = new PreorderVisualTriageService(db);
  return service.processOutboxEvent({ env, event, executionCtx });
}
