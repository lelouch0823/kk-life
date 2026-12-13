import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { SalespersonRepository } from '../../../../repositories/SalespersonRepository.js';
import { MSG, hashPassword } from '../../../../_shared/utils.js';
import { withCache } from '../../middleware/cache.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../errors.js';
import { isPreviousWriteAssertionError, isUniqueConstraintError } from '../../../../lib/db/errors.js';
import {
  buildActiveGlobalAdminInvariantStatement,
  buildPreviousWriteAssertionStatement,
} from '../../../../lib/db/assertions.js';
import { isRemoteProtectedEnv } from '../../../../api/utils/secret-guard.js';
import { buildRevokeAllUserCredentialsStatements } from '../../../../services/CredentialRevocationService.js';
import {
  assertSalespersonInRequestScope,
  resolveRequestStoreFilter,
} from './orders/authz-helpers.js';
import {
  parsePagination,
  requireEntity,
  scheduleCacheInvalidation,
} from '../../_shared/route-helpers.js';
import { requirePermission } from '../../middleware/auth.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import { getManageSalespersonCacheUrls } from '../_shared/cache-urls.js';
import { CreateSalespersonSchema, UpdateSalespersonSchema } from '../../schemas/salesperson.js';

const app = new Hono();
function createSalespersonRepository(env) {
  return new SalespersonRepository(env.DB, {
    passwordPepper: env.PASSWORD_PEPPER || env.JWT_SECRET,
    legacyPasswordPepper: env.JWT_SECRET,
  });
}

function isSchemaMissingError(err) {
  return /no such (table|column)/i.test(String(err?.message || ''));
}

async function assertLinkedUserPhoneAvailable(env, salespersonId, phone) {
  const normalizedPhone = String(phone || '').trim();
  if (!normalizedPhone || !env?.DB || typeof env.DB.prepare !== 'function') return;
  let link = null;
  try {
    link = await env.DB.prepare('SELECT user_id FROM salespersons WHERE id = ? LIMIT 1')
      .bind(salespersonId)
      .first();
  } catch (err) {
    if (isSchemaMissingError(err)) return;
    throw err;
  }
  if (!link?.user_id) return;
  let dup = null;
  try {
    dup = await env.DB.prepare('SELECT id FROM users WHERE phone = ? AND id != ? LIMIT 1')
      .bind(normalizedPhone, link.user_id)
      .first();
  } catch (err) {
    if (isSchemaMissingError(err)) return;
    throw err;
  }
  if (dup) {
    throw new ConflictError('手机号已被其他成员使用');
  }
}

/**
 * 构造关联统一 users 表的同步更新语句与全渠道凭证吊销语句（供与 salespersons 主写合并为单 batch 原子提交，
 * 杜绝 CORE-04 跨表非原子双写导致“删不干净 / 复活”）。
 */
async function buildLinkedUnifiedUserSyncStatements(env, salespersonId, linkedUserId, changes = {}, nowMs = Date.now()) {
  if (!linkedUserId || !env?.DB || typeof env.DB.prepare !== 'function') return [];

  const sets = [];
  const params = [];
  if (changes.name !== undefined) {
    sets.push('name = ?');
    params.push(changes.name);
  }
  if (changes.store !== undefined) {
    sets.push('store = ?');
    params.push(changes.store || null);
  }
  if (changes.phone !== undefined) {
    sets.push('phone = ?');
    params.push(changes.phone || null);
  }
  if (changes.isActive !== undefined) {
    sets.push('is_active = ?');
    params.push(changes.isActive ? 1 : 0);
  }
  if (changes.password) {
    const pepper = env.PASSWORD_PEPPER || env.JWT_SECRET;
    sets.push('password_hash = ?');
    params.push(await hashPassword(changes.password, pepper));
  }

  const mustRevoke =
    Boolean(changes.revokeSessions) ||
    Boolean(changes.password) ||
    changes.isActive === false;
  if (mustRevoke) {
    sets.push('token_version = COALESCE(token_version, 1) + 1');
  }

  const stmts = [];
  if (sets.length > 0) {
    sets.push('updated_at = ?');
    params.push(nowMs, linkedUserId);
    stmts.push(env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...params));
  }

  if (mustRevoke) {
    stmts.push(
      ...buildRevokeAllUserCredentialsStatements(env.DB, {
        userId: linkedUserId,
        salespersonId,
        reason: changes.revokeReason || 'salesperson_updated',
        nowMs,
        skipUserTokenVersionBump: sets.length > 0,
        skipSalespersonTokenVersionBump: true,
      })
    );
  }

  return stmts;
}

