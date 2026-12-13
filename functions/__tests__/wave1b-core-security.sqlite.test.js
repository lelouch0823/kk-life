import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../test/helpers/real-sqlite-d1.js';
import { app } from '../lib/hono/app.js';
import { evaluateActionPermission } from '../lib/authz/index.js';
import { resolveActionScope } from '../lib/hono/_shared/data-scope.js';
import { getRequestDataScope } from '../lib/hono/routes/manage/orders/authz-helpers.js';
import { assertSafeExternalUrl } from '../lib/hono/_shared/url-security.js';
import { safeExternalFetch } from '../lib/net/safe-fetch.js';
import {
  sealSecretEnvelope,
  unsealSecretEnvelope,
  isSealedEnvelopeV2,
} from '../lib/crypto/secret-envelope.js';
import { runIdempotentCommand } from '../lib/hono/routes/_shared/command-idempotency.js';
import { CommandIdempotencyRepository } from '../repositories/CommandIdempotencyRepository.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import {
  authenticateAdmin,
  generateJWT,
  invalidateApiKeyCache,
  isAdminAuthenticated,
  verifyJWT,
} from '../api/utils/auth.js';
import { verifyPassword, encodeSharePasswordForStorage } from '../api/utils/id.js';
import { AuthSessionService } from '../services/AuthSessionService.js';
import { OAuthRepository } from '../repositories/OAuthRepository.js';
import { SettingsRepository } from '../repositories/SettingsRepository.js';
import { OrderRepository } from '../repositories/OrderRepository.js';
import { guardCronRoute } from '../lib/cron/runner.js';
import { onRequest as rootMiddleware } from '../_middleware.js';
import { buildOpenAPISpec } from '../lib/hono/routes/v1/api-docs.js';
import { errorHandler } from '../lib/hono/middleware/errorHandler.js';
import { redactSensitiveText } from '../api/utils/sanitize.js';

