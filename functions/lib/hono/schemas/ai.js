import { z } from 'zod';

const SAFE_DATA_IMAGE_URL_PATTERN = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const HTTPS_URL_PATTERN = /^https:\/\/[^\s]+$/i;

export const AI_MAX_MESSAGES = 50;
export const AI_MAX_MESSAGE_TEXT_LENGTH = 10000;
export const AI_MAX_IMAGE_PARTS_PER_MESSAGE = 4;
export const AI_MAX_IMAGE_DATA_URL_LENGTH = 8 * 1024 * 1024; // ~6MB raw base64 ceiling

export const AIImageUrlValueSchema = z
  .string()
  .trim()
  .min(1)
  .max(AI_MAX_IMAGE_DATA_URL_LENGTH)
  .refine(
    (value) => SAFE_DATA_IMAGE_URL_PATTERN.test(value) || HTTPS_URL_PATTERN.test(value),
    {
      message: '图片地址仅支持安全的 data:image/(png|jpeg|jpg|webp|gif);base64 或 https:// URL',
    }
  );

const AITextContentPartSchema = z
  .object({
    type: z.literal('text'),
    text: z.string().max(AI_MAX_MESSAGE_TEXT_LENGTH),
  })
  .strict();

const AIImageContentPartSchema = z
  .object({
    type: z.literal('image_url'),
    image_url: z
      .object({
        url: AIImageUrlValueSchema,
        detail: z.enum(['auto', 'low', 'high']).optional(),
      })
      .strict(),
  })
  .strict();

export const AIMessageContentPartSchema = z.discriminatedUnion('type', [
  AITextContentPartSchema,
  AIImageContentPartSchema,
]);

/** 严禁客户端传入 system / developer / tool 角色；且仅 user 消息允许携带 image_url */
export const AIMessageSchema = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.union([
      z.string().max(AI_MAX_MESSAGE_TEXT_LENGTH),
      z.array(AIMessageContentPartSchema).min(1).max(20),
    ]),
  })
  .strict()
  .superRefine((msg, ctx) => {
    if (!Array.isArray(msg.content)) return;
    const imageParts = msg.content.filter((part) => part.type === 'image_url');
    if (imageParts.length > AI_MAX_IMAGE_PARTS_PER_MESSAGE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: `单条消息最多附带 ${AI_MAX_IMAGE_PARTS_PER_MESSAGE} 张图片`,
      });
    }
    if (msg.role !== 'user' && imageParts.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: '仅用户消息允许携带图片分片',
      });
    }
  });

/** AI 页面上下文白名单（4 键） */
export const AIContextSchema = z
  .object({
    path: z.string().max(300).optional(),
    pageTitle: z.string().max(200).optional(),
    selectedId: z.string().max(128).nullable().optional(),
    selectedType: z.string().max(64).nullable().optional(),
  })
  .strict();

export const AIChatRequestSchema = z
  .object({
    messages: z.array(AIMessageSchema).min(1, '消息列表不能为空').max(AI_MAX_MESSAGES),
    context: AIContextSchema.optional(),
    sessionId: z.string().max(128).nullable().optional(),
  })
  .strict();

export const AIStreamRequestSchema = AIChatRequestSchema;
