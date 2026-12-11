/**
 * 管理端以图搜图运维接口（/api/manage/visual-search）
 * - GET /status: 查看向量索引覆盖率、生效快照与日配额防超额进度
 * - POST /sync: 安全配额内手动触发一轮增量编码与 R2 快照发布
 */

import { Hono } from 'hono';
import { requirePermission } from '../../middleware/auth.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { VisualSearchService } from '../../../../services/visual-search/VisualSearchService.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/sync',
    domain: 'visual-search',
    action: 'visual_search.index.sync',
    severity: 'normal',
    targetType: 'visual_search_snapshot',
  },
]);

app.get('/status', requirePermission('products:manage'), async (c) => {
  const svc = new VisualSearchService(c.env);
  const data = await svc.getAdminStatus();
  return c.json({ success: true, data });
});

app.post('/sync', requirePermission('products:manage'), async (c) => {
  let body = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const maxItems = Math.max(1, Math.min(50, Number(body?.maxItems) || 20));
  const rawEnqueue = body?.enqueueLimit;
  const enqueueLimit =
    rawEnqueue === undefined || rawEnqueue === null || rawEnqueue === ''
      ? 3000
      : Math.max(0, Math.min(5000, Number(rawEnqueue) || 0));

  const svc = new VisualSearchService(c.env);
  const enqueueResult =
    enqueueLimit > 0
      ? await svc.enqueueMissingSellableImages({ limit: enqueueLimit })
      : { enqueued: 0, pruned: 0, invalidated: 0 };
  const syncResult = await svc.syncPendingBatch({ maxItems });

  scheduleAuditEvent(c, {
    domain: 'visual-search',
    action: 'visual_search.index.sync',
    severity: 'normal',
    targetType: 'visual_search_snapshot',
    targetId: syncResult.snapshot?.snapshotId || 'no_snapshot',
    metadata: {
      enqueued: enqueueResult.enqueued,
      pruned: enqueueResult.pruned,
      invalidated: enqueueResult.invalidated,
      processed: syncResult.processed,
      reused: syncResult.reused,
      failed: syncResult.failed,
      quotaExhausted: syncResult.quotaExhausted,
      snapshotPublished: syncResult.snapshotPublished,
    },
  });

  return c.json({
    success: true,
    data: {
      ...enqueueResult,
      ...syncResult,
    },
  });
});

export default app;
