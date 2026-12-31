#!/usr/bin/env node
/**
 * E2E 认证会话引导器：为每个种子账号维护一份可用的 Playwright storageState（/tmp/kk-e2e-auth/<username>.json）。
 *
 * 策略（避免撞登录接口 10 次/分钟 IP 限流）：
 * 1. 先尝试用现有 storageState 的 refresh cookie 调 `/api/v1/auth/refresh`（或销售端 `/api/sales/auth/refresh`）续期，
 *    成功则合并新 Set-Cookie 写回 storageState（不消耗登录限流额度，Refresh 单独 30 次/分钟）；
 * 2. 仅当 refresh 失效（401）时，才对单个账号走真实登录接口并保存新 storageState；
 * 3. 若遇到 429，读取 Retry-After（或等待 60s）后重试。
 */
import fs from 'node:fs';
import path from 'node:path';
import { USERS } from './fixtures.mjs';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8787';
const AUTH_DIR = process.env.E2E_AUTH_DIR || '/tmp/kk-e2e-auth';
fs.mkdirSync(AUTH_DIR, { recursive: true });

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
      domain: '127.0.0.1',
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: false,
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
      ? ['/api/sales/auth/refresh', '/api/v1/auth/refresh']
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
          origins: state.origins || [],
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
console.log(`[auth-bootstrap] done: refreshed=${refreshed}, loggedIn=${loggedIn}, dir=${AUTH_DIR}`);
