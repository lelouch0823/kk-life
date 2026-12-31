#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { ROOT } from './e2e-env.mjs';

/**
 * `pnpm test:e2e:new-features` 外层包装器：
 * 兜底备份/恢复 `wrangler.toml`（即使 Playwright 或其 webServer 子进程被异常杀死，也在 finally 校验还原），
 * 并将所有命令行参数原样转发给 Playwright（例如传具体 spec 路径只跑部分用例）。
 */
const tomlPath = path.join(ROOT, 'wrangler.toml');
const backupPath = path.join(ROOT, '.wrangler', 'wrangler.toml.e2e-backup');
const originalToml = fs.readFileSync(tomlPath);

let child = null;
let exiting = false;
function ensureTomlRestored() {
  try {
    const current = fs.readFileSync(tomlPath);
    if (!current.equals(originalToml)) {
      fs.writeFileSync(tomlPath, originalToml);
      console.log('[e2e-runner] restored wrangler.toml from runner backup');
    }
    if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
  } catch (err) {
    console.error('[e2e-runner] restore check failed:', err);
  }
}

async function run() {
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

  const exitCode = await new Promise((resolve) => {
    child = spawn(process.execPath, args, {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env },
    });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    child.on('error', (err) => {
      console.error('[e2e-runner] failed to spawn playwright:', err);
      resolve(1);
    });
  });

  ensureTomlRestored();
  process.exit(exitCode);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (exiting) return;
    exiting = true;
    try {
      child?.kill('SIGTERM');
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 3000));
    ensureTomlRestored();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}
process.on('exit', ensureTomlRestored);

run();
