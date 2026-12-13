import { z } from 'zod';

/** 与 D1 notifications.type CHECK 约束严格对齐的通知类型枚举 */
export const NOTIFICATION_TYPES = Object.freeze(['system', 'order', 'deadline']);
export const NotificationTypeEnum = z.enum(NOTIFICATION_TYPES);

/** 创建通知 */
export const CreateNotificationSchema = z
  .object({
    type: NotificationTypeEnum.optional().default('system'),
    title: z.string().min(1).max(200),
    content: z.string().max(5000).optional().default(''),
    link: z.string().max(500).optional().default(''),
    metadata: z.record(z.string(), z.unknown()).nullable().optional().default(null),
    orderId: z.string().nullable().optional().default(null),
  })
  .strict();