async function resolveLinkedUserId(env, salespersonId) {
  if (!env?.DB || typeof env.DB.prepare !== 'function') return null;
  try {
    const link = await env.DB.prepare('SELECT user_id FROM salespersons WHERE id = ? LIMIT 1')
      .bind(salespersonId)
      .first();
    return link?.user_id || null;
  } catch (err) {
    if (!isRemoteProtectedEnv(env) && isSchemaMissingError(err)) return null;
    throw err;
  }
}

async function isLinkedUserActiveGlobalAdmin(env, linkedUserId) {
  if (!linkedUserId || !env?.DB || typeof env.DB.prepare !== 'function') return false;
  try {
    const row = await env.DB.prepare(
      `SELECT 1 FROM users u
       JOIN user_role_assignments ura ON ura.user_id = u.id
       WHERE u.id = ? AND COALESCE(u.is_active, 1) = 1 AND ura.role = 'admin' AND ura.scope_type = 'global'
       LIMIT 1`
    )
      .bind(linkedUserId)
      .first();
    return Boolean(row);
  } catch (err) {
    if (!isRemoteProtectedEnv(env) && isSchemaMissingError(err)) return false;
    throw err;
  }
}

async function assertAnotherActiveGlobalAdminExists(env, excludingUserId) {
  const otherAdmin = await env.DB.prepare(
    `SELECT COUNT(DISTINCT u.id) AS cnt FROM users u
     JOIN user_role_assignments ura ON ura.user_id = u.id
     WHERE u.id != ? AND COALESCE(u.is_active, 1) = 1 AND ura.role = 'admin' AND ura.scope_type = 'global'`
  )
    .bind(excludingUserId)
    .first();
  if (Number(otherAdmin?.cnt || 0) < 1) {
    throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
  }
}
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'salespersons',
    action: 'salesperson.create',
    severity: 'high',
    targetType: 'salesperson',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'salespersons',
    action: 'salesperson.update',
    severity: 'high',
    targetType: 'salesperson',
  },
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'salespersons',
    action: 'salesperson.update',
    severity: 'high',
    targetType: 'salesperson',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'salespersons',
    action: 'salesperson.delete',
    severity: 'critical',
    targetType: 'salesperson',
  },
  {
    method: 'POST',
    path: '/:id/reset-token',
    domain: 'salespersons',
    action: 'salesperson.reset_token',
    severity: 'critical',
    targetType: 'salesperson',
  },
]);
app.use('*', requirePermission('users:read'));

/**
 * GET /ranking - 销售业绩排行榜
 */
app.get('/ranking', withCache(60), async (c) => {
  const { env } = c;
  const days = c.req.query('days') ? parseInt(c.req.query('days'), 10) : undefined;
  const sortBy = c.req.query('sort') || 'order_count';
  const limit = c.req.query('limit') ? parseInt(c.req.query('limit'), 10) : 20;

  // 校验参数
  const validDays = [7, 30, 90].includes(days) ? days : undefined;
  const validSort = ['order_count', 'avg_monthly'].includes(sortBy) ? sortBy : 'order_count';

  const effectiveStoreIds = resolveRequestStoreFilter(c, c.req.query('storeId') || null);
  const repo = createSalespersonRepository(env);
  const ranking = await repo.getRanking({
    days: validDays,
    sortBy: validSort,
    limit,
    ...(effectiveStoreIds ? { storeIds: effectiveStoreIds } : {}),
  });

  return c.json({
    success: true,
    data: ranking.map((item, index) => ({
      rank: index + 1,
      id: item.id,
      name: item.name,
      store: item.store,
      orderCount: item.order_count,
      avgMonthly: item.avg_monthly,
    })),
    meta: {
      days: validDays || 'all',
      sortBy: validSort,
      total: ranking.length,
    },
  });
});

