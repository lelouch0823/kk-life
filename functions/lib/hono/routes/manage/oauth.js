import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  OAuthRepository,
  verifyClientSecretHash,
} from '../../../../repositories/OAuthRepository.js';
import { isPreviousWriteAssertionError } from '../../../../services/order-procurement-shared.js';
import { NotFoundError } from '../../errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { bytesToBase64Url, timingSafeCompare } from '../../../../api/utils/crypto.js';
import { isRemoteProtectedEnv } from '../../../../api/utils/secret-guard.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/apps',
    domain: 'oauth',
    action: 'oauth.app.create',
    severity: 'high',
    targetType: 'oauth_client',
  },
  {
    method: 'PUT',
    path: '/apps/:id',
    domain: 'oauth',
    action: 'oauth.app.update',
    severity: 'high',
    targetType: 'oauth_client',
  },
  {
    method: 'DELETE',
    path: '/apps/:id',
    domain: 'oauth',
    action: 'oauth.app.delete',
    severity: 'critical',
    targetType: 'oauth_client',
    highRisk: true,
  },
  {
    method: 'POST',
    path: '/apps/:id/regenerate-secret',
    domain: 'oauth',
    action: 'oauth.app.regenerate_secret',
    severity: 'critical',
    targetType: 'oauth_client',
    highRisk: true,
  },
  {
    method: 'POST',
    path: '/apps/:id/revoke-tokens',
    domain: 'oauth',
    action: 'oauth.app.revoke_tokens',
    severity: 'high',
    targetType: 'oauth_client',
  },
  {
    method: 'POST',
    path: '/authorize',
    domain: 'oauth',
    action: 'oauth.authorize',
    severity: 'high',
    targetType: 'oauth_client',
  },
  {
    method: 'POST',
    path: '/token',
    domain: 'oauth',
    action: 'oauth.token.exchange',
    severity: 'normal',
    targetType: 'oauth_client',
  },
  {
    method: 'POST',
    path: '/revoke',
    domain: 'oauth',
    action: 'oauth.token.revoke',
    severity: 'normal',
    targetType: 'oauth_client',
  },
]);

const PKCE_VALUE_REGEX = /^[A-Za-z0-9._~-]{43,128}$/;

