import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { OAuthRepository, hashSecret } from '../../../../../repositories/OAuthRepository.js';
import { bytesToBase64Url } from '../../../../../api/utils/crypto.js';
import { authMiddleware } from '../../../middleware/auth.js';
import oauthApp, { isSafeOAuthRedirectUri, verifySecret } from '../oauth.js';

describe('OAuth secret verification', () => {
  it('falls back when crypto.subtle.timingSafeEqual is unavailable', async () => {
    const original = globalThis.crypto.subtle.timingSafeEqual;
    globalThis.crypto.subtle.timingSafeEqual = undefined;

    try {
      const storedHash = await hashSecret('client-secret');
      await expect(verifySecret('client-secret', storedHash)).resolves.toBe(true);
      await expect(verifySecret('wrong-secret', storedHash)).resolves.toBe(false);
    } finally {
      globalThis.crypto.subtle.timingSafeEqual = original;
    }
  });
});

describe('OAuth 2.0 routes security (redirect URIs, authorize authz, PKCE, revoke, userinfo)', () => {
  it('validates redirect URIs strictly against dangerous schemes', () => {
    expect(isSafeOAuthRedirectUri('https://app.example.com/callback')).toBe(true);
    expect(isSafeOAuthRedirectUri('http://localhost:3000/cb')).toBe(true);
    expect(isSafeOAuthRedirectUri('http://127.0.0.1:8080/cb')).toBe(true);
    expect(isSafeOAuthRedirectUri('http://localhost:3000/cb', { allowLocalhostHttp: false })).toBe(false);
    expect(isSafeOAuthRedirectUri('http://evil.example.com/cb')).toBe(false);
    expect(isSafeOAuthRedirectUri('javascript:alert(1)')).toBe(false);
    expect(isSafeOAuthRedirectUri('data:text/html,<script>alert(1)</script>')).toBe(false);
  });

  it('rejects javascript:/data: redirectUris on app registration and http://localhost in production', async () => {
    const app = new Hono();
    app.use('/api/manage/oauth/*', async (c, next) => {
      c.set('user', { id: 'admin-1', type: 'admin', role: 'admin', permissions: ['admin:full'] });
      await next();
    });
    app.route('/api/manage/oauth', oauthApp);

    const jsRes = await app.request(
      'http://localhost/api/manage/oauth/apps',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Bad App',
          redirectUris: ['javascript:alert(1)'],
        }),
      },
      { DB: {} }
    );
    expect(jsRes.status).toBe(400);

    const prodLocalRes = await app.request(
      'https://example.com/api/manage/oauth/apps',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Local App',
          redirectUris: ['http://localhost:3000/cb'],
        }),
      },
      { ENVIRONMENT: 'production', DB: {} }
    );
    expect(prodLocalRes.status).toBe(400);

    const previewLocalRes = await app.request(
      'https://preview.example.com/api/manage/oauth/apps',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Preview Local App',
          redirectUris: ['http://localhost:3000/cb'],
        }),
      },
      { ENVIRONMENT: 'preview', DB: {} }
    );
    expect(previewLocalRes.status).toBe(400);
  });

  it('enforces admin:full on GET /authorize', async () => {
    const app = new Hono();
    app.use('/api/manage/oauth/*', async (c, next) => {
      c.set('user', { id: 'u-viewer', type: 'user', role: 'viewer', permissions: [] });
      await next();
    });
    app.route('/api/manage/oauth', oauthApp);

    const res = await app.request(
      'http://localhost/api/manage/oauth/authorize?client_id=oc_1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb&response_type=code',
      { method: 'GET' },
      { DB: {} }
    );
    expect(res.status).toBe(403);
  });

  it('enforces PKCE S256 verification during authorization_code exchange and allows /userinfo via opaque OAuth token', async () => {
    const clientSecret = 'ocs_secret_123';
    const hashedSecret = await hashSecret(clientSecret);
    const codeVerifier = 'a'.repeat(64);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
    const codeChallenge = bytesToBase64Url(new Uint8Array(digest));

    const codeRows = [];
    const tokenRows = [];
    const clientRow = {
      id: 'cli-1',
      client_id: 'oc_pkce',
      client_secret: hashedSecret,
      name: 'PKCE App',
      description: 'desc',
      redirect_uris: JSON.stringify(['https://app.example.com/cb']),
      grant_types: JSON.stringify(['authorization_code', 'refresh_token']),
      scopes: JSON.stringify(['read']),
      enabled: 1,
    };

    const db = {
      prepare(sql) {
        const stmt = {
          sql,
          params: [],
          bind(...params) {
            stmt.params = params;
            return stmt;
          },
          async first() {
            if (sql.includes('FROM oauth_clients WHERE client_id = ?')) {
              return stmt.params[0] === 'oc_pkce' ? clientRow : null;
            }
            if (sql.includes('FROM oauth_authorization_codes')) {
              return codeRows.find((r) => stmt.params.includes(r.code)) || null;
            }
            if (sql.includes('FROM oauth_tokens WHERE access_token = ?')) {
              return tokenRows.find((r) => r.access_token === stmt.params[0]) || null;
            }
            return null;
          },
          async run() {
            if (sql.startsWith('INSERT INTO oauth_authorization_codes')) {
              const [id, code, client_id, user_id, redirect_uri, scopes, expires_at, created_at] =
                stmt.params;
              codeRows.push({
                id,
                code,
                client_id,
                user_id,
                redirect_uri,
                scopes,
                expires_at,
                used: 0,
                created_at,
              });
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.startsWith('UPDATE oauth_authorization_codes SET used = 1')) {
              const [codeHash, rawCode, nowTs] = stmt.params;
              let changes = 0;
              for (const row of codeRows) {
                if ((row.code === codeHash || row.code === rawCode) && !row.used && row.expires_at > nowTs) {
                  row.used = 1;
                  changes += 1;
                }
              }
              return { success: true, meta: { changes } };
            }
            if (sql.startsWith('INSERT INTO oauth_tokens')) {
              const [
                id,
                access_token,
                refresh_token,
                client_id,
                user_id,
                scopes,
                expires_at,
                refresh_expires_at,
                created_at,
              ] = stmt.params;
              tokenRows.push({
                id,
                access_token,
                refresh_token,
                client_id,
                user_id,
                scopes,
                expires_at,
                refresh_expires_at,
                revoked: 0,
                created_at,
              });
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          },
        };
        return stmt;
      },
    };

    const app = new Hono();
    app.use('/api/manage/*', async (c, next) => {
      if (c.req.path === '/api/manage/oauth/authorize') {
        c.set('user', { id: 'admin-1', type: 'admin', role: 'admin', permissions: ['admin:full'] });
        return next();
      }
      return authMiddleware(c, next);
    });
    app.route('/api/manage/oauth', oauthApp);

    // 1. 授权码签发（带 PKCE S256）
    const authRes = await app.request(
      'http://localhost/api/manage/oauth/authorize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'oc_pkce',
          redirect_uri: 'https://app.example.com/cb',
          response_type: 'code',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
        }),
      },
      { DB: db }
    );
    expect(authRes.status).toBe(200);
    const { data: authData } = await authRes.json();

    // 2. 错误 code_verifier 被拒绝
    const badTokenRes = await app.request(
      'http://localhost/api/manage/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: authData.code,
          redirect_uri: 'https://app.example.com/cb',
          client_id: 'oc_pkce',
          client_secret: clientSecret,
          code_verifier: 'b'.repeat(64),
        }),
      },
      { DB: db }
    );
    expect(badTokenRes.status).toBe(400);

    // 重新签发新码并用正确 code_verifier 换票
    const authRes2 = await app.request(
      'http://localhost/api/manage/oauth/authorize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'oc_pkce',
          redirect_uri: 'https://app.example.com/cb',
          response_type: 'code',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
        }),
      },
      { DB: db }
    );
    const { data: authData2 } = await authRes2.json();

    const okTokenRes = await app.request(
      'http://localhost/api/manage/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: authData2.code,
          redirect_uri: 'https://app.example.com/cb',
          client_id: 'oc_pkce',
          client_secret: clientSecret,
          code_verifier: codeVerifier,
        }),
      },
      { DB: db }
    );
    expect(okTokenRes.status).toBe(200);
    const tokenBody = await okTokenRes.json();
    expect(tokenBody.access_token).toMatch(/^oat_/);

    // 3. 用不透明 OAuth access_token 穿过 authMiddleware 调用 /userinfo 成功
    const userinfoRes = await app.request(
      'http://localhost/api/manage/oauth/userinfo',
      {
        headers: { Authorization: `Bearer ${tokenBody.access_token}` },
      },
      { DB: db, JWT_SECRET: 'jwt-secret' }
    );
    expect(userinfoRes.status).toBe(200);
    expect(await userinfoRes.json()).toEqual({
      success: true,
      data: {
        userId: 'admin-1',
        clientId: 'oc_pkce',
        scopes: ['read'],
      },
    });
  });

  it('passes client_id ownership to repo.revokeToken on POST /revoke', async () => {
    const revokeSpy = vi.spyOn(OAuthRepository.prototype, 'revokeToken').mockResolvedValue(undefined);
    const secretHash = await hashSecret('ocs_123');
    const getClientSpy = vi
      .spyOn(OAuthRepository.prototype, 'getClientByClientId')
      .mockResolvedValue({ clientId: 'oc_a', clientSecret: secretHash, enabled: true });

    try {
      const app = new Hono();
      app.route('/api/manage/oauth', oauthApp);

      const res = await app.request(
        'http://localhost/api/manage/oauth/revoke',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: 'ort_refresh_token_1',
            client_id: 'oc_a',
            client_secret: 'ocs_123',
          }),
        },
        { DB: {} }
      );
      expect(res.status).toBe(200);
      expect(revokeSpy).toHaveBeenCalledWith('ort_refresh_token_1', 'oc_a');
    } finally {
      revokeSpy.mockRestore();
      getClientSpy.mockRestore();
    }
  });
});
