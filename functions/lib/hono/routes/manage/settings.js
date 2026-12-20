import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { AppError, BadRequestError } from '../../errors.js';
import { SettingsRepository } from '../../../../repositories/SettingsRepository.js';
import { parseModels, getModelHealthSnapshot } from '../../../../utils/ai-utils.js';
import {
  parseBooleanFlag,
  isAIConfigKey,
  coerceAndValidateConfigValue,
} from '../../../../ai/config-schema.js';
import { invalidateAIConfigCache } from '../../../../ai/config-manager.js';
import { requirePermission } from '../../middleware/auth.js';
import { assertActorIsOwner } from '../../_shared/owner-guard.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { assertSafeExternalUrl } from '../../_shared/url-security.js';
import { safeExternalFetch, cancelResponseBodySafely } from '../../../../lib/net/safe-fetch.js';
import { isSensitiveKey, redactSensitiveText } from '../../../../api/utils/sanitize.js';
import {
  AI_API_URL_KEY,
  AI_API_KEY_KEY,
  MASKED_AI_SECRET_PLACEHOLDER,
  normalizeAiApiUrl,
  extractAiApiOrigin,
  resolveOriginBoundAiCredentials,
  hasAiApiOriginChanged,
} from '../../../../services/_shared/ai-origin-credential.js';
import {
  SettingKeyParamSchema,
  BatchSettingsSchema,
  UpdateSettingSchema,
  AiModelSchema,
  AiTestSchema,
} from '../../schemas/settings.js';

const app = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/batch',
    domain: 'settings',
    action: 'settings.batch_upsert',
    severity: 'high',
    targetType: 'setting',
  },
  {
    method: 'PUT',
    path: '/:key',
    domain: 'settings',
    action: 'settings.update',
    severity: 'high',
    targetType: 'setting',
  },
  {
    method: 'POST',
    path: '/ai/models',
    domain: 'settings',
    action: 'settings.ai_models_probe',
    severity: 'normal',
    targetType: 'setting',
  },
  {
    method: 'POST',
    path: '/ai/test',
    domain: 'settings',
    action: 'settings.ai_test_probe',
    severity: 'normal',
    targetType: 'setting',
  },
]);
app.use('*', requirePermission('admin:full'));

const MASKED_SECRET_PLACEHOLDER = MASKED_AI_SECRET_PLACEHOLDER;
const OWNER_ONLY_SETTING_KEYS = new Set([AI_API_URL_KEY, AI_API_KEY_KEY]);
const EXTERNAL_URL_SETTING_KEY_PATTERN = /(?:^|_)(?:url|endpoint|webhook)$/i;

function isSensitiveSettingKey(key) {
  return isSensitiveKey(key);
}

function isExternalUrlSettingKey(key) {
  return EXTERNAL_URL_SETTING_KEY_PATTERN.test(String(key || '').trim());
}

function assertSafeExternalUrlSettingIfApplicable(key, value) {
  if (!isExternalUrlSettingKey(key)) return;
  const normalized = normalizeApiBaseUrl(value);
  if (normalized) {
    assertSafeExternalUrl(normalized);
  }
}

function validateAndNormalizeAiSetting(key, value, category) {
  if (!isAIConfigKey(key)) {
    return { isAiSetting: false, category };
  }
  const check = coerceAndValidateConfigValue(key, value);
  if (!check.valid) {
    throw new BadRequestError(`Invalid AI setting ${key}: ${check.error}`);
  }
  // 强制将所有已登记 AI 键归一化到 category='ai'，避免因漏传或错传 category 导致运行时读取不到
  return { isAiSetting: true, category: 'ai' };
}

function formatSafeUpstreamError(prefix, status, rawUpstreamMessage = '') {
  const safeStatus = Number.isFinite(Number(status)) ? Number(status) : 502;
  if (safeStatus >= 500) {
    return `${prefix}: 上游服务返回 HTTP ${safeStatus}`;
  }
  const cleaned = redactSensitiveText(String(rawUpstreamMessage || '').trim())
    .replace(/\s+/g, ' ')
    .slice(0, 160);
  return cleaned ? `${prefix}: HTTP ${safeStatus} (${cleaned})` : `${prefix}: HTTP ${safeStatus}`;
}