/**
 * GET / - 获取销售列表
 */
app.get('/', async (c) => {
  const { env } = c;
  const { page, limit } = parsePagination(c, { limit: 50 });
  const search = c.req.query('search') || '';

  const effectiveStoreIds = resolveRequestStoreFilter(c, c.req.query('storeId') || null);
  const repo = createSalespersonRepository(env);
  const { results, total, pages } = await repo.list({
    page,
    limit,
    search,
    ...(effectiveStoreIds ? { storeIds: effectiveStoreIds } : {}),
  });

  return c.json({
    success: true,
    data: results.map((s) => ({
      id: s.id,
      name: s.name,
      store: s.store,
      phone: s.phone,
      isActive: !!s.is_active,
      orderCount: s.order_count,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: pages,
    },
  });
});

/**
 * POST / - 创建销售人员
 */
app.post(
  '/',
  requirePermission('admin:full'),
  zValidator('json', CreateSalespersonSchema),
  async (c) => {
    const { env } = c;
    const body = c.req.valid('json');

    const repo = createSalespersonRepository(env);
    const salesperson = await repo.create({
      name: body.name.trim(),
      store: body.store || null,
      phone: body.phone || null,
      password: body.password,
    });

    // 异步失效销售员列表缓存
    scheduleCacheInvalidation(c, getManageSalespersonCacheUrls(c));

    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'salesperson_created',
        aggregate_type: 'salesperson',
        aggregate_id: salesperson.id,
        payload: {
          salesperson_id: salesperson.id,
        },
      },
      `salesperson-create:${salesperson.id}`,
      { fallbackCacheUrls: () => getManageSalespersonCacheUrls(c) }
    );
    scheduleAuditEvent(c, {
      domain: 'salespersons',
      action: 'salesperson.create',
      result: 'success',
      severity: 'high',
      targetType: 'salesperson',
      targetId: salesperson.id,
      target_label: salesperson.name,
      summary: `Created salesperson ${salesperson.name}`,
      metadata: { store: salesperson.store, phone: salesperson.phone },
    });

    return c.json(
      {
        success: true,
        message: MSG.SALESPERSON.CREATE_SUCCESS,
        data: salesperson,
      },
      201
    );
  }
);

/**
 * GET /:id - 获取销售详情
 */
app.get('/:id', async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  await assertSalespersonInRequestScope(c, id);

  const repo = createSalespersonRepository(env);
  const salesperson = await requireEntity(
    repo.findById(id),
    () => new NotFoundError(MSG.SALESPERSON.NOT_FOUND)
  );

  return c.json({
    success: true,
    data: {
      id: salesperson.id,
      name: salesperson.name,
      store: salesperson.store,
      phone: salesperson.phone,
      isActive: !!salesperson.is_active,
      createdAt: salesperson.created_at,
      updatedAt: salesperson.updated_at,
    },
  });
});

/**
 * PUT /:id - 更新销售信息
 */
