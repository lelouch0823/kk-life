import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { NotificationRepository } from '../../../../repositories/NotificationRepository.js';
import { MSG } from '../../../../_shared/utils.js';
import { withCache } from '../../middleware/cache.js';
import { requirePermission } from '../../middleware/auth.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { ForbiddenError } from '../../errors.js';
import { getRequestDataScope } from './orders/authz-helpers.js';
import { CreateNotificationSchema } from '../../schemas/notification.js';

const app = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'notifications',
    action: 'notification.create',
    severity: 'normal',
    targetType: 'notification',
  },
  {
    method: 'POST',
    path: '/:id/read',
    domain: 'notifications',
    action: 'notification.read',
    severity: 'normal',
    targetType: 'notification',
  },
]);

/**
 * GET / - 获取管理员通知列表
 */
app.get('/', requirePermission('notifications:read'), withCache(15), async (c) => {
  const { env } = c;
  const scope = getRequestDataScope(c);
  if (scope.mode === 'none') {
    return c.json({ success: true, data: { list: [], unreadCount: 0 } });
  }
  const { limit } = parsePagination(c);
  const unreadOnly = c.req.query('unread_only') === 'true';

  const notifyRepo = new NotificationRepository(env.DB);
  const result = await notifyRepo.listForAdmin({
    unreadOnly,
    limit,
    ...(scope.mode === 'stores' ? { storeIds: scope.storeIds } : {}),
  });
  return c.json({ success: true, data: result });
});

/**
 * GET /poll - 轮询端点：返回未读数量和最新通知 ID
 * 用于前端轻量级轮询，避免每次都获取完整通知列表
 */
app.get('/poll', requirePermission('notifications:read'), async (c) => {
  const { env } = c;
  const scope = getRequestDataScope(c);
  if (scope.mode === 'none') {
    return c.json({
      success: true,
      data: { unreadCount: 0, latestId: null, newNotifications: [] },
    });
  }
  const lastId = c.req.query('last_id') || null;

  const notifyRepo = new NotificationRepository(env.DB);
  const { unreadCount, latestId, newNotifications } = await notifyRepo.pollForAdmin({
    lastId,
    ...(scope.mode === 'stores' ? { storeIds: scope.storeIds } : {}),
  });

  return c.json({
    success: true,
    data: {
      unreadCount,
      latestId,
      newNotifications,
    },
  });
});

/**
 * POST / - 创建通知
 */
app.post(
  '/',
  requirePermission('notifications:write'),
  zValidator('json', CreateNotificationSchema),
  async (c) => {
    const scope = getRequestDataScope(c);
    if (!scope.isGlobalWrite) {
      throw new ForbiddenError('仅总部管理人员可创建管理端全局通知');
    }
    const { type, title, content, link, metadata, orderId } = c.req.valid('json');

    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'admin_notification_created',
        aggregate_type: 'notification',
        aggregate_id: orderId || 'admin',
        payload: {
          type,
          title,
          content,
          link,
          order_id: orderId,
          metadata,
        },
      },
      `admin-notification-create:${orderId || 'admin'}`
    );
    scheduleAuditEvent(c, {
      domain: 'notifications',
      action: 'notification.create',
      result: 'success',
      severity: 'normal',
      targetType: 'notification',
      targetId: null,
      target_label: title,
      summary: `Created notification ${title}`,
      metadata: { type, orderId },
    });

    return c.json({ success: true, message: MSG.COMMON.CREATE_SUCCESS, data: null });
  }
);

/**
 * POST /:id/read - 标记通知已读
 */
app.post('/:id/read', requirePermission('notifications:write'), async (c) => {
  const notificationId = c.req.param('id');
  const { env } = c;
  const scope = getRequestDataScope(c);
  if (scope.mode === 'none') {
    throw new ForbiddenError('无权管理通知状态');
  }

  const notifyRepo = new NotificationRepository(env.DB);
  const isStoreScoped = scope.mode === 'stores';

  // 特殊 ID 'all' 处理全部已读（门店店长仅限标记其管辖门店订单相关通知）
  if (notificationId === 'all') {
    if (isStoreScoped) {
      await notifyRepo.markAllAsReadForAdmin({ storeIds: scope.storeIds });
    } else {
      await notifyRepo.markAllAsReadForAdmin();
    }
  } else if (isStoreScoped) {
    await notifyRepo.markAsReadForAdmin(notificationId, { storeIds: scope.storeIds });
  } else {
    await notifyRepo.markAsReadForAdmin(notificationId);
  }

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'notification_read_by_admin',
      aggregate_type: 'notification',
      aggregate_id: notificationId,
      payload: {
        notification_id: notificationId,
      },
    },
    `notification-read-admin:${notificationId}`
  );
  scheduleAuditEvent(c, {
    domain: 'notifications',
    action: 'notification.read',
    result: 'success',
    severity: 'normal',
    targetType: 'notification',
    targetId: notificationId,
    target_label: notificationId,
    summary:
      notificationId === 'all'
        ? 'Marked all notifications as read'
        : `Marked notification ${notificationId} as read`,
  });

  return c.json({ success: true, message: MSG.COMMON.UPDATE_SUCCESS });
});

export default app;
