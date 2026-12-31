import fs from 'node:fs';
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

export const E2E_SERVER_LOCK_PATH = path.join(ROOT, '.wrangler', 'e2e-server.lock');
export const E2E_LOCK_HELD_BY_PID_ENV = 'E2E_SERVER_LOCK_HELD_BY_PID';

export const CRON_SECRET = process.env.CRON_SECRET || 'e2e-isolated-cron-secret-0123456789abcdef';
export const PASSWORD_PEPPER =
  process.env.PASSWORD_PEPPER || 'e2e-isolated-password-pepper-0123456789abcdef';
export const JWT_SECRET = process.env.JWT_SECRET || 'e2e-isolated-jwt-secret-0123456789abcdef';

export const AUTH_DIR =
  process.env.E2E_AUTH_DIR || path.join('/tmp', `kk-e2e-auth-${new URL(BASE_URL).port || '8787'}`);

function normalizePlatformCase(targetPath) {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? targetPath.toLowerCase()
    : targetPath;
}

/**
 * 将路径基于 ROOT 绝对化并展开真实符号链接（若路径本身尚未创建，则对最近存在祖先做 realpathSync，
 * 同时递归解析悬挂 symlink），并在大小写不敏感平台（darwin/win32）执行小写归一化。
 */
function resolveCanonicalPath(targetPath, depth = 0) {
  if (depth > 40) {
    throw new Error(`安全红线：持久化目录符号链接层级过深：${targetPath}`);
  }
  const abs = path.resolve(ROOT, targetPath);
  const remainder = [];
  let cursor = abs;

  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      const joined = remainder.length > 0 ? path.join(real, ...remainder.reverse()) : real;
      return normalizePlatformCase(joined);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      // 处理指向尚未创建目标的悬挂符号链接，防止经 symlink 指向未创建的 .wrangler/state 绕过校验
      try {
        const lstat = fs.lstatSync(cursor);
        if (lstat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cursor);
          const resolvedLink = path.resolve(path.dirname(cursor), linkTarget);
          const nextPath =
            remainder.length > 0 ? path.join(resolvedLink, ...remainder.reverse()) : resolvedLink;
          return resolveCanonicalPath(nextPath, depth + 1);
        }
      } catch {
        // cursor 自身不存在，继续向最近存在祖先回溯
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return normalizePlatformCase(abs);
      }
      remainder.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function assertIsolatedPersistDir(persistDir = PERSIST_DIR) {
  const resolved = path.resolve(ROOT, persistDir);
  const canonicalTarget = resolveCanonicalPath(resolved);
  const canonicalDevState = resolveCanonicalPath(DEFAULT_DEV_STATE_DIR);
  if (
    canonicalTarget === canonicalDevState ||
    canonicalTarget.startsWith(canonicalDevState + path.sep)
  ) {
    throw new Error(
      `安全红线：拒绝向开发者默认本地持久化目录写入破坏性 E2E 数据：${resolved}。请使用独立 E2E_PERSIST_DIR（默认 .wrangler/state-e2e）。`
    );
  }
  return resolved;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

export function readE2eServerLock(lockPath = E2E_SERVER_LOCK_PATH) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : null,
      createdAt: typeof parsed?.createdAt === 'string' ? parsed.createdAt : null,
    };
  } catch {
    return null;
  }
}

/**
 * 校验外部（如父 runner）声明持有的锁是否确实由该存活 PID 持有。
 */
export function isE2eServerLockHeldBy(ownerPid, lockPath = E2E_SERVER_LOCK_PATH) {
  const pid = Number(ownerPid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isProcessAlive(pid)) return false;
  const info = readE2eServerLock(lockPath);
  return info?.pid === pid;
}

/**
 * 基于 O_EXCL 获取 `.wrangler/e2e-server.lock` 排他锁，防止并发 E2E 启动互相覆盖/损坏 `wrangler.toml`。
 * - 若锁已存在且对应 PID 已不存在（ESRCH），自动清理陈旧锁并重试一次；
 * - 若对应 PID 仍存活，立即抛错拒绝并发启动。
 */
export function acquireE2eServerLock(lockPath = E2E_SERVER_LOCK_PATH) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + '\n';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      return {
        lockPath,
        pid: process.pid,
        release() {
          if (released) return;
          released = true;
          try {
            const current = readE2eServerLock(lockPath);
            if (!current || current.pid === process.pid) {
              fs.rmSync(lockPath, { force: true });
            }
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      const existing = readE2eServerLock(lockPath);
      if (existing?.pid && isProcessAlive(existing.pid)) {
        throw new Error(
          `并发启动被拒绝：已有 E2E 实例持有锁 ${lockPath}（pid=${existing.pid}, createdAt=${existing.createdAt || 'unknown'}）。请等待其退出后再启动。`
        );
      }

      // 若锁文件刚由并发进程创建尚未写完内容，避免误判为陈旧锁
      if (!existing) {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs < 2000) {
            throw new Error(
              `并发启动被拒绝：检测到另一进程正在初始化锁文件 ${lockPath}，请稍后重试。`
            );
          }
        } catch (statErr) {
          if (statErr?.code !== 'ENOENT') throw statErr;
        }
      }

      if (attempt === 0) {
        // 对应 PID 已不存活（ESRCH）或陈旧锁，清理后重试一次
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // ignore
        }
        continue;
      }

      throw new Error(`并发启动被拒绝：无法获取排他锁 ${lockPath}（重试后仍被其他进程占用）。`);
    }
  }

  throw new Error(`无法获取排他锁 ${lockPath}`);
}
