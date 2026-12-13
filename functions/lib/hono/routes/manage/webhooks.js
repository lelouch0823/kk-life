import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { WebhookRepository } from '../../../../repositories/WebhookRepository.js';
import {
  WebhookDeliveryService,
  shouldAllowLocalhostWebhook,
} from '../../../../services/WebhookDeliveryService.js';
import { DOMAIN_EVENT_CATALOG } from '../../../../services/DomainEventCatalog.js';
import { MSG } from '../../../../_shared/utils.js';
import { NotFoundError, BadRequestError } from '../../errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { requireEntity, parsePagination } from '../../_shared/route-helpers.js';
import { assertSafeExternalUrl } from '../../_shared/url-security.js';
import { CreateWebhookSchema, UpdateWebhookSchema } from '../../schemas/webhook.js';

function validateWebhookUrl(url, env = {}) {
  assertSafeExternalUrl(url, {
    allowHttp: true,
    allowLocalhost: shouldAllowLocalhostWebhook(env),
  });
}

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'webhooks',
    action: 'webhook.create',
    severity: 'critical',
    targetType: 'webhook',
    runtimeAssertionLevel: 'runtime',
    highRisk: true,
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'webhooks',
    action: 'webhook.update',
    severity: 'critical',
    targetType: 'webhook',
    runtimeAssertionLevel: 'runtime',
    highRisk: true,
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'webhooks',
    action: 'webhook.delete',
    severity: 'critical',
    targetType: 'webhook',
    runtimeAssertionLevel: 'runtime',
    highRisk: true,
  },
  {
    method: 'POST',
    path: '/:id/test',
    domain: 'webhooks',
    action: 'webhook.test',
    severity: 'high',
    targetType: 'webhook',
    runtimeAssertionLevel: 'runtime',
  },
  {
    method: 'POST',
    path: '/logs/:logId/retry',
    domain: 'webhooks',
    action: 'webhook.retry',
    severity: 'high',
    targetType: 'webhook',
  },
]);

function getSupportedEvents() {
  return Object.entries(DOMAIN_EVENT_CATALOG)
    .filter(
      ([, definition]) =>
        Array.isArray(definition?.consumers) && definition.consumers.includes('webhook')
    )
    .map(([eventType]) => eventType);
}

function validateEvents(events = []) {
  const supportedEvents = getSupportedEvents();
  const invalid = (events || []).filter((eventType) => !supportedEvents.includes(eventType));
  if (invalid.length > 0) {
    throw new BadRequestError(`invalid webhook events: ${invalid.join(', ')}`);
  }
}

/**
 * C-R9（C-F13）：webhook secret 仅写入不回显——webhooks:read 是只读权限，
 * 回传原文会让持有该权限的主体可伪造合法签名。响应统一脱敏为存在性标志
 */
function maskWebhookSecret(webhook) {
  if (!webhook || typeof webhook !== 'object') return webhook;
  const { secret, ...rest } = webhook;
  return { ...rest, hasSecret: webhook.hasSecret ?? Boolean(secret) };
}

// ============================================================================
// 静态前缀路由必须严格注册在动态参数路由 /:id 之前，杜绝 Hono 路由遮蔽（OUT-01）
// ============================================================================

app.get('/', requirePermission('webhooks:read'), async (c) => {
  const repo = new WebhookRepository(c.env.DB);
  const list = await repo.listAll();

  return c.json({
    success: true,
    data: (list || []).map(maskWebhookSecret),
    supportedEvents: getSupportedEvents(),
  });
});

/**
 * GET /logs - 获取投递日志列表（必须在 GET /:id 之前注册！）
 */
app.get('/logs', requirePermission('webhooks:read'), async (c) => {
  const { limit, offset } = parsePagination(c);
  const webhookId = c.req.query('webhook_id') || null;
  const success = c.req.query('success') ?? null;
  const eventType = c.req.query('event') || null;

  const repo = new WebhookRepository(c.env.DB);
  const result = await repo.listLogs({
    webhookId,
    success,
    eventType,
    limit,
    offset,
  });

  return c.json({
    success: true,
    data: result,
  });
});

/**
 * POST /logs/:logId/retry - 手工重试失败投递（收口至 WebhookDeliveryService）
 */
app.post('/logs/:logId/retry', requirePermission('webhooks:write'), async (c) => {
  const logId = c.req.param('logId');
  const webhookRepo = new WebhookRepository(c.env.DB);
  const deliveryService = new WebhookDeliveryService(c.env.DB, {
    env: c.env,
    webhookRepo,
  });

  const result = await deliveryService.retryDeliveryLog(logId);

  scheduleAuditEvent(c, {
    domain: 'webhooks',
    action: 'webhook.retry',
    result: result.success ? 'success' : 'failed',
    severity: 'high',
    targetType: 'webhook',
    targetId: result.webhook.id,
    target_label: result.webhook.url,
    summary: `Retried webhook delivery to ${result.webhook.url}`,
    metadata: {
      originalLogId: logId,
      status: result.statusCode,
      duration: result.durationMs,
      deliveryKey: result.deliveryKey,
      attemptNumber: result.attemptNumber,
      classification: result.classification,
      ...(result.error ? { error: result.error } : {}),
    },
  });

  const failureMessage = result.success ? null : result.error || 'Webhook delivery failed';

  return c.json(
    {
      success: result.success,
      ...(failureMessage ? { error: failureMessage, message: failureMessage } : {}),
      data: {
        status: result.statusCode,
        duration: result.durationMs,
        deliveryKey: result.deliveryKey,
        attemptNumber: result.attemptNumber,
        classification: result.classification,
        ...(result.error ? { error: result.error } : {}),
      },
    },
    result.success ? 200 : 502
  );
});