function sanitizeGroupedSettings(grouped) {
  if (!grouped || typeof grouped !== 'object') return grouped;
  const sanitized = {};
  for (const [category, entries] of Object.entries(grouped)) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      sanitized[category] = entries;
      continue;
    }
    const nextCategory = {};
    let categoryHasSensitiveKey = false;
    let categoryHasSecret = false;
    for (const [key, value] of Object.entries(entries)) {
      if (isSensitiveSettingKey(key)) {
        categoryHasSensitiveKey = true;
        const hasValue = Boolean(String(value ?? '').trim());
        if (hasValue) categoryHasSecret = true;
        nextCategory[key] = hasValue ? MASKED_SECRET_PLACEHOLDER : '';
      } else {
        nextCategory[key] = value;
      }
    }
    if (categoryHasSensitiveKey) {
      nextCategory.hasSecret = categoryHasSecret;
    }
    sanitized[category] = nextCategory;
  }
  return sanitized;
}

function extractSafeOrigin(rawUrl) {
  return extractAiApiOrigin(rawUrl);
}

async function readCurrentDbAiSettings(repo) {
  try {
    if (typeof repo.getByCategory === 'function') {
      return (await repo.getByCategory('ai')) || {};
    }
    if (typeof repo.getAllGrouped === 'function') {
      return (await repo.getAllGrouped())?.ai || {};
    }
  } catch {
    // 忽略测试桩缺表/缺方法
  }
  return {};
}

function resolveCurrentEffectiveAiApiUrl(currentAiSettings, env) {
  return normalizeAiApiUrl(currentAiSettings?.AI_API_URL) || normalizeAiApiUrl(env?.AI_API_URL);
}

async function resolveEffectiveAiApiKey(c, submittedApiKey, submittedApiUrl) {
  const trimmed = String(submittedApiKey || '').trim();
  if (trimmed && trimmed !== MASKED_SECRET_PLACEHOLDER) {
    return { apiKey: trimmed, usedStoredSecret: false };
  }
  if (trimmed === MASKED_SECRET_PLACEHOLDER) {
    const repo = new SettingsRepository(c.env.DB, { env: c.env });
    const aiSettings = await readCurrentDbAiSettings(repo);

    // 统一经 Origin-Bound Credential 解析：DB 异源覆写 AI_API_URL 时绝不隐式回退宿主 env.AI_API_KEY
    const bound = resolveOriginBoundAiCredentials({
      dbApiUrl: aiSettings?.AI_API_URL,
      dbApiKey: aiSettings?.AI_API_KEY,
      envApiUrl: c.env?.AI_API_URL,
      envApiKey: c.env?.AI_API_KEY,
    });

    if (!bound.apiKey) {
      if (bound.blockedEnvFallback) {
        throw new BadRequestError(
          '当前 AI 服务地址已变更源站且未配置对应密钥，不能复用脱敏占位符，请重新填写完整的 AI_API_KEY'
        );
      }
      return { apiKey: '', usedStoredSecret: false };
    }

    // H-02：复用已持久化/环境变量中的脱敏密钥时，必须强制校验提交的 apiUrl 与凭据绑定源站严格同源
    const submittedOrigin = extractSafeOrigin(submittedApiUrl);
    if (!bound.boundOrigin || !submittedOrigin || submittedOrigin !== bound.boundOrigin) {
      throw new BadRequestError(
        '修改 AI 服务地址后不能复用脱敏密钥占位符，请重新填写完整的 AI_API_KEY'
      );
    }

    return { apiKey: bound.apiKey, usedStoredSecret: true };
  }
  return { apiKey: '', usedStoredSecret: false };
}

function setSettingsNoStoreHeaders(c) {
  c.header('Cache-Control', 'private, no-store, max-age=0');
  c.header('Vary', 'Authorization, Cookie');
}

const normalizeApiBaseUrl = normalizeAiApiUrl;

const ensureRequiredAiConfig = ({ apiUrl, apiKey }) => {
  if (!apiUrl) throw new BadRequestError('AI_API_URL is required');
  if (!apiKey) throw new BadRequestError('AI_API_KEY is required');
};

const fetchJsonWithAuth = async (url, apiKey, init = {}) => {
  const response = await safeExternalFetch(url, {
    method: init.method || 'GET',
    body: init.body,
    timeoutMs: 10000,
    rejectRedirect: true,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...(init.headers || {}),
    },
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    await cancelResponseBodySafely(response);
    data = null;
  }

  return { response, data };
};

const parseWindowSize = (value, fallback = 20) => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(200, Math.max(5, parsed));
};

const extractModelIds = (payload) => {
  const candidateLists = [payload?.data, payload?.models, payload?.results];

  for (const list of candidateLists) {
    if (!Array.isArray(list)) continue;
    const ids = list
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          return String(item.id || item.model || item.name || '').trim();
        }
        return '';
      })
      .filter(Boolean);
    if (ids.length > 0) {
      return [...new Set(ids)];
    }
  }

  return [];
};

