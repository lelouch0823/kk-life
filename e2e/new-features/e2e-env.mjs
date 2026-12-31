import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const WRANGLER_BIN = path.join(
  path.dirname(require.resolve('wrangler/package.json')),
  'bin',
  'wrangler.js'
);

/** 直接经 node 执行 wrangler 入口，避免 npx 包装层启动开销与网络检查 */
export function runWrangler(args, options = {}) {
  return execFileSync(process.execPath, [WRANGLER_BIN, ...args], {
    cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
    env: { ...process.env, CI: 'true', NO_UPDATE_NOTIFIER: '1' },
    timeout: 120_000,
    ...options,
  });
}

/**
 * 新功能本地 E2E 专用环境参数（不依赖未入库的 `.dev.vars`，不触碰开发者默认 `.wrangler/state`）。
 * - 默认独立端口 18788、独立持久化目录 `.wrangler/state-e2e`、独立 auth storageState 目录
 * - 所有密钥仅用于本机隔离 E2E 实例，长度满足 env-schema 最小长度要求
 */

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:18788';

export const PERSIST_DIR = path.resolve(ROOT, process.env.E2E_PERSIST_DIR || '.wrangler/state-e2e');

export const DEFAULT_DEV_STATE_DIR = path.resolve(ROOT, '.wrangler/state');

export const CRON_SECRET = process.env.CRON_SECRET || 'e2e-isolated-cron-secret-0123456789abcdef';
export const PASSWORD_PEPPER =
  process.env.PASSWORD_PEPPER || 'e2e-isolated-password-pepper-0123456789abcdef';
export const JWT_SECRET = process.env.JWT_SECRET || 'e2e-isolated-jwt-secret-0123456789abcdef';

export const AUTH_DIR =
  process.env.E2E_AUTH_DIR || path.join('/tmp', `kk-e2e-auth-${new URL(BASE_URL).port || '8787'}`);

export function assertIsolatedPersistDir(persistDir = PERSIST_DIR) {
  const resolved = path.resolve(persistDir);
  if (resolved === DEFAULT_DEV_STATE_DIR || resolved.startsWith(DEFAULT_DEV_STATE_DIR + path.sep)) {
    throw new Error(
      `安全红线：拒绝向开发者默认本地持久化目录写入破坏性 E2E 数据：${resolved}。请使用独立 E2E_PERSIST_DIR（默认 .wrangler/state-e2e）。`
    );
  }
  return resolved;
}
