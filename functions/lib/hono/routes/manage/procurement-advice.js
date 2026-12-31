/**
 * 海外买手店动态采购意见卡与情报关注源管理 API
 *
 * 挂载于 `/api/manage/procurement-advice`：
 * - 全路由统一要求 `products:manage`（与采购单、采购建议抽屉权限一致，buyer 角色具备该权限）；
 * - `GET /`：只读意见卡查询（基线 + 海外情报），绝不因外部情报降级抛 5xx；
 * - `/sources`：白名单海外关注源 CRUD，写入前强制 `assertSafeExternalUrl(url, { allowHttp: false })`，
 *   写路由声明 `auditRouteDeclarations` 并调用 `scheduleAuditEvent` 保持字面量四元组一致。
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { BadRequestError, NotFoundError, ForbiddenError } from '../../errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { assertStoreInScope, resolveActionScope } from '../../_shared/data-scope.js';
import { assertSafeExternalUrl } from '../../_shared/url-security.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { runIdempotentCommand, buildRequestFingerprint } from '../_shared/command-idempotency.js';
import { ProcurementAdviceService } from '../../../../services/ProcurementAdviceService.js';
import { ProcurementIntelSourceRepository } from '../../../../repositories/ProcurementIntelSourceRepository.js';
import {
  ProcurementAdviceQuerySchema,
  ProcurementIntelSourceListQuerySchema,
  ProcurementIntelSourceCreateSchema,
  ProcurementIntelSourceUpdateSchema,
} from '../../schemas/procurement-advice.js';

const app = new Hono();

app.use('*', requirePermission('products:manage'));

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/sources',
    domain: 'procurement-advice',
    action: 'procurement_intel.source.create',
    severity: 'normal',
    targetType: 'procurement_intel_source',
  },
  {
    method: 'PUT',
    path: '/sources/:sourceId',
    domain: 'procurement-advice',
    action: 'procurement_intel.source.update',
    severity: 'normal',
    targetType: 'procurement_intel_source',
  },
  {
    method: 'DELETE',
    path: '/sources/:sourceId',
    domain: 'procurement-advice',
    action: 'procurement_intel.source.delete',
    severity: 'normal',
    targetType: 'procurement_intel_source',
  },
]);

function toSafeSourceUrlOrThrow(rawUrl) {
  const validated = assertSafeExternalUrl(rawUrl, { allowHttp: false });
  return validated.toString();
}

function getProductsManageScope(c) {
  return resolveActionScope(c.get('user'), 'products:manage');
}

function assertGlobalProductsManageScope(c) {
  const scope = getProductsManageScope(c);
  if (scope?.mode !== 'global') {
    throw new ForbiddenError('仅全局商品管理权限可操作共享海外关注源');
  }
  return scope;
}

async function assertProductExistsIfProvided(c, productId) {
  if (!productId) return;
  const row = await c.env.DB.prepare('SELECT id FROM products WHERE id = ? LIMIT 1')
    .bind(productId)
    .first();
  if (!row) throw new BadRequestError('关注源关联的商品不存在');
}

/**
 * GET / - 查询指定变体或商品的动态采购意见卡（确定性基线 + 海外情报）
 */
app.get('/', zValidator('query', ProcurementAdviceQuerySchema), async (c) => {
  const query = c.req.valid('query');
  const storeId = query.storeId || null;
  const scope = getProductsManageScope(c);

  if (storeId) {
    assertStoreInScope(scope, storeId, '无权查看该门店的动销采购基线');
  } else if (scope?.mode !== 'global') {
    throw new ForbiddenError('非全局数据权限角色查询采购基线必须指定已授权的 storeId');
  }

  const service = new ProcurementAdviceService(c.env.DB, { env: c.env });
  const data = await service.getAdvice({
    productId: query.productId || null,
    variantId: query.variantId || null,
    storeId,
    refresh: query.refresh === '1' || query.refresh === 'true',
    env: c.env,
    signal: c.req.raw?.signal || null,
  });

  return c.json({ success: true, data });
});

/**
 * GET /sources - 分页查询白名单海外关注源
 */
app.get('/sources', zValidator('query', ProcurementIntelSourceListQuerySchema), async (c) => {
  assertGlobalProductsManageScope(c);
  const query = c.req.valid('query');
  const repo = new ProcurementIntelSourceRepository(c.env.DB);
  const result = await repo.list({
    page: query.page,
    limit: query.limit,
    isEnabled: query.isEnabled === undefined ? null : query.isEnabled,
    productId: query.productId || null,
    language: query.language || null,
  });
  return c.json({ success: true, data: result });
});

/**
 * POST /sources - 新增白名单海外关注源（强制 HTTPS + 公网地址校验）
 */