const updateHandler = async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const body = c.req.valid('json');

  if (body.phone !== undefined) {
    await assertLinkedUserPhoneAvailable(env, id, body.phone);
  }

  const repo = createSalespersonRepository(env);
  const actor = c.get('user');
  const linkedUserId = await resolveLinkedUserId(env, id);
  let disablingActiveGlobalAdmin = false;
  if (linkedUserId && body.isActive === false) {
    disablingActiveGlobalAdmin = await isLinkedUserActiveGlobalAdmin(env, linkedUserId);
    if (disablingActiveGlobalAdmin) {
      await assertAnotherActiveGlobalAdminExists(env, linkedUserId);
    }
    if (actor?.id && actor.id === linkedUserId) {
      throw new BadRequestError('不能停用当前正在登录的本人账户');
    }
  }

  const nowMs = Date.now();
  const extraSyncStatements = linkedUserId
    ? await buildLinkedUnifiedUserSyncStatements(
        env,
        id,
        linkedUserId,
        {
          name: body.name,
          store: body.store,
          phone: body.phone,
          password: body.password,
          isActive: body.isActive,
          revokeReason:
            body.isActive === false ? 'salesperson_disabled' : 'salesperson_password_changed',
        },
        nowMs
      )
    : [];
  if (disablingActiveGlobalAdmin && extraSyncStatements.length > 0) {
    extraSyncStatements.push(buildActiveGlobalAdminInvariantStatement(env.DB));
  }

  // CORE-04：将 salespersons 主写与关联 users / 全渠道凭证吊销合并为单次原子 batch 提交
  let success = false;
  const updatePayload = {
    name: body.name,
    store: body.store,
    phone: body.phone,
    password: body.password,
    isActive: body.isActive,
  };
  try {
    success =
      extraSyncStatements.length > 0
        ? await repo.update(id, updatePayload, {
            timestamp: nowMs,
            extraBatchStatements: extraSyncStatements,
            revokeReason:
              body.isActive === false ? 'salesperson_disabled' : 'salesperson_password_changed',
          })
        : await repo.update(id, updatePayload);
  } catch (err) {
    if (isPreviousWriteAssertionError(err)) {
      throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
    }
    if (isUniqueConstraintError(err)) {
      throw new ConflictError('手机号或账号信息与其他成员冲突');
    }
    throw err;
  }

  if (!success) {
    throw new NotFoundError(MSG.SALESPERSON.NOT_FOUND);
  }

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'salesperson_updated',
      aggregate_type: 'salesperson',
      aggregate_id: id,
      payload: {
        salesperson_id: id,
      },
    },
    `salesperson-update:${id}`,
    { fallbackCacheUrls: () => getManageSalespersonCacheUrls(c) }
  );
  scheduleAuditEvent(c, {
    domain: 'salespersons',
    action: 'salesperson.update',
    result: 'success',
    severity: 'high',
    targetType: 'salesperson',
    targetId: id,
    target_label: id,
    summary: `Updated salesperson ${id}`,
    metadata: {
      name: body.name,
      store: body.store,
      phone: body.phone,
      isActive: body.isActive,
      passwordChanged: Boolean(body.password),
    },
  });

  return c.json({
    success: true,
    message: MSG.SALESPERSON.UPDATE_SUCCESS,
    data: { id },
  });
};

// 同时支持 PUT 和 PATCH 方法（历史直写 salespersons 仅限全局超管，店长请统一使用 /api/manage/members）
app.put(
  '/:id',
  requirePermission('admin:full'),
  zValidator('json', UpdateSalespersonSchema),
  updateHandler
);
app.patch(
  '/:id',
  requirePermission('admin:full'),
  zValidator('json', UpdateSalespersonSchema),
  updateHandler
);

/**
 * DELETE /:id - 删除销售人员
 */
