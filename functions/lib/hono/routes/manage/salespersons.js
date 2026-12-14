import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { SalespersonRepository } from '../../../../repositories/SalespersonRepository.js';
import { MSG, hashPassword } from '../../../../_shared/utils.js';
import { withCache } from '../../middleware/cache.js';
import { NotFoundError, BadRequestError, ConflictError, ForbiddenError } from '../../errors.js';
import { isPreviousWriteAssertionError, isUniqueConstraintError } from '../../../../lib/db/errors.js';
import {
  buildActiveGlobalAdminInvariantStatement,
  buildActorIsActiveGlobalOwnerAssertionStatement,
  buildPreviousWriteAssertionStatement,
  buildTargetIsNotOwnerAssertionStatement,
} from '../../../../lib/db/assertions.js';
import { resolveActorIsOwner } from '../../_shared/owner-guard.js';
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
    if (changes.guardNotOwner) {
      stmts.push(
        env.DB
          .prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND COALESCE(is_owner, 0) = 0`)
          .bind(...params),
        buildPreviousWriteAssertionStatement(env.DB)
      );
    } else {
      stmts.push(env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...params));
    }
  } else if (changes.guardNotOwner) {
    stmts.push(buildTargetIsNotOwnerAssertionStatement(env.DB, linkedUserId));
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

async function getLinkedUserHierarchyMeta(env, linkedUserId) {
  if (!linkedUserId || !env?.DB || typeof env.DB.prepare !== 'function') {
    return { isOwner: false, isGlobalAdmin: false, isActiveGlobalAdmin: false };
  }
  try {
    const row = await env.DB.prepare(
      `SELECT COALESCE(u.is_owner, 0) AS is_owner,
              COALESCE(u.is_active, 1) AS is_active,
              u.role AS primary_role,
              u.permissions AS permissions,
              EXISTS (
                SELECT 1 FROM user_role_assignments ura
                WHERE ura.user_id = u.id AND ura.role = 'admin' AND ura.scope_type = 'global'
              ) AS has_global_admin
       FROM users u
       WHERE u.id = ?
       LIMIT 1`
    )
      .bind(linkedUserId)
      .first();
    if (!row) {
      return { isOwner: false, isGlobalAdmin: false, isActiveGlobalAdmin: false };
    }
    const isOwner = Number(row.is_owner) === 1;
    const isActive = Number(row.is_active) === 1;
    const hasGlobalAdmin = Number(row.has_global_admin) === 1;
    let hasAdminFullDirect = false;
    try {
      const perms = JSON.parse(row.permissions || '[]');
      hasAdminFullDirect = Array.isArray(perms) && perms.includes('admin:full');
    } catch {
      hasAdminFullDirect = false;
    }
    return {
      isOwner,
      isGlobalAdmin: hasGlobalAdmin || row.primary_role === 'admin' || hasAdminFullDirect,
      isActiveGlobalAdmin: isActive && hasGlobalAdmin,
    };
  } catch (err) {
    if (!isRemoteProtectedEnv(env) && isSchemaMissingError(err)) {
      return { isOwner: false, isGlobalAdmin: false, isActiveGlobalAdmin: false };
    }
    throw err;
  }
}

async function assertSalespersonLinkedHierarchyAllowed(env, actor, linkedUserId, targetMeta) {
  if (!linkedUserId) return;
  const isSelf = Boolean(actor?.id && actor.id === linkedUserId);
  if (isSelf) return;
  if (targetMeta.isOwner) {
    throw new ForbiddenError('主理人账户受最高级别保护，无权修改或操作');
  }
  if (targetMeta.isGlobalAdmin) {
    const actorIsOwner = await resolveActorIsOwner(env, actor);
    if (!actorIsOwner) {
      throw new ForbiddenError('仅主理人可管理其他超级管理员账户');
    }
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
  let linkedTargetIsAdmin = false;
  const isSelfLinked = Boolean(actor?.id && linkedUserId && actor.id === linkedUserId);
  if (linkedUserId) {
    const targetMeta = await getLinkedUserHierarchyMeta(env, linkedUserId);
    await assertSalespersonLinkedHierarchyAllowed(env, actor, linkedUserId, targetMeta);
    linkedTargetIsAdmin = targetMeta.isGlobalAdmin;
    if (body.isActive === false) {
      disablingActiveGlobalAdmin = targetMeta.isActiveGlobalAdmin;
      if (disablingActiveGlobalAdmin) {
        await assertAnotherActiveGlobalAdminExists(env, linkedUserId);
      }
      if (isSelfLinked) {
        throw new BadRequestError('不能停用当前正在登录的本人账户');
      }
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
          guardNotOwner: !isSelfLinked,
          revokeReason:
            body.isActive === false ? 'salesperson_disabled' : 'salesperson_password_changed',
        },
        nowMs
      )
    : [];
  if (linkedUserId && !isSelfLinked && linkedTargetIsAdmin && actor?.id && actor.type === 'user') {
    extraSyncStatements.push(buildActorIsActiveGlobalOwnerAssertionStatement(env.DB, actor.id));
  }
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
      let lastAdminBlocked = false;
      if (disablingActiveGlobalAdmin && linkedUserId) {
        const otherRow = await env.DB.prepare(
          `SELECT COUNT(DISTINCT u.id) AS cnt
           FROM users u
           INNER JOIN user_role_assignments ura ON ura.user_id = u.id
           WHERE u.id != ?
             AND COALESCE(u.is_active, 1) = 1
             AND ura.role = 'admin'
             AND ura.scope_type = 'global'`
        )
          .bind(linkedUserId)
          .first()
          .catch(() => null);
        lastAdminBlocked = Number(otherRow?.cnt ?? 0) < 1;
      }
      throw new ConflictError(
        lastAdminBlocked
          ? '系统至少需要保留一位启用中的超级管理员'
          : '目标成员或主理人状态已并发变更，请刷新后重试'
      );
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

  // 删除前先记录关联统一身份 user_id，优先核验主理人防夺权（403）与最后一位活跃超管护栏（409），再拦截本人自删/自停（400）
  const actor = c.get('user');
  const linkedUserId = await resolveLinkedUserId(env, id);
  let isLinkedActiveAdmin = false;
  let linkedTargetIsAdmin = false;
  if (linkedUserId) {
    const targetMeta = await getLinkedUserHierarchyMeta(env, linkedUserId);
    await assertSalespersonLinkedHierarchyAllowed(env, actor, linkedUserId, targetMeta);
    isLinkedActiveAdmin = targetMeta.isActiveGlobalAdmin;
    linkedTargetIsAdmin = targetMeta.isGlobalAdmin;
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
         WHERE id = ? AND COALESCE(is_owner, 0) = 0`
      ).bind(nowMs, linkedUserId),
      buildPreviousWriteAssertionStatement(env.DB),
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
    if (linkedTargetIsAdmin && actor?.id && actor.type === 'user') {
      atomicDeleteStmts.push(buildActorIsActiveGlobalOwnerAssertionStatement(env.DB, actor.id));
    }
    if (isLinkedActiveAdmin) {
      atomicDeleteStmts.push(buildActiveGlobalAdminInvariantStatement(env.DB));
    }
    try {
      await env.DB.batch(atomicDeleteStmts);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        const stillExists = await env.DB.prepare('SELECT 1 FROM salespersons WHERE id = ? LIMIT 1')
          .bind(id)
          .first()
          .catch(() => null);
        if (stillExists) {
          throw new ConflictError(
            isLinkedActiveAdmin
              ? '系统至少需要保留一位启用中的超级管理员'
              : '目标成员或主理人状态已并发变更，请刷新后重试'
          );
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
  const actor = c.get('user');
  const linkedUserId = await resolveLinkedUserId(env, id);
  let linkedTargetIsAdmin = false;
  const isSelfLinked = Boolean(actor?.id && linkedUserId && actor.id === linkedUserId);
  if (linkedUserId) {
    const targetMeta = await getLinkedUserHierarchyMeta(env, linkedUserId);
    await assertSalespersonLinkedHierarchyAllowed(env, actor, linkedUserId, targetMeta);
    linkedTargetIsAdmin = targetMeta.isGlobalAdmin;
  }
  const nowMs = Date.now();
  const extraSyncStatements = linkedUserId
    ? await buildLinkedUnifiedUserSyncStatements(
        env,
        id,
        linkedUserId,
        {
          guardNotOwner: !isSelfLinked,
          revokeSessions: true,
          revokeReason: 'salesperson_token_reset',
        },
        nowMs
      )
    : [];
  if (linkedUserId && !isSelfLinked && linkedTargetIsAdmin && actor?.id && actor.type === 'user') {
    extraSyncStatements.push(buildActorIsActiveGlobalOwnerAssertionStatement(env.DB, actor.id));
  }

  // 仓库层同 batch 原子轮换凭据、递增 token_version 并吊销全渠道活跃会话
  let newToken = null;
  try {
    newToken =
      extraSyncStatements.length > 0
        ? await repo.resetAccessToken(id, {
            timestamp: nowMs,
            revokeReason: 'salesperson_token_reset',
            extraBatchStatements: extraSyncStatements,
          })
        : await repo.resetAccessToken(id);
  } catch (err) {
    if (isPreviousWriteAssertionError(err)) {
      throw new ConflictError('目标成员或主理人状态已并发变更，请刷新后重试');
    }
    throw err;
  }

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
