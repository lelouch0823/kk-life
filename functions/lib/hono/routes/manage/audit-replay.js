import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { OutboxReplayService } from '../../../../services/OutboxReplayService.js';
import { requirePermission } from '../../middleware/auth.js';
import { evaluateActionPermission } from '../../../../lib/authz/index.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { ForbiddenError } from '../../errors.js';

const app = new Hono();

const AuditReplayRequestSchema = z.object({
  scopeType: z.enum(['event', 'command']),
  scopeId: z.string().trim().min(1, 'scopeId 不能为空').max(200),
  consumerName: z.string().trim().min(1).max(64).nullable().optional(),
});

function resolveRequestOrigin(c) {
  try {
    return new URL(c.req.url).origin;
  } catch {
    return null;
  }
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/dry-run',
    domain: 'audit-replay',
    action: 'outbox.replay.dry_run',
    severity: 'high',
    targetType: 'outbox_event',
    runtimeAssertionLevel: 'runtime',
  },
  {
    method: 'POST',
    path: '/execute',
    domain: 'audit-replay',
    action: 'outbox.replay.execute',
    severity: 'critical',
    targetType: 'outbox_event',
    runtimeAssertionLevel: 'runtime',
    highRisk: true,
  },
]);

app.post(
  '/dry-run',
  requirePermission('audit:read'),
  zValidator('json', AuditReplayRequestSchema),
  async (c) => {
    const baseUrl = resolveRequestOrigin(c);
    const service = new OutboxReplayService(c.env.DB, { env: c.env, baseUrl });
    const user = c.get('user') || {};
    const body = c.req.valid('json');
    const result = await service.dryRun({
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      consumerName: body.consumerName || null,
      requestedBy: user.id || null,
    });

    scheduleAuditEvent(c, {
      domain: 'audit-replay',
      action: 'outbox.replay.dry_run',
      result: 'success',
      severity: 'high',
      targetType: 'outbox_event',
      targetId: body.scopeId,
      target_label: body.scopeId,
      summary: `Dry-ran replay for ${body.scopeType}:${body.scopeId}`,
      metadata: { consumerName: body.consumerName || null, runId: result?.runId || null },
    });

    return c.json({ success: true, data: result });
  }
);

app.post(
  '/execute',
  requirePermission('admin:full'),
  zValidator('json', AuditReplayRequestSchema),
  async (c) => {
    const baseUrl = resolveRequestOrigin(c);
    const service = new OutboxReplayService(c.env.DB, { env: c.env, baseUrl });
    const user = c.get('user') || {};
    const allowed = await evaluateActionPermission({ user, permission: 'admin:full' });
    if (!allowed) {
      throw new ForbiddenError('仅管理员可以执行重放');
    }
    const body = c.req.valid('json');
    const result = await service.executeReplay({
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      consumerName: body.consumerName || null,
      requestedBy: user.id || null,
      baseUrl,
    });

    scheduleAuditEvent(c, {
      domain: 'audit-replay',
      action: 'outbox.replay.execute',
      result: 'success',
      severity: 'critical',
      targetType: 'outbox_event',
      targetId: body.scopeId,
      target_label: body.scopeId,
      summary: `Executed replay for ${body.scopeType}:${body.scopeId}`,
      metadata: { consumerName: body.consumerName || null, runId: result?.runId || null },
    });

    return c.json({ success: true, data: result });
  }
);

export default app;
