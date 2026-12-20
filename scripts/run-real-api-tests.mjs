import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const fileSets = {
  smoke: [
    'test/manage-products-authz.test.js',
    'test/manage-products-barcode-rule.test.js',
    'test/manage-products-batch.test.js',
    'test/manage-products-workflow.test.js',
    'test/manage-inventory-linkage-workflow.test.js',
    'test/customers-real-api.test.js',
    'test/salespersons-real-api.test.js',
    'test/sales-files-real-api.test.js',
    'test/dashboard-stats-real-api.test.js',
    'test/search-tags-real-api.test.js',
    'test/order-module-real-api.test.js',
    'test/folders-real-api.test.js',
    'test/public-share-real-api.test.js',
    'test/public-space-real-api.test.js',
    'test/sales-order-collaboration-real-api.test.js',
    'test/sales-product-availability-real-api.test.js',
    'test/sales-spaces-real-api.test.js',
    'test/uploads-real-api.test.js',
  ],
  coverage: [
    'test/manage-products-authz.test.js',
    'test/manage-products-barcode-rule.test.js',
    'test/manage-products-batch.test.js',
    'test/manage-products-consistency.test.js',
    'test/manage-products-replenishment.test.js',
    'test/manage-products-rollback.test.js',
    'test/manage-products-concurrency-scale.test.js',
    'test/manage-products-workflow.test.js',
    'test/manage-inventory-linkage-workflow.test.js',
    'test/customers-real-api.test.js',
    'test/salespersons-real-api.test.js',
    'test/sales-files-real-api.test.js',
    'test/dashboard-stats-real-api.test.js',
    'test/search-tags-real-api.test.js',
    'test/order-line-fulfillment-real-api.test.js',
    'test/order-module-real-api.test.js',
    'test/purchase-receipts-real-api.test.js',
    'test/folders-real-api.test.js',
    'test/public-share-real-api.test.js',
    'test/public-space-real-api.test.js',
    'test/sales-order-collaboration-real-api.test.js',
    'test/sales-product-availability-real-api.test.js',
    'test/sales-spaces-real-api.test.js',
    'test/notifications-real-api.test.js',
    'test/uploads-real-api.test.js',
    'test/webhooks-real-api.test.js',
  ],
  'full-chain': [
    'test/full-business-regression-real-api.test.js',
    'test/manage-products-workflow.test.js',
    'test/manage-products-batch.test.js',
    'test/manage-inventory-linkage-workflow.test.js',
    'test/customers-real-api.test.js',
    'test/salespersons-real-api.test.js',
    'test/sales-files-real-api.test.js',
    'test/dashboard-stats-real-api.test.js',
    'test/search-tags-real-api.test.js',
    'test/order-line-fulfillment-real-api.test.js',
    'test/order-module-real-api.test.js',
    'test/purchase-receipts-real-api.test.js',
    'test/folders-real-api.test.js',
    'test/public-share-real-api.test.js',
    'test/public-space-real-api.test.js',
    'test/sales-order-collaboration-real-api.test.js',
    'test/sales-product-availability-real-api.test.js',
    'test/sales-spaces-real-api.test.js',
    'test/notifications-real-api.test.js',
    'test/uploads-real-api.test.js',
    'test/webhooks-real-api.test.js',
  ],
};

export const profiles = {
  smoke: {
    fileSet: 'smoke',
    env: {
      REAL_API_SALES_DIRECT: '1',
    },
  },
  fast: {
    fileSet: 'smoke',
    env: {
      REAL_API_SALES_DIRECT: '1',
    },
  },
  blackbox: {
    fileSet: 'smoke',
    isolateFiles: true,
  },
  coverage: {
    fileSet: 'coverage',
    env: {
      REAL_API_SALES_DIRECT: '1',
    },
  },
  'coverage:blackbox': {
    fileSet: 'coverage',
    isolateFiles: true,
  },
  'full-chain': {
    fileSet: 'full-chain',
    env: {
      REAL_API_SALES_DIRECT: '1',
    },
  },
  'full-chain:blackbox': {
    fileSet: 'full-chain',
    isolateFiles: true,
  },
};

