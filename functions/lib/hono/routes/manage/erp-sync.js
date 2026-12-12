import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { ErpSyncRepository } from '../../../../repositories/ErpSyncRepository.js';
import { ProductRepository } from '../../../../repositories/ProductRepository.js';
import { CustomerRepository } from '../../../../repositories/CustomerRepository.js';
import { OrderRepository } from '../../../../repositories/OrderRepository.js';
import { ErpSyncService } from '../../../../services/ErpSyncService.js';
import { requirePermission } from '../../middleware/auth.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { assertSafeExternalUrl } from '../../_shared/url-security.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';

const app = new Hono();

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

/**
 * 创建完整的 ErpSyncService 实例（注入所有必需仓库）
 * 审查发现 3：必须传入 db——syncAll 的同步租约与 webhook 去重都依赖
 * this.db，旧装配漏传导致全量同步必然崩溃、去重被静默跳过
 * @param {D1Database} db
 * @returns {ErpSyncService}
 */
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
 * 此端点无需管理员认证，通过 HMAC-SHA256 签名验证请求合法性
 */
app.post('/connections/:id/webhook', async (c) => {
  const connectionId = c.req.param('id');
  const signature = c.req.header('X-Webhook-Signature') || '';
  const rawBody = await c.req.text();
  const service = createErpSyncService(c.env);
  try {
    const result = await service.handleWebhook(connectionId, rawBody, signature);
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
  } catch (err) {
    return c.json({ success: false, error: err.message }, Number(err?.statusCode || 400));
  }
});

// 所有 ERP 同步路由需要管理员权限
app.use('*', requirePermission('admin:full'));

// ============================================
// 连接管理
// ============================================

const CreateConnectionSchema = z
  .object({
    name: z.string().min(1, '名称不能为空'),
    adapterType: z.enum(['generic', 'rest', 'kingdee', 'yonyou', 'sap']),
    baseUrl: z.string().url('无效的 URL'),
    authType: z.enum(['api_key', 'oauth2', 'basic']).default('api_key'),
    credentials: z.record(z.string(), z.string()).default({}),
    config: z.record(z.string(), z.unknown()).default({}),
    syncDirection: z.enum(['push', 'pull', 'bidirectional']).default('bidirectional'),
  })
  .strict();

const UpdateConnectionSchema = z
  .object({
    name: z.string().min(1).optional(),
    // 与创建 schema 的枚举一致，防止写入不受支持的适配器类型破坏 testConnection/syncAll
    adapterType: z.enum(['generic', 'rest', 'kingdee', 'yonyou', 'sap']).optional(),
    baseUrl: z.string().url().optional(),
    authType: z.enum(['api_key', 'oauth2', 'basic']).optional(),
    credentials: z.record(z.string(), z.string()).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    syncDirection: z.enum(['push', 'pull', 'bidirectional']).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

/**
 * GET /connections - 列出所有 ERP 连接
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
  if (!connection) return c.json({ success: false, error: '连接不存在' }, 404);
  return c.json({ success: true, data: connection });
});

/**
 * PUT /connections/:id - 更新连接
 */
app.put('/connections/:id', zValidator('json', UpdateConnectionSchema), async (c) => {
  const id = c.req.param('id');
  const body = c.req.valid('json');
  if (body.baseUrl) assertSafeExternalUrl(body.baseUrl);
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const connection = await repo.updateConnection(id, {
    ...body,
    actorId: c.get('user')?.id || c.get('user')?.sub,
  });
  if (!connection) return c.json({ success: false, error: '连接不存在' }, 404);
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
 * DELETE /connections/:id - 删除连接
 */
app.delete('/connections/:id', async (c) => {
  const id = c.req.param('id');
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  await repo.deleteConnection(id);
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
 * POST /connections/:id/test - 测试连接
 */
app.post('/connections/:id/test', async (c) => {
  const id = c.req.param('id');
  const service = createErpSyncService(c.env);
  try {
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
  } catch (err) {
    return c.json({ success: false, error: err.message }, 400);
  }
});

// ============================================
// 同步操作
// ============================================

const SyncSchema = z
  .object({
    entityTypes: z
      .array(z.enum(['product', 'customer', 'order']))
      .default(['product', 'customer', 'order']),
    direction: z.enum(['push', 'pull', 'bidirectional']).optional(),
  })
  .strict();

/**
 * POST /connections/:id/sync - 触发全量同步
 */
app.post('/connections/:id/sync', zValidator('json', SyncSchema), async (c) => {
  const id = c.req.param('id');
  const body = c.req.valid('json');
  const service = createErpSyncService(c.env);
  try {
    const result = await service.syncAll(id, body);
    scheduleAuditEvent(c, {
      domain: 'erp-sync',
      action: 'erp_connection.sync',
      result: 'success',
      severity: 'high',
      targetType: 'erp_connection',
      targetId: id,
      summary: `Triggered ERP sync for connection ${id}`,
      metadata: { entityTypes: body.entityTypes, direction: body.direction || null, status: result?.status },
    });
    return c.json({ success: true, data: result });
  } catch (err) {
    return c.json({ success: false, error: err.message }, 400);
  }
});

// ============================================
// 同步日志
// ============================================

/**
 * GET /logs - 同步日志列表
 */
app.get('/logs', async (c) => {
  const { page, limit } = parsePagination(c);
  const connectionId = c.req.query('connectionId');
  const entityType = c.req.query('entityType');
  const status = c.req.query('status');
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const result = await repo.listSyncLogs({ connectionId, entityType, status, page, limit });
  return c.json({ success: true, data: result.data, total: result.total, page, limit });
});

/**
 * GET /connections/:id/stats - 连接同步统计
 */
app.get('/connections/:id/stats', async (c) => {
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const stats = await repo.getSyncStats(c.req.param('id'));
  return c.json({ success: true, data: stats });
});

// ============================================
// 实体映射
// ============================================

/**
 * GET /connections/:id/mappings - 实体映射列表
 */
app.get('/connections/:id/mappings', async (c) => {
  const entityType = c.req.query('entityType') || 'product';
  const { page, limit } = parsePagination(c);
  const repo = new ErpSyncRepository(c.env.DB, { env: c.env });
  const mappings = await repo.listMappings(c.req.param('id'), entityType, { page, limit });
  return c.json({ success: true, data: mappings });
});

export default app;
