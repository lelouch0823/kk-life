#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  BASE_URL,
  CRON_SECRET,
  JWT_SECRET,
  PASSWORD_PEPPER,
  PERSIST_DIR,
  ROOT,
  assertIsolatedPersistDir,
} from './e2e-env.mjs';

/**
 * 启动隔离的新功能本地 E2E Wrangler Pages Dev（不改配置留档、停机自动还原）：
 * - 使用隔离持久化目录 `.wrangler/state-e2e`（拒绝默认 `.wrangler/state`），每次启动清理隔离 KV
 * - Wrangler 4.173 顶层 `[ai]` 绑定本地会要求远端授权，因此启动期间临时注释 `[ai]`，并在子进程
 *   完全退出后再原子恢复 `wrangler.toml`（进程退出时也同步兜底恢复，外层 runner 还有第三层 finally 恢复）
 * - 所有测试密钥经 `--env-file` + `--binding` 显式注入，不依赖开发者 `.dev.vars`
 */

assertIsolatedPersistDir(PERSIST_DIR);
process.chdir(ROOT);

const require = createRequire(import.meta.url);
const wranglerBin = path.join(
  path.dirname(require.resolve('wrangler/package.json')),
  'bin',
  'wrangler.js'
);

const tomlPath = path.join(ROOT, 'wrangler.toml');
const backupPath = path.join(ROOT, '.wrangler', 'wrangler.toml.e2e-backup');
const envFilePath = path.join(ROOT, '.wrangler', 'e2e.dev.vars.generated');
fs.mkdirSync(path.join(ROOT, '.wrangler'), { recursive: true });

// 自愈：若上次被 SIGKILL 留下备份文件，先恢复原始配置再读取
if (fs.existsSync(backupPath)) {
  fs.writeFileSync(tomlPath, fs.readFileSync(backupPath));
  fs.rmSync(backupPath, { force: true });
}

const originalToml = fs.readFileSync(tomlPath);
fs.writeFileSync(backupPath, originalToml);
fs.rmSync(path.join(PERSIST_DIR, 'v3', 'kv'), { recursive: true, force: true });

function stripTopLevelAiBinding(tomlText) {
  const lines = tomlText.split('\n');
  const out = [];
  let skippingAi = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[ai\]\s*$/.test(trimmed)) {
      skippingAi = true;
      continue;
    }
    if (skippingAi) {
      if (trimmed.startsWith('[')) skippingAi = false;
      else continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

let restored = false;
function restoreWranglerTomlSync() {
  if (restored) return;
  restored = true;
  try {
    fs.writeFileSync(tomlPath, originalToml);
    fs.rmSync(backupPath, { force: true });
    fs.rmSync(envFilePath, { force: true });
  } catch (err) {
    console.error('[e2e-server] failed to restore wrangler.toml:', err);
  }
}
process.on('exit', restoreWranglerTomlSync);

const envPairs = {
  BASIC_USER: 'admin',
  BASIC_PASS: 'E2eAdmin!23456',
  JWT_SECRET,
  PASSWORD_PEPPER,
  CRON_SECRET,
  ACTION_SLOT_ENCRYPTION_KEY: 'e2e-isolated-action-slot-key-0123456789',
  SETTINGS_ENCRYPTION_KEY: 'e2e-isolated-settings-key-0123456789',
  ERP_ENCRYPTION_SECRET: 'e2e-isolated-erp-secret-0123456789',
  APP_BASE_URL: new URL(BASE_URL).origin,
  PROCUREMENT_INTEL_SEARCH_PROVIDER: 'none',
  PROCUREMENT_INTEL_LLM_TIMEOUT_MS: '3000',
  PROCUREMENT_INTEL_FETCH_TIMEOUT_MS: '1500',
  VISUAL_SEARCH_ENABLED: 'false',
  EMAIL_ENABLED: 'false',
  ALLOW_MISSING_IDEMPOTENCY_KEY: 'true',
};
fs.writeFileSync(
  envFilePath,
  Object.entries(envPairs)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n',
  'utf8'
);

const parsed = new URL(BASE_URL);
const hostname = parsed.hostname || '127.0.0.1';
const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));

// 原子写入临时去掉顶层 [ai] 的 wrangler.toml
const tmpToml = path.join(ROOT, 'wrangler.toml.e2e-tmp');
fs.writeFileSync(tmpToml, stripTopLevelAiBinding(originalToml.toString('utf8')), 'utf8');
fs.renameSync(tmpToml, tomlPath);

const args = [
  wranglerBin,
  'pages',
  'dev',
  'dist',
  '--ip',
  hostname,
  '--port',
  String(port),
  '--persist-to',
  PERSIST_DIR,
  '--env-file',
  envFilePath,
];
for (const [k, v] of Object.entries(envPairs)) {
  args.push('--binding', `${k}=${v}`);
}

const child = spawn(process.execPath, args, {
  cwd: ROOT,
  detached: process.platform !== 'win32',
  stdio: 'inherit',
  env: { ...process.env, CI: 'true' },
});

let shuttingDown = false;
let exitCodeResult = 0;

async function shutdownAndRestore(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  exitCodeResult = exitCode;

  if (child.exitCode === null && child.signalCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 6000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  // 子进程完全退出后才恢复 wrangler.toml，避免文件 watcher 热重载触发远端 AI 连接
  restoreWranglerTomlSync();
  process.exit(exitCodeResult);
}

process.on('SIGTERM', () => {
  void shutdownAndRestore(0);
});
process.on('SIGINT', () => {
  void shutdownAndRestore(0);
});

child.on('error', (err) => {
  console.error('[e2e-server] spawn failed:', err);
  void shutdownAndRestore(1);
});

child.on('exit', (code, signal) => {
  if (shuttingDown) return;
  restoreWranglerTomlSync();
  if (code !== 0) {
    console.error(`[e2e-server] wrangler exited early (code=${code}, signal=${signal})`);
  }
  process.exit(code || 0);
});