export function resolveRealApiProfile(options = {}) {
  const env = options.env || process.env;
  const argv = options.argv || process.argv.slice(2);
  const requestedProfile = env.REAL_API_PROFILE || argv[0] || 'smoke';
  const selectedProfile = profiles[requestedProfile];
  const overrideFiles = String(env.REAL_API_FILES || '')
    .split(',')
    .map((file) => file.trim())
    .filter(Boolean);

  return {
    requestedProfile,
    selectedProfile,
    overrideFiles,
    selectedFiles:
      overrideFiles.length > 0
        ? overrideFiles
        : selectedProfile
          ? fileSets[selectedProfile.fileSet]
          : [],
  };
}

/**
 * 解析 Vitest JSON 报告并强制断言 executed > 0 && skipped === 0，
 * 从机制上彻底阻断“全量 describe.skip 导致 0 真实 HTTP 请求却绿灯”的 CI 假绿漏洞。
 */
export function evaluateRealApiReport(report) {
  if (!report || typeof report !== 'object') {
    return {
      ok: false,
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      reason: 'Missing or unreadable Vitest JSON report — refusing false-green pass',
    };
  }

  let assertionPassed = 0;
  let assertionFailed = 0;
  let assertionSkipped = 0;

  for (const suite of Array.isArray(report.testResults) ? report.testResults : []) {
    for (const test of Array.isArray(suite?.assertionResults) ? suite.assertionResults : []) {
      const status = String(test?.status || '').toLowerCase();
      if (status === 'passed') assertionPassed += 1;
      else if (status === 'failed') assertionFailed += 1;
      else if (status === 'skipped' || status === 'pending' || status === 'todo') {
        assertionSkipped += 1;
      }
    }
  }

  const passed = Math.max(assertionPassed, Number(report.numPassedTests || 0));
  const failed = Math.max(assertionFailed, Number(report.numFailedTests || 0));
  const skipped = Math.max(
    assertionSkipped,
    Number(report.numPendingTests || 0) + Number(report.numTodoTests || 0)
  );
  const executed = passed + failed;

  if (executed <= 0 || skipped > 0) {
    return {
      ok: false,
      executed,
      passed,
      failed,
      skipped,
      reason: `ANTI-FALSE-GREEN VIOLATION: executed=${executed}, passed=${passed}, failed=${failed}, skipped=${skipped} (requires executed > 0 && skipped === 0)`,
    };
  }

  if (failed > 0 || report.success === false) {
    return {
      ok: false,
      executed,
      passed,
      failed,
      skipped,
      reason: `Real API suite failed: executed=${executed}, passed=${passed}, failed=${failed}, skipped=${skipped}`,
    };
  }

  return {
    ok: true,
    executed,
    passed,
    failed,
    skipped,
    reason: null,
  };
}

export function createVitestSpawner(options = {}) {
  const spawnImpl = options.spawn || spawn;
  const nodeExecPath = options.nodeExecPath || process.execPath;
  const baseEnv = options.baseEnv || process.env;
  const mkdtempSyncImpl = options.mkdtempSync || fs.mkdtempSync;
  const readFileSyncImpl = options.readFileSync || fs.readFileSync;
  const rmSyncImpl = options.rmSync || fs.rmSync;
  const tmpdirImpl = options.tmpdir || os.tmpdir;

  return function spawnVitest(files, runtimeEnv = {}) {
    const tempDir = mkdtempSyncImpl(path.join(tmpdirImpl(), 'kk-real-api-'));
    const reportPath = path.join(tempDir, 'vitest-report.json');

    return new Promise((resolve) => {
      const child = spawnImpl(
        nodeExecPath,
        [
          'node_modules/vitest/vitest.mjs',
          'run',
          '--config',
          'vitest.real-api.config.js',
          '--maxWorkers',
          '1',
          '--reporter',
          'default',
          '--reporter',
          'json',
          '--outputFile.json',
          reportPath,
          ...files,
        ],
        {
          stdio: 'inherit',
          env: {
            ...baseEnv,
            ...runtimeEnv,
          },
        }
      );

      child.on('exit', (code, signal) => {
        let report = null;
        try {
          const raw = readFileSyncImpl(reportPath, 'utf8');
          report = JSON.parse(raw);
        } catch {
          report = null;
        } finally {
          try {
            rmSyncImpl(tempDir, { recursive: true, force: true });
          } catch {
            // ignore temp cleanup failure
          }
        }
        resolve({ code: code ?? 1, signal, report });
      });
    });
  };
}

