/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import {
  LoginLockoutService,
  buildLockoutKey,
  checkLockout,
  recordLockoutFailure,
  clearLockoutFailures,
} from '../LoginLockoutService.js';
import {
  authorizePublicPasswordAttempt,
  recordPublicPasswordFailure,
  clearPublicPasswordFailures,
} from '../../api/utils/share-guard.js';
import { onRequestPost as galleryPost } from '../../api/gallery/[token].js';
import { onRequestPost as spacePost } from '../../api/space/[token].js';
import { hashPassword } from '../../api/utils/id.js';

function createMemoryKv() {
  const store = new Map();
  return {
    store,
    get: vi.fn(async (key, options) => {
      const value = store.get(key) ?? null;
      if (value === null) return null;
      if (options?.type === 'json') return JSON.parse(value);
      return value;
    }),
    put: vi.fn(async (key, value) => {
      store.set(key, String(value));
    }),
    delete: vi.fn(async (key) => {
      store.delete(key);
    }),
  };
}

describe('LoginLockoutService & public share anti-bruteforce (real SQLite D1)', () => {
  let db;
  let kv;

  beforeEach(() => {
    db = createRealSqliteD1();
    kv = createMemoryKv();
  });

  afterEach(() => {
    db?.close();
  });

  it('rejects non-object positional invocations with TypeError', async () => {
    await expect(checkLockout(kv, '1.2.3.4', 'alice')).rejects.toThrow(TypeError);
    await expect(recordLockoutFailure(kv, '1.2.3.4', 'alice')).rejects.toThrow(TypeError);
    await expect(clearLockoutFailures(kv, '1.2.3.4', 'alice')).rejects.toThrow(TypeError);
  });

  it('enforces D1 single-store invariant for read/write/clear without split-brain KV writes', async () => {
    const env = { DB: db, KV: kv };
    const service = new LoginLockoutService({ env });
    const ip = '198.51.100.10';
    const identifier = 'gallery:token-a';

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await service.recordFailure({ ip, identifier });
      expect(res).toEqual({ locked: false, remaining: 5 - attempt, retryAfter: 0 });
    }

    const fifth = await service.recordFailure({ ip, identifier });
    expect(fifth.locked).toBe(true);
    expect(fifth.remaining).toBe(0);
    expect(fifth.retryAfter).toBeGreaterThan(0);

    const checked = await service.check({ ip, identifier });
    expect(checked.locked).toBe(true);
    expect(checked.remaining).toBe(0);

    // D1 单写单读不变量：从未读写 KV 中的 login_lockout:* 键
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
    expect(kv.delete).not.toHaveBeenCalled();

    const row = await db
      .prepare('SELECT attempts, locked_until FROM login_lockouts WHERE lock_key = ?')
      .bind(buildLockoutKey(ip, identifier))
      .first();
    expect(row?.attempts).toBe(5);
    expect(Number(row?.locked_until)).toBeGreaterThan(Date.now());

    await service.clear({ ip, identifier });
    const afterClear = await service.check({ ip, identifier });
    expect(afterClear).toEqual({ locked: false, remaining: 5, retryAfter: 0 });
    expect(kv.delete).not.toHaveBeenCalled();
  });

  it('fails closed on transient D1 error instead of falling back to KV and bypassing lock', async () => {
    const brokenDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => {
            throw new Error('D1_ERROR: database is locked');
          },
        }),
      }),
    };
    const env = { DB: brokenDb, KV: kv };

    const checkRes = await checkLockout({ env, ip: '203.0.113.5', identifier: 'alice' });
    expect(checkRes.unavailable).toBe(true);
    expect(kv.get).not.toHaveBeenCalled();

    const recRes = await recordLockoutFailure({ env, ip: '203.0.113.5', identifier: 'alice' });
    expect(recRes.unavailable).toBe(true);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('locks share-guard after 5 failures in D1 and clears on success without writing lockout to KV', async () => {
    const env = { DB: db, KV: kv };
    const req = new Request('https://example.com/api/gallery/share-1', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.77' },
    });

    for (let i = 1; i <= 4; i += 1) {
      expect(await authorizePublicPasswordAttempt(env, req, 'gallery:share-1')).toBeNull();
      expect(await recordPublicPasswordFailure(env, req, 'gallery:share-1')).toBeNull();
    }

    // 第 5 次失败即刻触发 429 锁定
    const fifthFailureRes = await recordPublicPasswordFailure(env, req, 'gallery:share-1');
    expect(fifthFailureRes?.status).toBe(429);
    expect(Number(fifthFailureRes?.headers.get('Retry-After'))).toBeGreaterThan(0);

    // 锁定态下后续尝试在校验阶段直接返回 429
    const blockedRes = await authorizePublicPasswordAttempt(env, req, 'gallery:share-1');
    expect(blockedRes?.status).toBe(429);
    expect(Number(blockedRes?.headers.get('Retry-After'))).toBeGreaterThan(0);

    // KV 仅被 share_pw IP 预算使用，绝不落盘 login_lockout:* 键
    expect([...kv.store.keys()].some((k) => k.startsWith('login_lockout:'))).toBe(false);

    // 成功后清零：另测一令牌先失败 3 次再清零，确认 D1 行被清空
    for (let i = 1; i <= 3; i += 1) {
      expect(await recordPublicPasswordFailure(env, req, 'gallery:share-2')).toBeNull();
    }
    await clearPublicPasswordFailures(env, req, 'gallery:share-2');
    const rowAfterClear = await db
      .prepare('SELECT * FROM login_lockouts WHERE lock_key = ?')
      .bind(buildLockoutKey('198.51.100.77', 'gallery:share-2'))
      .first();
    expect(rowAfterClear).toBeNull();
  });

  it('enforces 5-attempt 429 lockout and success reset end-to-end on /api/gallery/:token and /api/space/:token', async () => {
    const now = Date.now();
    const pepper = 'test-pepper-secret-123456';
    const hashed = await hashPassword('correct-pass', pepper);

    await db
      .prepare(
        `INSERT INTO folders (id, name, description, parent_id, share_token, is_public, password, share_expires_at, is_deleted, created_at, updated_at)
         VALUES (?, ?, '', NULL, ?, 1, ?, NULL, 0, ?, ?)`
      )
      .bind('fld-lock-1', 'Locked Gallery', 'gal-lock-tok', hashed, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO spaces (id, name, description, template, share_token, is_public, password, expires_at, view_count, created_at, updated_at)
         VALUES (?, ?, '', 'gallery', ?, 1, ?, NULL, 0, ?, ?)`
      )
      .bind('spc-lock-1', 'Locked Space', 'spc-lock-tok', hashed, now, now)
      .run();

    const env = { DB: db, KV: kv, JWT_SECRET: pepper, PASSWORD_PEPPER: pepper };

    // 1. /api/gallery/:token: 4 次 401 -> 第 5 次 429 -> 第 6 次即便传正确密码仍 429
    for (let i = 1; i <= 4; i += 1) {
      const res = await galleryPost({
        env,
        params: { token: 'gal-lock-tok' },
        request: new Request('https://example.com/api/gallery/gal-lock-tok', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '198.51.100.88',
          },
          body: JSON.stringify({ password: `wrong-${i}` }),
        }),
      });
      expect(res.status).toBe(401);
    }

    const galleryFifth = await galleryPost({
      env,
      params: { token: 'gal-lock-tok' },
      request: new Request('https://example.com/api/gallery/gal-lock-tok', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '198.51.100.88',
        },
        body: JSON.stringify({ password: 'wrong-5' }),
      }),
    });
    expect(galleryFifth.status).toBe(429);

    const gallerySixthWithCorrect = await galleryPost({
      env,
      params: { token: 'gal-lock-tok' },
      request: new Request('https://example.com/api/gallery/gal-lock-tok', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '198.51.100.88',
        },
        body: JSON.stringify({ password: 'correct-pass' }),
      }),
    });
    expect(gallerySixthWithCorrect.status).toBe(429);

    // 2. /api/space/:token: 3 次错误 (401) -> 第 4 次正确 (200) 清零 D1 计数 -> 再次错误从 1 重新计
    for (let i = 1; i <= 3; i += 1) {
      const res = await spacePost({
        env,
        params: { token: 'spc-lock-tok' },
        request: new Request('https://example.com/api/space/spc-lock-tok', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': '198.51.100.99',
          },
          body: JSON.stringify({ password: `bad-${i}` }),
        }),
      });
      expect(res.status).toBe(401);
    }

    const spaceUnlock = await spacePost({
      env,
      params: { token: 'spc-lock-tok' },
      request: new Request('https://example.com/api/space/spc-lock-tok', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '198.51.100.99',
        },
        body: JSON.stringify({ password: 'correct-pass' }),
      }),
    });
    expect(spaceUnlock.status).toBe(200);

    const clearedRow = await db
      .prepare('SELECT * FROM login_lockouts WHERE lock_key = ?')
      .bind(buildLockoutKey('198.51.100.99', 'space:spc-lock-tok'))
      .first();
    expect(clearedRow).toBeNull();
  });
});
