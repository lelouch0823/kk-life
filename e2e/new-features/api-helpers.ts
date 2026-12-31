import { expect, request as pwRequest, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { API } from './fixtures.mjs';
import { AUTH_DIR, BASE_URL, CRON_SECRET, PERSIST_DIR, ROOT, runWrangler } from './e2e-env.mjs';

export { BASE_URL, ROOT, AUTH_DIR };

export function authStatePath(user: { username: string }): string {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  return path.join(AUTH_DIR, `${user.username}.json`);
}

export function runSeed(): void {
  execFileSync('node', ['e2e/new-features/seed-local.mjs'], {
    cwd: ROOT,
    stdio: 'ignore',
    timeout: 180_000,
    env: { ...process.env, ALLOW_DESTRUCTIVE_E2E_SEED: '1' },
  });
}

export function d1All<T = Record<string, unknown>>(sql: string): T[] {
  const out = String(
    runWrangler(
      ['d1', 'execute', 'DB', '--local', '--persist-to', PERSIST_DIR, '--json', '--command', sql],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      }
    )
  );
  const start = out.indexOf('[');
  const end = out.lastIndexOf(']');
  if (start < 0 || end < start) return [];
  const parsed = JSON.parse(out.slice(start, end + 1));
  return (parsed?.[0]?.results || []) as T[];
}

export function d1Exec(sql: string): void {
  d1All(sql);
}

async function saveCookiesOnly(ctx: APIRequestContext, filePath: string): Promise<void> {
  const state = await ctx.storageState();
  fs.writeFileSync(
    filePath,
    JSON.stringify({ cookies: state.cookies || [], origins: [] }, null, 2),
    'utf8'
  );
}

/**
 * 复用真实登录会话（storageState）；access token 过期时优先走 refresh 接口续期并写回，
 * 仅 refresh 失效才回退登录接口，避免撞登录 10 次/分钟限流。
 */
async function sessionFromAuthState(user: {
  username: string;
  password: string;
  role?: string;
}): Promise<APIRequestContext> {
  const stateFile = authStatePath(user);
  if (fs.existsSync(stateFile)) {
    const ctx = await pwRequest.newContext({
      baseURL: BASE_URL,
      storageState: stateFile,
      extraHTTPHeaders: { 'X-Test-Bypass-RateLimit': '1' },
    });
    const me = await ctx.get('/api/v1/auth/me');
    if (me.status() === 200) return ctx;

    const endpoints = ['/api/v1/auth/refresh', '/api/sales/auth/refresh'];
    for (const endpoint of endpoints) {
      const res = await ctx.post(endpoint, { data: {} });
      if (res.status() === 200) {
        const body = (await res.json().catch(() => null)) as { success?: boolean } | null;
        if (body?.success !== false) {
          await saveCookiesOnly(ctx, stateFile);
          return ctx;
        }
      }
    }
    await ctx.dispose();
  }

  // 回退：真实登录并持久化 cookies-only storageState
  const ctx = await pwRequest.newContext({
    baseURL: BASE_URL,
    extraHTTPHeaders: { 'X-Test-Bypass-RateLimit': '1' },
  });
  const endpoint =
    user.role === 'sales' || user.username.includes('sales') ? API.salesLogin : API.adminLogin;
  const res = await ctx.post(endpoint, {
    data: { username: user.username, password: user.password },
  });
  const body = (await res.json()) as { success?: boolean; error?: string };
  expect(res.status(), `login ${user.username}: ${JSON.stringify(body)}`).toBe(200);
  expect(body.success).toBe(true);
  await saveCookiesOnly(ctx, stateFile);
  return ctx;
}

export async function createAdminSession(user: {
  username: string;
  password: string;
  role?: string;
}): Promise<APIRequestContext> {
  return sessionFromAuthState(user);
}

export async function createSalesSession(user: {
  username: string;
  password: string;
  role?: string;
}): Promise<APIRequestContext> {
  return sessionFromAuthState(user);
}

export function uniqueKey(prefix = 'e2e'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function drainOutbox(): Promise<void> {
  const headers = { Authorization: `Bearer ${CRON_SECRET}` };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const url = `${BASE_URL}${API.cronOutbox}?phase=dispatch`;
    const res = await fetch(url, { method: 'POST', headers });
    expect([200, 202], `cron outbox HTTP ${res.status}`).toContain(res.status);
    const body = (await res.json().catch(() => null)) as {
      data?: { claimed?: number; skipped?: boolean };
    } | null;
    if (!body?.data?.skipped) return;
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw new Error('drainOutbox skipped after max attempts');
}

export async function waitFor<T>(
  fn: () => T | null | undefined | false,
  timeoutMs = 8000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 250));
  }
}