// 获取所有设置（敏感凭据统一脱敏，仅返回掩码与 hasSecret 标记）
app.get('/', async (c) => {
  setSettingsNoStoreHeaders(c);
  const repo = new SettingsRepository(c.env.DB, { env: c.env });
  const grouped = await repo.getAllGrouped();

  // 如果数据库为空，尝试从环境变量读取默认值（同样脱敏）
  if (!grouped) {
    const aiDefaults = {
      ai: {
        AI_API_KEY: c.env.AI_API_KEY || '',
        AI_API_URL: c.env.AI_API_URL || 'https://api.openai.com/v1',
        AI_MODELS: c.env.AI_MODELS || 'gpt-4o',
        AI_DYNAMIC_FALLBACK_ENABLED: c.env.AI_DYNAMIC_FALLBACK_ENABLED || 'false',
        AI_MODEL_HEALTH_WINDOW: c.env.AI_MODEL_HEALTH_WINDOW || '20',
      },
    };
    return c.json({ success: true, data: sanitizeGroupedSettings(aiDefaults) });
  }

  return c.json({ success: true, data: sanitizeGroupedSettings(grouped) });
});

// 批量更新或创建设置
app.post('/batch', zValidator('json', BatchSettingsSchema), async (c) => {
  const { settings } = c.req.valid('json');
  const repo = new SettingsRepository(c.env.DB, { env: c.env });

  const hasSubmittedAiApiUrl = settings.some((item) => item.key === AI_API_URL_KEY);
  const currentAiSettings = hasSubmittedAiApiUrl ? await readCurrentDbAiSettings(repo) : null;
  const currentEffectiveAiApiUrl = hasSubmittedAiApiUrl
    ? resolveCurrentEffectiveAiApiUrl(currentAiSettings, c.env)
    : null;

  const effectiveSettings = [];
  let touchedAiCategory = false;
  let mutatesOwnerOnlyAiSetting = false;
  const changedAiApiUrlItems = [];
  let submittedMaskedAiKeyPlaceholder = false;
  let submittedPlaintextAiKey = false;

  for (const item of settings) {
    assertSafeExternalUrlSettingIfApplicable(item.key, item.value);
    if (item.key === AI_API_URL_KEY) {
      const normalizedSubmittedUrl = normalizeAiApiUrl(item.value);
      if (normalizedSubmittedUrl === currentEffectiveAiApiUrl) {
        // 前端保存常规 AI 设置（如 AI_MODELS）时会连带提交未修改的 AI_API_URL 原值，
        // 归一化后与当前生效值完全相等时按“未变更跳过”语义处理，避免误触发 Owner 403
        continue;
      }
      changedAiApiUrlItems.push(item);
    }
    if (isSensitiveSettingKey(item.key) && String(item.value || '').trim() === MASKED_SECRET_PLACEHOLDER) {
      if (item.key === AI_API_KEY_KEY) {
        submittedMaskedAiKeyPlaceholder = true;
      }
      // 前端未修改脱敏占位符时跳过覆写，保留已持久化的真实密钥
      continue;
    }
    if (item.key === AI_API_KEY_KEY && String(item.value || '').trim()) {
      submittedPlaintextAiKey = true;
    }
    if (OWNER_ONLY_SETTING_KEYS.has(item.key)) {
      mutatesOwnerOnlyAiSetting = true;
    }
    const aiNormalized = validateAndNormalizeAiSetting(item.key, item.value, item.category);
    if (aiNormalized.isAiSetting || String(item.category || '').trim() === 'ai') {
      touchedAiCategory = true;
    }
    effectiveSettings.push({
      ...item,
      category: aiNormalized.category,
    });
  }

  // 高敏变更守卫：修改 AI_API_URL / AI_API_KEY 仅限系统主理人（Owner）
  if (mutatesOwnerOnlyAiSetting) {
    await assertActorIsOwner(
      c.env,
      c.get('user'),
      '仅系统主理人可修改 AI 服务地址（AI_API_URL）或密钥（AI_API_KEY）'
    );
  }

  // 源站变更同批重填凭证守卫：修改 AI_API_URL 跨源站时禁止复用 "********" 占位符
  if (changedAiApiUrlItems.length > 0 && submittedMaskedAiKeyPlaceholder && !submittedPlaintextAiKey) {
    const originChanged = changedAiApiUrlItems.some((urlItem) =>
      hasAiApiOriginChanged({
        previousDbApiUrl: currentAiSettings?.AI_API_URL,
        envApiUrl: c.env?.AI_API_URL,
        nextApiUrl: urlItem.value,
      })
    );
    if (originChanged) {
      throw new BadRequestError(
        '修改 AI 服务地址源站时必须重新填写新的 AI_API_KEY，不能复用脱敏密钥占位符'
      );
    }
  }

  const count = effectiveSettings.length > 0 ? await repo.batchUpsert(effectiveSettings) : 0;
  if (count > 0) {
    if (touchedAiCategory) {
      invalidateAIConfigCache(c.env.DB);
    }
    scheduleAuditEvent(c, {
      domain: 'settings',
      action: 'settings.batch_upsert',
      result: 'success',
      severity: 'high',
      targetType: 'setting',
      summary: `Updated ${count} settings`,
      metadata: { count, keys: effectiveSettings.map((item) => item?.key).filter(Boolean) },
    });
  }

  return c.json({ success: true, data: { count } });
});

