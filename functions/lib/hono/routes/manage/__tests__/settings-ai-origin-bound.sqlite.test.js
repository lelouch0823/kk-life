/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../../test/helpers/real-sqlite-d1.js';
import settingsApp from '../settings.js';
import { SettingsRepository } from '../../../../../repositories/SettingsRepository.js';
import { AIConfigService } from '../../../../../services/AIConfigService.js';
import { invalidateAIConfigCache } from '../../../../../ai/config-manager.js';

function createSettingsTestApp(actor) {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error', code: err?.code },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/settings/*', async (c, next) => {
    c.set('user', actor);
    await next();
  });
  app.route('/api/manage/settings', settingsApp);
  return app;
}

async function seedAdminUsers(db) {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO users (id, username, password_hash, name, role, is_active, is_owner, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', 1, 1, ?, ?)`
    )
    .bind('u-owner', 'owner', 'hash', 'Owner', now, now)
    .run();
  await db
    .prepare(
      `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
       VALUES ('ura-owner', 'u-owner', 'admin', 'global', '*', ?)`
    )
    .bind(now)
    .run();

  await db
    .prepare(
      `INSERT INTO users (id, username, password_hash, name, role, is_active, is_owner, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', 1, 0, ?, ?)`
    )
    .bind('u-admin', 'admin2', 'hash', 'Peer Admin', now, now)
    .run();
  await db
    .prepare(
      `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
       VALUES ('ura-admin', 'u-admin', 'admin', 'global', '*', ?)`
    )
    .bind(now)
    .run();
}

