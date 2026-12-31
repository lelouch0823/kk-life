import { execFileSync } from 'node:child_process';
import { ROOT } from './e2e-env.mjs';
import { bootstrapAuthSessions } from './bootstrap-auth.mjs';

/**
 * Playwright globalSetup（在隔离 webServer 就绪之后运行）：
 * 1. 对隔离持久化目录执行本地迁移与带显式护栏的种子脚本（脚本内部含安全目录校验与迁移幂等）
 * 2. 为全部测试角色引导真实登录/刷新会话到隔离 storageState 目录
 */
export default async function globalSetup() {
  execFileSync('node', ['e2e/new-features/seed-local.mjs'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ALLOW_DESTRUCTIVE_E2E_SEED: '1' },
    timeout: 180_000,
  });
  await bootstrapAuthSessions();
}
