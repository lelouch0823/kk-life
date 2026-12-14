import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { MemberService } from '../../../../services/MemberService.js';
import { parsePagination, scheduleCacheInvalidation } from '../../_shared/route-helpers.js';
import { resolveActionScope, resolveDataScope } from '../../_shared/data-scope.js';
import { requirePermission } from '../../middleware/auth.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { getManageSalespersonCacheUrls } from '../_shared/cache-urls.js';
import {
  CreateMemberSchema,
  TransferOwnershipSchema,
  UpdateMemberSchema,
} from '../../schemas/member.js';

const app = new Hono();

function createMemberService(env) {
  return new MemberService(env.DB, {
    env,
    passwordPepper: env.PASSWORD_PEPPER || env.JWT_SECRET,
    legacyPasswordPepper: env.JWT_SECRET,
  });
}

function getReadScope(c) {
  const user = c.get('user');
  if (user) {
    return resolveActionScope(user, 'users:read');
  }
  return c.get('dataScope') || resolveDataScope(null);
}

function getWriteScope(c) {
  const user = c.get('user');
  if (user) {
    return resolveActionScope(user, 'users:write');
  }
  return c.get('dataScope') || resolveDataScope(null);
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'members',
    action: 'member.create',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'members',
    action: 'member.update',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'members',
    action: 'member.update',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'members',
    action: 'member.delete',
    severity: 'critical',
    targetType: 'user',
  },
  {
    method: 'DELETE',
    path: '/:id/sessions/:sid',
    domain: 'members',
    action: 'member.session.revoke',
    severity: 'high',
    targetType: 'user_session',
  },
  {
    method: 'POST',
    path: '/:id/force-logout',
    domain: 'members',
    action: 'member.force_logout',
    severity: 'critical',
    targetType: 'user',
  },
  {
    method: 'POST',
    path: '/:id/transfer-ownership',
    domain: 'members',
    action: 'member.ownership.transfer',
    severity: 'critical',
    targetType: 'user',
  },
]);

app.use('*', requirePermission('users:read'));

/**
 * GET / - 获取统一成员列表（支持角色/门店/状态/关键字筛选，按数据作用域自动隔离）
 */
app.get('/', async (c) => {
  const actor = c.get('user');
  const scope = getReadScope(c);
  const { page, limit } = parsePagination(c, { limit: 50 });
  const search = c.req.query('search') || '';
  const role = c.req.query('role') || '';
  const storeId = c.req.query('storeId') || '';
  const isActive = c.req.query('isActive');

  const service = createMemberService(c.env);
  const { results, total, pages } = await service.listMembers({
    scope,
    actor,
    page,
    limit,
    search,
    role,
    storeId,
    isActive,
  });

  return c.json({
    success: true,
    data: results,
    pagination: {
      page,
      limit,
      total,
      totalPages: pages,
    },
  });
});

/**
 * GET /:id - 获取成员详情
 */
app.get('/:id', async (c) => {
  const id = c.req.param('id');
  const actor = c.get('user');
  const scope = getReadScope(c);
  const service = createMemberService(c.env);
  const member = await service.getMemberById(id, { scope, actor });

  return c.json({
    success: true,
    data: member,
  });
});

/**
 * POST / - 创建成员（支持多角色、多门店及店长委派建销售）
 */
app.post('/', requirePermission('users:write'), zValidator('json', CreateMemberSchema), async (c) => {
  const body = c.req.valid('json');
  const actor = c.get('user');
  const scope = getWriteScope(c);

  const service = createMemberService(c.env);
  const member = await service.createMember(body, { actor, scope });

  scheduleCacheInvalidation(c, getManageSalespersonCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'members',
    action: 'member.create',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: member.id,
    target_label: member.name,
    summary: `Created member ${member.name} (${member.username})`,
    metadata: {
      roles: member.roles,
      primaryStoreId: member.primaryStoreId,
    },
  });

  return c.json({ success: true, data: member }, 201);
});

const handleUpdateMember = async (c) => {
  const id = c.req.param('id');
  const body = c.req.valid('json');
  const actor = c.get('user');
  const scope = getWriteScope(c);

  const service = createMemberService(c.env);
  const member = await service.updateMember(id, body, { actor, scope });

  scheduleCacheInvalidation(c, getManageSalespersonCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'members',
    action: 'member.update',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: member.id,
    target_label: member.name,
    summary: `Updated member ${member.name}`,
    metadata: {
      updatedFields: Object.keys(body).filter((k) => k !== 'password'),
      passwordReset: Boolean(body.password),
      roles: member.roles,
    },
  });

  return c.json({ success: true, data: member });
};

/**
 * PUT /:id - 更新成员
 */
app.put('/:id', requirePermission('users:write'), zValidator('json', UpdateMemberSchema), handleUpdateMember);

