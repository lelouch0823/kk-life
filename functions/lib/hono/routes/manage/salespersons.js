import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { SalespersonRepository } from '../../../../repositories/SalespersonRepository.js';
import { MSG, hashPassword } from '../../../../_shared/utils.js';
import { withCache } from '../../middleware/cache.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../errors.js';
import { isUniqueConstraintError } from '../../../../lib/db/errors.js';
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
 * 历史销售员兼容写操作同步到统一 users / user_sessions 表，防止禁用/改密/踢下线后统一会话继续存活
 */
async function syncLinkedUnifiedUser(env, salespersonId, changes = {}) {
  if (!env?.DB || typeof env.DB.prepare !== 'function') return;
  let link = null;
  try {
    link = await env.DB.prepare('SELECT user_id FROM salespersons WHERE id = ? LIMIT 1')
      .bind(salespersonId)
      .first();
  } catch (err) {
    if (isSchemaMissingError(err)) return; // 兼容不含 user_id 列的旧 mock 库
    throw err;
  }
  const userId = link?.user_id;
  if (!userId) return;

  const nowMs = Date.now();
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
  if (sets.length === 0) return;

  sets.push('updated_at = ?');
  params.push(nowMs, userId);

  const coreStmts = [
    env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...params),
  ];
  if (mustRevoke) {
    coreStmts.push(
      env.DB.prepare(
        `UPDATE user_sessions SET revoked_at = ?, revoke_reason = ? WHERE user_id = ? AND revoked_at IS NULL`
      ).bind(nowMs, changes.revokeReason || 'salesperson_updated', userId)
    );
  }

  try {
    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(coreStmts);
    } else {
      for (const stmt of coreStmts) {
        await stmt.run();
      }
    }
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new ConflictError('手机号或账号信息与其他成员冲突');
    }
    throw err;
  }

  if (mustRevoke) {
    // OAuth 令牌吊销在缺少 oauth_* 表的最小测试库中安全跳过，其余异常不吞
    const isMissingTable = (err) => /no such table/i.test(String(err?.message || ''));
    try {
      await env.DB.prepare(
        'UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE user_id = ? AND revoked = 0'
      )
        .bind(nowMs, userId)
        .run();
      await env.DB.prepare(
        'UPDATE oauth_authorization_codes SET used = 1 WHERE user_id = ? AND used = 0'
      )
        .bind(userId)
        .run();
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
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

  // 更新基本信息（改密或禁用时在仓库层同 batch 原子递增 token_version 并吊销活跃会话）
  const success = await repo.update(id, {
    name: body.name,
    store: body.store,
    phone: body.phone,
    password: body.password,
    isActive: body.isActive,
  });

  if (!success) {
    throw new NotFoundError(MSG.SALESPERSON.NOT_FOUND);
  }

  await syncLinkedUnifiedUser(env, id, {
    name: body.name,
    store: body.store,
    phone: body.phone,
    password: body.password,
    isActive: body.isActive,
    revokeReason: body.isActive === false ? 'salesperson_disabled' : 'salesperson_password_changed',
  });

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

  // 删除前先记录关联统一身份 user_id，并执行最后一位活跃超管护栏校验
  let linkedUserId = null;
  if (env?.DB && typeof env.DB.prepare === 'function') {
    try {
      const link = await env.DB.prepare('SELECT user_id FROM salespersons WHERE id = ? LIMIT 1')
        .bind(id)
        .first();
      linkedUserId = link?.user_id || null;
      if (linkedUserId) {
        const isActiveAdmin = await env.DB.prepare(
          `SELECT 1 FROM users u
           JOIN user_role_assignments ura ON ura.user_id = u.id
           WHERE u.id = ? AND u.is_active = 1 AND ura.role = 'admin' AND ura.scope_type = 'global'
           LIMIT 1`
        )
          .bind(linkedUserId)
          .first();
        if (isActiveAdmin) {
          const otherAdmin = await env.DB.prepare(
            `SELECT COUNT(DISTINCT u.id) AS cnt FROM users u
             JOIN user_role_assignments ura ON ura.user_id = u.id
             WHERE u.id != ? AND u.is_active = 1 AND ura.role = 'admin' AND ura.scope_type = 'global'`
          )
            .bind(linkedUserId)
            .first();
          if (Number(otherAdmin?.cnt || 0) < 1) {
            throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
          }
        }
      }
    } catch (err) {
      if (err instanceof ConflictError) throw err;
      if (!isSchemaMissingError(err)) throw err;
    }
  }

  const deleted = await repo.delete(id);
  if (!deleted) {
    throw new NotFoundError(MSG.SALESPERSON.NOT_FOUND);
  }

  // 同步禁用关联统一身份账户、移除 sales 授权、递增 token_version 并吊销全部活跃会话，
  // 防止被删销售员凭存量 kk_access/kk_refresh 访问 /sales 触发惰性锚点“复活”。
  if (linkedUserId && env?.DB && typeof env.DB.prepare === 'function') {
    const nowMs = Date.now();
    const cleanupStmts = [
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
      env.DB.prepare(
        `UPDATE user_sessions
         SET revoked_at = ?, revoke_reason = 'salesperson_deleted'
         WHERE user_id = ? AND revoked_at IS NULL`
      ).bind(nowMs, linkedUserId),
    ];
    try {
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch(cleanupStmts);
      } else {
        for (const stmt of cleanupStmts) {
          await stmt.run();
        }
      }
    } catch (err) {
      if (!isSchemaMissingError(err)) throw err;
    }
    try {
      await env.DB.prepare(
        'UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE user_id = ? AND revoked = 0'
      )
        .bind(nowMs, linkedUserId)
        .run();
      await env.DB.prepare(
        'UPDATE oauth_authorization_codes SET used = 1 WHERE user_id = ? AND used = 0'
      )
        .bind(linkedUserId)
        .run();
    } catch (err) {
      if (!isSchemaMissingError(err)) throw err;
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
  // 仓库层同 batch 原子轮换凭据、递增 token_version 并吊销 D1 活跃会话
  const newToken = await repo.resetAccessToken(id);

  if (!newToken) {
    throw new NotFoundError(MSG.SALESPERSON.NOT_FOUND);
  }

  await syncLinkedUnifiedUser(env, id, {
    revokeSessions: true,
    revokeReason: 'salesperson_token_reset',
  });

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