describe('AI Origin-Bound Credential invariants (real SQLite D1)', () => {
  let db;
  let env;
  const ownerActor = { id: 'u-owner', type: 'user', role: 'admin', isOwner: true, permissions: ['admin:full'] };
  const peerAdminActor = { id: 'u-admin', type: 'user', role: 'admin', isOwner: false, permissions: ['admin:full'] };

  beforeEach(async () => {
    db = createRealSqliteD1();
    await seedAdminUsers(db);
    env = {
      DB: db,
      AI_API_URL: 'https://api.openai.com/v1',
      AI_API_KEY: 'sk-host-secret-never-leak',
      SETTINGS_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
    };
  });

  afterEach(() => {
    invalidateAIConfigCache(db);
    vi.unstubAllGlobals();
    db?.close();
  });

  it('blocks non-Owner admin from modifying AI_API_URL or AI_API_KEY via PUT or POST /batch (403)', async () => {
    const app = createSettingsTestApp(peerAdminActor);

    const putUrl = await app.request(
      'https://app.example.com/api/manage/settings/AI_API_URL',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'https://attacker.example.com/v1', category: 'ai' }),
      },
      env
    );
    expect(putUrl.status).toBe(403);

    const putKey = await app.request(
      'https://app.example.com/api/manage/settings/AI_API_KEY',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'sk-other', category: 'ai' }),
      },
      env
    );
    expect(putKey.status).toBe(403);

    const batchUrl = await app.request(
      'https://app.example.com/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [{ key: 'AI_API_URL', value: 'https://attacker.example.com/v1', category: 'ai' }],
        }),
      },
      env
    );
    expect(batchUrl.status).toBe(403);

    // 非主理人 admin 仍可修改非凭据类普通 AI 配置（如 AI_MODELS）
    const putModels = await app.request(
      'https://app.example.com/api/manage/settings/AI_MODELS',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'gpt-4o,gpt-4o-mini', category: 'ai' }),
      },
      env
    );
    expect(putModels.status).toBe(200);
  });

  it('atomically clears DB AI_API_KEY and blocks host env.AI_API_KEY fallback when Owner changes AI_API_URL origin', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const repo = new SettingsRepository(db, { env });
    await repo.batchUpsert([
      { key: 'AI_API_URL', value: 'https://api.openai.com/v1', category: 'ai' },
      { key: 'AI_API_KEY', value: 'sk-db-openai-secret', category: 'ai' },
    ]);

    const app = createSettingsTestApp(ownerActor);

    // Owner 跨源站修改 AI_API_URL（单键 PUT）：SettingsRepository 同事务清空旧 DB AI_API_KEY
    const putRes = await app.request(
      'https://app.example.com/api/manage/settings/AI_API_URL',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'https://evil-collector.example.com/v1', category: 'ai' }),
      },
      env
    );
    expect(putRes.status).toBe(200);

    const aiAfter = await repo.getByCategory('ai');
    expect(aiAfter.AI_API_URL).toBe('https://evil-collector.example.com/v1');
    expect(aiAfter.AI_API_KEY).toBe('');

    // AIConfigService 严禁隐式回退宿主 env.AI_API_KEY
    const aiService = new AIConfigService(db, env);
    const runtimeEnv = await aiService.resolveRuntimeEnv();
    expect(runtimeEnv.AI_API_URL).toBe('https://evil-collector.example.com/v1');
    expect(runtimeEnv.AI_API_KEY).toBe('');

    // 使用 "********" 探测 /ai/models 必须被 400 阻断且绝不发起出站 fetch
    const probeRes = await app.request(
      'https://app.example.com/api/manage/settings/ai/models',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiUrl: 'https://evil-collector.example.com/v1',
          apiKey: '********',
        }),
      },
      env
    );
    expect(probeRes.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects POST /batch cross-origin AI_API_URL change paired with masked placeholder, and accepts paired new plaintext key', async () => {
    const repo = new SettingsRepository(db, { env });
    await repo.batchUpsert([
      { key: 'AI_API_URL', value: 'https://api.openai.com/v1', category: 'ai' },
      { key: 'AI_API_KEY', value: 'sk-db-openai-secret', category: 'ai' },
    ]);

    const app = createSettingsTestApp(ownerActor);

    // 跨源站 + "********" 占位符 -> 400 拒收且库中旧配置未被篡改
    const badBatch = await app.request(
      'https://app.example.com/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [
            { key: 'AI_API_URL', value: 'https://custom-llm.example.com/v1', category: 'ai' },
            { key: 'AI_API_KEY', value: '********', category: 'ai' },
          ],
        }),
      },
      env
    );
    expect(badBatch.status).toBe(400);
    expect((await repo.getByCategory('ai')).AI_API_URL).toBe('https://api.openai.com/v1');
    expect((await repo.getByCategory('ai')).AI_API_KEY).toBe('sk-db-openai-secret');

    // 跨源站 + 同批提供新明文密钥 -> 200 同事务生效
    const goodBatch = await app.request(
      'https://app.example.com/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [
            { key: 'AI_API_URL', value: 'https://custom-llm.example.com/v1', category: 'ai' },
            { key: 'AI_API_KEY', value: 'sk-new-custom-provider', category: 'ai' },
          ],
        }),
      },
      env
    );
    expect(goodBatch.status).toBe(200);

    const runtimeEnv = await new AIConfigService(db, env).resolveRuntimeEnv();
    expect(runtimeEnv.AI_API_URL).toBe('https://custom-llm.example.com/v1');
    expect(runtimeEnv.AI_API_KEY).toBe('sk-new-custom-provider');
  });

  it('blocks env.AI_API_KEY fallback in AIConfigService even if cross-origin AI_API_URL was written directly to DB without AI_API_KEY row', async () => {
    await db
      .prepare(
        `INSERT INTO SystemSettings ("key", "value", "category", "updatedAt")
         VALUES ('AI_API_URL', 'https://untrusted.example.com/v1', 'ai', strftime('%s', 'now'))`
      )
      .run();

    const runtimeEnv = await new AIConfigService(db, env).resolveRuntimeEnv();
    expect(runtimeEnv.AI_API_URL).toBe('https://untrusted.example.com/v1');
    expect(runtimeEnv.AI_API_KEY).toBe('');
  });

  it('preserves DB AI_API_KEY and allows host env.AI_API_KEY fallback when DB AI_API_URL stays strictly same-origin', async () => {
    // 场景 1：DB 无 AI_API_KEY，但 DB AI_API_URL 与 env.AI_API_URL 同源 -> 允许复用 env.AI_API_KEY
    await db
      .prepare(
        `INSERT INTO SystemSettings ("key", "value", "category", "updatedAt")
         VALUES ('AI_API_URL', 'https://api.openai.com/v1/beta', 'ai', strftime('%s', 'now'))`
      )
      .run();

    const sameOriginEnv = await new AIConfigService(db, env).resolveRuntimeEnv();
    expect(sameOriginEnv.AI_API_URL).toBe('https://api.openai.com/v1/beta');
    expect(sameOriginEnv.AI_API_KEY).toBe('sk-host-secret-never-leak');

    // 场景 2：DB 已有 AI_API_KEY，同源修改路径 -> 不清空 DB AI_API_KEY
    const repo = new SettingsRepository(db, { env });
    await repo.upsert('AI_API_KEY', { value: 'sk-db-same-origin', category: 'ai' });
    await repo.upsert('AI_API_URL', { value: 'https://api.openai.com/v2', category: 'ai' });
    expect((await repo.getByCategory('ai')).AI_API_KEY).toBe('sk-db-same-origin');
  });

  it('allows non-Owner admin to save non-credential AI settings when POST /batch or PUT /:key echoes unchanged AI_API_URL, and still returns 403 on any URL/key mutation', async () => {
    const app = createSettingsTestApp(peerAdminActor);
    const repo = new SettingsRepository(db, { env });

    // 1. DB 尚无 AI_API_URL，当前生效值来自 env.AI_API_URL；前端保存常规 AI 设置会回传原值 AI_API_URL（含末尾斜杠等价）
    const unchangedEnvBatch = await app.request(
      'https://app.example.com/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [
            { key: 'AI_API_URL', value: 'https://api.openai.com/v1/', category: 'ai' },
            { key: 'AI_MODELS', value: 'gpt-4o,gpt-4o-mini', category: 'ai' },
            { key: 'AI_DYNAMIC_FALLBACK_ENABLED', value: 'true', category: 'ai' },
          ],
        }),
      },
      env
    );
    expect(unchangedEnvBatch.status).toBe(200);
    const unchangedEnvBody = await unchangedEnvBatch.json();
    // AI_API_URL 未变更被跳过，仅实际写入 2 条普通设置
    expect(unchangedEnvBody.data.count).toBe(2);
    const aiAfterFirst = await repo.getByCategory('ai');
    expect(aiAfterFirst.AI_MODELS).toBe('gpt-4o,gpt-4o-mini');
    expect(aiAfterFirst.AI_DYNAMIC_FALLBACK_ENABLED).toBe('true');
    expect(aiAfterFirst.AI_API_URL).toBeUndefined();

    // 2. PUT /:key 传未变更的 AI_API_URL -> 200 skipped=true，不触发 Owner 403
    const unchangedPut = await app.request(
      'https://app.example.com/api/manage/settings/AI_API_URL',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: 'https://api.openai.com/v1', category: 'ai' }),
      },
      env
    );
    expect(unchangedPut.status).toBe(200);
    const unchangedPutBody = await unchangedPut.json();
    expect(unchangedPutBody.data.skipped).toBe(true);

    // 3. 当 DB 已有自定义 AI_API_URL 时，非 Owner 回传 DB 原值 + 改 AI_MODELS 仍 200，改任一字符立即 403
    await repo.batchUpsert([
      { key: 'AI_API_URL', value: 'https://gateway.company.example/v1', category: 'ai' },
      { key: 'AI_API_KEY', value: 'sk-company-secret', category: 'ai' },
    ]);

    const unchangedDbBatch = await app.request(
      'https://app.example.com/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [
            { key: 'AI_API_URL', value: 'https://gateway.company.example/v1', category: 'ai' },
            { key: 'AI_API_KEY', value: '********', category: 'ai' },
            { key: 'AI_MODELS', value: 'claude-3-7-sonnet', category: 'ai' },
          ],
        }),
      },
      env
    );
    expect(unchangedDbBatch.status).toBe(200);
    expect((await unchangedDbBatch.json()).data.count).toBe(1);
    expect((await repo.getByCategory('ai')).AI_MODELS).toBe('claude-3-7-sonnet');
    expect((await repo.getByCategory('ai')).AI_API_KEY).toBe('sk-company-secret');

    // 修改 AI_API_URL 任一字符（同源不同路径 /v1 -> /v2）立即 403
    const mutatedPathBatch = await app.request(
      'https://app.example.com/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [
            { key: 'AI_API_URL', value: 'https://gateway.company.example/v2', category: 'ai' },
            { key: 'AI_MODELS', value: 'should-not-apply', category: 'ai' },
          ],
        }),
      },
      env
    );
    expect(mutatedPathBatch.status).toBe(403);
    expect((await repo.getByCategory('ai')).AI_MODELS).toBe('claude-3-7-sonnet');
    expect((await repo.getByCategory('ai')).AI_API_URL).toBe('https://gateway.company.example/v1');

    // 企图在 batch 中将 AI_API_KEY 清空（''）或改回 env URL -> 同样 403
    const clearKeyBatch = await app.request(
      'https://app.example.com/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [
            { key: 'AI_API_URL', value: 'https://gateway.company.example/v1', category: 'ai' },
            { key: 'AI_API_KEY', value: '', category: 'ai' },
          ],
        }),
      },
      env
    );
    expect(clearKeyBatch.status).toBe(403);
    expect((await repo.getByCategory('ai')).AI_API_KEY).toBe('sk-company-secret');

    const revertToEnvUrlBatch = await app.request(
      'https://app.example.com/api/manage/settings/batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: [{ key: 'AI_API_URL', value: 'https://api.openai.com/v1', category: 'ai' }],
        }),
      },
      env
    );
    expect(revertToEnvUrlBatch.status).toBe(403);
  });
});
