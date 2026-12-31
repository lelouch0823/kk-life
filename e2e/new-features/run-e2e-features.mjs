#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import {
  E2E_LOCK_HELD_BY_PID_ENV,
  E2E_SERVER_LOCK_PATH,
  ROOT,
  acquireE2eServerLock,
} from './e2e-env.mjs';

/**
 * `pnpm test:e2e:new-features` 外层包装器：
 * - 持有 `.wrangler/e2e-server.lock` O_EXCL 排他锁（通过环境变量通知子进程 `start-isolated-server.mjs`），
 *   彻底杜绝并发 E2E 互相覆写 `wrangler.toml`；
 * - 兜底备份/恢复 `wrangler.toml`（即使 Playwright 或其 webServer 子进程被异常杀死，也在子进程完全退出后还原）；
 * - 并将所有命令行参数原样转发给 Playwright（例如传具体 spec 路径只跑部分用例）。
 */
const wranglerMetaDir = path.join(ROOT, '.wrangler');
const tomlPath = path.join(ROOT, 'wrangler.toml');
const backupPath = path.join(wranglerMetaDir, 'wrangler.toml.e2e-backup');
const patchedTomlPath = path.join(wranglerMetaDir, 'wrangler.toml.e2e-patched');

const serverLock = acquireE2eServerLock(E2E_SERVER_LOCK_PATH);

// 自愈：若上次被 SIGKILL 残留备份文件，先恢复原始 wrangler.toml 再记录基准内容
if (fs.existsSync(backupPath)) {
  fs.writeFileSync(tomlPath, fs.readFileSync(backupPath));
  fs.rmSync(backupPath, { force: true });
}
const originalToml = fs.readFileSync(tomlPath);

let child = null;
let childExitPromise = null;
let exiting = false;

function ensureTomlRestored() {
  try {
    const current = fs.readFileSync(tomlPath);
    if (!current.equals(originalToml)) {
      fs.writeFileSync(tomlPath, originalToml);
      console.log('[e2e-runner] restored wrangler.toml from runner backup');
    }
    if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
    if (fs.existsSync(patchedTomlPath)) fs.rmSync(patchedTomlPath, { force: true });
  } catch (err) {
    console.error('[e2e-runner] restore check failed:', err);
  }
}

function cleanupAndReleaseLock() {
  ensureTomlRestored();
  serverLock.release();
}

/**
 * 优雅终止子进程：转发 SIGTERM 并显式等待 exit（超时 22s 对齐 Playwright gracefulShutdown: 20s），
 * 超时后兜底 SIGKILL 并再最多等待 3s 确认退出，确保不再有存活子进程接触 wrangler.toml。
 */
function waitForChildTermination(proc, exitPromise, termTimeoutMs = 22_000, killTimeoutMs = 3_000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let killTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };
    if (exitPromise) {
      exitPromise.then(finish, finish);
    } else {
      proc.once('exit', finish);
    }
    const termTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      killTimer = setTimeout(finish, killTimeoutMs);
    }, termTimeoutMs);
    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

async function run() {
  try {
    // 前端产物构建在启动 Playwright 之前完成，确保 webServer.command 是无 shell 包装的单一 Node 进程
    if (process.env.E2E_SKIP_BUILD !== '1' && process.env.E2E_EXTERNAL_SERVER !== '1') {
      console.log('[e2e-runner] building frontend dist (vite build)...');
      execFileSync(
        process.execPath,
        [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'],
        {
          cwd: ROOT,
          stdio: 'inherit',
        }
      );
    }

    const cliPath = path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js');
    const args = [
      cliPath,
      'test',
      '-c',
      'playwright.e2e-features.config.ts',
      ...process.argv.slice(2),
    ];

    childExitPromise = new Promise((resolve) => {
      child = spawn(process.execPath, args, {
        cwd: ROOT,
        stdio: 'inherit',
        env: {
          ...process.env,
          [E2E_LOCK_HELD_BY_PID_ENV]: String(process.pid),
        },
      });
      child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      child.once('error', (err) => {
        console.error('[e2e-runner] failed to spawn playwright:', err);
        resolve(1);
      });
    });

    const exitCode = await childExitPromise;
    if (exiting) return;
    cleanupAndReleaseLock();
    process.exit(exitCode);
  } catch (err) {
    console.error('[e2e-runner] failed:', err);
    cleanupAndReleaseLock();
    process.exit(1);
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (exiting) return;
    exiting = true;
    await waitForChildTermination(child, childExitPromise, 22_000, 3_000);
    cleanupAndReleaseLock();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}
process.on('exit', cleanupAndReleaseLock);

run();
