import { z } from 'zod';

/** 与 D1 outbox_consumer_jobs.status CHECK 约束严格对齐 */
export const OUTBOX_JOB_STATUSES = Object.freeze(['pending', 'processing', 'published', 'failed']);
export const OutboxJobStatusEnum = z.enum(OUTBOX_JOB_STATUSES);

/** 管理端 Outbox 列表查询参数 Schema（统一上限 limit <= 200） */
export const OutboxListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: OutboxJobStatusEnum.optional(),
  consumer: z.string().trim().max(64).optional(),
  eventType: z.string().trim().max(100).optional(),
  aggregateType: z.string().trim().max(100).optional(),
  aggregateId: z.string().trim().max(128).optional(),
  commandId: z.string().trim().max(128).optional(),
  search: z.string().trim().max(120).optional(),
});