export async function runRealApiCli(options = {}) {
  const env = options.env || process.env;
  const writeStdout = options.writeStdout || ((text) => process.stdout.write(text));
  const writeStderr = options.writeStderr || ((text) => process.stderr.write(text));
  const killProcess = options.killProcess || ((pid, signal) => process.kill(pid, signal));

  if (
    Object.prototype.hasOwnProperty.call(env, 'RUN_REAL_API_TESTS') &&
    String(env.RUN_REAL_API_TESTS).trim() !== '1'
  ) {
    writeStderr(
      `[real-api] ANTI-FALSE-GREEN VIOLATION: RUN_REAL_API_TESTS must be "1" (got "${env.RUN_REAL_API_TESTS}")\n`
    );
    return 1;
  }

  const sharedEnv = {
    REAL_API_BASE_URL: env.REAL_API_BASE_URL || env.BASE_URL || 'http://127.0.0.1:8080',
    RUN_REAL_API_TESTS: '1',
    BASIC_USER: env.BASIC_USER || 'admin',
    BASIC_PASS: env.BASIC_PASS || '123456',
    JWT_SECRET: env.JWT_SECRET || 'dev-secret-key-123',
    CRON_SECRET: env.CRON_SECRET || 'dev-secret',
  };

  const { requestedProfile, selectedProfile, overrideFiles, selectedFiles } = resolveRealApiProfile(
    {
      env,
      argv: options.argv,
    }
  );

  if (!selectedProfile) {
    writeStderr(
      `Unknown REAL_API_PROFILE "${requestedProfile}". Available profiles: ${Object.keys(
        profiles
      ).join(', ')}\n`
    );
    return 1;
  }

  if (selectedFiles.length === 0) {
    writeStderr('[real-api] ANTI-FALSE-GREEN VIOLATION: no test files selected\n');
    return 1;
  }

  const profileEnv = selectedProfile.env || {};
  const spawnVitest =
    options.spawnVitest || createVitestSpawner({ spawn: options.spawn, baseEnv: process.env });

  writeStdout(
    `[real-api] profile=${requestedProfile} fileSet=${selectedProfile.fileSet} directSales=${profileEnv.REAL_API_SALES_DIRECT === '1' ? 'on' : 'off'} isolateFiles=${selectedProfile.isolateFiles ? 'on' : 'off'} overrideFiles=${overrideFiles.length > 0 ? overrideFiles.length : 'off'}\n`
  );

  const runtimeEnv = {
    ...sharedEnv,
    ...profileEnv,
  };

  const verifyResult = (result, label) => {
    if (result.signal) {
      killProcess(process.pid, result.signal);
      return { done: true, code: null };
    }
    if (result.code !== 0) {
      return { done: true, code: result.code };
    }
    const verdict = evaluateRealApiReport(result.report);
    if (!verdict.ok) {
      writeStderr(`[real-api] ${label}: ${verdict.reason}\n`);
      return { done: true, code: 1 };
    }
    writeStdout(
      `[real-api] verified ${label}: executed=${verdict.executed} passed=${verdict.passed} skipped=${verdict.skipped}\n`
    );
    return { done: false, code: 0, verdict };
  };

  if (!selectedProfile.isolateFiles) {
    const result = await spawnVitest(selectedFiles, runtimeEnv);
    const checked = verifyResult(result, `profile=${requestedProfile}`);
    return checked.code;
  }

  let totalExecuted = 0;
  let totalSkipped = 0;
  for (const file of selectedFiles) {
    writeStdout(`[real-api] running ${file}\n`);
    const result = await spawnVitest([file], runtimeEnv);
    const checked = verifyResult(result, file);
    if (checked.done) {
      return checked.code;
    }
    totalExecuted += checked.verdict.executed;
    totalSkipped += checked.verdict.skipped;
  }

  if (totalExecuted <= 0 || totalSkipped > 0) {
    writeStderr(
      `[real-api] ANTI-FALSE-GREEN VIOLATION: totalExecuted=${totalExecuted}, totalSkipped=${totalSkipped}\n`
    );
    return 1;
  }

  writeStdout(
    `[real-api] verified profile=${requestedProfile}: totalExecuted=${totalExecuted} totalSkipped=${totalSkipped}\n`
  );
  return 0;
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const exitCode = await runRealApiCli();
  process.exit(exitCode ?? 1);
}
