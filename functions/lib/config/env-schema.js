/**
 * 后端环境变量、Cloudflare 绑定与 Secrets 单一真源契约（Env Schema SSOT）
 *
 * 职责：
 * 1. 集中声明全仓 `functions/` 实际读取的全部 Cloudflare Bindings、Secrets 与非敏感运行参数；
 * 2. 提供基于 Zod 的非敏感参数默认值解析与合法性校验（`parseRuntimeEnv`）；
 * 3. 提供受保护环境（production / preview）核心 Secrets Fail-Closed 校验（`validateProtectedEnvSecrets`）；
 * 4. 配合单测强制保证 `functions/` 中任意新增 `env.*` 均登记于本模块，且 `wrangler.toml [vars]` 零敏感键泄漏。
 *
 * @module lib/config/env-schema
 */

import { z } from 'zod';

/** Cloudflare Pages / Workers 资源绑定键 */
export const ENV_BINDING_KEYS = Object.freeze([
  'DB',
  'R2_BUCKET',
  'R2_BACKUP_BUCKET',
  'KV',
  'AI_KV',
  'RATE_LIMIT_KV',
  'AI',
  'ASSETS',
  'SEND_EMAIL',
]);

/** 敏感凭据与私钥（严禁写入 wrangler.toml [vars]；仅允许通过 .dev.vars 或 Cloudflare Dashboard Secrets 注入） */
export const ENV_SECRET_KEYS = Object.freeze([
  'BASIC_PASS',
  'JWT_SECRET',
  'PASSWORD_PEPPER',
  'CRON_SECRET',
  'ACTION_SLOT_ENCRYPTION_KEY',
  'SETTINGS_ENCRYPTION_KEY',
  'ERP_ENCRYPTION_SECRET',
  'DEFAULT_API_KEY',
  'AI_API_KEY',
  'VISUAL_EMBEDDING_API_KEY',
  'PROCUREMENT_INTEL_SEARCH_API_KEY',
  'TURNSTILE_SECRET_KEY',
  'SENTRY_DSN',
  'WECHAT_APPID',
  'WECHAT_SECRET',
  'TG_Bot_Token',
  'TG_Chat_ID',
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
]);

/** 平台/运行时内部注入键（非用户手动配置变量） */
export const ENV_RUNTIME_INTERNAL_KEYS = Object.freeze([
  'CF_PAGES_BRANCH',
  'NODE_ENV',
  'AI_REQUEST_SIGNAL',
]);

const boolString = (defaultVal) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return defaultVal;
      if (typeof val === 'boolean') return val;
      const lower = String(val).trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(lower)) return true;
      if (['false', '0', 'no', 'off'].includes(lower)) return false;
      return defaultVal;
    });

const intString = (defaultVal, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return defaultVal;
      const num = Number(val);
      if (!Number.isFinite(num)) return defaultVal;
      return Math.min(max, Math.max(min, Math.trunc(num)));
    });

const floatString = (defaultVal, { min = -Infinity, max = Infinity } = {}) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === '') return defaultVal;
      const num = Number(val);
      if (!Number.isFinite(num)) return defaultVal;
      return Math.min(max, Math.max(min, num));
    });

const optionalString = (defaultVal = '') =>
  z
    .string()
    .optional()
    .transform((val) => (val === undefined ? defaultVal : String(val).trim()));

/**
 * 全仓非敏感运行参数 Zod Schema（覆盖 wrangler.toml [vars] 与所有业务模块可选调优项）
 */
