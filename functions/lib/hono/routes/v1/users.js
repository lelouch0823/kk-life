import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { CreateUserSchema, UpdateUserSchema } from '../../schemas/user.js';
import { requirePermission } from '../../middleware/auth.js';
import { generateId, hashPassword, MSG } from '../../../../_shared/utils.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { parseJsonArray } from '../../../../api/utils/json.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../errors.js';
import { assertKnownPermissions } from './_shared/permissions-validation.js';
import { appendOptionalUpdate, requireEntity } from '../../_shared/route-helpers.js';
import { UserRepository } from '../../../../repositories/UserRepository.js';
import { isUniqueConstraintError } from '../../../../lib/db/errors.js';

const app = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'users',
    action: 'user.create',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'users',
    action: 'user.update',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'users',
    action: 'user.delete',
    severity: 'critical',
    targetType: 'user',
  },
]);
const USER_SELECT_FIELDS = 'id, username, name, email, role, permissions, created_at, updated_at';

function toSafeUser(user) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    email: user.email,
    role: user.role,
    permissions: parseJsonArray(user.permissions, []),
    createdAt: user.created_at,
    updatedAt: user.updated_at,
  };
}

/**
 * GET /api/v1/users - 获取用户列表（管理员）
 */
app.get('/', requirePermission('admin:full'), async (c) => {
  const { env } = c;
  const limitParam = c.req.query('limit');
  const offsetParam = c.req.query('offset');
  const pageParam = c.req.query('page');

  const limit = limitParam !== undefined ? Number(limitParam) : undefined;
  let offset = offsetParam !== undefined ? Number(offsetParam) : undefined;
  if (offset === undefined && pageParam !== undefined) {
    const pageNum = Math.max(1, Math.floor(Number(pageParam) || 1));
    const pageLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 500;
    offset = (pageNum - 1) * pageLimit;
  }

  const userRepo = new UserRepository(env.DB);
  const results = await userRepo.findAll({ limit, offset });
  const safeUsers = results.map(toSafeUser);

  return c.json({ success: true, data: safeUsers });
});

/**
 * GET /api/v1/users/me - 获取当前用户
 */
app.get('/me', async (c) => {
  const user = c.get('user');

  return c.json({
    success: true,
    data: {
      id: user.id,
      name: user.name,
      type: user.type,
      permissions: user.permissions || [],
    },
  });
});

/**
 * GET /api/v1/users/:id - 获取单个用户
 */
app.get('/:id', requirePermission('admin:full'), async (c) => {
  const id = c.req.param('id');
  const { env } = c;

  const user = await requireEntity(
    env.DB.prepare(`SELECT ${USER_SELECT_FIELDS} FROM users WHERE id = ?`).bind(id).first(),
    () => new NotFoundError(MSG.USER.NOT_FOUND)
  );

  return c.json({
    success: true,
    data: toSafeUser(user),
  });
});

/**
 * POST /api/v1/users - 创建用户
 */
app.post('/', requirePermission('admin:full'), zValidator('json', CreateUserSchema), async (c) => {
  const data = c.req.valid('json');
  const { env } = c;
  assertKnownPermissions(data.permissions);

  // 检查用户名是否已存在
  const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?')
    .bind(data.username)
    .first();

  if (existing) throw new ConflictError(MSG.USER.EXISTS);

  const id = generateId();
  // M09: 优先使用专用 PASSWORD_PEPPER，回退到 JWT_SECRET
  const pepper = env.PASSWORD_PEPPER || env.JWT_SECRET;
  const passwordHash = await hashPassword(data.password, pepper);
  const nowMs = Date.now();
  const permissions = JSON.stringify(data.permissions || []);

  try {
    await env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, name, email, role, permissions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        data.username,
        passwordHash,
        data.name || null,
        data.email || null,
        data.role || 'user',
        permissions,
        nowMs
      )
      .run();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new ConflictError(MSG.USER.EXISTS);
    }
    throw err;
  }

  scheduleAuditEvent(c, {
    domain: 'users',
    action: 'user.create',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: id,
    target_label: data.username,
    summary: `Created user ${data.username}`,
    metadata: { username: data.username, role: data.role || 'user' },
  });

  return c.json(
    {
      success: true,
      data: {
        id,
        username: data.username,
        name: data.name,
        email: data.email,
        role: data.role || 'user',
        permissions: data.permissions || [],
        createdAt: nowMs,
      },
    },
    201
  );
});

/**
 * PUT /api/v1/users/:id - 更新用户
 */
