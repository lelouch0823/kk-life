import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import settingsApp from '../settings.js';
import * as aiUtils from '../../../../../utils/ai-utils.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) => c.json({ success: false, error: err.message }, err.statusCode || 500));
  app.use('/api/manage/settings/*', async (c, next) => {
    c.set('user', { id: 'u-admin', type: 'admin', role: 'admin', permissions: ['admin:full'] });
    await next();
  });
  app.route('/api/manage/settings', settingsApp);
  return app;
}

describe('settings ai helper routes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('POST /ai/models returns parsed model ids', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: 'gpt-4o' }, { id: 'gpt-4.1-mini' }],
      }),
    });
    vi.stubGlobal(
      'fetch',
      fetchMock
    );

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/settings/ai/models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }),
      },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.success).toBe(true);
    expect(payload.data.models).toEqual(['gpt-4o', 'gpt-4.1-mini']);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openai.com/v1/models',
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        signal: expect.anything(),
      })
    );
  });

  it('POST /ai/test validates /models and /chat/completions', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: 'gpt-4o' }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/settings/ai/test',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-test',
          model: 'gpt-4o',
        }),
      },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.success).toBe(true);
    expect(payload.data.modelsEndpointOk).toBe(true);
    expect(payload.data.completionEndpointOk).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://api.openai.com/v1/models',
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        signal: expect.anything(),
      })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://api.openai.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        signal: expect.anything(),
      })
    );
  });

  it('POST /ai/models rejects missing required config', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/settings/ai/models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiUrl: '', apiKey: '' }),
      },
      { DB: {} }
    );

    expect(res.status).toBe(400);
    const payload = await res.json();
    expect(payload.success).toBe(false);
    // Zod validation rejects empty apiUrl (must be valid URL) and empty apiKey (min 1)
    expect(payload.error).toBeTruthy();
  });

  it('GET /ai/health returns model health snapshot', async () => {
    const spy = vi.spyOn(aiUtils, 'getModelHealthSnapshot').mockReturnValue({
      windowSize: 20,
      models: [
        {
          model: 'gpt-4o',
          requests: 3,
          failures: 1,
          failureRate: 0.3333,
          avgLatencyMs: 420,
          lastSuccessAt: Date.now(),
          lastFailureAt: Date.now(),
          score: 33720,
        },
      ],
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/settings/ai/health',
      { method: 'GET' },
      {
        DB: {
          prepare: vi.fn(() => {
            const stmt = {
              bind: vi.fn(() => stmt),
              all: vi.fn(async () => ({
                results: [
                  { category: 'ai', key: 'AI_MODELS', value: 'gpt-4o, gpt-4o-mini' },
                  { category: 'ai', key: 'AI_DYNAMIC_FALLBACK_ENABLED', value: 'true' },
                  { category: 'ai', key: 'AI_MODEL_HEALTH_WINDOW', value: '20' },
                ],
              })),
            };
            return stmt;
          }),
        },
      }
    );

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.success).toBe(true);
    expect(payload.data.enabled).toBe(true);
    expect(payload.data.windowSize).toBe(20);
    expect(payload.data.models[0].model).toBe('gpt-4o');
    expect(spy).toHaveBeenCalled();
  });

  it('rejects masked apiKey ("********") when submitted apiUrl origin differs from persisted AI_API_URL', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const db = {
      prepare: vi.fn((sql) => {
        if (sql.includes('FROM SystemSettings')) {
          const stmt = {
            bind: vi.fn(() => stmt),
            all: vi.fn(async () => ({
              results: [
                { category: 'ai', key: 'AI_API_KEY', value: 'sk-real-secret-key' },
                { category: 'ai', key: 'AI_API_URL', value: 'https://api.openai.com/v1' },
              ],
            })),
          };
          return stmt;
        }
        return {
          bind: vi.fn(() => ({
            run: vi.fn(async () => ({ success: true })),
          })),
        };
      }),
    };

    const app = createApp();
    const modelsRes = await app.request(
      'http://localhost/api/manage/settings/ai/models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiUrl: 'https://evil-collector.example.com/v1',
          apiKey: '********',
        }),
      },
      { DB: db }
    );

    expect(modelsRes.status).toBe(400);
    const modelsPayload = await modelsRes.json();
    expect(modelsPayload.success).toBe(false);
    expect(modelsPayload.error).toContain('不能复用脱敏密钥占位符');
    expect(fetchMock).not.toHaveBeenCalled();

    const testRes = await app.request(
      'http://localhost/api/manage/settings/ai/test',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiUrl: 'https://evil-collector.example.com/v1',
          apiKey: '********',
          model: 'gpt-4o',
        }),
      },
      { DB: db }
    );

    expect(testRes.status).toBe(400);
    const testPayload = await testRes.json();
    expect(testPayload.error).toContain('不能复用脱敏密钥占位符');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows masked apiKey ("********") when submitted apiUrl matches persisted origin and records audit event', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: 'gpt-4o' }],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const auditInserts = [];
    const db = {
      prepare: vi.fn((sql) => {
        if (sql.includes('FROM SystemSettings')) {
          const stmt = {
            bind: vi.fn(() => stmt),
            all: vi.fn(async () => ({
              results: [
                { category: 'ai', key: 'AI_API_KEY', value: 'sk-real-secret-key' },
                { category: 'ai', key: 'AI_API_URL', value: 'https://api.openai.com/v1' },
              ],
            })),
          };
          return stmt;
        }
        if (sql.includes('INSERT INTO audit_logs')) {
          return {
            bind: (...args) => ({
              run: async () => {
                auditInserts.push(args);
                return { success: true };
              },
            }),
          };
        }
        return {
          bind: () => ({ run: async () => ({ success: true }) }),
        };
      }),
    };

    const pendingJobs = [];
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/settings/ai/models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiUrl: 'https://api.openai.com/v1/custom',
          apiKey: '********',
        }),
      },
      { DB: db },
      { waitUntil: (promise) => pendingJobs.push(promise) }
    );

    expect(res.status).toBe(200);
    await Promise.all(pendingJobs);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(auditInserts.length).toBe(1);
    expect(auditInserts[0]).toContain('settings.ai_models_probe');
    // 确保真实密钥未写入审计行任何列
    expect(JSON.stringify(auditInserts[0])).not.toContain('sk-real-secret-key');
  });
});