// 单个更新
app.put('/:key', zValidator('json', UpdateSettingSchema), async (c) => {
  const keyParse = SettingKeyParamSchema.safeParse({ key: c.req.param('key') });
  if (!keyParse.success) {
    const issueMessage = keyParse.error?.issues?.[0]?.message || '无效的设置键格式';
    throw new BadRequestError(issueMessage);
  }
  const key = keyParse.data.key;
  const { value, category, description } = c.req.valid('json');

  assertSafeExternalUrlSettingIfApplicable(key, value);

  const isSensitive = isSensitiveSettingKey(key);
  const isUnchangedPlaceholder =
    isSensitive && String(value || '').trim() === MASKED_SECRET_PLACEHOLDER;

  const repo = new SettingsRepository(c.env.DB, { env: c.env });
  let isUnchangedAiApiUrl = false;
  if (key === AI_API_URL_KEY) {
    const currentAiSettings = await readCurrentDbAiSettings(repo);
    const currentEffectiveAiApiUrl = resolveCurrentEffectiveAiApiUrl(currentAiSettings, c.env);
    isUnchangedAiApiUrl = normalizeAiApiUrl(value) === currentEffectiveAiApiUrl;
  }
  const isUnchanged = isUnchangedPlaceholder || isUnchangedAiApiUrl;

  let effectiveCategory = category;
  let touchedAiCategory = String(category || '').trim() === 'ai';
  if (!isUnchanged) {
    if (OWNER_ONLY_SETTING_KEYS.has(key)) {
      await assertActorIsOwner(
        c.env,
        c.get('user'),
        '仅系统主理人可修改 AI 服务地址（AI_API_URL）或密钥（AI_API_KEY）'
      );
    }
    const aiNormalized = validateAndNormalizeAiSetting(key, value, category);
    effectiveCategory = aiNormalized.category;
    if (aiNormalized.isAiSetting) {
      touchedAiCategory = true;
    }
    await repo.upsert(key, { value, category: effectiveCategory, description });
    if (touchedAiCategory) {
      invalidateAIConfigCache(c.env.DB);
    }
    scheduleAuditEvent(c, {
      domain: 'settings',
      action: 'settings.update',
      result: 'success',
      severity: 'high',
      targetType: 'setting',
      targetId: key,
      target_label: key,
      summary: `Updated setting ${key}`,
      metadata: { category: effectiveCategory, description },
    });
  }

  const hasSecretValue = Boolean(String(value ?? '').trim());
  const safeResponseValue = isSensitive
    ? hasSecretValue
      ? MASKED_SECRET_PLACEHOLDER
      : ''
    : value;

  return c.json({
    success: true,
    data: {
      key,
      value: safeResponseValue,
      skipped: isUnchanged,
      ...(isSensitive ? { hasSecret: hasSecretValue } : {}),
    },
  });
});

