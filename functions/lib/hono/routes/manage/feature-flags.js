import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { BadRequestError, NotFoundError } from '../../errors.js';
import { SettingsRepository } from '../../../../repositories/SettingsRepository.js';
import { requirePermission } from '../../middleware/auth.js';
import { withCache, scheduleCacheScopeInvalidation } from '../../middleware/cache.js';
import { parseBooleanFlag } from '../../../../ai/config-schema.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';

const CATEGORY = 'featureFlags';
const FLAG_STORAGE_PREFIX = 'feature_flag:';

function toFlagStorageKey(key) {
  const normalized = String(key || '').trim();
  return normalized.startsWith(FLAG_STORAGE_PREFIX)
    ? normalized
    : `${FLAG_STORAGE_PREFIX}${normalized}`;
}

function fromFlagStorageKey(storageKey) {
  const normalized = String(storageKey || '').trim();
  return normalized.startsWith(FLAG_STORAGE_PREFIX)
    ? normalized.slice(FLAG_STORAGE_PREFIX.length)
    : normalized;
}

function scheduleFeatureFlagsCacheInvalidation(c) {
  const origin = new URL(c.req.url).origin;
  scheduleCacheScopeInvalidation(c, [`${origin}/api/manage/feature-flags`]);
}

const app = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'PATCH',
    path: '/:key',
    domain: 'settings',
    action: 'feature_flag.update',
    severity: 'high',
    targetType: 'feature_flag',
  },
  {
    method: 'POST',
    path: '/',
    domain: 'settings',
    action: 'feature_flag.batch_upsert',
    severity: 'high',
    targetType: 'feature_flag',
  },
]);
app.use('*', requirePermission('admin:full'));

const FlagKeySchema = z.object({
  key: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9_-]+$/, 'key 只允许字母、数字、下划线和连字符'),
});

const UpdateFlagSchema = z
  .object({
    enabled: z.boolean().optional(),
    description: z.string().max(500).optional(),
  })
  .strict();

const BatchCreateFlagsSchema = z
  .object({
    flags: z
      .array(
        z.object({
          key: z
            .string()
            .min(1)
            .max(100)
            .regex(/^[a-zA-Z0-9_-]+$/, 'key 只允许字母、数字、下划线和连字符'),
          enabled: z.boolean(),
          description: z.string().max(500).optional(),
        })
      )
      .min(1)
      .max(50),
  })
  .strict();

async function loadFeatureFlagRows(repo) {
  if (typeof repo.listByCategory === 'function') {
    const rows = await repo.listByCategory(CATEGORY);
    return Array.isArray(rows) ? rows : [];
  }
  const grouped = await repo.getAllGrouped();
  const flagsRaw = grouped?.[CATEGORY] || {};
  return Object.entries(flagsRaw).map(([key, value]) => ({
    key,
    value,
    category: CATEGORY,
    description: null,
  }));
}

// 获取所有功能开关（真实返回 description 与 enabled）
app.get('/', withCache(30), async (c) => {
  const repo = new SettingsRepository(c.env.DB, { env: c.env });
  const rows = await loadFeatureFlagRows(repo);

  // 优先展示带 feature_flag: 前缀的规范键，同时兼容读取历史未加前缀的开关
  const flagMap = new Map();
  for (const row of rows) {
    const rawKey = String(row.key || '');
    const publicKey = fromFlagStorageKey(rawKey);
    const isPrefixed = rawKey.startsWith(FLAG_STORAGE_PREFIX);
    if (!flagMap.has(publicKey) || isPrefixed) {
      flagMap.set(publicKey, {
        key: publicKey,
        enabled: parseBooleanFlag(row.value),
        description: row.description ?? null,
      });
    }
  }

  return c.json({ success: true, data: [...flagMap.values()] });
});

// 更新单个功能开关
app.patch('/:key', zValidator('json', UpdateFlagSchema), async (c) => {
  const keyParse = FlagKeySchema.safeParse({ key: c.req.param('key') });
  if (!keyParse.success) {
    throw new BadRequestError('无效的 key 格式');
  }
  const key = keyParse.data.key;
  const storageKey = toFlagStorageKey(key);
  const { enabled, description } = c.req.valid('json');

  if (enabled === undefined && description === undefined) {
    throw new BadRequestError('至少需要提供 enabled 或 description 字段');
  }

  const repo = new SettingsRepository(c.env.DB, { env: c.env });

  // 如果只更新 description，需要先读取当前 value；同时保留既有 description 避免仅改开关时清空描述
  let value;
  let existingDescription = null;
  if (enabled === undefined) {
    const rows = await loadFeatureFlagRows(repo);
    const currentRow =
      rows.find((row) => row.key === storageKey) || rows.find((row) => row.key === key) || null;
    if (!currentRow) {
      throw new NotFoundError(`功能开关 "${key}" 不存在`);
    }
    value = currentRow.value;
    existingDescription = currentRow.description ?? null;
  } else {
    value = String(Boolean(enabled));
  }

  const upsertPayload = {
    value,
    category: CATEGORY,
    ...(description !== undefined ? { description } : {}),
  };
  await repo.upsert(storageKey, upsertPayload);
  scheduleFeatureFlagsCacheInvalidation(c);
  const resolvedEnabled = parseBooleanFlag(value);
  const resolvedDescription = description !== undefined ? (description ?? null) : existingDescription;
  scheduleAuditEvent(c, {
    domain: 'settings',
    action: 'feature_flag.update',
    result: 'success',
    severity: 'high',
    targetType: 'feature_flag',
    targetId: key,
    target_label: key,
    summary: `Updated feature flag ${key} (enabled=${resolvedEnabled})`,
    metadata: {
      key,
      enabled: resolvedEnabled,
      description: resolvedDescription,
    },
  });

  return c.json({
    success: true,
    data: { key, enabled: resolvedEnabled, description: resolvedDescription },
  });
});

// 创建/批量设置功能开关
app.post('/', zValidator('json', BatchCreateFlagsSchema), async (c) => {
  const { flags } = c.req.valid('json');

  const repo = new SettingsRepository(c.env.DB, { env: c.env });
  const settings = flags.map((f) => ({
    key: toFlagStorageKey(f.key),
    value: String(Boolean(f.enabled)),
    category: CATEGORY,
    description: f.description || null,
  }));

  await repo.batchUpsert(settings);
  scheduleFeatureFlagsCacheInvalidation(c);
  scheduleAuditEvent(c, {
    domain: 'settings',
    action: 'feature_flag.batch_upsert',
    result: 'success',
    severity: 'high',
    targetType: 'feature_flag',
    summary: `Batch upserted ${settings.length} feature flags`,
    metadata: {
      count: settings.length,
      keys: flags.map((f) => f.key),
    },
  });

  return c.json({
    success: true,
    data: { count: settings.length },
  });
});

export default app;
