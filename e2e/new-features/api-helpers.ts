import { expect, request as pwRequest, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { API } from './fixtures.mjs';

export const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8787';
export const ROOT = path.resolve(import.meta.dirname, '../..');
export const AUTH_DIR = process.env.E2E_AUTH_DIR || '/tmp/kk-e2e-auth';

export function authStatePath(user: { username: string }): string {
  return path.join(AUTH_DIR, `${user.username}.json`);
}

export function runSeed(): void {
  execFileSync('node', ['e2e/new-features/seed-local.mjs'], {
    cwd: ROOT,
    stdio: 'ignore',
    timeout: 120_000,
  });
}

export function d1All<T = Record<string, unknown>>(sql: string): T[] {
  const out = execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql],
    { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 }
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

/**
 * 复用 bootstrap-auth.mjs 创建的真实登录会话（storageState），避免反复调用登录接口触发 10 次/分钟 IP 限流。
 * 若会话失效，会回退到真实登录接口（仅异常重试时发生）。
 */
async function sessionFromAuthState(user: {
  username: string;
  password: string;
}): Promise<APIRequestContext> {
  const stateFile = authStatePath(user);
  if (fs.existsSync(stateFile)) {
    const ctx = await pwRequest.newContext({ baseURL: BASE_URL, storageState: stateFile });
    const me = await ctx.get('/api/v1/auth/me');
    if (me.status() === 200) return ctx;
    await ctx.dispose();
  }
  // 回退：真实登录并持久化 storageState
  const ctx = await pwRequest.newContext({ baseURL: BASE_URL });
  const endpoint = user.username.includes('sales') ? API.salesLogin : API.adminLogin;
  const res = await ctx.post(endpoint, {
    data: { username: user.username, password: user.password },
  });
  const body = (await res.json()) as { success?: boolean; error?: string };
  expect(res.status(), `login ${user.username}: ${JSON.stringify(body)}`).toBe(200);
  expect(body.success).toBe(true);
  await ctx.storageState({ path: stateFile });
  return ctx;
}

export async function createAdminSession(user: {
  username: string;
  password: string;
}): Promise<APIRequestContext> {
  return sessionFromAuthState(user);
}

export async function createSalesSession(user: {
  username: string;
  password: string;
}): Promise<APIRequestContext> {
  return sessionFromAuthState(user);
}

export function uniqueKey(prefix = 'e2e'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function drainOutbox(): Promise<void> {
  const res = await fetch(`${BASE_URL}${API.cronOutbox}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer local-e2e-cron-secret-32-chars-minimum' },
  });
  expect([200, 202]).toContain(res.status);
  // 若 poller 因短时间租约跳过，稍等后再触发一次（最多 3 次）
  for (let i = 0; i < 2; i += 1) {
    const body = (await res
      .clone()
      .json()
      .catch(() => null)) as { data?: { claimed?: number; skipped?: boolean } } | null;
    if (body?.data?.skipped) {
      await new Promise((r) => setTimeout(r, 800));
      const retry = await fetch(`${BASE_URL}${API.cronOutbox}?phase=dispatch`, {
        method: 'POST',
        headers: { Authorization: 'Bearer local-e2e-cron-secret-32-chars-minimum' },
      });
      expect([200, 202]).toContain(retry.status);
      break;
    }
    break;
  }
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