app.post('/sources', zValidator('json', ProcurementIntelSourceCreateSchema), async (c) => {
  assertGlobalProductsManageScope(c);
  const body = c.req.valid('json');
  const safeUrl = toSafeSourceUrlOrThrow(body.url);
  await assertProductExistsIfProvided(c, body.productId);

  const repo = new ProcurementIntelSourceRepository(c.env.DB);
  return runIdempotentCommand(c, {
    commandType: 'procurement_intel_source_create',
    requestFingerprint: buildRequestFingerprint({ ...body, url: safeUrl }),
    mismatchMessage: '同一个幂等键不能提交不同的关注源创建请求',
    inFlightMessage: '关注源创建请求正在处理中',
    requireIdempotencyKey: false,
    successStatus: 201,
    execute: async () => {
      const created = await repo.create({
        product_id: body.productId || null,
        brand: body.brand || null,
        name: body.name,
        url: safeUrl,
        language: body.language,
        is_enabled: body.isEnabled,
        sort_order: body.sortOrder,
        notes: body.notes || null,
      });
      return { success: true, data: created };
    },
    onSuccess: async (responseBody, { isResume } = {}) => {
      if (isResume) return;
      const created = responseBody?.data || {};
      scheduleAuditEvent(c, {
        domain: 'procurement-advice',
        action: 'procurement_intel.source.create',
        result: 'success',
        severity: 'normal',
        targetType: 'procurement_intel_source',
        targetId: created.id || '',
        target_label: created.name || '',
        summary: `Created procurement intel source ${created.name || created.id || ''}`,
        metadata: {
          url: safeUrl,
          language: body.language,
          productId: body.productId || null,
        },
      });
    },
  });
});

/**
 * PUT /sources/:sourceId - 部分更新白名单海外关注源（省略字段保持不变）
 */
app.put(
  '/sources/:sourceId',
  zValidator('json', ProcurementIntelSourceUpdateSchema),
  async (c) => {
    assertGlobalProductsManageScope(c);
    const sourceId = c.req.param('sourceId');
    const body = c.req.valid('json');
    const safeUrl = body.url !== undefined ? toSafeSourceUrlOrThrow(body.url) : undefined;
    if (body.productId !== undefined && body.productId !== null) {
      await assertProductExistsIfProvided(c, body.productId);
    }

    const repo = new ProcurementIntelSourceRepository(c.env.DB);
    const partial = {};
    if (body.productId !== undefined) partial.product_id = body.productId || null;
    if (body.brand !== undefined) partial.brand = body.brand || null;
    if (body.name !== undefined) partial.name = body.name;
    if (safeUrl !== undefined) partial.url = safeUrl;
    if (body.language !== undefined) partial.language = body.language;
    if (body.isEnabled !== undefined) partial.is_enabled = body.isEnabled;
    if (body.sortOrder !== undefined) partial.sort_order = body.sortOrder;
    if (body.notes !== undefined) partial.notes = body.notes || null;

    return runIdempotentCommand(c, {
      commandType: 'procurement_intel_source_update',
      requestFingerprint: buildRequestFingerprint({ sourceId, partial }),
      mismatchMessage: '同一个幂等键不能提交不同的关注源更新请求',
      inFlightMessage: '关注源更新请求正在处理中',
      requireIdempotencyKey: false,
      execute: async () => {
        const existing = await repo.findById(sourceId);
        if (!existing) throw new NotFoundError('关注源不存在');
        const updated = await repo.update(sourceId, partial);
        return { success: true, data: updated };
      },
      onSuccess: async (responseBody, { isResume } = {}) => {
        if (isResume) return;
        const updated = responseBody?.data || {};
        scheduleAuditEvent(c, {
          domain: 'procurement-advice',
          action: 'procurement_intel.source.update',
          result: 'success',
          severity: 'normal',
          targetType: 'procurement_intel_source',
          targetId: sourceId,
          target_label: updated.name || '',
          summary: `Updated procurement intel source ${sourceId}`,
          metadata: { changedFields: Object.keys(partial) },
        });
      },
    });
  }
);

/**
 * DELETE /sources/:sourceId - 删除白名单海外关注源
 */
app.delete('/sources/:sourceId', async (c) => {
  assertGlobalProductsManageScope(c);
  const sourceId = c.req.param('sourceId');
  const repo = new ProcurementIntelSourceRepository(c.env.DB);

  return runIdempotentCommand(c, {
    commandType: 'procurement_intel_source_delete',
    requestFingerprint: buildRequestFingerprint({ sourceId }),
    mismatchMessage: '同一个幂等键不能提交不同的关注源删除请求',
    inFlightMessage: '关注源删除请求正在处理中',
    requireIdempotencyKey: false,
    execute: async () => {
      const existing = await repo.findById(sourceId);
      if (!existing) throw new NotFoundError('关注源不存在');
      await repo.remove(sourceId);
      return { success: true, data: { id: sourceId, deleted: true } };
    },
    onSuccess: async (_responseBody, { isResume } = {}) => {
      if (isResume) return;
      scheduleAuditEvent(c, {
        domain: 'procurement-advice',
        action: 'procurement_intel.source.delete',
        result: 'success',
        severity: 'normal',
        targetType: 'procurement_intel_source',
        targetId: sourceId,
        summary: `Deleted procurement intel source ${sourceId}`,
      });
    },
  });
});

export default app;
