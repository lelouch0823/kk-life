/**
 * 共享空间 CRUD 路由
 * GET / - 列表
 * GET /:id - 详情
 * GET /:id/stats - 统计
 * POST / - 创建
 * PUT /:id - 更新
 * DELETE /:id - 删除
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { requirePermission } from '../../../middleware/auth.js';
import { withCache } from '../../../middleware/cache.js';
import { SpaceRepository } from '../../../../../repositories/SpaceRepository.js';
import { validateProductVariantBinding } from '../../../../../api/utils/validation.js';
import {
  generateId,
  generateShareToken,
  MSG,
  getShareUrl,
  getChinaDayStart,
  getChinaDateStr,
} from '../../../../../_shared/utils.js';
import { encodeSharePasswordForStorage } from '../../../../../api/utils/id.js';
import { transformSpaceListItem, transformSpaceDetail } from './transformers.js';
import { NotFoundError } from '../../../errors.js';
import { invalidateSpaceCaches } from './cache-helpers.js';
import { requireEntity } from '../../../_shared/route-helpers.js';
import {
  buildSpaceInvalidatePayload,
  normalizeSpaceCreateFields,
  requireSpace,
} from './route-helpers.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';

const crud = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'spaces',
    action: 'space.create',
    severity: 'high',
    targetType: 'space',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'spaces',
    action: 'space.update',
    severity: 'high',
    targetType: 'space',
  },
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'spaces',
    action: 'space.update',
    severity: 'high',
    targetType: 'space',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'spaces',
    action: 'space.delete',
    severity: 'critical',
    targetType: 'space',
  },
]);

// Schemas
const CreateSpaceSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional().default(''),
  isPublic: z.boolean().optional().default(false),
  password: z.string().min(4).max(50).optional().nullable(),
  expiresAt: z.number().optional().nullable(),
  template: z.string().optional().default('gallery'),
  templateData: z.record(z.string(), z.any()).optional().default({}),
  coverFileId: z.string().optional().nullable(),
  productId: z.string().optional().nullable(),
  variantId: z.string().optional().nullable(),
  shareMode: z.enum(['none', 'all', 'selected']).optional().default('none'),
  sharedSalespersonIds: z.array(z.string()).optional().default([]),
});

const UpdateSpaceSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(500).optional(),
  isPublic: z.boolean().optional(),
  password: z.string().min(4).max(50).optional().nullable(),
  expiresAt: z.number().optional().nullable(),
  template: z.string().optional(),
  templateData: z.record(z.string(), z.any()).optional(),
  coverFileId: z.string().optional().nullable(),
  productId: z.string().optional().nullable(),
  variantId: z.string().optional().nullable(),
  shareMode: z.enum(['none', 'all', 'selected']).optional(),
  sharedSalespersonIds: z.array(z.string()).optional(),
});

/**
 * GET / - 获取共享空间列表
 */
crud.get('/', withCache(30), async (c) => {
  const { env } = c;
  const repo = new SpaceRepository(env.DB);

  const results = (await repo.findAll()).filter((space) => !space.parent_id);
  return c.json({
    success: true,
    data: results.map(transformSpaceListItem),
  });
});

/**
 * GET /product/:productId - 获取与特定商品关联的共享空间
 */
crud.get('/product/:productId', withCache(30), async (c) => {
  const { env } = c;
  const productId = c.req.param('productId');
  const repo = new SpaceRepository(env.DB);

  const results = await repo.findByProductId(productId);
  return c.json({
    success: true,
    data: results.map(transformSpaceListItem),
  });
});

/**
 * GET /:id - 获取共享空间详情
 */
crud.get('/:id', withCache(30), async (c) => {
  const { env } = c;
  const spaceId = c.req.param('id');
  const repo = new SpaceRepository(env.DB);

  const result = await requireEntity(
    repo.getWithFiles(spaceId),
    () => new NotFoundError(MSG.SPACE.NOT_FOUND)
  );

  // 获取已分享的销售员列表 (用于前端显示)
  const sharedSalespersons = await repo.getSharedSalespersons(spaceId);

  return c.json({
    success: true,
    data: {
      ...transformSpaceDetail(result.space, result.files),
      shareMode: result.space.share_mode || 'none',
      sharedSalespersons: sharedSalespersons,
    },
  });
});

/**
 * GET /:id/stats - 获取空间统计
 * @query days - 趋势天数，支持 7 或 30，默认 7
 */