app.post('/ai/models', zValidator('json', AiModelSchema), async (c) => {
  const body = c.req.valid('json');
  const apiUrl = normalizeApiBaseUrl(body.apiUrl);
  assertSafeExternalUrl(apiUrl);
  const { apiKey, usedStoredSecret } = await resolveEffectiveAiApiKey(c, body.apiKey, apiUrl);
  ensureRequiredAiConfig({ apiUrl, apiKey });

  const { response, data } = await fetchJsonWithAuth(`${apiUrl}/models`, apiKey, { method: 'GET' });

  if (!response.ok) {
    const message = formatSafeUpstreamError(
      'Fetch models failed',
      response.status,
      data?.error?.message
    );
    if (Number(response.status) >= 500) {
      throw new AppError(message, 502, 'UPSTREAM_ERROR');
    }
    throw new BadRequestError(message);
  }

  const models = extractModelIds(data);
  scheduleAuditEvent(c, {
    domain: 'settings',
    action: 'settings.ai_models_probe',
    result: 'success',
    severity: 'normal',
    targetType: 'setting',
    targetId: 'AI_API_URL',
    target_label: extractSafeOrigin(apiUrl) || 'AI_API_URL',
    summary: 'Probed AI models endpoint',
    metadata: {
      apiOrigin: extractSafeOrigin(apiUrl),
      usedStoredSecret,
      count: models.length,
    },
  });

  return c.json({
    success: true,
    data: {
      models,
      count: models.length,
    },
  });
});

app.post('/ai/test', zValidator('json', AiTestSchema), async (c) => {
  const body = c.req.valid('json');
  const apiUrl = normalizeApiBaseUrl(body.apiUrl);
  assertSafeExternalUrl(apiUrl);
  const { apiKey, usedStoredSecret } = await resolveEffectiveAiApiKey(c, body.apiKey, apiUrl);
  const model = String(body.model || '').trim();
  ensureRequiredAiConfig({ apiUrl, apiKey });

  const startedAt = Date.now();
  const modelListResult = await fetchJsonWithAuth(`${apiUrl}/models`, apiKey, { method: 'GET' });
  const modelListLatencyMs = Date.now() - startedAt;

  if (!modelListResult.response.ok) {
    const message = formatSafeUpstreamError(
      'Connectivity test failed on /models',
      modelListResult.response.status,
      modelListResult.data?.error?.message
    );
    if (Number(modelListResult.response.status) >= 500) {
      throw new AppError(message, 502, 'UPSTREAM_ERROR');
    }
    throw new BadRequestError(message);
  }

  const models = extractModelIds(modelListResult.data);
  const testedModel = model || models[0] || '';
  let completionOk = false;
  let completionLatencyMs = null;

  if (testedModel) {
    const completionStartedAt = Date.now();
    const completionResult = await fetchJsonWithAuth(`${apiUrl}/chat/completions`, apiKey, {
      method: 'POST',
      body: JSON.stringify({
        model: testedModel,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
      }),
    });
    completionLatencyMs = Date.now() - completionStartedAt;
    completionOk = completionResult.response.ok;
  }

  scheduleAuditEvent(c, {
    domain: 'settings',
    action: 'settings.ai_test_probe',
    result: 'success',
    severity: 'normal',
    targetType: 'setting',
    targetId: 'AI_API_URL',
    target_label: extractSafeOrigin(apiUrl) || 'AI_API_URL',
    summary: 'Tested AI connectivity',
    metadata: {
      apiOrigin: extractSafeOrigin(apiUrl),
      usedStoredSecret,
      testedModel: testedModel || null,
      completionEndpointOk: completionOk,
      modelsCount: models.length,
    },
  });

  return c.json({
    success: true,
    data: {
      ok: true,
      modelsEndpointOk: true,
      completionEndpointOk: completionOk,
      modelsCount: models.length,
      testedModel: testedModel || null,
      latencyMs: {
        models: modelListLatencyMs,
        completion: completionLatencyMs,
      },
    },
  });
});

app.get('/ai/health', async (c) => {
  const repo = new SettingsRepository(c.env.DB, { env: c.env });
  const ai =
    typeof repo.getByCategory === 'function'
      ? await repo.getByCategory('ai').catch(() => ({}))
      : ((await repo.getAllGrouped().catch(() => null))?.ai || {});

  const modelsFromQuery = parseModels(c.req.query('models') || '');
  const models =
    modelsFromQuery.length > 0
      ? modelsFromQuery
      : parseModels(ai.AI_MODELS || c.env.AI_MODELS || c.env.AI_MODEL || '');
  const enabled = parseBooleanFlag(
    ai.AI_DYNAMIC_FALLBACK_ENABLED ?? c.env.AI_DYNAMIC_FALLBACK_ENABLED,
    false
  );
  const windowSize = parseWindowSize(ai.AI_MODEL_HEALTH_WINDOW ?? c.env.AI_MODEL_HEALTH_WINDOW, 20);

  const snapshot = getModelHealthSnapshot({ models, windowSize });
  return c.json({
    success: true,
    data: {
      enabled,
      windowSize: snapshot.windowSize,
      models: snapshot.models,
    },
  });
});

export default app;
