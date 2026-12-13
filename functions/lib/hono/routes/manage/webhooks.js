import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { WebhookRepository } from '../../../../repositories/WebhookRepository.js';
import { DOMAIN_EVENT_CATALOG } from '../../../../services/DomainEventCatalog.js';
import { generateHmacSignature, MSG } from '../../../../_shared/utils.js';
import { NotFoundError, BadRequestError } from '../../errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { requireEntity, parsePagination } from '../../_shared/route-helpers.js';
import { assertSafeExternalUrl, buildSafeExternalFetchOptions } from '../../_shared/url-security.js';
import { CreateWebhookSchema, UpdateWebhookSchema } from '../../schemas/webhook.js';

/**
 * 验证 webhook URL
 * 在开发/测试环境允许 localhost
 */
function validateWebhookUrl(url, env = {}) {
  const environment = String(env?.ENVIRONMENT || '').toLowerCase();
  const isDev =
    environment === 'development' ||
    environment === 'test' ||
    env?.RUN_REAL_API_TESTS === '1' ||
    env?.ALLOW_LOCALHOST_WEBHOOKS === '1';
  assertSafeExternalUrl(url, { allowLocalhost: isDev });
}

async function readBodyPrefix(response, maxChars = 2000) {
  try {
    const reader = response?.body?.getReader?.();
    if (!reader) {
      return (await response.text().catch(() => '')).slice(0, maxChars);
    }
    const decoder = new TextDecoder();
    let text = '';
    while (text.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    if (text.length >= maxChars) {
      await reader.cancel().catch(() => {});
      return text.slice(0, maxChars);
    }
    return text + decoder.decode();
  } catch {
    return '';
  }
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

function buildTestPayload(webhook, user) {
  return {
    event_id: `test_${Date.now()}`,
    event_type: 'webhook.test',
    event_version: 1,
    occurred_at: new Date().toISOString(),
    aggregate: {
      type: 'webhook',
      id: webhook.id,
    },
    payload: {
      message: 'This is a test webhook from B1OCK Index',
      webhook: { id: webhook.id, url: webhook.url },
      actor: { id: user?.id || null, name: user?.name || null },
    },
  };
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

app.get('/', requirePermission('webhooks:read'), async (c) => {
  const repo = new WebhookRepository(c.env.DB);
  const list = await repo.listAll();

  return c.json({
    success: true,
    // C-R9：列表脱敏 secret
    data: (list || []).map(maskWebhookSecret),
    supportedEvents: getSupportedEvents(),
  });
});

app.get('/:id', requirePermission('webhooks:read'), async (c) => {
  const repo = new WebhookRepository(c.env.DB);
  const webhook = await requireEntity(
    repo.getById(c.req.param('id')),
    () => new NotFoundError(MSG.WEBHOOK.NOT_FOUND)
  );
  return c.json({ success: true, data: maskWebhookSecret(webhook) });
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

    // C-R9：创建响应脱敏 secret
    return c.json({ success: true, data: maskWebhookSecret(created) }, 201);
  }
);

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

    // C-R9：更新响应脱敏 secret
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
  const payload = buildTestPayload(webhook, user);
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'B1OCK-Index-Webhook/2.0',
    'X-Webhook-Event': payload.event_type,
    ...webhook.headers,
  };

  if (webhook.secret) {
    headers['X-Webhook-Signature'] = await generateHmacSignature(
      JSON.stringify(payload),
      webhook.secret
    );
  }

  // H03: 测试前重新验证 URL 安全性，防止存储型 SSRF
  validateWebhookUrl(webhook.url, c.env);

  const startTime = Date.now();
  const response = await fetch(webhook.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    ...buildSafeExternalFetchOptions({ timeoutMs: 10000 }),
  });
  const duration = Date.now() - startTime;
  const responseOk = response.ok;
  const responseStatus = response.status;
  await response.body?.cancel?.().catch(() => {});

  scheduleAuditEvent(c, {
    domain: 'webhooks',
    action: 'webhook.test',
    result: responseOk ? 'success' : 'failure',
    severity: 'high',
    targetType: 'webhook',
    targetId: webhook.id,
    target_label: webhook.url,
    summary: `Tested webhook ${webhook.url}`,
    metadata: {
      status: responseStatus,
      duration,
    },
  });

  return c.json(
    {
      success: responseOk,
      data: {
        status: responseStatus,
        duration,
      },
    },
    responseOk ? 200 : 502
  );
});

/**
 * GET /logs - 获取投递日志列表
 */