export const ENV_PUBLIC_VARS_SCHEMA = z.object({
  // 运行环境与安全开关
  ENVIRONMENT: z.enum(['development', 'preview', 'production', 'test']).optional().default('development'),
  BASIC_USER: optionalString('admin'),
  CORS_ORIGINS: optionalString(''),
  APP_BASE_URL: optionalString(''),
  PUBLIC_BASE_URL: optionalString(''),
  BASE_URL: optionalString(''),
  ALLOW_MISSING_IDEMPOTENCY_KEY: boolString(false),
  ALLOW_LOCALHOST_WEBHOOKS: boolString(false),
  ENABLE_PUBLIC_API_DOCS: boolString(false),

  // 上传、幂等与 GC 保留策略
  MAX_UPLOAD_SIZE: intString(25 * 1024 * 1024, { min: 1024 }),
  BLOB_GC_GRACE_MS: intString(24 * 60 * 60 * 1000, { min: 0 }),
  COMMAND_IDEMPOTENCY_RETENTION_DAYS: intString(30, { min: 1, max: 365 }),
  COMMAND_IDEMPOTENCY_STALE_MS: intString(15 * 60 * 1000, { min: 1000 }),

  // 存储与多后端冗余策略
  STORAGE_MODE: z.enum(['single', 'mirror', 'hybrid']).optional().default('single'),
  STORAGE_PROVIDER: z.enum(['r2', 's3', 'telegram']).optional().default('r2'),
  STORAGE_PRIMARY: z.enum(['r2', 's3', 'telegram']).optional().default('r2'),
  STORAGE_MIRRORS: optionalString(''),
  STORAGE_MIRROR_ASYNC: boolString(true),
  STORAGE_FALLBACK_ENABLED: boolString(true),
  STORAGE_FALLBACK_CHAIN: optionalString('r2,s3,telegram'),
  STORAGE_FALLBACK_TIMEOUT: intString(3000, { min: 100, max: 60_000 }),
  STORAGE_RULES: optionalString(''),
  S3_REGION: optionalString('auto'),

  // Turnstile 人机校验（非敏感部分）
  TURNSTILE_ENABLED: boolString(false),
  TURNSTILE_SITE_KEY: optionalString(''),
  TURNSTILE_RATE_LIMIT_MAX: intString(30, { min: 1 }),
  TURNSTILE_RATE_LIMIT_WINDOW_MS: intString(60_000, { min: 1000 }),
  TURNSTILE_TIMEOUT_MS: intString(5000, { min: 500, max: 30_000 }),

  // 邮件通知与观测
  EMAIL_ENABLED: boolString(false),
  EMAIL_ALLOW_MOCK: boolString(false),
  EMAIL_FROM: optionalString('noreply@example.com'),
  SENTRY_TRACES_SAMPLE_RATE: floatString(0.1, { min: 0, max: 1 }),

  // 视觉检索（以图搜图）配额与编码器参数
  VISUAL_SEARCH_ENABLED: boolString(false),
  VISUAL_EMBEDDING_PROVIDER: optionalString('workers-ai'),
  VISUAL_EMBEDDING_MODEL: optionalString('@cf/google/embeddinggemma-2'),
  VISUAL_EMBEDDING_API_URL: optionalString(''),
  VISUAL_EMBEDDING_DIM: intString(512, { min: 64, max: 4096 }),
  VISUAL_SEARCH_NEURONS_PER_CALL: intString(25, { min: 1 }),
  VISUAL_SEARCH_DAILY_NEURON_CAP: intString(7500, { min: 1 }),
  VISUAL_SEARCH_DAILY_MAX_CALLS: intString(300, { min: 1 }),
  VISUAL_SEARCH_ONLINE_SHARE: floatString(0.7, { min: 0, max: 1 }),
  VISUAL_SEARCH_MAX_IMAGE_BYTES: intString(5 * 1024 * 1024, { min: 1024 }),
  PREORDER_TRIAGE_HIGH_SCORE: floatString(0.85, { min: 0, max: 1 }),
  PREORDER_TRIAGE_MEDIUM_SCORE: floatString(0.65, { min: 0, max: 1 }),
  PREORDER_TRIAGE_SEARCH_TIMEOUT_MS: intString(20000, { min: 3000, max: 60000 }),
  PREORDER_TRIAGE_BATCH_BUDGET_MS: intString(45000, { min: 10000, max: 120000 }),

  // 海外买手店动态采购意见卡（外部搜索适配器与安全抓取/LLM 超时预算）
  PROCUREMENT_INTEL_SEARCH_PROVIDER: optionalString('none'),
  PROCUREMENT_INTEL_SEARCH_API_URL: optionalString(''),
  PROCUREMENT_INTEL_FETCH_TIMEOUT_MS: intString(4500, { min: 500, max: 10000 }),
  PROCUREMENT_INTEL_LLM_TIMEOUT_MS: intString(9000, { min: 1000, max: 15000 }),
  PROCUREMENT_INTEL_CACHE_TTL_SECONDS: intString(21600, { min: 60, max: 86400 }),

  // AI 助手模型路由、限流、流控、重试与遥测参数
  AI_API_URL: optionalString(''),
  AI_MODEL: optionalString(''),
  AI_MODELS: optionalString(''),
  AI_DYNAMIC_FALLBACK_ENABLED: boolString(true),
  AI_MODEL_HEALTH_WINDOW: intString(20, { min: 1, max: 500 }),
  AI_MODEL_SWITCH_THRESHOLD: intString(5, { min: 1, max: 100 }),
  AI_ENABLE_DATA_MASKING: boolString(true),
  AI_ENABLE_PROMPT_INJECTION_CHECK: boolString(true),
  AI_MAX_BODY_BYTES: intString(5 * 1024 * 1024, { min: 1024 }),
  AI_MAX_IMAGE_SIZE: intString(4 * 1024 * 1024, { min: 1024 }),
  AI_MAX_INPUT_LENGTH: intString(8000, { min: 100, max: 200_000 }),
  AI_MAX_TOOLS_PER_ROUND: intString(5, { min: 1, max: 32 }),
  AI_MAX_TOOL_ROUNDS: intString(5, { min: 1, max: 20 }),
  AI_RATE_LIMIT_ENABLED: boolString(true),
  AI_RATE_LIMIT_RPM: intString(20, { min: 1 }),
  AI_RATE_LIMIT_IMAGE_RPM: intString(5, { min: 1 }),
  AI_RATE_LIMIT_TPD: intString(200_000, { min: 1000 }),
  AI_REQUEST_TIMEOUT_MS: intString(45_000, { min: 1000, max: 300_000 }),
  AI_STREAM_TIMEOUT_MS: intString(90_000, { min: 1000, max: 600_000 }),
  AI_STREAM_GATE_ENABLED: boolString(true),
  AI_STREAM_GATE_STRICT_MODE: boolString(false),
  AI_STREAM_LOOKAHEAD: intString(80, { min: 16, max: 1024 }),
  AI_STREAM_SUSPECT_WINDOW: intString(220, { min: 32, max: 2048 }),
  AI_TOOL_CONCURRENCY: intString(3, { min: 1, max: 16 }),
  AI_TOOL_TIMEOUT_MS: intString(15_000, { min: 500, max: 120_000 }),
  AI_RETRY_ATTEMPTS: intString(3, { min: 1, max: 10 }),
  AI_RETRY_MAX_RETRIES: intString(2, { min: 0, max: 10 }),
  AI_RETRY_BASE_DELAY_MS: intString(500, { min: 50, max: 30_000 }),
  AI_RETRY_MAX_DELAY_MS: intString(8000, { min: 100, max: 60_000 }),
  AI_RETRY_BACKOFF_MULTIPLIER: floatString(2, { min: 1, max: 10 }),
  AI_RETRY_ENABLE_JITTER: boolString(true),
  AI_RETRY_JITTER_MS: intString(250, { min: 0, max: 10_000 }),
  AI_ROLLOUT_OBSERVABILITY_V2_ENABLED: boolString(true),
  AI_ROLLOUT_QUOTAS_ENABLED: boolString(true),
  AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED: boolString(true),
  AI_TELEMETRY_ENABLED: boolString(true),
  AI_TELEMETRY_INCLUDE_TOKEN_USAGE: boolString(true),
  AI_TELEMETRY_SAMPLE_RATE: floatString(1, { min: 0, max: 1 }),
});

