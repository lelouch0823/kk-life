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
import { isPreviousWriteAssertionError, isUniqueConstraintError } from '../../../../lib/db/errors.js';
import { buildActiveGlobalAdminInvariantStatement } from '../../../../lib/db/assertions.js';
import { isRemoteProtectedEnv } from '../../../../api/utils/secret-guard.js';
import { buildRevokeAllUserCredentialsStatements } from '../../../../services/CredentialRevocationService.js';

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
const GLOBAL_ASSIGNMENT_ROLES = new Set(['admin', 'manager', 'viewer', 'auditor', 'user']);

function isMissingSchemaError(err) {
  return /no such (table|column)/i.test(String(err?.message || ''));
}

function arePermissionSetsEqual(left = [], right = []) {
  const leftKeys = [...new Set((left || []).map((p) => String(p || '').trim()).filter(Boolean))].sort();
  const rightKeys = [...new Set((right || []).map((p) => String(p || '').trim()).filter(Boolean))].sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, idx) => key === rightKeys[idx]);
}

async function runAtomicUserBatch(db, statements, fallbackStatements, env) {
  if (typeof db.batch !== 'function') {
    for (const stmt of fallbackStatements) {
      await stmt.run();
    }
    return;
  }
  try {
    await db.batch(statements);
  } catch (err) {
    // 仅非远端测试库缺可选表时回退基础语句；真实 D1 瞬态异常绝不吞错（CORE-01）
    if (!isRemoteProtectedEnv(env) && isMissingSchemaError(err) && fallbackStatements) {
      await db.batch(fallbackStatements);
      return;
    }
    throw err;
  }
}

async function isActiveGlobalAdmin(db, userId, fallbackRole = null) {
  try {
    const row = await db
      .prepare(
        `SELECT 1 FROM user_role_assignments ura
         JOIN users u ON u.id = ura.user_id
         WHERE ura.user_id = ? AND ura.role = 'admin' AND ura.scope_type = 'global'
           AND COALESCE(u.is_active, 1) = 1
         LIMIT 1`
      )
      .bind(userId)
      .first();
    return Boolean(row);
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
    return fallbackRole === 'admin';
  }
}

