import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { ErpSyncRepository } from '../../../../repositories/ErpSyncRepository.js';
import { ProductRepository } from '../../../../repositories/ProductRepository.js';
import { CustomerRepository } from '../../../../repositories/CustomerRepository.js';
import { OrderRepository } from '../../../../repositories/OrderRepository.js';
import {
  ErpSyncService,
  MAX_SYNC_BATCH_SIZE,
  MAX_WEBHOOK_BODY_BYTES,
} from '../../../../services/ErpSyncService.js';
import { AppError, NotFoundError } from '../../errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { assertSafeExternalUrl } from '../../_shared/url-security.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';

const app = new Hono();

const DB_ADAPTER_TYPES = ['generic', 'kingdee', 'yonyou', 'sap'];
const IMPLEMENTED_ADAPTER_TYPES = new Set(['generic']);
const IMPLEMENTED_AUTH_TYPES = new Set(['api_key', 'basic']);
const IMPLEMENTED_SYNC_DIRECTIONS = new Set(['push']);
const IMPLEMENTED_ENTITY_TYPES = new Set(['product']);

function assertImplementedConnectionCapabilities({ adapterType, authType, syncDirection } = {}) {
  if (adapterType !== undefined && !IMPLEMENTED_ADAPTER_TYPES.has(adapterType)) {
    throw new AppError(
      `ERP 适配器 "${adapterType}" 尚未实现，当前仅支持 generic`,
      501,
      'ERP_ADAPTER_NOT_IMPLEMENTED'
    );
  }
  if (authType !== undefined && !IMPLEMENTED_AUTH_TYPES.has(authType)) {
    throw new AppError(
      `ERP 认证方式 "${authType}" 尚未实现，当前仅支持 api_key / basic`,
      501,
      'ERP_AUTH_NOT_IMPLEMENTED'
    );
  }
  if (syncDirection !== undefined && !IMPLEMENTED_SYNC_DIRECTIONS.has(syncDirection)) {
    throw new AppError(
      `ERP 同步方向 "${syncDirection}" 尚未实现，当前仅支持 push`,
      501,
      'ERP_PULL_NOT_IMPLEMENTED'
    );
  }
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/connections/:id/webhook',
    domain: 'erp-sync',
    action: 'erp_connection.webhook',
    severity: 'normal',
    targetType: 'erp_connection',
  },
  {
    method: 'POST',
    path: '/connections',
    domain: 'erp-sync',
    action: 'erp_connection.create',
    severity: 'critical',
    targetType: 'erp_connection',
    highRisk: true,
  },
  {
    method: 'PUT',
    path: '/connections/:id',
    domain: 'erp-sync',
    action: 'erp_connection.update',
    severity: 'critical',
    targetType: 'erp_connection',
    highRisk: true,
  },
  {
    method: 'DELETE',
    path: '/connections/:id',
    domain: 'erp-sync',
    action: 'erp_connection.delete',
    severity: 'critical',
    targetType: 'erp_connection',
    highRisk: true,
  },
  {
    method: 'POST',
    path: '/connections/:id/test',
    domain: 'erp-sync',
    action: 'erp_connection.test',
    severity: 'normal',
    targetType: 'erp_connection',
  },
  {
    method: 'POST',
    path: '/connections/:id/sync',
    domain: 'erp-sync',
    action: 'erp_connection.sync',
    severity: 'high',
    targetType: 'erp_connection',
  },
]);

function createErpSyncService(env) {
  const db = env?.DB;
  return new ErpSyncService({
    db,
    erpRepo: new ErpSyncRepository(db, { env }),
    productRepo: new ProductRepository(db),
    customerRepo: new CustomerRepository(db),
    orderRepo: new OrderRepository(db),
  });
}

/**
 * POST /connections/:id/webhook - ERP webhook 回调入口
 * 无需管理员认证，强制 256KB 体积上限 + ±5 分钟时间戳防重放 + HMAC-SHA256 验签；
 * 所有异常交由 Hono 全局 errorHandler 统一脱敏、附 traceId 与记录失败审计（INV-05）。
 */