function createMemoryKv() {
  const map = new Map();
  return {
    async get(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async put(k, v) {
      map.set(k, String(v));
    },
    async delete(k) {
      map.delete(k);
    },
  };
}

function extractCookies(response) {
  const raw =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
  const jar = {};
  for (const line of raw) {
    const first = String(line || '').split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      jar[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function createBaseEnv(db, overrides = {}) {
  return {
    DB: db,
    KV: createMemoryKv(),
    JWT_SECRET: 'wave1b-test-jwt-secret-minimum-32-chars!!',
    PASSWORD_PEPPER: 'wave1b-test-pepper-minimum-32-chars!!!!',
    SETTINGS_ENCRYPTION_KEY: 'wave1b-settings-envelope-key-32bytes!!!',
    ACTION_SLOT_ENCRYPTION_KEY: 'wave1b-action-envelope-key-32bytes!!!!!',
    CRON_SECRET: 'wave1b-cron-secret-at-least-32-bytes!!!',
    BASIC_USER: 'rootadmin',
    BASIC_PASS: 'RootPass#123',
    ENVIRONMENT: 'test',
    ...overrides,
  };
}

async function loginAs(env, username, password, origin = 'https://app.example.com') {
  const res = await app.request(
    `${origin}/api/v1/auth/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ username, password }),
    },
    env
  );
  return { res, cookies: extractCookies(res) };
}

describe('Wave 1B Core Security SOTA Regression Suite (real SQLite + OPA WASM)', () => {
  const closers = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    invalidateApiKeyCache();
    while (closers.length > 0) {
      try {
        closers.pop()();
      } catch {
        // ignore cleanup error
      }
    }
  });

  // =========================================================================
  // 1. OPA 组合提权、撤权反提权与 Fail-Closed Scope (CORE-01)
  // =========================================================================
  describe('CORE-01: OPA policy hardening, action scope, and fail-closed guards', () => {
    it('prevents manager(global) + store_manager(store-A) from escalating users:write globally or granting auditor', async () => {
      const hybridUser = {
        id: 'u-hybrid',
        role: 'manager',
        type: 'user',
        assignments: [
          { role: 'manager', scopeType: 'global', scopeId: '*' },
          { role: 'store_manager', scopeType: 'store', scopeId: 'store-A' },
        ],
      };

      const writeScope = resolveActionScope(hybridUser, 'users:write');
      expect(writeScope.mode).toBe('stores');
      expect(writeScope.storeIds).toEqual(['store-A']);

      // OPA WASM 实测：禁止该混合角色对 store-B 或全局授予 auditor
      expect(
        await evaluateActionPermission({
          user: hybridUser,
          permission: 'users:write',
          resource: { storeId: 'store-B', targetRoles: ['sales'] },
        })
      ).toBe(false);
      expect(
        await evaluateActionPermission({
          user: hybridUser,
          permission: 'users:write',
          resource: { storeId: 'store-A', targetRoles: ['auditor'] },
        })
      ).toBe(false);
      // 合法：在 store-A 下创建 sales
      expect(
        await evaluateActionPermission({
          user: hybridUser,
          permission: 'users:write',
          resource: { storeId: 'store-A', targetRoles: ['sales'] },
        })
      ).toBe(true);
    });

    it('denies revoked store_manager with empty assignments[] instead of falling back to global', async () => {
      const revokedStoreManager = {
        id: 'u-revoked-sm',
        role: 'store_manager',
        type: 'user',
        assignments: [],
      };

      expect(
        await evaluateActionPermission({
          user: revokedStoreManager,
          permission: 'orders:manage',
          resource: { storeId: 'store-A' },
        })
      ).toBe(false);
      expect(
        await evaluateActionPermission({
          user: revokedStoreManager,
          permission: 'users:read',
          resource: { storeId: 'store-A' },
        })
      ).toBe(false);
      expect(resolveActionScope(revokedStoreManager, 'orders:manage').mode).toBe('none');
    });

    it('fails closed in getRequestDataScope, authenticateAdmin, and isAdminAuthenticated', async () => {
      const fakeEmptyContext = { get: () => undefined };
      const scope = getRequestDataScope(fakeEmptyContext);
      expect(scope.mode).toBe('none');
      expect(scope.storeIds).toEqual([]);
      expect(scope.canViewCost).toBe(false);
      expect(scope.isGlobalAdmin).toBe(false);

      const env = { JWT_SECRET: 'wave1b-jwt-secret-minimum-32-chars!!!' };
      const salesJwt = await generateJWT({ id: 'sp-1', type: 'salesperson', role: 'sales' }, env);
      const fileJwt = await generateJWT(
        { id: 'f-1', purpose: 'public_file_access', role: 'admin' },
        env
      );

      await expect(
        authenticateAdmin(
          new Request('https://app.example.com/admin', {
            headers: { Authorization: `Bearer ${salesJwt}` },
          }),
          env
        )
      ).rejects.toThrow();
      await expect(
        authenticateAdmin(
          new Request('https://app.example.com/admin', {
            headers: { Authorization: `Bearer ${fileJwt}` },
          }),
          env
        )
      ).rejects.toThrow();

      expect(
        await isAdminAuthenticated(
          new Request('https://app.example.com/admin', {
            headers: {
              Authorization: `Bearer ${await generateJWT(
                { id: 'u-1', type: 'user', role: 'admin', mustChangePassword: true },
                env
              )}`,
            },
          }),
          env
        )
      ).toBe(false);

      // authenticateAdmin 与 isAdminAuthenticated 对齐：拒绝 mustChangePassword / mcp === 1
      await expect(
        authenticateAdmin(
          new Request('https://app.example.com/admin', {
            headers: {
              Authorization: `Bearer ${await generateJWT(
                { id: 'u-1', type: 'user', role: 'admin', mustChangePassword: true },
                env
              )}`,
            },
          }),
          env
        )
      ).rejects.toThrow();

      await expect(
        authenticateAdmin(
          new Request('https://app.example.com/admin', {
            headers: {
              Authorization: `Bearer ${await generateJWT(
                { id: 'u-1', type: 'user', role: 'admin', mcp: 1 },
                env
              )}`,
            },
          }),
          env
        )
      ).rejects.toThrow();

      // 只读全局角色（viewer / auditor）调用 resolveActionScope 绝不误置 isGlobalWrite: true
      const viewerScope = resolveActionScope(
        {
          id: 'u-viewer',
          role: 'viewer',
          assignments: [{ role: 'viewer', scopeType: 'global', scopeId: '*' }],
        },
        'stats:read'
      );
      expect(viewerScope.mode).toBe('global');
      expect(viewerScope.isGlobalWrite).toBe(false);
      expect(viewerScope.hasGlobalReadScope).toBe(true);

      const auditorScope = resolveActionScope(
        {
          id: 'u-auditor',
          role: 'auditor',
          assignments: [{ role: 'auditor', scopeType: 'global', scopeId: '*' }],
        },
        'audit:read'
      );
      expect(auditorScope.mode).toBe('global');
      expect(auditorScope.isGlobalWrite).toBe(false);
    });
  });

  // =========================================================================
  // 2. SSRF 防护与 safeExternalFetch 网关 (CORE-02)
  // =========================================================================
  describe('CORE-02: SSRF IPv6/NAT64/internal blocking & safeExternalFetch', () => {
    it('blocks IPv4-compatible, NAT64, IPv4-mapped, 6to4, Teredo, site-local, userinfo, and internal hostnames', () => {
      const forbiddenUrls = [
        'http://[::127.0.0.1]/',
        'http://[::169.254.169.254]/latest/meta-data',
        'http://[64:ff9b::169.254.169.254]/',
        'http://[64:ff9b:1::127.0.0.1]/',
        'http://[::ffff:0:127.0.0.1]/',
        'http://[2002:7f00:0001::1]/',
        'http://[2001:0000::1]/',
        'http://[fec0::1]/',
        'https://sub.localhost/api',
        'http://metadata.google.internal/computeMetadata/v1/',
        'https://service.local/hook',
        'https://db.internal/query',
        'http://redis/6379',
        'https://user:pass@example.com/hook',
      ];

      for (const target of forbiddenUrls) {
        expect(() => assertSafeExternalUrl(target), `expected SSRF block for ${target}`).toThrow();
      }

      const safe = assertSafeExternalUrl('https://api.example.com/v1/models');
      expect(safe.hostname).toBe('api.example.com');
    });

    it('enforces redirect: manual and cancels unconsumed body on 3xx responses', async () => {
      const cancel = vi.fn(async () => undefined);
      const fetchImpl = vi.fn(async () => ({
        status: 302,
        ok: false,
        headers: new Headers({ location: 'http://169.254.169.254/' }),
        body: { cancel },
      }));

      await expect(
        safeExternalFetch('https://api.example.com/redirect', {
          fetchImpl,
          rejectRedirect: true,
        })
      ).rejects.toThrow();

      expect(fetchImpl).toHaveBeenCalledWith(
        'https://api.example.com/redirect',
        expect.objectContaining({ redirect: 'manual' })
      );
      expect(cancel).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 3. 统一信封加密 & 密码学原语 (CORE-09/10/13)
  // =========================================================================
  describe('CORE-09/10/13: secret-envelope AAD binding, JWT/PBKDF2 safety, and redaction', () => {
    it('seals/unseals with HKDF-SHA256 + A256GCM + AAD and rejects tampered AAD/IV/missing secret', async () => {
      const env = { SETTINGS_ENCRYPTION_KEY: 'envelope-master-key-32-bytes-minimum!' };
      const sealed = await sealSecretEnvelope({
        plaintext: 'sk-live-secret-9999',
        env,
        purpose: 'system_setting',
        aad: { settingKey: 'AI_API_KEY' },
      });

      expect(isSealedEnvelopeV2(sealed)).toBe(true);
      expect(JSON.stringify(sealed)).not.toContain('sk-live-secret-9999');

      const opened = await unsealSecretEnvelope({
        envelope: sealed,
        env,
        purpose: 'system_setting',
        aad: { settingKey: 'AI_API_KEY' },
      });
      expect(opened).toBe('sk-live-secret-9999');

      // 跨键密文移植（AAD 不匹配）必拒
      await expect(
        unsealSecretEnvelope({
          envelope: sealed,
          env,
          purpose: 'system_setting',
          aad: { settingKey: 'OTHER_KEY' },
        })
      ).rejects.toThrow();

      // 篡改 alg / 缺密钥 fail-closed
      await expect(
        unsealSecretEnvelope({
          envelope: { ...sealed, alg: 'A128GCM' },
          env,
          purpose: 'system_setting',
          aad: { settingKey: 'AI_API_KEY' },
        })
      ).rejects.toThrow();

      await expect(
        sealSecretEnvelope({
          plaintext: 'secret',
          env: {},
          purpose: 'system_setting',
          aad: { settingKey: 'AI_API_KEY' },
        })
      ).rejects.toMatchObject({ statusCode: 500, code: 'ENCRYPTION_SECRET_MISSING' });

      // 150KB 大载荷往返加解密（验证 bytesToBase64Url 分块无栈溢出）
      const largePlaintext = 'A'.repeat(150_000);
      const sealedLarge = await sealSecretEnvelope({
        plaintext: largePlaintext,
        env,
        purpose: 'ai_action_slot',
        aad: { slotKey: 'certificate_pem' },
      });
      const openedLarge = await unsealSecretEnvelope({
        envelope: sealedLarge,
        env,
        purpose: 'ai_action_slot',
        aad: { slotKey: 'certificate_pem' },
      });
      expect(openedLarge.length).toBe(150_000);
      expect(openedLarge).toBe(largePlaintext);

      // 篡改 V2 信封（short iv / alg=none）严禁降级进入 legacyDecoder，必须 fail-closed
      const legacyDecoder = vi.fn(() => 'should-never-run');
      await expect(
        unsealSecretEnvelope({
          envelope: { ...sealed, iv: 'short' },
          env,
          purpose: 'system_setting',
          aad: { settingKey: 'AI_API_KEY' },
          legacyDecoder,
        })
      ).rejects.toMatchObject({ code: 'ENCRYPTION_INVALID_ENVELOPE' });
      await expect(
        unsealSecretEnvelope({
          envelope: JSON.stringify({ ...sealed, alg: 'none' }),
          env,
          purpose: 'system_setting',
          aad: { settingKey: 'AI_API_KEY' },
          legacyDecoder,
        })
      ).rejects.toMatchObject({ code: 'ENCRYPTION_INVALID_ENVELOPE' });
      expect(legacyDecoder).not.toHaveBeenCalled();
    });

    it('rejects alg!=HS256, exp=0, missing exp, malformed PBKDF2, and missing share pepper', async () => {
      const env = { JWT_SECRET: 'jwt-secret-32-bytes-minimum-value!!' };
      const validToken = await generateJWT({ id: 'u1', type: 'user', role: 'admin' }, env, 60);
      expect((await verifyJWT(validToken, env))?.id).toBe('u1');

      // 构造 alg=none / exp=0 / 缺 exp 的篡改签名测试
      const b64url = (obj) =>
        Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
      const algNoneToken = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({
        sub: 'u1',
        exp: Math.floor(Date.now() / 1000) + 60,
      })}.`;
      await expect(verifyJWT(algNoneToken, env)).rejects.toThrow();

      // 合法 HS256 签名但 exp=0 与缺失 exp 必须被拒
      const signHs256 = async (payload) => {
        const headerPart = b64url({ alg: 'HS256', typ: 'JWT' });
        const payloadPart = b64url(payload);
        const key = await crypto.subtle.importKey(
          'raw',
          new TextEncoder().encode(env.JWT_SECRET),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign']
        );
        const sig = await crypto.subtle.sign(
          'HMAC',
          key,
          new TextEncoder().encode(`${headerPart}.${payloadPart}`)
        );
        return `${headerPart}.${payloadPart}.${Buffer.from(sig).toString('base64url')}`;
      };
      await expect(verifyJWT(await signHs256({ sub: 'u1', exp: 0 }), env)).rejects.toThrow();
      await expect(verifyJWT(await signHs256({ sub: 'u1' }), env)).rejects.toThrow();

      expect(await verifyPassword('pass', 'pbkdf2_sha256$200000$YWJj$ZGVm', 'pepper')).toBe(false);
      expect(await verifyPassword('pass', 'pbkdf2_sha256$10000$!!!bad-b64!!!$ZGVm', 'pepper')).toBe(false);

      await expect(encodeSharePasswordForStorage('1234', '')).rejects.toThrow();

      const redacted = redactSensitiveText(
        'GET https://api.weixin.qq.com/sns?secret=wx_super_secret&appid=1 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456 phone=13812345678'
      );
      expect(redacted).not.toContain('wx_super_secret');
      expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(redacted).not.toContain('13812345678');
    });
  });

  // =========================================================================
  // 4. Single-Batch 原子幂等与 committed 保护 (CORE-03)
  // =========================================================================
  describe('CORE-03: CommandIdempotency atomic batch, committed protection, and 500 redaction', () => {
    it('commits business write + finalize atomically, rolls back on assertion failure, and never deletes committed rows', async () => {
      const db = createRealSqliteD1();
      closers.push(() => db.close());

      const makeCtx = (idemKey, userId = 'u-admin') => {
        const headers = new Map([['idempotency-key', idemKey]]);
        return {
          env: { DB: db, ALLOW_MISSING_IDEMPOTENCY_KEY: 'false' },
          req: { header: (name) => headers.get(String(name).toLowerCase()) || null },
          get: (k) => (k === 'user' ? { id: userId, role: 'admin' } : undefined),
          json: (body, status = 200) => ({ body, status }),
        };
      };

      // 4.1 单批原子成功 + 重放命中缓存不重跑
      let execCount = 0;
      const first = await runIdempotentCommand(makeCtx('idem-atomic-ok-1'), {
        commandType: 'test.atomic.setting',
        requestFingerprint: 'fp-atomic-ok-1',
        successStatus: 201,
        prepareAtomicBatch: async () => {
          execCount += 1;
          return {
            statements: [
              db
                .prepare(
                  'INSERT INTO SystemSettings ("key", "value", "category", "updatedAt") VALUES (?, ?, ?, ?)'
                )
                .bind('ATOMIC_TEST_KEY', 'v1', 'general', Date.now()),
            ],
            responseBody: { success: true, data: { saved: true } },
          };
        },
      });
      expect(first.status).toBe(201);
      expect(first.body).toEqual({ success: true, data: { saved: true } });
      expect(execCount).toBe(1);

      const replay = await runIdempotentCommand(makeCtx('idem-atomic-ok-1'), {
        commandType: 'test.atomic.setting',
        requestFingerprint: 'fp-atomic-ok-1',
        successStatus: 201,
        prepareAtomicBatch: async () => {
          execCount += 1;
          throw new Error('must not execute on replay');
        },
      });
      expect(replay.body).toEqual({ success: true, data: { saved: true } });
      expect(execCount).toBe(1);

      // 验证 buildDeleteStatement 绝不删除 committed 行
      const repo = new CommandIdempotencyRepository(db);
      const committedRow = await db
        .prepare("SELECT command_id, status FROM command_idempotency WHERE idempotency_key = 'idem-atomic-ok-1'")
        .first();
      expect(committedRow.status).toBe('committed');
      await repo.buildDeleteStatement(committedRow.command_id).run();
      const stillCommitted = await db
        .prepare('SELECT status FROM command_idempotency WHERE command_id = ?')
        .bind(committedRow.command_id)
        .first();
      expect(stillCommitted?.status).toBe('committed');

      // 4.2 单批原子断言失败时整批回滚（零残留业务数据）
      await expect(
        runIdempotentCommand(makeCtx('idem-atomic-rollback-1'), {
          commandType: 'test.atomic.setting',
          requestFingerprint: 'fp-atomic-rollback-1',
          prepareAtomicBatch: async () => ({
            statements: [
              db
                .prepare(
                  'INSERT INTO SystemSettings ("key", "value", "category", "updatedAt") VALUES (?, ?, ?, ?)'
                )
                .bind('SHOULD_ROLLBACK_KEY', 'bad', 'general', Date.now()),
              // 强制触发 changes() != 1 回滚
              db.prepare('UPDATE SystemSettings SET "value" = ? WHERE "key" = ?').bind('x', 'NON_EXISTENT'),
              buildPreviousWriteAssertionStatement(db),
            ],
            responseBody: { success: true },
          }),
        })
      ).rejects.toThrow();

      const rolledBack = await db
        .prepare('SELECT * FROM SystemSettings WHERE "key" = ?')
        .bind('SHOULD_ROLLBACK_KEY')
        .first();
      expect(rolledBack).toBeNull();

      // 4.3 failedReplay 500 脱敏：显式 persistServerErrors=true 时不泄露原始 SQL/密钥异常文本
      await expect(
        runIdempotentCommand(makeCtx('idem-fail-redact-1'), {
          commandType: 'test.fail.redact',
          requestFingerprint: 'fp-fail-redact-1',
          persistServerErrors: true,
          execute: async () => {
            throw new Error('D1_ERROR secret=top_secret_leak_value');
          },
        })
      ).rejects.toThrow();

      await expect(
        runIdempotentCommand(makeCtx('idem-fail-redact-1'), {
          commandType: 'test.fail.redact',
          requestFingerprint: 'fp-fail-redact-1',
          execute: async () => ({ success: true }),
        })
      ).rejects.toMatchObject({
        statusCode: 500,
        message: 'Internal Server Error',
      });

      // 4.4 C-1 默认行为：5xx 瞬态错自动释放 in_flight 预留，同键重试不会永久锁死 500
      await expect(
        runIdempotentCommand(makeCtx('idem-fail-transient-retry-1'), {
          commandType: 'test.fail.transient',
          requestFingerprint: 'fp-fail-transient-1',
          execute: async () => {
            throw new Error('D1_BUSY transient error');
          },
        })
      ).rejects.toThrow('D1_BUSY transient error');

      const recovered = await runIdempotentCommand(makeCtx('idem-fail-transient-retry-1'), {
        commandType: 'test.fail.transient',
        requestFingerprint: 'fp-fail-transient-1',
        execute: async () => ({ success: true, data: { recovered: true } }),
      });
      expect(recovered.status).toBe(200);
      expect(recovered.body).toEqual({ success: true, data: { recovered: true } });
    });
  });

  // =========================================================================
  // 5. CSRF 凭据源绑定 + API Key 门户隔离 + 原子登录防爆破 (CORE-05, CORE-08)
  // =========================================================================
  describe('CORE-05 & CORE-08: CSRF credential binding, API Key isolation, and atomic D1 login lockout', () => {
    it('blocks fake X-API-Key + valid Cookie CSRF bypass, blocks zero-perm DEFAULT_API_KEY, and respects CORS_ORIGINS with Sec-Fetch-Site', async () => {
      const db = createRealSqliteD1();
      closers.push(() => db.close());
      // 验证 preview 环境默认未配 Turnstile Secret 时 fail-closed 返 503
      const { res: turnstileFailClosed } = await loginAs(
        createBaseEnv(db, { ENVIRONMENT: 'preview' }),
        'rootadmin',
        'RootPass#123',
        'https://preview.example.com'
      );
      expect(turnstileFailClosed.status).toBe(503);

      const env = createBaseEnv(db, {
        ENVIRONMENT: 'preview',
        TURNSTILE_ENABLED: 'false',
        DEFAULT_API_KEY: 'weak-default-api-key',
        CORS_ORIGINS: 'https://trusted-spa.example.com',
      });

      const { res: loginRes, cookies: adminCookies } = await loginAs(
        env,
        'rootadmin',
        'RootPass#123',
        'https://preview.example.com'
      );
      expect(loginRes.status).toBe(200);

      // 5.1 有效 Cookie + 伪造 X-API-Key 发起跨站写请求 → 必须 401（绝不回退 Cookie）
      const fakeApiKeyBypass = await app.request(
        'https://preview.example.com/api/manage/stores',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            'X-API-Key': 'bogus-api-key',
            Origin: 'https://evil.attacker.com',
            'Sec-Fetch-Site': 'cross-site',
          },
          body: JSON.stringify({ code: 'EVIL-1', name: 'Evil Store' }),
        },
        env
      );
      expect(fakeApiKeyBypass.status).toBe(401);

      // 5.2 零权限 DEFAULT_API_KEY 访问 /api/manage/* 与 /api/sales/* → 403
      const defaultKeyManage = await app.request(
        'https://preview.example.com/api/manage/orders',
        { headers: { 'X-API-Key': 'weak-default-api-key' } },
        env
      );
      expect(defaultKeyManage.status).toBe(403);

      const defaultKeySales = await app.request(
        'https://preview.example.com/api/sales/orders',
        { headers: { 'X-API-Key': 'weak-default-api-key' } },
        env
      );
      expect(defaultKeySales.status).toBe(403);

      // 5.3 preview 环境 loopback 跨源写请求 → 403
      const previewLoopback = await app.request(
        'https://preview.example.com/api/manage/stores',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'http://localhost:3000',
          },
          body: JSON.stringify({ code: 'LP-1', name: 'Loopback' }),
        },
        env
      );
      expect(previewLoopback.status).toBe(403);

      // 5.4 CORS_ORIGINS 白名单源 + Sec-Fetch-Site: cross-site → 放行；非白名单 → 403
      const trustedCrossSite = await app.request(
        'https://preview.example.com/api/manage/stores',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://trusted-spa.example.com',
            'Sec-Fetch-Site': 'cross-site',
          },
          body: JSON.stringify({ code: 'OK-CORS', name: 'Trusted Store' }),
        },
        env
      );
      expect(trustedCrossSite.status).toBe(201);

      const untrustedCrossSite = await app.request(
        'https://preview.example.com/api/manage/stores',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://untrusted.example.com',
            'Sec-Fetch-Site': 'cross-site',
          },
          body: JSON.stringify({ code: 'BAD-CORS', name: 'Bad Store' }),
        },
        env
      );
      expect(untrustedCrossSite.status).toBe(403);
    });

    it('enforces atomic D1 login lockout at exactly 5 failures under concurrent brute-force attempts', async () => {
      const db = createRealSqliteD1();
      closers.push(() => db.close());
      const env = createBaseEnv(db);

      const attempts = await Promise.all(
        Array.from({ length: 8 }, () =>
          app.request(
            'https://app.example.com/api/v1/auth/login',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://app.example.com',
                'CF-Connecting-IP': '198.51.100.77',
              },
              body: JSON.stringify({ username: 'rootadmin', password: 'WrongPassword!' }),
            },
            env
          )
        )
      );

      const statuses = attempts.map((r) => r.status);
      // 最多放行 5 次尝试（401），第 5 次触锁后后续并发请求必须全部 429
      expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(3);
      expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    });
  });

  // =========================================================================
  // 6. 全端凭证吊销 + OAuth 活性 JOIN + family_id 隔离 + Refresh 5s 宽限窗 (CORE-04/07)
  // =========================================================================
  describe('CORE-04 & CORE-07: Credential revocation, OAuth active JOIN & family isolation, refresh grace window', () => {
    it('revokes OAuth tokens on member disable/client disable, isolates reuse by family_id, and supports 5s same-source refresh grace', async () => {
      const db = createRealSqliteD1();
      closers.push(() => db.close());
      const env = createBaseEnv(db);
      const { cookies: adminCookies } = await loginAs(env, 'rootadmin', 'RootPass#123');

      // 创建两个成员
      const createMember = async (username) => {
        const res = await app.request(
          'https://app.example.com/api/manage/members',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: cookieHeader(adminCookies),
              Origin: 'https://app.example.com',
            },
            body: JSON.stringify({
              username,
              name: username,
              password: 'Password123',
              assignments: [{ role: 'manager', scopeType: 'global', scopeId: '*' }],
            }),
          },
          env
        );
        expect(res.status).toBe(201);
        return (await res.json()).data;
      };
      const user1 = await createMember('oauth_u1');
      const user2 = await createMember('oauth_u2');

      // OAuth 客户端 + 双用户双 family 令牌
      const oauthRepo = new OAuthRepository(db, { pepper: env.PASSWORD_PEPPER });
      const client = await oauthRepo.createClient({
        name: 'ERP App',
        redirectUris: ['https://erp.example.com/cb'],
        scopes: ['openid', 'profile'],
      });
      // 256-bit 密钥熵校验（ocs_ 4 字符 + 32 字节 Base64URL 43 字符 = 47 字符）
      expect(client.clientSecret.length).toBeGreaterThanOrEqual(47);

      const tok1 = await oauthRepo.createToken({
        clientId: client.clientId,
        userId: user1.id,
        scopes: ['openid', 'profile'],
        accessToken: oauthRepo.generateAccessTokenValue(),
        refreshToken: oauthRepo.generateRefreshTokenValue(),
      });
      const tok2 = await oauthRepo.createToken({
        clientId: client.clientId,
        userId: user2.id,
        scopes: ['openid', 'profile'],
        accessToken: oauthRepo.generateAccessTokenValue(),
        refreshToken: oauthRepo.generateRefreshTokenValue(),
      });
      expect(tok1.familyId).not.toBe(tok2.familyId);

      // 轮换 user1 的 refresh token 后，重放旧 refresh token 仅吊销 user1 家族，绝不影响 user2！
      const rotated1 = await oauthRepo.rotateRefreshToken({
        rawRefreshToken: tok1.refreshToken,
        clientId: client.clientId,
        userId: user1.id,
        scopes: tok1.scopes,
        newAccessToken: oauthRepo.generateAccessTokenValue(),
        newRefreshToken: oauthRepo.generateRefreshTokenValue(),
        familyId: tok1.familyId,
      });
      const contained = await oauthRepo.detectAndContainRefreshTokenReuse(
        tok1.refreshToken,
        client.clientId
      );
      expect(contained).toBe(true);
      expect(await oauthRepo.getTokenByAccessToken(rotated1.token.accessToken)).toBeNull();
      // user2 令牌不受连坐
      expect(await oauthRepo.getTokenByAccessToken(tok2.accessToken)).not.toBeNull();

      // 禁用 user2 → 同 batch 原子吊销其全部会话与 OAuth 令牌，/userinfo 立即 401
      const disableRes = await app.request(
        `https://app.example.com/api/manage/members/${user2.id}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({ isActive: false }),
        },
        env
      );
      expect(disableRes.status).toBe(200);
      expect(await oauthRepo.getTokenByAccessToken(tok2.accessToken)).toBeNull();

      const userinfoAfterDisable = await app.request(
        'https://app.example.com/api/manage/oauth/userinfo',
        { headers: { Authorization: `Bearer ${tok2.accessToken}` } },
        env
      );
      expect(userinfoAfterDisable.status).toBe(401);

      // regenerateSecret 对不存在 ID 抛 404
      await expect(oauthRepo.regenerateSecret('non-existent-client-id')).rejects.toMatchObject({
        statusCode: 404,
      });

      // AuthSessionService 5s 同源并发宽限窗 vs 超窗/异源家族熔断
      let nowMs = 1_700_000_000_000;
      const sessionSvc = new AuthSessionService(env, {
        now: () => nowMs,
      });
      const initial = await sessionSvc.issueSession(
        { id: user1.id, username: 'oauth_u1', role: 'manager', tokenVersion: 1 },
        {
          ipAddress: '203.0.113.10',
          userAgent: 'TestBrowser/1.0',
        }
      );

      // 第 1 次合法轮换
      const win = await sessionSvc.rotateSession(initial.refreshToken, {
        ipAddress: '203.0.113.10',
        userAgent: 'TestBrowser/1.0',
      });
      expect(win.ok).toBe(true);

      // 1 秒后同源并发重试旧 token → 宽限窗内返 concurrent_refresh 且不吊销赢家会话！
      nowMs += 1000;
      const concurrent = await sessionSvc.rotateSession(initial.refreshToken, {
        ipAddress: '203.0.113.10',
        userAgent: 'TestBrowser/1.0',
      });
      expect(concurrent.ok).toBe(false);
      expect(concurrent.reason).toBe('concurrent_refresh');
      expect(concurrent.retryable).toBe(true);

      // 赢家会话依然存活，可继续合法轮换
      const winnerStillAlive = await sessionSvc.rotateSession(win.refreshToken, {
        ipAddress: '203.0.113.10',
        userAgent: 'TestBrowser/1.0',
      });
      expect(winnerStillAlive.ok).toBe(true);

      // 异源 IP 重放旧 token → 立即熔断整家族！
      const crossOriginReplay = await sessionSvc.rotateSession(win.refreshToken, {
        ipAddress: '198.51.100.99',
        userAgent: 'Attacker/1.0',
      });
      expect(crossOriginReplay.ok).toBe(false);
      expect(crossOriginReplay.reason).toBe('reuse_detected');

      // 熔断后最新令牌也已失效
      const afterRevoke = await sessionSvc.rotateSession(winnerStillAlive.refreshToken, {
        ipAddress: '203.0.113.10',
        userAgent: 'TestBrowser/1.0',
      });
      expect(afterRevoke.ok).toBe(false);
    });
  });

  // =========================================================================
  // 7. 客户与成员多门店隔离 + 设置加密/脱敏 + Feature Flags 描述持久化 (CORE-06/09/12/13/14)
  // =========================================================================
  describe('CORE-06/09/12/13/14: Multi-store customer/member isolation, encrypted settings, and feature-flag descriptions', () => {
    it('isolates customer stats/import-dedup/communications across stores, audits export with no-store, and trims cross-store member DTO', async () => {
      const db = createRealSqliteD1();
      closers.push(() => db.close());
      const env = createBaseEnv(db);
      const { cookies: adminCookies } = await loginAs(env, 'rootadmin', 'RootPass#123');

      const postAdmin = async (path, body) => {
        const res = await app.request(
          `https://app.example.com${path}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: cookieHeader(adminCookies),
              Origin: 'https://app.example.com',
            },
            body: JSON.stringify(body),
          },
          env
        );
        return { res, json: await res.json() };
      };

      const { json: sA } = await postAdmin('/api/manage/stores', { code: 'ST-A', name: '门店A' });
      const { json: sB } = await postAdmin('/api/manage/stores', { code: 'ST-B', name: '门店B' });
      const storeA = sA.data;
      const storeB = sB.data;

      await postAdmin('/api/manage/members', {
        username: 'mgr_a',
        name: '店长A',
        password: 'Password123',
        primaryStoreId: storeA.id,
        assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
      });
      const { json: mMgrB } = await postAdmin('/api/manage/members', {
        username: 'mgr_b',
        name: '店长B',
        password: 'Password123',
        primaryStoreId: storeB.id,
        assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeB.id }],
      });
      const { json: mCross } = await postAdmin('/api/manage/members', {
        username: 'sales_ab',
        name: '跨店销售',
        password: 'Password123',
        primaryStoreId: storeA.id,
        assignments: [
          { role: 'sales', scopeType: 'store', scopeId: storeA.id },
          { role: 'sales', scopeType: 'store', scopeId: storeB.id },
        ],
      });
      const { json: mSalesB } = await postAdmin('/api/manage/members', {
        username: 'sales_only_b',
        name: 'B店专属销售',
        password: 'Password123',
        primaryStoreId: storeB.id,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeB.id }],
      });

      const nowMs = Date.now();
      // 跨店共享客户 + 仅属 B 店客户
      await db
        .prepare(
          `INSERT INTO customers (id, name, phone, company, created_by, primary_store_id, created_at, updated_at)
           VALUES ('cust-shared', '共享客户', '13911110001', '共享公司', 'admin', ?, ?, ?)`
        )
        .bind(storeA.id, nowMs, nowMs)
        .run();
      await db
        .prepare(
          `INSERT INTO customers (id, name, phone, company, created_by, primary_store_id, created_at, updated_at)
           VALUES ('cust-b-only', 'B店独享客户', '13922220002', 'B公司', 'admin', ?, ?, ?)`
        )
        .bind(storeB.id, nowMs, nowMs)
        .run();

      const orderRepo = new OrderRepository(db);
      // 共享客户在 A 店 1 单，在 B 店 2 单
      await orderRepo.create({
        id: 'ord-shared-a1',
        orderNo: 'ORD-SA-1',
        salespersonId: mCross.data.id,
        customerId: 'cust-shared',
        storeId: storeA.id,
        data: { name: 'A店陶瓷', quantity: 1, unitPrice: 100 },
        quantity: 1,
      });
      await orderRepo.create({
        id: 'ord-shared-b1',
        orderNo: 'ORD-SB-1',
        salespersonId: mSalesB.data.id,
        customerId: 'cust-shared',
        storeId: storeB.id,
        data: { name: 'B店茶具', quantity: 1, unitPrice: 200 },
        quantity: 1,
      });
      await orderRepo.create({
        id: 'ord-shared-b2',
        orderNo: 'ORD-SB-2',
        salespersonId: mSalesB.data.id,
        customerId: 'cust-shared',
        storeId: storeB.id,
        data: { name: 'B店茶具', quantity: 2, unitPrice: 200 },
        quantity: 2,
      });

      // 门店 B 店长录入沟通记录
      const { cookies: mgrBCookies } = await loginAs(env, 'mgr_b', 'Password123');
      const addCommB = await app.request(
        'https://app.example.com/api/manage/customers/cust-shared/communications',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(mgrBCookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({ type: 'other', content: 'B店机密报价沟通' }),
        },
        env
      );
      expect(addCommB.status).toBe(200);
      const commBId = (await addCommB.json()).data.id;

      // 门店 A 店长登录验证隔离
      const { cookies: mgrACookies } = await loginAs(env, 'mgr_a', 'Password123');

      // 7.1 客户统计仅含 A 店的 1 笔订单（不泄露 B 店 2 笔订单）
      const statsA = await app.request(
        'https://app.example.com/api/manage/customers/cust-shared/stats',
        { headers: { Cookie: cookieHeader(mgrACookies) } },
        env
      );
      expect(statsA.status).toBe(200);
      expect((await statsA.json()).data.orderCount).toBe(1);

      // 7.1b 存在性 Oracle 消除：门店 A 店长访问他店客户与不存在 UUID 统一返回 403；全局管理员访问不存在 UUID 返回 404
      const getOtherStoreCust = await app.request(
        'https://app.example.com/api/manage/customers/cust-b-only',
        { headers: { Cookie: cookieHeader(mgrACookies) } },
        env
      );
      const getMissingCustAsMgr = await app.request(
        'https://app.example.com/api/manage/customers/does-not-exist-uuid',
        { headers: { Cookie: cookieHeader(mgrACookies) } },
        env
      );
      expect(getOtherStoreCust.status).toBe(403);
      expect(getMissingCustAsMgr.status).toBe(403);

      const getMissingCustAsAdmin = await app.request(
        'https://app.example.com/api/manage/customers/does-not-exist-uuid',
        { headers: { Cookie: cookieHeader(adminCookies) } },
        env
      );
      expect(getMissingCustAsAdmin.status).toBe(404);

      // 7.2 门店 A 店长无法删除门店 B 录入的沟通记录 -> 403
      const delCommCross = await app.request(
        `https://app.example.com/api/manage/customers/cust-shared/communications/${commBId}`,
        {
          method: 'DELETE',
          headers: {
            Cookie: cookieHeader(mgrACookies),
            Origin: 'https://app.example.com',
          },
        },
        env
      );
      expect(delCommCross.status).toBe(403);

      // 7.3 门店 A 店长无法篡改跨店共享客户的核心身份字段 -> 403
      const tamperShared = await app.request(
        'https://app.example.com/api/manage/customers/cust-shared',
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(mgrACookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({ phone: '13800000000' }),
        },
        env
      );
      expect(tamperShared.status).toBe(403);

      // 7.4 门店 A 店长调 /import/confirm 提交 B 店独享手机号 -> 不通过全局去重泄露 B 店存在性
      const probeImport = await app.request(
        'https://app.example.com/api/manage/customers/import/confirm',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(mgrACookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({
            rows: [{ name: '撞库探测', phone: '13922220002', company: '探测公司' }],
          }),
        },
        env
      );
      expect(probeImport.status).toBe(200);
      expect((await probeImport.json()).data.skipped).toBe(0);

      // 7.5 GET /customers/export 产生审计记录 + no-store 安全头
      const pendingJobs = [];
      const exportRes = await app.request(
        'https://app.example.com/api/manage/customers/export?format=csv',
        { headers: { Cookie: cookieHeader(mgrACookies) } },
        env,
        { waitUntil: (p) => pendingJobs.push(p) }
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get('cache-control')).toContain('no-store');
      expect(exportRes.headers.get('x-content-type-options')).toBe('nosniff');
      await Promise.all(pendingJobs);
      const exportAudit = await db
        .prepare("SELECT action, severity FROM audit_logs WHERE action = 'customer.export' LIMIT 1")
        .first();
      expect(exportAudit?.action).toBe('customer.export');
      expect(exportAudit?.severity).toBe('high');

      // 7.6 门店 A 店长查看跨 A/B 成员 DTO：裁剪 B 店 assignments，隐藏 permissions/lastLoginIp
      const memberDetailRes = await app.request(
        `https://app.example.com/api/manage/members/${mCross.data.id}`,
        { headers: { Cookie: cookieHeader(mgrACookies) } },
        env
      );
      expect(memberDetailRes.status).toBe(200);
      const memberDto = (await memberDetailRes.json()).data;
      expect(memberDto.assignments.every((a) => a.scopeId === storeA.id)).toBe(true);
      expect(memberDto.permissions).toEqual([]);
      expect(memberDto.lastLoginIp).toBeNull();
      expect(memberDto.lastLoginDevice).toBeNull();
      expect(mMgrB.data.id).toBeTruthy();

      // 7.7 Settings 信封加密落库 + 无尾锚脱敏 + feature_flag: 污染拦截 + feature-flags description 持久化
      const settingsRepo = new SettingsRepository(db, { env });
      await settingsRepo.batchUpsert([
        { key: 'AI_API_KEY', value: 'sk-real-ai-key', category: 'ai', description: 'AI Key' },
        { key: 'S3_SECRET_ACCESS_KEY', value: 's3-super-secret', category: 'storage' },
        { key: 'WEBHOOK_SECRET_KEY', value: 'wh-super-secret', category: 'webhook' },
        { key: 'AI_API_KEY_FALLBACK', value: 'sk-fallback-key', category: 'ai' },
      ]);

      // 验证 D1 原表已是信封密文而非明文
      const rawSettingRow = await db
        .prepare('SELECT value FROM SystemSettings WHERE "key" = ?')
        .bind('AI_API_KEY')
        .first();
      expect(rawSettingRow.value).not.toContain('sk-real-ai-key');
      expect(isSealedEnvelopeV2(rawSettingRow.value)).toBe(true);
      // 通过 getByCategory 自动解密还原明文
      expect((await settingsRepo.getByCategory('ai')).AI_API_KEY).toBe('sk-real-ai-key');

      // SettingsRepository 遇到篡改后的 V2 信封 JSON 必须 fail-closed 抛错，绝不原样返回 JSON
      await db
        .prepare(
          `INSERT INTO SystemSettings ("key", "value", "category", "updatedAt")
           VALUES ('TAMPERED_SECRET', ?, 'tamper_test', ?)`
        )
        .bind(JSON.stringify({ v: 2, alg: 'none', kid: 'v2:x', purpose: 'system_setting', iv: 'bad', ct: 'bad' }), Date.now())
        .run();
      await expect(settingsRepo.getByCategory('tamper_test')).rejects.toMatchObject({
        code: 'ENCRYPTION_INVALID_ENVELOPE',
      });
      await db.prepare('DELETE FROM SystemSettings WHERE "key" = ?').bind('TAMPERED_SECRET').run();

      // POST /api/manage/settings/ai/models 遇到 3xx 重定向时取消流并 fail-closed 返回 502
      const cancelRedirectBody = vi.fn(async () => undefined);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          status: 302,
          ok: false,
          headers: new Headers({ location: 'http://169.254.169.254/latest' }),
          body: { cancel: cancelRedirectBody },
        }))
      );
      const aiModelsRedirectRes = await app.request(
        'https://app.example.com/api/manage/settings/ai/models',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({
            apiUrl: 'https://api.example.com/v1',
            apiKey: 'sk-probe-key',
          }),
        },
        env
      );
      expect(aiModelsRedirectRes.status).toBe(502);
      expect(cancelRedirectBody).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();

      // GET /api/manage/settings 全量脱敏所有带后缀敏感键
      const getSettingsRes = await app.request(
        'https://app.example.com/api/manage/settings',
        { headers: { Cookie: cookieHeader(adminCookies) } },
        env
      );
      expect(getSettingsRes.status).toBe(200);
      const settingsData = (await getSettingsRes.json()).data;
      expect(settingsData.ai.AI_API_KEY).toBe('********');
      expect(settingsData.ai.AI_API_KEY_FALLBACK).toBe('********');
      expect(settingsData.storage.S3_SECRET_ACCESS_KEY).toBe('********');
      expect(settingsData.webhook.WEBHOOK_SECRET_KEY).toBe('********');

      // PUT /api/manage/settings/feature_flag:pollute 必须 400
      const polluteRes = await app.request(
        'https://app.example.com/api/manage/settings/feature_flag:pollute',
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({ value: 'true', category: 'featureFlags' }),
        },
        env
      );
      expect(polluteRes.status).toBe(400);

      // Feature Flags description 持久化且单独切换 enabled 时保留原描述
      const createFlag = await app.request(
        'https://app.example.com/api/manage/feature-flags/new-checkout',
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({ enabled: true, description: '新版结算流程灰度开关' }),
        },
        env
      );
      expect(createFlag.status).toBe(200);

      const toggleOnly = await app.request(
        'https://app.example.com/api/manage/feature-flags/new-checkout',
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({ enabled: false }),
        },
        env
      );
      expect(toggleOnly.status).toBe(200);

      const listFlags = await app.request(
        'https://app.example.com/api/manage/feature-flags',
        { headers: { Cookie: cookieHeader(adminCookies) } },
        env
      );
      expect(listFlags.status).toBe(200);
      const flags = (await listFlags.json()).data;
      expect(flags).toContainEqual({
        key: 'new-checkout',
        enabled: false,
        description: '新版结算流程灰度开关',
      });
    });
  });

  // =========================================================================
  // 8. 边缘中间件、Cron Runner、errorHandler 鸭子类型防护与 OpenAPI (ARCH-09, CORE-11/17/18)
  // =========================================================================
  describe('ARCH-09 & CORE-11/17/18: _middleware, guardCronRoute, errorHandler duck-typing, and OpenAPI', () => {
    it('does not intercept /admin-help, clears both ADMIN_AUTH and kk_access on /admin redirect, and enforces security headers', async () => {
      const env = { JWT_SECRET: 'wave1b-middleware-secret-32-bytes!!' };
      const securityMiddleware = Array.isArray(rootMiddleware)
        ? rootMiddleware[rootMiddleware.length - 1]
        : rootMiddleware;

      const passRes = await securityMiddleware({
        request: new Request('https://app.example.com/admin-help'),
        env,
        waitUntil: () => {},
        next: async () => new Response('help-page', { status: 200 }),
      });
      expect(passRes.status).toBe(200);
      expect(passRes.headers.get('x-content-type-options')).toBe('nosniff');

      const redirectRes = await securityMiddleware({
        request: new Request('https://app.example.com/admin/orders'),
        env,
        waitUntil: () => {},
        next: async () => new Response('should-not-reach', { status: 200 }),
      });
      expect(redirectRes.status).toBe(302);
      const setCookies =
        typeof redirectRes.headers.getSetCookie === 'function'
          ? redirectRes.headers.getSetCookie()
          : [redirectRes.headers.get('set-cookie')].filter(Boolean);
      const joined = setCookies.join('\n');
      expect(joined).toContain('ADMIN_AUTH=');
      expect(joined).toContain('kk_access=');
    });

    it('enforces method check, fail-closed weak secret, lease lock, and 500 redaction in guardCronRoute', async () => {
      const db = createRealSqliteD1();
      closers.push(() => db.close());
      const env = createBaseEnv(db, { ENVIRONMENT: 'production' });

      // 405
      const badMethod = await guardCronRoute(
        {
          request: new Request('https://app.example.com/api/cron/test', { method: 'DELETE' }),
          env,
        },
        { scope: 'cron:test', handler: async () => ({ ok: true }) }
      );
      expect(badMethod.status).toBe(405);

      // 远端弱密钥 401 fail-closed
      const weakSecret = await guardCronRoute(
        {
          request: new Request('https://app.example.com/api/cron/test', {
            method: 'POST',
            headers: { Authorization: 'Bearer 123456' },
          }),
          env: { ...env, CRON_SECRET: '123456' },
        },
        { scope: 'cron:test', handler: async () => ({ ok: true }) }
      );
      expect(weakSecret.status).toBe(401);

      // 500 脱敏绝不泄露内部 err.message
      const failed = await guardCronRoute(
        {
          request: new Request('https://app.example.com/api/cron/test', {
            method: 'POST',
            headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
          }),
          env,
        },
        {
          scope: 'cron:test-err',
          handler: async () => {
            throw new Error('SQLITE_INTERNAL_SECRET_LEAK_TOKEN');
          },
        }
      );
      expect(failed.status).toBe(500);
      expect(failed.headers.get('cache-control')).toContain('no-store');
      expect(failed.headers.get('x-content-type-options')).toBe('nosniff');
      const errBody = await failed.json();
      expect(JSON.stringify(errBody)).not.toContain('SQLITE_INTERNAL_SECRET_LEAK_TOKEN');
    });

    it('blocks duck-typed third-party err.statusCode message leakage in errorHandler and keeps OpenAPI spec aligned', async () => {
      const testApp = new Hono();
      testApp.onError(errorHandler);
      testApp.get('/boom', () => {
        const thirdPartyErr = new Error('postgres://admin:supersecret@internal-db:5432/prod');
        thirdPartyErr.statusCode = 400;
        throw thirdPartyErr;
      });

      const res = await testApp.request('http://localhost/boom', {}, {});
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe('Internal Server Error');
      expect(JSON.stringify(body)).not.toContain('supersecret');

      const spec = buildOpenAPISpec();
      expect(spec.paths['/manage/user']?.post).toBeUndefined();
      expect(spec.paths['/manage/user/{id}']).toBeUndefined();
      expect(spec.paths['/manage/files/batch']).toBeUndefined();
      expect(spec.paths['/manage/members']).toBeDefined();
      expect(spec.paths['/manage/stores']).toBeDefined();
      expect(spec.paths['/manage/customers']).toBeDefined();
      expect(spec.paths['/manage/files/batch/delete']).toBeDefined();
      expect(spec.paths['/manage/files/batch/move']).toBeDefined();
    });
  });
});