async function assertAnotherActiveAdminExists(db, excludingUserId, message) {
  try {
    const row = await db
      .prepare(
        `SELECT COUNT(DISTINCT u.id) AS cnt
         FROM users u
         LEFT JOIN user_role_assignments ura
           ON ura.user_id = u.id AND ura.role = 'admin' AND ura.scope_type = 'global'
         WHERE u.id != ?
           AND COALESCE(u.is_active, 1) = 1
           AND (ura.user_id IS NOT NULL OR u.role = 'admin')`
      )
      .bind(excludingUserId)
      .first();
    if (Number(row?.cnt || 0) < 1) {
      throw new BadRequestError(message);
    }
  } catch (err) {
    if (err instanceof BadRequestError) throw err;
    if (!isMissingSchemaError(err)) throw err;
    // 兼容不含 user_role_assignments / is_active 的旧测试表结构
    const fallback = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE id != ? AND role = 'admin'")
      .bind(excludingUserId)
      .first()
      .catch(() => null);
    if (fallback && Number(fallback.cnt || 0) < 1) {
      throw new BadRequestError(message);
    }
  }
}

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
  const role = data.role || 'user';
  const currentUser = c.get('user');

  // CORE-01：始终无条件拦截门店角色（不再依赖可能因瞬态异常返回 false 的 hasTable）
  if (role === 'store_manager' || role === 'sales') {
    throw new BadRequestError('门店角色（store_manager / sales）需绑定所属门店，请通过成员管理接口创建');
  }

  try {
    const insertUserStmt = env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, name, email, role, permissions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id,
      data.username,
      passwordHash,
      data.name || null,
      data.email || null,
      role,
      permissions,
      nowMs
    );

    if (GLOBAL_ASSIGNMENT_ROLES.has(role) && typeof env.DB.batch === 'function') {
      const assignmentId = `ura_${generateId().replace(/-/g, '').slice(0, 16)}`;
      await runAtomicUserBatch(
        env.DB,
        [
          insertUserStmt,
          env.DB.prepare(
            `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, granted_by, created_at)
             VALUES (?, ?, ?, 'global', '*', ?, ?)`
          ).bind(assignmentId, id, role, currentUser?.id || 'system', nowMs),
        ],
        [insertUserStmt],
        env
      );
    } else {
      await insertUserStmt.run();
    }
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

    const existingUser = await requireEntity(
      env.DB.prepare('SELECT id, role, permissions FROM users WHERE id = ?').bind(id).first(),
      () => new NotFoundError(MSG.USER.NOT_FOUND)
    );

    const currentUser = c.get('user');
    const isSelf = Boolean(currentUser?.id && currentUser.id === id);
    if (data.role === 'store_manager' || data.role === 'sales') {
      throw new BadRequestError('门店角色（store_manager / sales）需绑定所属门店，请通过成员管理接口更新');
    }

    const roleChanged = data.role !== undefined && data.role !== existingUser.role;
    const existingPermissions = parseJsonArray(existingUser.permissions, []);
    const permissionsChanged =
      data.permissions !== undefined && !arePermissionSetsEqual(existingPermissions, data.permissions);

    if (isSelf) {
      if (roleChanged) {
        throw new BadRequestError('不能修改当前登录账户的角色，如需变更请由其他超级管理员操作');
      }
      if (permissionsChanged) {
        throw new BadRequestError('不能修改当前登录账户的直授权限，如需变更请由其他超级管理员操作');
      }
    }

    let demotingActiveGlobalAdmin = false;
    if (data.role !== undefined && data.role !== 'admin') {
      const currentlyAdmin = await isActiveGlobalAdmin(env.DB, id, existingUser.role);
      if (currentlyAdmin) {
        demotingActiveGlobalAdmin = true;
        await assertAnotherActiveAdminExists(
          env.DB,
          id,
          '系统至少需要保留一位启用的超级管理员，无法降权最后一位管理员'
        );
      }
    }

    const shouldSyncRoleAssignments = data.role !== undefined && (!isSelf || roleChanged);
    const shouldUpdatePermissions = data.permissions !== undefined && (!isSelf || permissionsChanged);

    const updates = [];
    const values = [];

    appendOptionalUpdate(updates, values, 'name = ?', data.name);
    appendOptionalUpdate(updates, values, 'email = ?', data.email);
    if (shouldSyncRoleAssignments) {
      appendOptionalUpdate(updates, values, 'role = ?', data.role);
    }
    if (shouldUpdatePermissions) {
      appendOptionalUpdate(updates, values, 'permissions = ?', data.permissions, (value) =>
        JSON.stringify(value)
      );
    }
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
      Boolean(data.password) || shouldSyncRoleAssignments || shouldUpdatePermissions;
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
    if ((shouldRevokeSessions || shouldSyncRoleAssignments) && typeof env.DB.batch === 'function') {
      const batchStmts = [updateUserStmt];
      if (shouldSyncRoleAssignments) {
        batchStmts.push(
          env.DB.prepare('DELETE FROM user_role_assignments WHERE user_id = ?').bind(id)
        );
        if (GLOBAL_ASSIGNMENT_ROLES.has(data.role)) {
          const assignmentId = `ura_${generateId().replace(/-/g, '').slice(0, 16)}`;
          batchStmts.push(
            env.DB.prepare(
              `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, granted_by, created_at)
               VALUES (?, ?, ?, 'global', '*', ?, ?)`
            ).bind(assignmentId, id, data.role, currentUser?.id || 'system', nowMs)
          );
        }
      }
      if (shouldRevokeSessions) {
        // 统一调用 CredentialRevocationService，同 batch 原子吊销全渠道凭证
        batchStmts.push(
          ...buildRevokeAllUserCredentialsStatements(env.DB, {
            userId: id,
            reason: 'user_updated',
            nowMs,
            skipUserTokenVersionBump: true,
          })
        );
        if (data.password) {
          batchStmts.push(
            env.DB.prepare(
              `UPDATE salespersons
               SET password_hash = '__delegated_to_users__', plain_password = NULL, updated_at = ?
               WHERE user_id = ? OR id = ?`
            ).bind(nowMs, id, id)
          );
        }
      }
      if (demotingActiveGlobalAdmin) {
        batchStmts.push(buildActiveGlobalAdminInvariantStatement(env.DB));
      }
      try {
        await runAtomicUserBatch(env.DB, batchStmts, [updateUserStmt], env);
      } catch (err) {
        if (isPreviousWriteAssertionError(err)) {
          throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
        }
        throw err;
      }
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

  const targetUser = await requireEntity(
    env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(id).first(),
    () => new NotFoundError(MSG.USER.NOT_FOUND)
  );

  const deletingActiveGlobalAdmin = await isActiveGlobalAdmin(env.DB, id, targetUser.role);
  if (deletingActiveGlobalAdmin) {
    await assertAnotherActiveAdminExists(
      env.DB,
      id,
      '系统至少需要保留一位启用的超级管理员，无法删除最后一位管理员'
    );
  }

  let linkedSalespersonId = null;
  try {
    const sp = await env.DB.prepare('SELECT id FROM salespersons WHERE user_id = ? OR id = ? LIMIT 1')
      .bind(id, id)
      .first();
    if (sp?.id) {
      const hasOrder = await env.DB.prepare(
        'SELECT 1 FROM orders WHERE salesperson_id = ? LIMIT 1'
      )
        .bind(sp.id)
        .first();
      if (hasOrder) {
        throw new BadRequestError('该成员名下存在历史订单，无法删除，请改为禁用账号');
      }
      linkedSalespersonId = sp.id;
    }
  } catch (err) {
    if (err instanceof BadRequestError) throw err;
    if (isRemoteProtectedEnv(env) || !isMissingSchemaError(err)) throw err;
  }

  const nowMs = Date.now();
  const deleteUserStmt = env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id);
  if (typeof env.DB.batch === 'function') {
    // CORE-04：删除用户同 batch 原子吊销全部会话与 OAuth 令牌并清理关联销售锚点
    const batchStmts = [
      ...buildRevokeAllUserCredentialsStatements(env.DB, {
        userId: id,
        salespersonId: linkedSalespersonId,
        reason: 'user_deleted',
        nowMs,
        skipUserTokenVersionBump: true,
        skipSalespersonTokenVersionBump: true,
      }),
    ];
    if (linkedSalespersonId) {
      batchStmts.push(
        env.DB.prepare('DELETE FROM salespersons WHERE id = ?').bind(linkedSalespersonId)
      );
    }
    batchStmts.push(deleteUserStmt);
    if (deletingActiveGlobalAdmin) {
      batchStmts.push(buildActiveGlobalAdminInvariantStatement(env.DB));
    }
    try {
      await runAtomicUserBatch(env.DB, batchStmts, [deleteUserStmt], env);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
      }
      throw err;
    }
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
