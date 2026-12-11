import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { BadRequestError } from '../../errors.js';
import { SettingsRepository } from '../../../../repositories/SettingsRepository.js';
import { parseModels, getModelHealthSnapshot } from '../../../../utils/ai-utils.js';
import { parseBooleanFlag } from '../../../../ai/config-schema.js';
import { requirePermission } from '../../middleware/auth.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { assertSafeExternalUrl, buildSafeExternalFetchOptions } from '../../_shared/url-security.js';
import {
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

const MASKED_SECRET_PLACEHOLDER = '********';
const SENSITIVE_SETTING_KEY_PATTERN =
  /(?:^|_)(?:api_?key|secret|token|password|private_?key|credential)$/i;

function isSensitiveSettingKey(key) {
  return SENSITIVE_SETTING_KEY_PATTERN.test(String(key || '').trim());
}

function isAiApiUrlKey(key) {
  return String(key || '').trim().toUpperCase() === 'AI_API_URL';
}

function assertSafeAiApiUrlIfApplicable(key, value) {
  if (!isAiApiUrlKey(key)) return;
  const normalized = normalizeApiBaseUrl(value);
  if (normalized) {
    assertSafeExternalUrl(normalized);
  }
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
  const normalized = normalizeApiBaseUrl(rawUrl);
  if (!normalized) return null;
  try {
    return new URL(normalized).origin;
  } catch {
    return null;
  }
}

async function resolveEffectiveAiApiKey(c, submittedApiKey, submittedApiUrl) {
  const trimmed = String(submittedApiKey || '').trim();
  if (trimmed && trimmed !== MASKED_SECRET_PLACEHOLDER) {
    return { apiKey: trimmed, usedStoredSecret: false };
  }
  if (trimmed === MASKED_SECRET_PLACEHOLDER) {
    let storedKey = '';
    let storedApiUrl = null;
    try {
      const repo = new SettingsRepository(c.env.DB);
      const grouped = await repo.getAllGrouped();
      storedKey = String(grouped?.ai?.AI_API_KEY || '').trim();
      storedApiUrl = normalizeApiBaseUrl(grouped?.ai?.AI_API_URL);
    } catch {
      // 回退到环境变量
    }

    const effectiveKey = storedKey || String(c.env?.AI_API_KEY || '').trim();
    if (!effectiveKey) {
      return { apiKey: '', usedStoredSecret: false };
    }

    // H-02：复用已持久化/环境变量中的脱敏密钥时，必须强制校验提交的 apiUrl 与已保存 AI_API_URL 同源，
    // 阻断通过提交 "********" + 外部域名将服务端明文 AI_API_KEY 外发窃取的攻击路径。
    const configuredApiUrl = storedApiUrl || normalizeApiBaseUrl(c.env?.AI_API_URL);
    const configuredOrigin = extractSafeOrigin(configuredApiUrl);
    const submittedOrigin = extractSafeOrigin(submittedApiUrl);
    if (!configuredOrigin || !submittedOrigin || submittedOrigin !== configuredOrigin) {
      throw new BadRequestError(
        '修改 AI 服务地址后不能复用脱敏密钥占位符，请重新填写完整的 AI_API_KEY'
      );
    }

    return { apiKey: effectiveKey, usedStoredSecret: true };
  }
  return { apiKey: '', usedStoredSecret: false };
}

function setSettingsNoStoreHeaders(c) {
  c.header('Cache-Control', 'private, no-store, max-age=0');
  c.header('Vary', 'Authorization, Cookie');
}

const normalizeApiBaseUrl = (rawUrl = '') => {
  const trimmed = String(rawUrl || '')
    .trim()
    .replace(/\/+$/, '');
  if (!trimmed) return null;
  return trimmed;
};

const ensureRequiredAiConfig = ({ apiUrl, apiKey }) => {
  if (!apiUrl) throw new BadRequestError('AI_API_URL is required');
  if (!apiKey) throw new BadRequestError('AI_API_KEY is required');
};

const fetchJsonWithAuth = async (url, apiKey, init = {}) => {
  const response = await fetch(url, {
    ...buildSafeExternalFetchOptions({ timeoutMs: 10000, ...init }),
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
  const repo = new SettingsRepository(c.env.DB);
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

  const effectiveSettings = [];
  for (const item of settings) {
    assertSafeAiApiUrlIfApplicable(item.key, item.value);
    if (isSensitiveSettingKey(item.key) && String(item.value || '').trim() === MASKED_SECRET_PLACEHOLDER) {
      // 前端未修改脱敏占位符时跳过覆写，保留已持久化的真实密钥
      continue;
    }
    effectiveSettings.push(item);
  }

  const repo = new SettingsRepository(c.env.DB);
  const count = effectiveSettings.length > 0 ? await repo.batchUpsert(effectiveSettings) : 0;
  scheduleAuditEvent(c, {
    domain: 'settings',
    action: 'settings.batch_upsert',
    result: 'success',
    severity: 'high',
    targetType: 'setting',
    summary: `Updated ${count} settings`,
    metadata: { count, keys: effectiveSettings.map((item) => item?.key).filter(Boolean) },
  });

  return c.json({ success: true, data: { count } });
});

// 单个更新
app.put('/:key', zValidator('json', UpdateSettingSchema), async (c) => {
  const key = c.req.param('key');
  const { value, category, description } = c.req.valid('json');

  assertSafeAiApiUrlIfApplicable(key, value);

  const isSensitive = isSensitiveSettingKey(key);
  const isUnchangedPlaceholder =
    isSensitive && String(value || '').trim() === MASKED_SECRET_PLACEHOLDER;

  if (!isUnchangedPlaceholder) {
    const repo = new SettingsRepository(c.env.DB);
    await repo.upsert(key, { value, category, description });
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
    metadata: { category, description },
  });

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
    throw new BadRequestError(
      data?.error?.message || `Fetch models failed: HTTP ${response.status}`
    );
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
    throw new BadRequestError(
      modelListResult.data?.error?.message ||
        `Connectivity test failed on /models: HTTP ${modelListResult.response.status}`
    );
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
  const repo = new SettingsRepository(c.env.DB);
  const grouped = await repo.getAllGrouped().catch(() => null);
  const ai = grouped?.ai || {};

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
