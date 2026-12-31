#!/usr/bin/env node
/**
 * E2E 认证会话引导器：为每个种子账号维护一份可用的 Playwright storageState。
 *
 * 安全与限流策略：
 * - 默认写入隔离目录（见 `e2e-env.mjs`，按端口区分，不与其它测试共享），可用 `E2E_AUTH_DIR` 覆盖；
 * - cookie domain 与 secure 根据 `BASE_URL` 动态解析（支持 `localhost` 与 `127.0.0.1`）；
 * - 仅持久化 cookies（`origins: []`），避免旧 localStorage `app-locale` 污染后续 UI 测试；
 * - 先 `/api/v1/auth/refresh` 续期（Refresh 限流独立于 Login），失败才走登录接口。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { USERS } from './fixtures.mjs';
import { AUTH_DIR, BASE_URL } from './e2e-env.mjs';

const BASE = BASE_URL;
const PARSED_BASE = new URL(BASE);

function parseSetCookies(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const cookies = [];
  for (const line of raw) {
    const [pair, ...attrs] = line.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const cookie = {
      name,
      value,
      domain: PARSED_BASE.hostname,
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: PARSED_BASE.protocol === 'https:',
      sameSite: 'Lax',
    };
    for (const attr of attrs) {
      const [k, v] = attr.split('=').map((x) => (x || '').trim());
      const key = k.toLowerCase();
      if (key === 'path' && v) cookie.path = v;
      if (key === 'max-age' && v) cookie.expires = Math.floor(Date.now() / 1000) + Number(v);
      if (key === 'httponly') cookie.httpOnly = true;
      if (key === 'secure') cookie.secure = true;
      if (key === 'samesite' && v)
        cookie.sameSite = v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
    }
    cookies.push(cookie);
  }
  return cookies;
}

function mergeCookies(existing = [], incoming = []) {
  if (!incoming.length) return existing;
  const byName = new Map(existing.map((c) => [c.name, c]));
  for (const c of incoming) byName.set(c.name, c);
  return [...byName.values()];
}

function cookieHeaderFromState(state) {
  return (state.cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function refreshWithState(state, user) {
  const cookieHeader = cookieHeaderFromState(state);
  if (!cookieHeader) return null;
  const endpoints =
    user.role === 'sales'
      ? ['/api/v1/auth/refresh', '/api/sales/auth/refresh']
      : ['/api/v1/auth/refresh'];
  for (const endpoint of endpoints) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await fetch(`${BASE}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: '{}',
      });
      if (res.status === 429) {
        const waitSec = Math.min(Number(res.headers.get('retry-after')) || 60, 65);
        console.log(`[auth-bootstrap] 429 on refresh for ${user.username}; waiting ${waitSec}s`);
        await sleep(waitSec * 1000);
        continue;
      }
      if (res.status !== 200) break;
      const body = await res.json().catch(() => null);
      if (!body?.success) break;
      const cookies = parseSetCookies(res);
      if (cookies.length > 0) {
        return {
          cookies: mergeCookies(state.cookies || [], cookies),
          origins: [],
        };
      }
    }
  }
  return null;
}

async function loginUser(user) {
  const isSales = user.role === 'sales';
  const endpoint = isSales ? '/api/sales/auth/login' : '/api/v1/auth/login';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await fetch(`${BASE}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user.username, password: user.password }),
    });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after')) || 60;
      console.log(
        `[auth-bootstrap] 429 for ${user.username}; waiting ${Math.min(retryAfter, 65)}s`
      );
      await sleep(Math.min(retryAfter, 65) * 1000);
      continue;
    }
    const body = await res.json().catch(() => null);
    if (res.status !== 200 || !body?.success) {
      throw new Error(
        `login failed for ${user.username}: HTTP ${res.status} ${JSON.stringify(body)}`
      );
    }
    const cookies = parseSetCookies(res);
    if (cookies.length === 0) throw new Error(`no Set-Cookie returned for ${user.username}`);
    return { cookies, origins: [] };
  }
  throw new Error(`login failed after retries for ${user.username}`);
}

export async function bootstrapAuthSessions() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const targets = [
    USERS.admin,
    USERS.buyer,
    USERS.managerSz,
    USERS.viewer,
    USERS.limitedBuyer,
    USERS.salesSz,
    USERS.salesBj,
  ];

  let refreshed = 0;
  let loggedIn = 0;
  for (const user of targets) {
    const authFile = path.join(AUTH_DIR, `${user.username}.json`);
    if (fs.existsSync(authFile)) {
      try {
        const existing = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        const renewed = await refreshWithState(existing, user);
        if (renewed) {
          fs.writeFileSync(authFile, JSON.stringify(renewed, null, 2), 'utf8');
          refreshed += 1;
          continue;
        }
      } catch {
        // fallthrough to login
      }
    }
    const state = await loginUser(user);
    fs.writeFileSync(authFile, JSON.stringify(state, null, 2), 'utf8');
    loggedIn += 1;
  }
  console.log(
    `[auth-bootstrap] done: refreshed=${refreshed}, loggedIn=${loggedIn}, dir=${AUTH_DIR}`
  );
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  bootstrapAuthSessions().catch((err) => {
    console.error('[auth-bootstrap] failed:', err);
    process.exit(1);
  });
}
