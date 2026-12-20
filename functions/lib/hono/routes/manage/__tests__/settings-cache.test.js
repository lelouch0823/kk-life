import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  repoGetAllGrouped: vi.fn(),
  repoBatchUpsert: vi.fn(),
  repoUpsert: vi.fn(),
}));

vi.mock('../../../../../repositories/SettingsRepository.js', () => ({
  SettingsRepository: vi.fn(() => ({
    getAllGrouped: mocks.repoGetAllGrouped,
    batchUpsert: mocks.repoBatchUpsert,
    upsert: mocks.repoUpsert,
  })),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../../_shared/audit-helpers.js', () => ({
  scheduleAuditEvent: vi.fn(),
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => next(),
}));

const { default: settingsApp } = await import('../settings.js');

function createApp(user = { id: 'u-owner', type: 'user', role: 'admin', isOwner: true, permissions: ['admin:full'] }) {
  const app = new Hono();
  app.onError((err, c) =>
    c.json({ success: false, error: err?.message || 'Internal Error' }, Number(err?.statusCode || 500))
  );
  app.use('/api/manage/settings/*', async (c, next) => {
    c.set('user', user);
    await next();
  });
  app.route('/api/manage/settings', settingsApp);
  return app;
}

describe('manage settings cache policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.repoGetAllGrouped.mockResolvedValue({
      ai: {
        AI_API_KEY: 'sk-secret',
        AI_API_URL: 'https://api.openai.com/v1',
      },
    });
    mocks.repoBatchUpsert.mockResolvedValue(1);
    mocks.repoUpsert.mockResolvedValue(undefined);
  });

  it('does not allow secret-bearing settings responses to be cached publicly and masks AI_API_KEY', async () => {
    const app = createApp();

    const res = await app.request('http://localhost/api/manage/settings', {}, { DB: {} });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toMatch(/no-store/);
    expect(res.headers.get('Cache-Control')).not.toMatch(/public/);
    expect(body.data.ai.AI_API_KEY).toBe('********');
    expect(body.data.ai.AI_API_KEY).not.toContain('sk-secret');
    expect(body.data.ai.hasSecret).toBe(true);
  });

  it('masks env fallback AI_API_KEY when DB settings are empty', async () => {
    mocks.repoGetAllGrouped.mockResolvedValueOnce(null);
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/settings',
      {},
      { DB: {}, AI_API_KEY: 'sk-env-secret' }
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.ai.AI_API_KEY).toBe('********');
    expect(body.data.ai.hasSecret).toBe(true);
  });

  it('blocks private AI_API_URL on POST /batch and PUT /:key (SSRF protection) and preserves masked secrets', async () => {
    const app = createApp();

    const badBatch = await app.request(
      'http://localhost/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [{ key: 'AI_API_URL', value: 'http://127.0.0.1:8080/v1', category: 'ai' }],
        }),
      },
      { DB: {} }
    );
    expect(badBatch.status).toBe(400);
    expect(mocks.repoBatchUpsert).not.toHaveBeenCalled();

    const badSingle = await app.request(
      'http://localhost/api/manage/settings/AI_API_URL',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'http://169.254.169.254/latest', category: 'ai' }),
      },
      { DB: {} }
    );
    expect(badSingle.status).toBe(400);
    expect(mocks.repoUpsert).not.toHaveBeenCalled();

    // 当 AI_API_URL 与当前生效值一致且 AI_API_KEY 为占位符时，双双按“未变更跳过”处理
    const noopBatch = await app.request(
      'http://localhost/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [
            { key: 'AI_API_URL', value: 'https://api.openai.com/v1', category: 'ai' },
            { key: 'AI_API_KEY', value: '********', category: 'ai' },
          ],
        }),
      },
      { DB: {} }
    );
    expect(noopBatch.status).toBe(200);
    expect(mocks.repoBatchUpsert).not.toHaveBeenCalled();

    // 当同源修改 AI_API_URL 路径且 AI_API_KEY 为占位符时，仅写入变更的 URL、保留原脱敏密钥
    const keepSecretBatch = await app.request(
      'http://localhost/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [
            { key: 'AI_API_URL', value: 'https://api.openai.com/v2', category: 'ai' },
            { key: 'AI_API_KEY', value: '********', category: 'ai' },
          ],
        }),
      },
      { DB: {} }
    );
    expect(keepSecretBatch.status).toBe(200);
    expect(mocks.repoBatchUpsert).toHaveBeenCalledWith([
      { key: 'AI_API_URL', value: 'https://api.openai.com/v2', category: 'ai' },
    ]);
  });
});
