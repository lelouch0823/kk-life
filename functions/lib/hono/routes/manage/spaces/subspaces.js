/**
 * 子空间操作路由
 * GET /:id/subspaces - 获取子空间列表
 * POST /:id/subspaces - 创建子空间
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { requirePermission } from '../../../middleware/auth.js';
import { withCache } from '../../../middleware/cache.js';
import { SpaceRepository } from '../../../../../repositories/SpaceRepository.js';
import { SpaceService } from '../../../../../services/SpaceService.js';
import { getShareUrl } from '../../../../../_shared/utils.js';
import { transformSpaceListItem } from './transformers.js';
import { invalidateSpaceCaches } from './cache-helpers.js';
import { buildSpaceInvalidatePayload } from './route-helpers.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import { CreateSpaceSchema } from '../../../schemas/space.js';

const subspaces = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'spaces',
    action: 'space.subspace.create',
    severity: 'high',
    targetType: 'space',
  },
]);

// 复用统一 CreateSpaceSchema（含 .strict()、coverFileId 与 sharedSalespersonIds 上限）

/**
 * GET / - 获取子空间列表
 */
subspaces.get('/', withCache(30), async (c) => {
  const { env } = c;
  const parentId = c.req.param('id');
  const repo = new SpaceRepository(env.DB);

  const results = await repo.findSubspaces(parentId);
  return c.json({
    success: true,
    data: results.map(transformSpaceListItem),
  });
});

/**
 * POST / - 创建子空间（统一委托 SpaceService）
 */
subspaces.post(
  '/',
  requirePermission('spaces:manage'),
  zValidator('json', CreateSpaceSchema),
  async (c) => {
    const { env } = c;
    const parentId = c.req.param('id');
    const payload = c.req.valid('json');
    const spaceService = new SpaceService(env.DB);
    const pepper = env?.PASSWORD_PEPPER || env?.JWT_SECRET;

    const { space: newSubspace, parent } = await spaceService.createSpace(payload, {
      parentId,
      pepper,
    });
    await invalidateSpaceCaches(c, {
      ...buildSpaceInvalidatePayload({
        spaceId: parentId,
        parentId,
        productIds: [parent?.product_id, newSubspace.productId],
      }),
      eventType: 'space_subspace_created',
    });
    scheduleAuditEvent(c, {
      domain: 'spaces',
      action: 'space.subspace.create',
      result: 'success',
      severity: 'high',
      targetType: 'space',
      targetId: newSubspace.id,
      target_label: newSubspace.name,
      summary: `Created subspace ${newSubspace.name}`,
      metadata: {
        parentId,
        productId: newSubspace.productId,
        variantId: newSubspace.variantId,
        shareMode: newSubspace.shareMode,
        coverFileId: newSubspace.coverFileId,
      },
    });

    return c.json(
      {
        success: true,
        data: {
          id: newSubspace.id,
          parentId,
          name: newSubspace.name,
          description: newSubspace.description,
          isPublic: newSubspace.isPublic,
          shareToken: newSubspace.shareToken,
          shareUrl: getShareUrl(newSubspace.shareToken, 'space'),
          template: newSubspace.template,
          coverFileId: newSubspace.coverFileId,
          shareMode: newSubspace.shareMode,
          productId: newSubspace.productId,
          variantId: newSubspace.variantId,
          createdAt: newSubspace.createdAt,
        },
      },
      201
    );
  }
);

export default subspaces;