app.post(
  '/',
  requirePermission('webhooks:write'),
  zValidator('json', CreateWebhookSchema),
  async (c) => {
    const repo = new WebhookRepository(c.env.DB);
    const body = c.req.valid('json');
    const user = c.get('user') || {};

    validateWebhookUrl(body.url, c.env);
    validateEvents(body.events || []);

    const created = await repo.create({
      url: body.url,
      events: body.events || [],
      secret: body.secret || null,
      headers: body.headers || {},
      enabled: body.enabled ?? true,
      actorId: user.id || user.name || null,
    });

    scheduleAuditEvent(c, {
      domain: 'webhooks',
      action: 'webhook.create',
      result: 'success',
      severity: 'critical',
      targetType: 'webhook',
      targetId: created.id,
      target_label: created.url,
      summary: `Created webhook ${created.url}`,
    });

    return c.json({ success: true, data: maskWebhookSecret(created) }, 201);
  }
);

// ============================================================================
// 参数化实体路由 /:id（严格排在所有静态前缀路由之后）
// ============================================================================

app.get('/:id', requirePermission('webhooks:read'), async (c) => {
  const repo = new WebhookRepository(c.env.DB);
  const webhook = await requireEntity(
    repo.getById(c.req.param('id')),
    () => new NotFoundError(MSG.WEBHOOK.NOT_FOUND)
  );
  return c.json({ success: true, data: maskWebhookSecret(webhook) });
});

app.put(
  '/:id',
  requirePermission('webhooks:write'),
  zValidator('json', UpdateWebhookSchema),
  async (c) => {
    const repo = new WebhookRepository(c.env.DB);
    const id = c.req.param('id');
    const body = c.req.valid('json');
    const user = c.get('user') || {};

    const existing = await requireEntity(
      repo.getByIdWithSecret(id),
      () => new NotFoundError(MSG.WEBHOOK.NOT_FOUND)
    );
    if (body.url) validateWebhookUrl(body.url, c.env);

    const nextWebhook = {
      url: body.url ?? existing.url,
      events: body.events ?? existing.events ?? [],
      secret: body.secret !== undefined ? body.secret || null : existing.secret || null,
      headers: body.headers ?? existing.headers ?? {},
      enabled: body.enabled ?? existing.enabled ?? true,
      actorId: user.id || user.name || null,
    };
    validateEvents(nextWebhook.events);

    const updated = await repo.update(id, nextWebhook);

    scheduleAuditEvent(c, {
      domain: 'webhooks',
      action: 'webhook.update',
      result: 'success',
      severity: 'critical',
      targetType: 'webhook',
      targetId: updated.id,
      target_label: updated.url,
      summary: `Updated webhook ${updated.url}`,
    });

    return c.json({ success: true, data: maskWebhookSecret(updated) });
  }
);

app.delete('/:id', requirePermission('webhooks:write'), async (c) => {
  const repo = new WebhookRepository(c.env.DB);
  const webhook = await requireEntity(
    repo.getById(c.req.param('id')),
    () => new NotFoundError(MSG.WEBHOOK.NOT_FOUND)
  );

  await repo.delete(webhook.id);

  scheduleAuditEvent(c, {
    domain: 'webhooks',
    action: 'webhook.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'webhook',
    targetId: webhook.id,
    target_label: webhook.url,
    summary: `Deleted webhook ${webhook.url}`,
  });

  return c.json({
    success: true,
    message: MSG.WEBHOOK.DELETE_SUCCESS,
  });
});

app.post('/:id/test', requirePermission('webhooks:write'), async (c) => {
  const repo = new WebhookRepository(c.env.DB);
  const user = c.get('user') || {};
  const webhook = await requireEntity(
    repo.getByIdWithSecret(c.req.param('id')),
    () => new NotFoundError(MSG.WEBHOOK.NOT_FOUND)
  );

  const deliveryService = new WebhookDeliveryService(c.env.DB, {
    env: c.env,
    webhookRepo: repo,
  });

  const result = await deliveryService.sendTest(webhook, user);

  scheduleAuditEvent(c, {
    domain: 'webhooks',
    action: 'webhook.test',
    result: result.success ? 'success' : 'failed',
    severity: 'high',
    targetType: 'webhook',
    targetId: webhook.id,
    target_label: webhook.url,
    summary: `Tested webhook ${webhook.url}`,
    metadata: {
      status: result.statusCode,
      duration: result.durationMs,
      classification: result.classification,
      ...(result.error ? { error: result.error } : {}),
    },
  });

  const failureMessage = result.success ? null : result.error || 'Webhook delivery failed';

  return c.json(
    {
      success: result.success,
      ...(failureMessage ? { error: failureMessage, message: failureMessage } : {}),
      data: {
        status: result.statusCode,
        duration: result.durationMs,
        classification: result.classification,
        ...(result.error ? { error: result.error } : {}),
      },
    },
    result.success ? 200 : 502
  );
});

export default app;