app.post('/connections/:id/webhook', async (c) => {
  const connectionId = c.req.param('id');
  const contentLength = Number.parseInt(c.req.header('Content-Length') || '', 10);
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES) {
    throw new AppError('Webhook 请求体超出 256KB 限制', 413, 'PAYLOAD_TOO_LARGE');
  }

  const signature = c.req.header('X-Webhook-Signature') || '';
  const timestamp = c.req.header('X-Webhook-Timestamp') || '';
  const rawBody = await c.req.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_WEBHOOK_BODY_BYTES) {
    throw new AppError('Webhook 请求体超出 256KB 限制', 413, 'PAYLOAD_TOO_LARGE');
  }

  const service = createErpSyncService(c.env);
  const result = await service.handleWebhook(connectionId, rawBody, signature, { timestamp });
  scheduleAuditEvent(c, {
    domain: 'erp-sync',
    action: 'erp_connection.webhook',
    result: 'success',
    severity: 'normal',
    targetType: 'erp_connection',
    targetId: connectionId,
    summary: `Processed ERP webhook for connection ${connectionId}`,
    metadata: { duplicate: Boolean(result?.duplicate) },
  });
  return c.json({ success: true, data: result });
});

// 所有管理端 ERP 同步路由需要管理员权限
app.use('*', requirePermission('admin:full'));

// ============================================
// 连接管理（Schema 严格对齐 DB CHECK，未实现项返回 501）
// ============================================

const CreateConnectionSchema = z
  .object({
    name: z.string().trim().min(1, '名称不能为空'),
    adapterType: z.enum(DB_ADAPTER_TYPES),
    baseUrl: z.string().url('无效的 URL'),
    authType: z.enum(['api_key', 'oauth2', 'basic']).default('api_key'),
    credentials: z.record(z.string(), z.string()).default({}),
    config: z.record(z.string(), z.unknown()).default({}),
    syncDirection: z.enum(['push', 'pull', 'bidirectional']).default('push'),
  })
  .strict();

const UpdateConnectionSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    adapterType: z.enum(DB_ADAPTER_TYPES).optional(),
    baseUrl: z.string().url().optional(),
    authType: z.enum(['api_key', 'oauth2', 'basic']).optional(),
    // 允许传入 null 显式删除单个凭据键（与 ErpSyncRepository._mergeCredentials 对齐）
    credentials: z.record(z.string(), z.string().nullable()).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    syncDirection: z.enum(['push', 'pull', 'bidirectional']).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

/**
 * GET /connections - 列出所有 ERP 连接（零解密脱敏，单 SQL 聚合附带每个连接的 stats 摘要，消除前端 N+1 统计请求）
 */
app.get('/connections', async (c) => {
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const connections = await repo.listConnections();
  return c.json({ success: true, data: connections });
});

/**
 * POST /connections - 创建 ERP 连接
 */
app.post('/connections', zValidator('json', CreateConnectionSchema), async (c) => {
  const body = c.req.valid('json');
  assertSafeExternalUrl(body.baseUrl);
  assertImplementedConnectionCapabilities(body);
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const connection = await repo.createConnection({
    ...body,
    actorId: c.get('user')?.id || c.get('user')?.sub,
  });
  scheduleAuditEvent(c, {
    domain: 'erp-sync',
    action: 'erp_connection.create',
    result: 'success',
    severity: 'critical',
    targetType: 'erp_connection',
    targetId: connection?.id || null,
    target_label: connection?.name || body.name,
    summary: `Created ERP connection ${connection?.name || body.name}`,
    metadata: { adapterType: body.adapterType, baseUrl: body.baseUrl },
  });
  return c.json({ success: true, data: connection }, 201);
});

/**
 * GET /connections/:id - 获取连接详情
 */
app.get('/connections/:id', async (c) => {
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const connection = await repo.getConnectionById(c.req.param('id'));
  if (!connection) throw new NotFoundError('连接不存在');
  return c.json({ success: true, data: connection });
});

/**
 * PUT /connections/:id - 更新连接
 */
app.put('/connections/:id', zValidator('json', UpdateConnectionSchema), async (c) => {
  const id = c.req.param('id');
  const body = c.req.valid('json');
  if (body.baseUrl) assertSafeExternalUrl(body.baseUrl);
  assertImplementedConnectionCapabilities(body);
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const connection = await repo.updateConnection(id, {
    ...body,
    actorId: c.get('user')?.id || c.get('user')?.sub,
  });
  if (!connection) throw new NotFoundError('连接不存在');
  scheduleAuditEvent(c, {
    domain: 'erp-sync',
    action: 'erp_connection.update',
    result: 'success',
    severity: 'critical',
    targetType: 'erp_connection',
    targetId: id,
    target_label: connection.name || id,
    summary: `Updated ERP connection ${connection.name || id}`,
    metadata: {
      updatedFields: Object.keys(body).filter((k) => k !== 'credentials' && k !== 'config'),
      credentialsProvided: body.credentials !== undefined,
      configProvided: body.config !== undefined,
    },
  });
  return c.json({ success: true, data: connection });
});

