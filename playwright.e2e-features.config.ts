import { defineConfig, devices } from '@playwright/test';
import { BASE_URL } from './e2e/new-features/e2e-env.mjs';

const parsed = new URL(BASE_URL);
const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));

/**
 * 新功能本地全量 E2E 专用配置：
 * - 独立端口（默认 18788，不占用/不依赖开发者 8787 服务）
 * - 独立持久化目录（默认 `.wrangler/state-e2e`，启动器自动清理 KV 限流缓存，绝不写 `.wrangler/state`）
 * - globalSetup 自动完成本地迁移 → 破坏性护栏种子 → 会话引导，无需手工预跑脚本或 `.dev.vars`
 */
export default defineConfig({
  testDir: './e2e/new-features',
  testMatch: '**/*.spec.ts',
  globalSetup: './e2e/new-features/isolated-global-setup.mjs',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [
    ['html', { open: 'never', outputFolder: 'test-results/e2e-features-report' }],
    ['list'],
  ],
  outputDir: 'test-results/e2e-features',
  use: {
    baseURL: BASE_URL,
    // 本地回环专用测试开关（isRemoteProtectedEnv 强制拦截生产/预览），避免连跑多套 UI 触发全局 100/min 限流；
    // 登录错误凭据提示、权限 RBAC 等业务断言仍完整走真实中间件
    extraHTTPHeaders: { 'X-Test-Bypass-RateLimit': '1' },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer:
    process.env.E2E_EXTERNAL_SERVER === '1'
      ? undefined
      : {
          // 直接启动单个 Node 进程（不要 `pnpm build && ...` shell 包装，避免信号卡在 shell 无法停机）；
          // 前端 dist 构建由 run-e2e-features.mjs 外层先完成
          command: 'node e2e/new-features/start-isolated-server.mjs',
          url: `${parsed.origin}/api/ping`,
          reuseExistingServer: false,
          timeout: 120_000,
          // 必须显式开启优雅停机：Playwright 会对进程组发 SIGTERM，由启动器先停 workerd 再还原 wrangler.toml；
          // 否则默认 SIGKILL 只杀外层 sh 而残留孙进程持管道导致卡死
          gracefulShutdown: { signal: 'SIGTERM', timeout: 20000 },
        },
});
