import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  repoListByCategory: vi.fn(),
  repoGetAllGrouped: vi.fn(),
  repoUpsert: vi.fn(),
  repoBatchUpsert: vi.fn(),
  scheduleCacheScopeInvalidation: vi.fn(),
}));

vi.mock('../../../../../repositories/SettingsRepository.js', () => ({
  SettingsRepository: vi.fn(() => ({
    listByCategory: mocks.repoListByCategory,
    getAllGrouped: mocks.repoGetAllGrouped,
    upsert: mocks.repoUpsert,
    batchUpsert: mocks.repoBatchUpsert,
  })),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => await next(),
  scheduleCacheScopeInvalidation: mocks.scheduleCacheScopeInvalidation,
}));

const { default: featureFlagsApp } = await import('../feature-flags.js');

function createTestApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/manage/feature-flags', featureFlagsApp);
  return app;
}

const ENV = { DB: {} };
const CTX = { waitUntil: vi.fn() };

describe('feature-flags routes', () => {
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createTestApp();
  });

  describe('GET /', () => {
    it('returns empty array when no flags exist', async () => {
      mocks.repoListByCategory.mockResolvedValue([]);

      const res = await app.request('/api/manage/feature-flags', undefined, ENV, CTX);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data).toEqual([]);
    });

    it('returns flags from featureFlags category with persisted description and strips storage prefix', async () => {
      mocks.repoListByCategory.mockResolvedValue([
        {
          key: 'feature_flag:new-order-flow',
          value: 'true',
          category: 'featureFlags',
          description: 'New order pipeline',
        },
        {
          key: 'dark-mode',
          value: 'false',
          category: 'featureFlags',
          description: null,
        },
      ]);

      const res = await app.request('/api/manage/feature-flags', undefined, ENV, CTX);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data).toHaveLength(2);
      expect(json.data).toContainEqual({
        key: 'new-order-flow',
        enabled: true,
        description: 'New order pipeline',
      });
      expect(json.data).toContainEqual({ key: 'dark-mode', enabled: false, description: null });
    });

    it('handles empty featureFlags category', async () => {
      mocks.repoListByCategory.mockResolvedValue([]);

      const res = await app.request('/api/manage/feature-flags', undefined, ENV, CTX);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data).toEqual([]);
    });
  });

  describe('PATCH /:key', () => {
    it('toggles flag enabled state without overwriting existing description', async () => {
      mocks.repoUpsert.mockResolvedValue(undefined);

      const res = await app.request(
        '/api/manage/feature-flags/new-order-flow',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        },
        ENV,
        CTX
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data).toEqual({ key: 'new-order-flow', enabled: true, description: null });
      expect(mocks.repoUpsert).toHaveBeenCalledWith('feature_flag:new-order-flow', {
        value: 'true',
        category: 'featureFlags',
      });
      expect(mocks.scheduleCacheScopeInvalidation).toHaveBeenCalledWith(expect.anything(), [
        'http://localhost/api/manage/feature-flags',
      ]);
    });

    it('isolates feature flag storage keys with feature_flag: prefix to prevent overwriting AI_API_KEY', async () => {
      mocks.repoUpsert.mockResolvedValue(undefined);

      const res = await app.request(
        '/api/manage/feature-flags/AI_API_KEY',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(200);
      expect(mocks.repoUpsert).toHaveBeenCalledWith('feature_flag:AI_API_KEY', {
        value: 'true',
        category: 'featureFlags',
      });
    });

    it('updates description only', async () => {
      mocks.repoListByCategory.mockResolvedValue([
        {
          key: 'feature_flag:new-order-flow',
          value: 'true',
          category: 'featureFlags',
          description: 'Old description',
        },
      ]);
      mocks.repoUpsert.mockResolvedValue(undefined);

      const res = await app.request(
        '/api/manage/feature-flags/new-order-flow',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ description: 'New order flow' }),
        },
        ENV,
        CTX
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.description).toBe('New order flow');
      expect(mocks.repoUpsert).toHaveBeenCalledWith('feature_flag:new-order-flow', {
        value: 'true',
        category: 'featureFlags',
        description: 'New order flow',
      });
    });

    it('returns 400 when no fields provided', async () => {
      const res = await app.request(
        '/api/manage/feature-flags/test',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(400);
    });

    it('returns 404 when updating description of non-existent flag', async () => {
      mocks.repoListByCategory.mockResolvedValue([]);

      const res = await app.request(
        '/api/manage/feature-flags/unknown',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ description: 'test' }),
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(404);
    });
  });

  describe('POST /', () => {
    it('creates batch flags', async () => {
      mocks.repoBatchUpsert.mockResolvedValue(2);

      const res = await app.request(
        '/api/manage/feature-flags',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            flags: [
              { key: 'flag-a', enabled: true },
              { key: 'flag-b', enabled: false, description: 'Test flag' },
            ],
          }),
        },
        ENV,
        CTX
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.count).toBe(2);
      expect(mocks.repoBatchUpsert).toHaveBeenCalledWith([
        { key: 'feature_flag:flag-a', value: 'true', category: 'featureFlags', description: null },
        {
          key: 'feature_flag:flag-b',
          value: 'false',
          category: 'featureFlags',
          description: 'Test flag',
        },
      ]);
      expect(mocks.scheduleCacheScopeInvalidation).toHaveBeenCalledWith(expect.anything(), [
        'http://localhost/api/manage/feature-flags',
      ]);
    });

    it('returns 400 for invalid body', async () => {
      const res = await app.request(
        '/api/manage/feature-flags',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flags: 'not-an-array' }),
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(400);
    });

    it('returns 400 for missing required fields', async () => {
      const res = await app.request(
        '/api/manage/feature-flags',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flags: [{ key: 'test' }] }),
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(400);
    });
  });
});