export const ENV_PUBLIC_VAR_KEYS = Object.freeze(Object.keys(ENV_PUBLIC_VARS_SCHEMA.shape));

/** 全仓注册的全部 env.* 键总表（单源校验集合） */
export const ALL_REGISTERED_ENV_KEYS = new Set([
  ...ENV_BINDING_KEYS,
  ...ENV_SECRET_KEYS,
  ...ENV_RUNTIME_INTERNAL_KEYS,
  ...ENV_PUBLIC_VAR_KEYS,
]);

const PROTECTED_ENVS = new Set(['production', 'preview']);
const PROTECTED_REQUIRED_SECRETS = Object.freeze([
  { key: 'JWT_SECRET', minLength: 24 },
  { key: 'PASSWORD_PEPPER', minLength: 16 },
  { key: 'CRON_SECRET', minLength: 24 },
  { key: 'ACTION_SLOT_ENCRYPTION_KEY', minLength: 16 },
  { key: 'SETTINGS_ENCRYPTION_KEY', minLength: 16 },
  { key: 'ERP_ENCRYPTION_SECRET', minLength: 16 },
]);

const WEAK_PLACEHOLDER_RE =
  /^(?:dev-secret|your-local-|change-me|secret|password|123456|test-secret)/i;

/**
 * 解析并规范化非敏感运行环境配置，返回带安全默认值的只读对象。
 */
export function parseRuntimeEnv(rawEnv = {}) {
  const input = rawEnv && typeof rawEnv === 'object' ? rawEnv : {};
  const publicInput = {};
  for (const key of ENV_PUBLIC_VAR_KEYS) {
    if (input[key] !== undefined) {
      publicInput[key] = input[key];
    }
  }
  return Object.freeze(ENV_PUBLIC_VARS_SCHEMA.parse(publicInput));
}

/**
 * 校验受保护远端环境（production / preview）核心 Secrets 是否齐全且满足最小长度与非占位符要求。
 */
export function validateProtectedEnvSecrets(rawEnv = {}) {
  const input = rawEnv && typeof rawEnv === 'object' ? rawEnv : {};
  const environment = String(input.ENVIRONMENT || 'development').trim().toLowerCase();
  if (!PROTECTED_ENVS.has(environment)) {
    return { valid: true, environment, missing: [], weak: [] };
  }

  const missing = [];
  const weak = [];
  for (const spec of PROTECTED_REQUIRED_SECRETS) {
    const rawVal = input[spec.key];
    const trimmed = typeof rawVal === 'string' ? rawVal.trim() : '';
    if (!trimmed) {
      missing.push(spec.key);
      continue;
    }
    if (trimmed.length < spec.minLength || WEAK_PLACEHOLDER_RE.test(trimmed)) {
      weak.push(spec.key);
    }
  }

  return {
    valid: missing.length === 0 && weak.length === 0,
    environment,
    missing,
    weak,
  };
}

/**
 * 校验一组公开配置键（如 wrangler.toml [vars]）不包含任何敏感 Secret 键。
 */
export function findForbiddenSecretsInPublicVars(varsObj = {}) {
  const secretSet = new Set(ENV_SECRET_KEYS);
  return Object.keys(varsObj || {}).filter((key) => secretSet.has(key));
}