app.put(
  '/:id',
  requirePermission('admin:full'),
  zValidator('json', UpdateUserSchema),
  async (c) => {
    const id = c.req.param('id');
    const data = c.req.valid('json');
    const { env } = c;
    assertKnownPermissions(data.permissions);

    await requireEntity(
      env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(id).first(),
      () => new NotFoundError(MSG.USER.NOT_FOUND)
    );

    const updates = [];
    const values = [];

    appendOptionalUpdate(updates, values, 'name = ?', data.name);
    appendOptionalUpdate(updates, values, 'email = ?', data.email);
    appendOptionalUpdate(updates, values, 'role = ?', data.role);
    appendOptionalUpdate(updates, values, 'permissions = ?', data.permissions, (value) =>
      JSON.stringify(value)
    );
    if (data.password) {
      updates.push('password_hash = ?');
      // M09: 优先使用专用 PASSWORD_PEPPER，回退到 JWT_SECRET
      const updatePepper = env.PASSWORD_PEPPER || env.JWT_SECRET;
      values.push(await hashPassword(data.password, updatePepper));
    }

    if (updates.length === 0) {
      throw new BadRequestError(MSG.COMMON.NO_UPDATE_FIELDS);
    }

    // H-03：改密、改角色或变更直接权限时原子递增 token_version，使该用户所有已签发旧 JWT 即时作废
    const shouldRevokeSessions =
      Boolean(data.password) || data.role !== undefined || data.permissions !== undefined;
    if (shouldRevokeSessions) {
      updates.push('token_version = COALESCE(token_version, 1) + 1');
    }

    const nowMs = Date.now();
    updates.push('updated_at = ?');
    values.push(nowMs);
    values.push(id);

    const updateUserStmt = env.DB.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).bind(
      ...values
    );
    if (shouldRevokeSessions && typeof env.DB.batch === 'function') {
      // 同一事务批原子递增 token_version 并吊销该用户的 OAuth 令牌与未用授权码
      await env.DB.batch([
        updateUserStmt,
        env.DB.prepare(
          'UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE user_id = ? AND revoked = 0'
        ).bind(nowMs, id),
        env.DB.prepare(
          'UPDATE oauth_authorization_codes SET used = 1 WHERE user_id = ? AND used = 0'
        ).bind(id),
      ]);
    } else {
      await updateUserStmt.run();
    }

    // 获取更新后的用户
    const user = await env.DB.prepare(`SELECT ${USER_SELECT_FIELDS} FROM users WHERE id = ?`)
      .bind(id)
      .first();

    scheduleAuditEvent(c, {
      domain: 'users',
      action: 'user.update',
      result: 'success',
      severity: 'high',
      targetType: 'user',
      targetId: id,
      target_label: user?.username || id,
      summary: `Updated user ${user?.username || id}`,
      metadata: {
        name: data.name,
        email: data.email,
        role: data.role,
        permissions: data.permissions,
        passwordChanged: Boolean(data.password),
        sessionRevoked: shouldRevokeSessions,
      },
    });

    return c.json({
      success: true,
      data: toSafeUser(user),
    });
  }
);

/**
 * DELETE /api/v1/users/:id - 删除用户
 */
app.delete('/:id', requirePermission('admin:full'), async (c) => {
  const id = c.req.param('id');
  const currentUser = c.get('user');
  const { env } = c;

  if (currentUser.id === id) {
    throw new BadRequestError(MSG.USER.CANNOT_DELETE_SELF);
  }

  await requireEntity(
    env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(id).first(),
    () => new NotFoundError(MSG.USER.NOT_FOUND)
  );

  const nowMs = Date.now();
  const deleteUserStmt = env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id);
  if (typeof env.DB.batch === 'function') {
    // 删除用户同时在同一事务批吊销其 OAuth 令牌并作废未用授权码，防止孤儿令牌继续通行
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE user_id = ? AND revoked = 0'
      ).bind(nowMs, id),
      env.DB.prepare(
        'UPDATE oauth_authorization_codes SET used = 1 WHERE user_id = ? AND used = 0'
      ).bind(id),
      deleteUserStmt,
    ]);
  } else {
    await deleteUserStmt.run();
  }

  scheduleAuditEvent(c, {
    domain: 'users',
    action: 'user.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'user',
    targetId: id,
    target_label: id,
    summary: `Deleted user ${id}`,
  });

  return c.json({ success: true, message: MSG.USER.DELETE_SUCCESS });
});

export default app;
