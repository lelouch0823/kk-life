import { Hono } from 'hono';
import { OutboxReplayRepository } from '../../../../repositories/OutboxReplayRepository.js';
import { requirePermission } from '../../middleware/auth.js';
import { BadRequestError, NotFoundError } from '../../errors.js';
import { OutboxListQuerySchema } from '../../schemas/outbox.js';

const app = new Hono();

app.get('/', requirePermission('audit:read'), async (c) => {
  const rawQuery = {
    page: c.req.query('page'),
    limit: c.req.query('limit'),
    status: c.req.query('status') || undefined,
    // 向后兼容 consumerName 与 schema 标准键 consumer
    consumer: c.req.query('consumer') || c.req.query('consumerName') || undefined,
    eventType: c.req.query('eventType') || undefined,
    aggregateType: c.req.query('aggregateType') || undefined,
    aggregateId: c.req.query('aggregateId') || undefined,
    commandId: c.req.query('commandId') || undefined,
    search: c.req.query('search') || undefined,
  };

  const parsed = OutboxListQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    throw new BadRequestError(
      parsed.error.issues.map((issue) => issue.message).join('; ') || '无效的 Outbox 查询参数'
    );
  }

  const query = parsed.data;
  const repo = new OutboxReplayRepository(c.env.DB);
  const result = await repo.listEvents(
    {
      eventType: query.eventType || null,
      consumerName: query.consumer || null,
      status: query.status || null,
      aggregateType: query.aggregateType || null,
      aggregateId: query.aggregateId || null,
      commandId: query.commandId || null,
      search: query.search || null,
    },
    {
      page: query.page,
      limit: query.limit,
    }
  );

  return c.json({
    success: true,
    data: result.items,
    meta: {
      page: result.page ?? query.page,
      limit: result.limit,
      isTruncated: result.isTruncated,
    },
  });
});

app.get('/:eventId', requirePermission('audit:read'), async (c) => {
  const repo = new OutboxReplayRepository(c.env.DB);
  const detail = await repo.getEventDetail(c.req.param('eventId'));

  if (!detail) {
    throw new NotFoundError('Event not found');
  }

  return c.json({
    success: true,
    data: detail,
  });
});

export default app;
