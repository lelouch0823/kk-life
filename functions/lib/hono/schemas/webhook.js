import { z } from 'zod';

/** 禁止通过 Webhook 自定义头覆盖的系统/传输/协议敏感头（大小写无关） */
export const FORBIDDEN_WEBHOOK_HEADER_NAMES = Object.freeze([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'content-type',
]);

const FORBIDDEN_WEBHOOK_HEADER_SET = new Set(FORBIDDEN_WEBHOOK_HEADER_NAMES);
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;

export function isForbiddenWebhookHeaderName(name) {
  const lower = String(name || '')
    .trim()
    .toLowerCase();
  if (!lower) return true;
  if (FORBIDDEN_WEBHOOK_HEADER_SET.has(lower)) return true;
  if (lower.startsWith('x-webhook-')) return true;
  return false;
}

export const WebhookHeadersSchema = z
  .record(z.string(), z.string())
  .superRefine((headers, ctx) => {
    const entries = Object.entries(headers);
    if (entries.length > 16) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '自定义请求头最多允许 16 项',
      });
      return;
    }

    const seenLower = new Set();
    for (const [key, value] of entries) {
      if (!key || key.length > 64 || !HEADER_NAME_PATTERN.test(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `非法的请求头名称: ${key}`,
        });
        continue;
      }
      const lower = key.toLowerCase();
      if (isForbiddenWebhookHeaderName(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `禁止覆盖受保护的请求头: ${key}`,
        });
        continue;
      }
      if (seenLower.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `存在大小写冲突的重复请求头: ${key}`,
        });
        continue;
      }
      seenLower.add(lower);

      if (value.length > 1024 || /[\r\n]/.test(value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `请求头 ${key} 的值过长或包含非法换行符`,
        });
      }
    }
  });

/** 创建 Webhook */
export const CreateWebhookSchema = z.object({
  url: z.string().url().max(500),
  events: z.array(z.string().min(1).max(100)).min(1).max(100),
  secret: z.string().max(200).optional(),
  headers: WebhookHeadersSchema.optional(),
  enabled: z.boolean().optional(),
});

/** 更新 Webhook（显式支持 secret: null 清空密钥，符合 quality-guidelines 契约） */
export const UpdateWebhookSchema = CreateWebhookSchema.partial().extend({
  secret: z.string().max(200).nullable().optional(),
});