/**
 * DELETE /connections/:id - 删除连接（未命中返回 404 且不写成功审计）
 */
app.delete('/connections/:id', async (c) => {
  const id = c.req.param('id');
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const deleted = await repo.deleteConnection(id);
  if (!deleted) {
    throw new NotFoundError('连接不存在');
  }
  scheduleAuditEvent(c, {
    domain: 'erp-sync',
    action: 'erp_connection.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'erp_connection',
    targetId: id,
    summary: `Deleted ERP connection ${id}`,
  });
  return c.json({ success: true });
});

/**
 * POST /connections/:id/test - 测试连接（交由全局 errorHandler 统一处理异常）
 */
app.post('/connections/:id/test', async (c) => {
  const id = c.req.param('id');
  const service = createErpSyncService(c.env);
  const result = await service.testConnection(id);
  scheduleAuditEvent(c, {
    domain: 'erp-sync',
    action: 'erp_connection.test',
    result: result?.success === false ? 'failed' : 'success',
    severity: 'normal',
    targetType: 'erp_connection',
    targetId: id,
    summary: `Tested ERP connection ${id}`,
  });
  return c.json({ success: true, data: result });
});

// ============================================
// 同步操作（游标分批 <= 20 条/批）
// ============================================

const SyncSchema = z
  .object({
    entityTypes: z.array(z.enum(['product', 'customer', 'order'])).min(1).default(['product']),
    direction: z.enum(['push', 'pull', 'bidirectional']).optional(),
    cursor: z
      .union([z.string().trim().min(1).max(64), z.number().int().min(1)])
      .nullable()
      .optional(),
    batchSize: z.coerce.number().int().min(1).max(MAX_SYNC_BATCH_SIZE).optional(),
  })
  .strict();

/**
 * POST /connections/:id/sync - 触发游标分批同步（交由全局 errorHandler 统一处理异常）
 */
app.post('/connections/:id/sync', zValidator('json', SyncSchema), async (c) => {
  const id = c.req.param('id');
  const body = c.req.valid('json');
  if (body.direction !== undefined && !IMPLEMENTED_SYNC_DIRECTIONS.has(body.direction)) {
    throw new AppError(
      `ERP 同步方向 "${body.direction}" 尚未实现，当前仅支持 push`,
      501,
      'ERP_PULL_NOT_IMPLEMENTED'
    );
  }
  for (const entityType of body.entityTypes || []) {
    if (!IMPLEMENTED_ENTITY_TYPES.has(entityType)) {
      throw new AppError(
        `ERP "${entityType}" 实体同步尚未实现，当前仅支持 product 推送`,
        501,
        'ERP_ENTITY_NOT_IMPLEMENTED'
      );
    }
  }

  const service = createErpSyncService(c.env);
  const result = await service.syncAll(id, body);
  scheduleAuditEvent(c, {
    domain: 'erp-sync',
    action: 'erp_connection.sync',
    result: result?.status === 'failed' ? 'failed' : 'success',
    severity: 'high',
    targetType: 'erp_connection',
    targetId: id,
    summary: `Triggered ERP sync for connection ${id}`,
    metadata: {
      entityTypes: body.entityTypes,
      direction: body.direction || null,
      status: result?.status,
      hasMore: Boolean(result?.hasMore),
      nextCursor: result?.nextCursor ?? null,
    },
  });
  return c.json({ success: true, data: result });
});

// ============================================
// 同步日志
// ============================================

app.get('/logs', async (c) => {
  const { page, limit } = parsePagination(c);
  const connectionId = c.req.query('connectionId');
  const entityType = c.req.query('entityType');
  const status = c.req.query('status');
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const result = await repo.listSyncLogs({ connectionId, entityType, status, page, limit });
  return c.json({ success: true, data: result.data, total: result.total, page, limit });
});

app.get('/connections/:id/stats', async (c) => {
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const stats = await repo.getSyncStats(c.req.param('id'));
  return c.json({ success: true, data: stats });
});

// ============================================
// 实体映射
// ============================================

app.get('/connections/:id/mappings', async (c) => {
  const entityType = c.req.query('entityType') || 'product';
  const { page, limit } = parsePagination(c);
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const mappings = await repo.listMappings(c.req.param('id'), entityType, { page, limit });
  return c.json({ success: true, data: mappings });
});

export default app;