app.delete('/:id', requirePermission('admin:full'), async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  const repo = createSalespersonRepository(env);

  // 检查是否有关联订单
  const hasOrders = await repo.hasOrders(id);
  if (hasOrders) {
    throw new BadRequestError(MSG.SALESPERSON.HAS_ORDERS);
  }

  // 删除前先记录关联统一身份 user_id，优先校验最后一位活跃超管护栏（409），再拦截本人自删/自停（400）
  const actor = c.get('user');
  const linkedUserId = await resolveLinkedUserId(env, id);
  let isLinkedActiveAdmin = false;
  if (linkedUserId) {
    isLinkedActiveAdmin = await isLinkedUserActiveGlobalAdmin(env, linkedUserId);
    if (isLinkedActiveAdmin) {
      await assertAnotherActiveGlobalAdminExists(env, linkedUserId);
    }
    if (actor?.id && actor.id === linkedUserId) {
      throw new BadRequestError('不能删除或停用当前正在登录的本人账户');
    }
  }

  // CORE-04：删除 salespersons 与禁用关联统一账户、移除 sales 授权、吊销全渠道凭证合并为单 batch 原子提交
  if (linkedUserId && env?.DB && typeof env.DB.batch === 'function') {
    const nowMs = Date.now();
    const atomicDeleteStmts = [
      env.DB.prepare('DELETE FROM salespersons WHERE id = ?').bind(id),
      buildPreviousWriteAssertionStatement(env.DB),
      env.DB.prepare(
        `UPDATE users
         SET is_active = 0,
             token_version = COALESCE(token_version, 1) + 1,
             updated_at = ?
         WHERE id = ?`
      ).bind(nowMs, linkedUserId),
      env.DB.prepare(
        `DELETE FROM user_role_assignments WHERE user_id = ? AND role = 'sales'`
      ).bind(linkedUserId),
      ...buildRevokeAllUserCredentialsStatements(env.DB, {
        userId: linkedUserId,
        salespersonId: id,
        reason: 'salesperson_deleted',
        nowMs,
        skipUserTokenVersionBump: true,
        skipSalespersonTokenVersionBump: true,
      }),
    ];
    if (isLinkedActiveAdmin) {
      atomicDeleteStmts.push(buildActiveGlobalAdminInvariantStatement(env.DB));
    }
    try {
      await env.DB.batch(atomicDeleteStmts);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        if (isLinkedActiveAdmin) {
          const stillExists = await env.DB.prepare('SELECT 1 FROM salespersons WHERE id = ? LIMIT 1')
            .bind(id)
            .first()
            .catch(() => null);
          if (stillExists) {
            throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
          }
        }
        throw new NotFoundError(MSG.SALESPERSON.NOT_FOUND);
      }
      if (!isRemoteProtectedEnv(env) && isSchemaMissingError(err)) {
        const deleted = await repo.delete(id);
        if (!deleted) throw new NotFoundError(MSG.SALESPERSON.NOT_FOUND);
      } else {
        throw err;
      }
    }
  } else {
    const deleted = await repo.delete(id);
    if (!deleted) {
      throw new NotFoundError(MSG.SALESPERSON.NOT_FOUND);
    }
  }

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'salesperson_deleted',
      aggregate_type: 'salesperson',
      aggregate_id: id,
      payload: {
        salesperson_id: id,
      },
    },
    `salesperson-delete:${id}`,
    { fallbackCacheUrls: () => getManageSalespersonCacheUrls(c) }
  );
  scheduleAuditEvent(c, {
    domain: 'salespersons',
    action: 'salesperson.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'salesperson',
    targetId: id,
    target_label: id,
    summary: `Deleted salesperson ${id}`,
  });

  return c.json({ success: true, message: MSG.SALESPERSON.DELETE_SUCCESS });
});

/**
 * POST /:id/reset-token - 强制下线该销售员全部设备并轮换内部凭据版本
 */
app.post('/:id/reset-token', requirePermission('admin:full'), async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  const repo = createSalespersonRepository(env);
  const linkedUserId = await resolveLinkedUserId(env, id);
  const nowMs = Date.now();
  const extraSyncStatements = linkedUserId
    ? await buildLinkedUnifiedUserSyncStatements(
        env,
        id,
        linkedUserId,
        {
          revokeSessions: true,
          revokeReason: 'salesperson_token_reset',
        },
        nowMs
      )
    : [];

  // 仓库层同 batch 原子轮换凭据、递增 token_version 并吊销全渠道活跃会话
  const newToken =
    extraSyncStatements.length > 0
      ? await repo.resetAccessToken(id, {
          timestamp: nowMs,
          revokeReason: 'salesperson_token_reset',
          extraBatchStatements: extraSyncStatements,
        })
      : await repo.resetAccessToken(id);

  if (!newToken) {
    throw new NotFoundError(MSG.SALESPERSON.NOT_FOUND);
  }

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'salesperson_token_reset',
      aggregate_type: 'salesperson',
      aggregate_id: id,
      payload: {
        salesperson_id: id,
      },
    },
    `salesperson-token-reset:${id}`,
    { fallbackCacheUrls: () => getManageSalespersonCacheUrls(c) }
  );
  scheduleAuditEvent(c, {
    domain: 'salespersons',
    action: 'salesperson.reset_token',
    result: 'success',
    severity: 'critical',
    targetType: 'salesperson',
    targetId: id,
    target_label: id,
    summary: `Reset salesperson token for ${id}`,
  });

  return c.json({
    success: true,
    message: MSG.SALESPERSON.TOKEN_RESET,
    data: { accessToken: newToken },
  });
});

export default app;