app.get('/logs', requirePermission('webhooks:read'), async (c) => {
  const { env } = c;
  const { limit, offset } = parsePagination(c);
  const webhookId = c.req.query('webhook_id') || null;
  const success = c.req.query('success');
  const eventType = c.req.query('event') || null;

  let sql = `SELECT * FROM webhook_logs`;
  const conditions = [];
  const params = [];

  if (webhookId) {
    conditions.push('webhook_id = ?');
    params.push(webhookId);
  }
  if (success === '1' || success === 'true') {
    conditions.push('success = 1');
  } else if (success === '0' || success === 'false') {
    conditions.push('success = 0');
  }
  if (eventType) {
    conditions.push('event = ?');
    params.push(eventType);
  }

  if (conditions.length > 0) {
    sql += ` WHERE ${conditions.join(' AND ')}`;
  }

  // 获取总数
  const countSql = sql.replace('SELECT *', 'SELECT COUNT(*) as total');
  const countResult = await env.DB.prepare(countSql)
    .bind(...params)
    .first();
  const total = countResult?.total || 0;

  sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  const { results } = await env.DB.prepare(sql)
    .bind(...params)
    .all();

  return c.json({
    success: true,
    data: {
      items: results || [],
      total,
      limit,
      offset,
    },
  });
});

/**
 * POST /logs/:logId/retry - 重试失败的投递
 */
app.post('/logs/:logId/retry', requirePermission('webhooks:write'), async (c) => {
  const { env } = c;
  const logId = c.req.param('logId');

  // 查找原始投递日志
  const logEntry = await env.DB.prepare('SELECT * FROM webhook_logs WHERE id = ?')
    .bind(logId)
    .first();

  if (!logEntry) {
    throw new NotFoundError('投递日志不存在');
  }

  // 查找对应的 webhook
  const webhookRepo = new WebhookRepository(env.DB);
  const webhook = await webhookRepo.getByIdWithSecret(logEntry.webhook_id);

  if (!webhook) {
    throw new NotFoundError(MSG.WEBHOOK.NOT_FOUND);
  }

  // 构建重试载荷（对存储 JSON 增加异常保护，防止损坏载荷引发 500 或发送伪造载荷）
  let payload;
  if (logEntry.payload) {
    if (typeof logEntry.payload === 'string') {
      try {
        const parsed = JSON.parse(logEntry.payload);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new BadRequestError('投递日志载荷格式无效，无法重试');
        }
        payload = parsed;
      } catch (err) {
        if (err instanceof BadRequestError) throw err;
        throw new BadRequestError('投递日志载荷 JSON 解析失败，无法重试');
      }
    } else if (typeof logEntry.payload === 'object' && !Array.isArray(logEntry.payload)) {
      payload = logEntry.payload;
    } else {
      throw new BadRequestError('投递日志载荷格式无效，无法重试');
    }
  } else {
    payload = {
      event_id: `retry_${Date.now()}`,
      event_type: logEntry.event || 'webhook.test',
      event_version: 1,
      occurred_at: new Date().toISOString(),
      aggregate: { type: 'retry', id: logId },
      payload: { message: 'Retry delivery', original_log_id: logId },
    };
  }

  // 每次手动重试生成独立 deliveryKey（时间戳 + 随机后缀），避免重复重试触发唯一索引冲突
  const retryDeliveryKey = logEntry.delivery_key
    ? `${logEntry.delivery_key}:retry:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`
    : null;

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'B1OCK-Index-Webhook/2.0',
    'X-Webhook-Event': payload.event_type || logEntry.event || 'retry',
    ...(retryDeliveryKey ? { 'X-Webhook-Delivery-Key': retryDeliveryKey } : {}),
    ...webhook.headers,
  };

  if (webhook.secret) {
    headers['X-Webhook-Signature'] = await generateHmacSignature(
      JSON.stringify(payload),
      webhook.secret
    );
  }

  // H03: 重试前重新验证 URL 安全性，防止存储型 SSRF
  validateWebhookUrl(webhook.url, c.env);

  const startTime = Date.now();
  const response = await fetch(webhook.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    ...buildSafeExternalFetchOptions({ timeoutMs: 10000 }),
  });
  const duration = Date.now() - startTime;

  const retryClassification = response.ok
    ? 'delivered'
    : response.status === 408 || response.status === 429
      ? 'retryable'
      : response.status >= 400 && response.status < 500
        ? 'terminal'
        : 'retryable';

  // 记录重试日志
  await webhookRepo.logAttempt({
    webhookId: webhook.id,
    eventId: payload.event_id || null,
    eventType: payload.event_type || logEntry.event || 'retry',
    payload,
    statusCode: response.status,
    response: await readBodyPrefix(response, 2000),
    durationMs: duration,
    deliveryKey: retryDeliveryKey,
    attemptNumber: (logEntry.attempt_number || 1) + 1,
    classification: retryClassification,
    success: response.ok,
  });

  scheduleAuditEvent(c, {
    domain: 'webhooks',
    action: 'webhook.retry',
    result: response.ok ? 'success' : 'failure',
    severity: 'high',
    targetType: 'webhook',
    targetId: webhook.id,
    target_label: webhook.url,
    summary: `Retried webhook delivery to ${webhook.url}`,
    metadata: { originalLogId: logId, status: response.status, duration },
  });

  return c.json({
    success: response.ok,
    data: {
      status: response.status,
      duration,
    },
  });
});

export default app;