crud.get('/:id/stats', withCache(30), async (c) => {
  const { env } = c;
  const spaceId = c.req.param('id');
  const repo = new SpaceRepository(env.DB);
  const days = Math.min(Math.max(parseInt(c.req.query('days') || '7', 10), 1), 30);

  // 计算时间范围起点 (UTC+8 时区处理)
  const todayStart = getChinaDayStart();
  const startTimestamp = todayStart - (days - 1) * 86400000;

  const stats = await requireEntity(
    repo.getStats(spaceId, days, startTimestamp),
    () => new NotFoundError(MSG.SPACE.NOT_FOUND)
  );

  // 构建日期 -> 访问数的映射，补全缺失日期
  const trendMap = new Map(stats.trendData.map((d) => [d.date, d.count]));
  const trend = [];
  for (let i = days - 1; i >= 0; i--) {
    const dateStr = getChinaDateStr(todayStart - i * 86400000);
    trend.push({ date: dateStr, count: trendMap.get(dateStr) || 0 });
  }

  return c.json({
    success: true,
    data: {
      total: {
        view_count: stats.viewCount,
        download_count: stats.downloadCount,
      },
      fileCount: stats.fileCount,
      totalSize: stats.totalSize,
      trend,
      days,
    },
  });
});

/**
 * POST / - 创建共享空间
 */