/**
 * PATCH /:id - 局部更新成员
 */
app.patch('/:id', requirePermission('users:write'), zValidator('json', UpdateMemberSchema), handleUpdateMember);

/**
 * DELETE /:id - 删除成员（含 Last Admin 护栏、不能删自己、有关联订单禁删）
 */
app.delete('/:id', requirePermission('users:write'), async (c) => {
  const id = c.req.param('id');
  const actor = c.get('user');
  const scope = getWriteScope(c);

  const service = createMemberService(c.env);
  const existing = await service.getMemberById(id, { scope, actor });
  await service.deleteMember(id, { actor, scope });

  scheduleCacheInvalidation(c, getManageSalespersonCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'members',
    action: 'member.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'user',
    targetId: id,
    target_label: existing.name,
    summary: `Deleted member ${existing.name}`,
  });

  return c.json({ success: true, message: '成员已删除' });
});

/**
 * GET /:id/sessions - 查看成员活跃登录设备
 */
app.get('/:id/sessions', async (c) => {
  const id = c.req.param('id');
  const actor = c.get('user');
  const scope = getWriteScope(c);

  const service = createMemberService(c.env);
  const sessions = await service.listMemberSessions(id, { actor, scope });

  return c.json({
    success: true,
    data: sessions.map((s) => ({
      id: s.id,
      clientSurface: s.clientSurface ?? s.client_surface ?? 'web',
      deviceLabel: s.deviceLabel ?? s.device_label ?? null,
      ipAddress: s.ipAddress ?? s.ip_address ?? null,
      lastUsedAt: s.lastUsedAt ?? s.last_used_at ?? null,
      createdAt: s.createdAt ?? s.created_at ?? null,
      expiresAt: s.expiresAt ?? s.expires_at ?? null,
      isCurrent: actor?.id === id && (actor?.sessionId === s.id || actor?.sid === s.id),
    })),
  });
});

/**
 * DELETE /:id/sessions/:sid - 踢下线单个设备
 */
app.delete('/:id/sessions/:sid', requirePermission('users:write'), async (c) => {
  const id = c.req.param('id');
  const sid = c.req.param('sid');
  const actor = c.get('user');
  const scope = getWriteScope(c);

  const service = createMemberService(c.env);
  await service.revokeMemberSession(id, sid, { actor, scope });

  scheduleAuditEvent(c, {
    domain: 'members',
    action: 'member.session.revoke',
    result: 'success',
    severity: 'high',
    targetType: 'user_session',
    targetId: sid,
    summary: `Revoked session ${sid} for member ${id}`,
    metadata: { memberId: id, sessionId: sid },
  });

  return c.json({ success: true, message: '设备已强制下线' });
});

/**
 * POST /:id/force-logout - 强制下线成员全部设备（递增 token_version + 吊销全量会话）
 */
app.post('/:id/force-logout', requirePermission('users:write'), async (c) => {
  const id = c.req.param('id');
  const actor = c.get('user');
  const scope = getWriteScope(c);

  const service = createMemberService(c.env);
  const existing = await service.getMemberById(id, { scope, actor });
  await service.forceLogoutMember(id, { actor, scope });

  scheduleAuditEvent(c, {
    domain: 'members',
    action: 'member.force_logout',
    result: 'success',
    severity: 'critical',
    targetType: 'user',
    targetId: id,
    target_label: existing.name,
    summary: `Forced logout all sessions for member ${existing.name}`,
  });

  return c.json({ success: true, message: '已强制下线该成员的全部设备' });
});

/**
 * POST /:id/transfer-ownership - 移交唯一主理人（Owner）权限（仅当前主理人凭当前密码原子执行）
 */
app.post(
  '/:id/transfer-ownership',
  requirePermission('admin:full'),
  zValidator('json', TransferOwnershipSchema),
  async (c) => {
    const id = c.req.param('id');
    const { currentPassword } = c.req.valid('json');
    const actor = c.get('user');
    const scope = getWriteScope(c);

    const service = createMemberService(c.env);
    const nextOwner = await service.transferOwnership(id, { currentPassword, actor, scope });

    scheduleCacheInvalidation(c, getManageSalespersonCacheUrls(c));
    scheduleAuditEvent(c, {
      domain: 'members',
      action: 'member.ownership.transfer',
      result: 'success',
      severity: 'critical',
      targetType: 'user',
      targetId: nextOwner.id,
      target_label: nextOwner.name,
      summary: `Transferred system ownership from ${actor?.name || actor?.id} to ${nextOwner.name}`,
      metadata: {
        previousOwnerId: actor?.id || null,
        nextOwnerId: nextOwner.id,
        nextOwnerUsername: nextOwner.username,
      },
    });

    return c.json({
      success: true,
      message: '主理人权限已成功移交',
      data: nextOwner,
    });
  }
);

export default app;