export function isSafeOAuthRedirectUri(uriStr, { allowLocalhostHttp = true } = {}) {
  try {
    const parsed = new URL(uriStr);
    if (parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (allowLocalhostHttp && parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1';
    }
    return false;
  } catch {
    return false;
  }
}

async function verifyPkceCodeVerifier(codeVerifier, codeChallenge, method = 'S256') {
  if (!codeVerifier || !codeChallenge) return false;
  if (method === 'plain') {
    return timingSafeCompare(codeVerifier, codeChallenge);
  }
  if (method === 'S256') {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
    const computed = bytesToBase64Url(new Uint8Array(digest));
    return timingSafeCompare(computed, codeChallenge);
  }
  return false;
}

const SafeRedirectUriSchema = z
  .string()
  .url('无效的回调地址')
  .refine(
    (uri) => isSafeOAuthRedirectUri(uri, { allowLocalhostHttp: true }),
    '回调地址仅允许使用 https://（本地开发允许 http://localhost 或 http://127.0.0.1）'
  );

/** OAuth Token 端点专用限流：每分钟最多 20 次 */
const oauthTokenRateLimit = rateLimit({
  window: 60000,
  max: 20,
  keyPrefix: 'oauth_token',
});

function resolveOAuthPepper(env = {}) {
  return env?.PASSWORD_PEPPER || env?.JWT_SECRET || '';
}

function createOAuthRepo(c) {
  return new OAuthRepository(c.env.DB, {
    pepper: resolveOAuthPepper(c.env),
  });
}

/**
 * 常数时间比较客户端密钥（兼容 v2 域分离加 pepper 哈希与历史无盐 SHA-256 哈希）
 */
export async function verifySecret(inputSecret, storedHash, pepper = '') {
  return verifyClientSecretHash(inputSecret, storedHash, pepper);
}

// ============================================
// 应用管理（需要管理员权限）
// ============================================

app.use('/apps', requirePermission('admin:full'));
app.use('/apps/*', requirePermission('admin:full'));

const CreateAppSchema = z
  .object({
    name: z.string().min(1, '应用名称不能为空').max(100),
    description: z.string().max(500).optional(),
    redirectUris: z.array(SafeRedirectUriSchema).min(1, '至少需要一个回调地址'),
    grantTypes: z
      .array(z.enum(['authorization_code', 'refresh_token']))
      .default(['authorization_code']),
    scopes: z.array(z.string()).default(['read']),
  })
  .strict();

const UpdateAppSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    description: z.string().max(500).optional(),
    redirectUris: z.array(SafeRedirectUriSchema).min(1).optional(),
    grantTypes: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
    scopes: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

/**
 * GET /apps - 列出所有 OAuth 应用
 */
app.get('/apps', async (c) => {
  const repo = new OAuthRepository(c.env.DB);
  const clients = await repo.listClients();
  return c.json({ success: true, data: clients });
});

/**
 * POST /apps - 注册新 OAuth 应用
 */
app.post('/apps', zValidator('json', CreateAppSchema), async (c) => {
  const body = c.req.valid('json');
  if (
    isRemoteProtectedEnv(c.env) &&
    body.redirectUris.some((uri) => !isSafeOAuthRedirectUri(uri, { allowLocalhostHttp: false }))
  ) {
    return c.json(
      { success: false, error: 'invalid_redirect_uri', error_description: '生产环境回调地址仅允许 https://' },
      400
    );
  }
  const repo = createOAuthRepo(c);
  const client = await repo.createClient({
    ...body,
    actorId: c.get('user')?.id || c.get('user')?.sub,
  });
  scheduleAuditEvent(c, {
    domain: 'oauth',
    action: 'oauth.app.create',
    result: 'success',
    severity: 'high',
    targetType: 'oauth_client',
    targetId: client.id,
    target_label: client.name,
    summary: `Registered OAuth application ${client.name}`,
    metadata: {
      clientId: client.clientId,
      grantTypes: client.grantTypes,
      scopes: client.scopes,
      redirectUris: client.redirectUris,
    },
  });
  return c.json({ success: true, data: client }, 201);
});

/**
 * GET /apps/:id - 获取应用详情
 */
app.get('/apps/:id', async (c) => {
  const repo = new OAuthRepository(c.env.DB);
  const client = await repo.getClientById(c.req.param('id'));
  if (!client) return c.json({ success: false, error: '应用不存在' }, 404);
  return c.json({ success: true, data: client });
});

/**
 * PUT /apps/:id - 更新应用
 */
app.put('/apps/:id', zValidator('json', UpdateAppSchema), async (c) => {
  const body = c.req.valid('json');
  if (
    Array.isArray(body.redirectUris) &&
    isRemoteProtectedEnv(c.env) &&
    body.redirectUris.some((uri) => !isSafeOAuthRedirectUri(uri, { allowLocalhostHttp: false }))
  ) {
    return c.json(
      { success: false, error: 'invalid_redirect_uri', error_description: '生产环境回调地址仅允许 https://' },
      400
    );
  }
  const repo = new OAuthRepository(c.env.DB);
  const id = c.req.param('id');
  const client = await repo.updateClient(id, {
    ...body,
    actorId: c.get('user')?.id || c.get('user')?.sub,
  });
  if (!client) return c.json({ success: false, error: '应用不存在' }, 404);
  scheduleAuditEvent(c, {
    domain: 'oauth',
    action: 'oauth.app.update',
    result: 'success',
    severity: 'high',
    targetType: 'oauth_client',
    targetId: id,
    target_label: client.name,
    summary: `Updated OAuth application ${client.name}`,
    metadata: body,
  });
  return c.json({ success: true, data: client });
});

/**
 * DELETE /apps/:id - 删除应用
 */
app.delete('/apps/:id', async (c) => {
  const repo = createOAuthRepo(c);
  const id = c.req.param('id');
  const deleted = await repo.deleteClient(id);
  if (!deleted) return c.json({ success: false, error: '应用不存在' }, 404);
  scheduleAuditEvent(c, {
    domain: 'oauth',
    action: 'oauth.app.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'oauth_client',
    targetId: id,
    summary: `Deleted OAuth application ${id}`,
  });
  return c.json({ success: true });
});

/**
 * POST /apps/:id/regenerate-secret - 重新生成客户端密钥（同批原子吊销旧令牌）
 */
app.post('/apps/:id/regenerate-secret', async (c) => {
  const repo = createOAuthRepo(c);
  const id = c.req.param('id');
  const newSecret = await repo.regenerateSecret(id);
  scheduleAuditEvent(c, {
    domain: 'oauth',
    action: 'oauth.app.regenerate_secret',
    result: 'success',
    severity: 'critical',
    targetType: 'oauth_client',
    targetId: id,
    summary: `Regenerated client secret for OAuth application ${id}`,
  });
  return c.json({ success: true, data: { clientSecret: newSecret } });
});

/**
 * GET /apps/:id/tokens - 查看应用活跃令牌
 */
app.get('/apps/:id/tokens', async (c) => {
  const repo = new OAuthRepository(c.env.DB);
  const client = await repo.getClientById(c.req.param('id'));
  if (!client) {
    throw new NotFoundError('应用不存在');
  }
  const tokens = await repo.listTokensByClient(client.clientId);
  return c.json({ success: true, data: tokens });
});

/**
 * POST /apps/:id/revoke-tokens - 撤销应用所有令牌
 */
app.post('/apps/:id/revoke-tokens', async (c) => {
  const repo = new OAuthRepository(c.env.DB);
  const id = c.req.param('id');
  const client = await repo.getClientById(id);
  if (!client) {
    throw new NotFoundError('应用不存在');
  }
  const revokedCount = await repo.revokeAllForClient(client.clientId);
  scheduleAuditEvent(c, {
    domain: 'oauth',
    action: 'oauth.app.revoke_tokens',
    result: 'success',
    severity: 'high',
    targetType: 'oauth_client',
    targetId: client.id,
    target_label: client.name || client.id,
    summary: `Revoked all active OAuth tokens for application ${client.name || client.id}`,
    metadata: {
      clientId: client.clientId,
      revokedCount,
    },
  });
  return c.json({ success: true, data: { revokedCount } });
});

// ============================================
// OAuth2.0 授权码流程
// ============================================

const AuthorizeSchema = z
  .object({
    client_id: z.string().min(1),
    redirect_uri: SafeRedirectUriSchema,
    response_type: z.literal('code'),
    scope: z.string().optional(),
    state: z.string().optional(),
    code_challenge: z.string().regex(PKCE_VALUE_REGEX, '无效的 code_challenge').optional(),
    code_challenge_method: z.enum(['S256', 'plain']).optional(),
  })
  .strict();

const AuthorizeQuerySchema = z.object({
  client_id: z.string().min(1),
  redirect_uri: SafeRedirectUriSchema,
  response_type: z.literal('code'),
  scope: z.string().optional(),
  state: z.string().optional(),
  code_challenge: z.string().regex(PKCE_VALUE_REGEX, '无效的 code_challenge').optional(),
  code_challenge_method: z.enum(['S256', 'plain']).optional(),
});

const RevokeSchema = z
  .object({
    token: z.string().min(1),
    client_id: z.string().min(1),
    client_secret: z.string().min(1),
  })
  .strict();

const TokenSchema = z
  .object({
    grant_type: z.enum(['authorization_code', 'refresh_token']),
    code: z.string().optional(),
    redirect_uri: SafeRedirectUriSchema.optional(),
    client_id: z.string().min(1),
    client_secret: z.string().min(1),
    refresh_token: z.string().optional(),
    code_verifier: z.string().regex(PKCE_VALUE_REGEX, '无效的 code_verifier').optional(),
  })
  .strict();

/**
 * GET /authorize - 授权页面（返回授权信息供前端展示）
 * 前端调用此接口获取应用信息，用户确认后调用 POST /authorize
 */
app.get('/authorize', requirePermission('admin:full'), zValidator('query', AuthorizeQuerySchema), async (c) => {
  const { client_id, redirect_uri, scope, state, code_challenge, code_challenge_method } =
    c.req.valid('query');

  if (code_challenge_method && !code_challenge) {
    return c.json(
      { success: false, error: 'invalid_request', error_description: '缺少 code_challenge' },
      400
    );
  }
  if (isRemoteProtectedEnv(c.env) && code_challenge_method === 'plain') {
    return c.json(
      { success: false, error: 'invalid_request', error_description: '远端环境禁止 PKCE plain，仅允许 S256' },
      400
    );
  }

  const repo = new OAuthRepository(c.env.DB);
  const client = await repo.getClientByClientId(client_id);
  if (!client || !client.enabled) {
    return c.json(
      { success: false, error: 'invalid_client', error_description: '客户端不存在或已禁用' },
      400
    );
  }

  if (!client.redirectUris.includes(redirect_uri)) {
    return c.json(
      { success: false, error: 'invalid_redirect_uri', error_description: '回调地址不匹配' },
      400
    );
  }

  const requestedScopes = scope ? scope.split(' ') : client.scopes;
  const invalidScopes = requestedScopes.filter((s) => !client.scopes.includes(s));
  if (invalidScopes.length > 0) {
    return c.json(
      {
        success: false,
        error: 'invalid_scope',
        error_description: `无效的权限范围: ${invalidScopes.join(', ')}`,
      },
      400
    );
  }

  return c.json({
    success: true,
    data: {
      client: { name: client.name, description: client.description },
      redirectUri: redirect_uri,
      scopes: requestedScopes,
      state: state || null,
      ...(code_challenge ? { codeChallengeMethod: code_challenge_method || 'S256' } : {}),
    },
  });
});

/**
 * POST /authorize - 用户确认授权，生成授权码
 *
 * 与应用管理一致要求 admin:full：该端点会代表用户签发授权码，
 * 任何已认证主体（含低权限角色）都不应能随意铸造。
 */
app.post('/authorize', requirePermission('admin:full'), zValidator('json', AuthorizeSchema), async (c) => {
  const body = c.req.valid('json');
  const userId = c.get('user')?.id || c.get('user')?.sub;
  if (!userId) return c.json({ success: false, error: 'unauthorized' }, 401);

  if (body.code_challenge_method && !body.code_challenge) {
    return c.json(
      { success: false, error: 'invalid_request', error_description: '缺少 code_challenge' },
      400
    );
  }
  if (isRemoteProtectedEnv(c.env) && body.code_challenge_method === 'plain') {
    return c.json(
      { success: false, error: 'invalid_request', error_description: '远端环境禁止 PKCE plain，仅允许 S256' },
      400
    );
  }

  const repo = new OAuthRepository(c.env.DB);
  const client = await repo.getClientByClientId(body.client_id);
  if (!client || !client.enabled) {
    return c.json({ success: false, error: 'invalid_client' }, 400);
  }
  if (!client.redirectUris.includes(body.redirect_uri)) {
    return c.json({ success: false, error: 'invalid_redirect_uri' }, 400);
  }

  // 范围子集校验：与 GET /authorize 一致，禁止请求超出客户端注册范围的权限
  const requestedScopes = body.scope ? body.scope.split(' ') : client.scopes;
  const invalidScopes = requestedScopes.filter((s) => !client.scopes.includes(s));
  if (invalidScopes.length > 0) {
    return c.json(
      {
        success: false,
        error: 'invalid_scope',
        error_description: `无效的权限范围: ${invalidScopes.join(', ')}`,
      },
      400
    );
  }
  const { code } = await repo.createAuthorizationCode({
    clientId: body.client_id,
    userId,
    redirectUri: body.redirect_uri,
    scopes: requestedScopes,
    codeChallenge: body.code_challenge || null,
    codeChallengeMethod: body.code_challenge ? body.code_challenge_method || 'S256' : null,
  });

  scheduleAuditEvent(c, {
    domain: 'oauth',
    action: 'oauth.authorize',
    result: 'success',
    severity: 'high',
    targetType: 'oauth_client',
    targetId: client.id || body.client_id,
    target_label: client.name || body.client_id,
    summary: `Issued OAuth authorization code for client ${body.client_id}`,
    metadata: {
      clientId: body.client_id,
      redirectUri: body.redirect_uri,
      scopes: requestedScopes,
      pkceEnabled: Boolean(body.code_challenge),
    },
  });

  return c.json({ success: true, data: { code, state: body.state || null } });
});

/**
 * POST /token - 交换授权码获取访问令牌
 */
app.post('/token', oauthTokenRateLimit, zValidator('json', TokenSchema), async (c) => {
  const body = c.req.valid('json');
  const repo = createOAuthRepo(c);
  const pepper = resolveOAuthPepper(c.env);

  // 验证客户端
  const client = await repo.getClientByClientId(body.client_id);
  if (!client || !client.enabled) {
    return c.json({ success: false, error: 'invalid_client' }, 400);
  }
  if (!(await verifySecret(body.client_secret, client.clientSecret, pepper))) {
    return c.json({ success: false, error: 'invalid_client' }, 400);
  }

  if (body.grant_type === 'authorization_code') {
    if (!body.code || !body.redirect_uri) {
      return c.json(
        {
          success: false,
          error: 'invalid_request',
          error_description: '缺少 code 或 redirect_uri',
        },
        400
      );
    }

    const authCode = await repo.consumeAuthorizationCode(body.code);
    if (!authCode) {
      return c.json(
        { success: false, error: 'invalid_grant', error_description: '授权码无效或已过期' },
        400
      );
    }
    if (authCode.clientId !== body.client_id) {
      return c.json(
        { success: false, error: 'invalid_grant', error_description: '授权码与客户端不匹配' },
        400
      );
    }
    if (authCode.redirectUri !== body.redirect_uri) {
      return c.json(
        { success: false, error: 'invalid_grant', error_description: '回调地址不匹配' },
        400
      );
    }
    if (authCode.codeChallenge) {
      if (isRemoteProtectedEnv(c.env) && authCode.codeChallengeMethod === 'plain') {
        return c.json(
          { success: false, error: 'invalid_grant', error_description: '远端环境禁止 PKCE plain 校验' },
          400
        );
      }
      if (!body.code_verifier) {
        return c.json(
          { success: false, error: 'invalid_grant', error_description: '缺少 PKCE code_verifier' },
          400
        );
      }
      const pkceValid = await verifyPkceCodeVerifier(
        body.code_verifier,
        authCode.codeChallenge,
        authCode.codeChallengeMethod || 'S256'
      );
      if (!pkceValid) {
        return c.json(
          { success: false, error: 'invalid_grant', error_description: 'PKCE code_verifier 校验失败' },
          400
        );
      }
    }

    // CORE-04：授权码换取令牌前强制核验目标成员仍存在且处于启用状态
    if (typeof repo.isUserActive === 'function') {
      const userActive = await repo.isUserActive(authCode.userId);
      if (!userActive) {
        return c.json(
          { success: false, error: 'invalid_grant', error_description: '授权用户不存在或已被禁用' },
          401
        );
      }
    }

    // 令牌原文仅在本次响应中出现一次，服务端只存哈希（S-M1/S-L8）
    const accessToken = repo.generateAccessTokenValue();
    const refreshToken = client.grantTypes.includes('refresh_token')
      ? repo.generateRefreshTokenValue()
      : null;

    const token = await repo.createToken({
      clientId: body.client_id,
      userId: authCode.userId,
      scopes: authCode.scopes,
      accessToken,
      refreshToken,
    });

    scheduleAuditEvent(c, {
      domain: 'oauth',
      action: 'oauth.token.exchange',
      result: 'success',
      severity: 'normal',
      targetType: 'oauth_client',
      targetId: client.id || body.client_id,
      target_label: client.name || body.client_id,
      summary: `Exchanged authorization_code for OAuth client ${body.client_id}`,
      metadata: {
        clientId: body.client_id,
        grantType: 'authorization_code',
        userId: authCode.userId,
        scopes: token.scopes,
      },
    });

    return c.json({
      access_token: token.accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor((token.expiresAt - Date.now()) / 1000),
      refresh_token: token.refreshToken || undefined,
      scope: token.scopes.join(' '),
    });
  }

  if (body.grant_type === 'refresh_token') {
    if (!body.refresh_token) {
      return c.json(
        { success: false, error: 'invalid_request', error_description: '缺少 refresh_token' },
        400
      );
    }

    // 先查活跃令牌并校验 client_id 归属，防止跨客户端提交他人令牌触发误吊销 DoS
    const existingToken = await repo.getTokenByRefreshToken(body.refresh_token);
    if (existingToken) {
      if (existingToken.clientId !== body.client_id) {
        return c.json(
          { success: false, error: 'invalid_grant', error_description: '刷新令牌无效或已过期' },
          400
        );
      }
    } else {
      // S-L7：仅当已吊销令牌归属当前 client_id 时才视为泄露信号并吊销该 client 全部令牌
      const reuseDetected = await repo.detectAndContainRefreshTokenReuse(
        body.refresh_token,
        body.client_id
      );
      if (reuseDetected) {
        return c.json(
          {
            success: false,
            error: 'invalid_grant',
            error_description: '刷新令牌已被使用或泄露，已吊销该应用全部令牌',
          },
          401
        );
      }
      return c.json(
        { success: false, error: 'invalid_grant', error_description: '刷新令牌无效或已过期' },
        400
      );
    }

    // C-M1：吊销旧令牌与签发新令牌在同一 batch 原子完成，
    // 并发刷新同一 refresh_token 只有一个能成功
    const accessToken = repo.generateAccessTokenValue();
    const refreshToken = repo.generateRefreshTokenValue();
    let rotation;
    try {
      rotation = await repo.rotateRefreshToken({
        rawRefreshToken: body.refresh_token,
        clientId: body.client_id,
        userId: existingToken.userId,
        familyId: existingToken.familyId || null,
        scopes: existingToken.scopes,
        newAccessToken: accessToken,
        newRefreshToken: refreshToken,
      });
    } catch (error) {
      // 并发轮换败者：changes() 断言失败意味着共享令牌已被赢家吊销，
      // 属于"令牌已被使用"信号——走重用检测分支（限定当前 client_id），
      // 保证败者收到与重用一致的拒绝；其余错误原样上抛，不误伤令牌族
      if (!isPreviousWriteAssertionError(error)) {
        throw error;
      }
      await repo.detectAndContainRefreshTokenReuse(body.refresh_token, body.client_id);
      return c.json(
        {
          success: false,
          error: 'invalid_grant',
          error_description: '刷新令牌已被使用或泄露，已吊销该应用全部令牌',
        },
        401
      );
    }
    const token = rotation.token;

    scheduleAuditEvent(c, {
      domain: 'oauth',
      action: 'oauth.token.exchange',
      result: 'success',
      severity: 'normal',
      targetType: 'oauth_client',
      targetId: client.id || body.client_id,
      target_label: client.name || body.client_id,
      summary: `Rotated refresh_token for OAuth client ${body.client_id}`,
      metadata: {
        clientId: body.client_id,
        grantType: 'refresh_token',
        userId: existingToken.userId,
        scopes: token.scopes,
      },
    });

    return c.json({
      access_token: token.accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor((token.expiresAt - Date.now()) / 1000),
      refresh_token: token.refreshToken,
      scope: token.scopes.join(' '),
    });
  }

  return c.json({ success: false, error: 'unsupported_grant_type' }, 400);
});

/**
 * POST /revoke - 撤销令牌（挂载独立限流防暴力探测）
 */
app.post('/revoke', oauthTokenRateLimit, zValidator('json', RevokeSchema), async (c) => {
  const { token, client_id, client_secret } = c.req.valid('json');

  const repo = createOAuthRepo(c);
  const client = await repo.getClientByClientId(client_id);
  if (!client || !(await verifySecret(client_secret, client.clientSecret, resolveOAuthPepper(c.env)))) {
    return c.json({ success: false, error: 'invalid_client' }, 400);
  }

  await repo.revokeToken(token, client_id);
  scheduleAuditEvent(c, {
    domain: 'oauth',
    action: 'oauth.token.revoke',
    result: 'success',
    severity: 'normal',
    targetType: 'oauth_client',
    targetId: client.id || client_id,
    target_label: client.name || client_id,
    summary: `Revoked OAuth token for client ${client_id}`,
    metadata: { clientId: client_id },
  });
  return c.json({ success: true });
});

/**
 * GET /userinfo - 获取当前令牌用户信息（资源服务器示例）
 */
app.get('/userinfo', async (c) => {
  c.header('Cache-Control', 'private, no-store, max-age=0');
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ success: false, error: 'invalid_token' }, 401);
  }

  const accessToken = authHeader.slice(7);
  const repo = new OAuthRepository(c.env.DB);
  const token = await repo.getTokenByAccessToken(accessToken);
  if (!token) {
    return c.json({ success: false, error: 'invalid_token' }, 401);
  }

  return c.json({
    success: true,
    data: {
      userId: token.userId,
      clientId: token.clientId,
      scopes: token.scopes,
    },
  });
});

export default app;