crud.post(
  '/',
  requirePermission('spaces:manage'),
  zValidator('json', CreateSpaceSchema),
  async (c) => {
    const { env } = c;
    const {
      name,
      description,
      isPublic,
      password,
      expiresAt,
      template,
      templateData,
      productId,
      variantId,
      shareMode,
      sharedSalespersonIds,
    } = c.req.valid('json');
    const repo = new SpaceRepository(env.DB);
    const pepper = env?.PASSWORD_PEPPER || env?.JWT_SECRET;
    const { name: normalizedName, description: normalizedDescription } = normalizeSpaceCreateFields(
      name,
      description
    );

    const spaceId = generateId();
    const shareToken = generateShareToken();
    const nowMs = Date.now();

    const binding = await validateProductVariantBinding(
      env.DB,
      productId || null,
      variantId || null,
      {
        checkActive: true,
        variantSelectPolicy: 'in_stock_only',
      }
    );

    const newSpace = {
      id: spaceId,
      name: normalizedName,
      description: normalizedDescription,
      isPublic,
      password: await encodeSharePasswordForStorage(password, pepper),
      shareToken,
      expiresAt: expiresAt || null,
      template,
      templateData: JSON.stringify(templateData),
      productId: binding.normalizedProductId,
      variantId: binding.normalizedVariantId,
      shareMode,
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    await repo.create(newSpace);
    if (Array.isArray(sharedSalespersonIds) && sharedSalespersonIds.length > 0) {
      await repo.updateSharedSalespersons(spaceId, sharedSalespersonIds);
    }
    await invalidateSpaceCaches(c, {
      ...buildSpaceInvalidatePayload({ spaceId, productIds: [newSpace.productId] }),
      eventType: 'space_created',
    });
    scheduleAuditEvent(c, {
      domain: 'spaces',
      action: 'space.create',
      result: 'success',
      severity: 'high',
      targetType: 'space',
      targetId: spaceId,
      target_label: normalizedName,
      summary: `Created space ${normalizedName}`,
      metadata: {
        productId: newSpace.productId,
        variantId: newSpace.variantId,
        shareMode: newSpace.shareMode,
      },
    });

    return c.json(
      {
        success: true,
        data: {
          id: spaceId,
          name: normalizedName,
          description: normalizedDescription,
          isPublic,
          shareToken,
          shareUrl: getShareUrl(shareToken, 'space'),
          expiresAt,
          template,
          shareMode: newSpace.shareMode,
          createdAt: nowMs,
        },
      },
      201
    );
  }
);

/**
 * PUT /:id - 更新共享空间
 */
crud.on(
  ['PUT', 'PATCH'],
  '/:id',
  requirePermission('spaces:manage'),
  zValidator('json', UpdateSpaceSchema),
  async (c) => {
    const { env } = c;
    const spaceId = c.req.param('id');
    const data = c.req.valid('json');
    const repo = new SpaceRepository(env.DB);
    const pepper = env?.PASSWORD_PEPPER || env?.JWT_SECRET;

    const space = await requireSpace(repo, spaceId);

    const updates = {};

    if (data.name !== undefined) updates.name = data.name.trim();
    if (data.description !== undefined) updates.description = data.description.trim();
    if (data.isPublic !== undefined) updates.is_public = data.isPublic ? 1 : 0;
    if (data.password !== undefined) {
      updates.password = await encodeSharePasswordForStorage(data.password, pepper);
    }
    if (data.expiresAt !== undefined) updates.expires_at = data.expiresAt;
    if (data.coverFileId !== undefined) updates.cover_file_id = data.coverFileId || null;
    if (data.template !== undefined) updates.template = data.template;
    if (data.templateData !== undefined) updates.template_data = JSON.stringify(data.templateData);
    if (data.productId !== undefined) updates.product_id = data.productId || null;
    if (data.variantId !== undefined) updates.variant_id = data.variantId || null;
    const nextProductId =
      data.productId !== undefined ? data.productId || null : space.product_id || null;
    const nextVariantId =
      data.variantId !== undefined ? data.variantId || null : space.variant_id || null;
    const currentProductId = space.product_id || null;
    const currentVariantId = space.variant_id || null;
    const bindingChanged = nextProductId !== currentProductId || nextVariantId !== currentVariantId;
    // Preserve historical archived bindings on unrelated edits, but require in-stock variants for new bindings.
    await validateProductVariantBinding(env.DB, nextProductId, nextVariantId, {
      checkActive: bindingChanged,
      variantSelectPolicy: bindingChanged ? 'in_stock_only' : 'allow_out_of_stock',
    });
    // 处理新的分享模式
    if (data.shareMode !== undefined) updates.share_mode = data.shareMode;

    await repo.update(spaceId, updates);

    // 处理选择性分享的销售员列表
    if (data.sharedSalespersonIds !== undefined) {
      await repo.updateSharedSalespersons(spaceId, data.sharedSalespersonIds);
    }

    // 重新获取更新后的空间记录
    const updated = await requireSpace(repo, spaceId);

    await invalidateSpaceCaches(c, {
      ...buildSpaceInvalidatePayload({
        spaceId,
        space,
        productIds: [space.product_id, nextProductId],
      }),
      eventType: 'space_updated',
    });
    scheduleAuditEvent(c, {
      domain: 'spaces',
      action: 'space.update',
      result: 'success',
      severity: 'high',
      targetType: 'space',
      targetId: spaceId,
      target_label: updated.name || spaceId,
      summary: `Updated space ${updated.name || spaceId}`,
      metadata: { productId: nextProductId, variantId: nextVariantId },
    });

    return c.json({
      success: true,
      data: {
        id: updated.id,
        parentId: updated.parent_id ?? null,
        parent_id: updated.parent_id ?? null,
        name: updated.name,
        description: updated.description ?? '',
        isPublic: Boolean(updated.is_public),
        is_public: updated.is_public,
        hasPassword: Boolean(updated.has_password ?? updated.password),
        shareToken: updated.share_token ?? null,
        share_token: updated.share_token ?? null,
        shareUrl: getShareUrl(updated.share_token, 'space'),
        shareMode: updated.share_mode || 'none',
        share_mode: updated.share_mode || 'none',
        expiresAt: updated.expires_at ?? null,
        expires_at: updated.expires_at ?? null,
        template: updated.template,
        template_data: updated.template_data,
        coverFileId: updated.cover_file_id ?? null,
        cover_file_id: updated.cover_file_id ?? null,
        productId: updated.product_id ?? null,
        product_id: updated.product_id ?? null,
        variantId: updated.variant_id ?? null,
        variant_id: updated.variant_id ?? null,
        viewCount: updated.view_count ?? 0,
        downloadCount: updated.download_count ?? 0,
        sortOrder: updated.sort_order ?? 0,
        createdAt: updated.created_at,
        updatedAt: updated.updated_at,
      },
    });
  }
);

/**
 * DELETE /:id - 删除共享空间
 */
crud.delete('/:id', requirePermission('spaces:manage'), async (c) => {
  const { env } = c;
  const spaceId = c.req.param('id');
  const repo = new SpaceRepository(env.DB);

  const space = await requireSpace(repo, spaceId);

  await repo.delete(spaceId);
  await invalidateSpaceCaches(c, {
    ...buildSpaceInvalidatePayload({ spaceId, space, productIds: [space.product_id] }),
    eventType: 'space_deleted',
  });
  scheduleAuditEvent(c, {
    domain: 'spaces',
    action: 'space.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'space',
    targetId: spaceId,
    target_label: space.name,
    summary: `Deleted space ${space.name}`,
  });

  return c.json({ success: true, message: MSG.SPACE.DELETE_SUCCESS });
});

export default crud;
