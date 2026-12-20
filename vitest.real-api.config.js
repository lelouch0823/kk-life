/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

/**
 * 依赖真实 Wrangler Pages Dev (:8080) 的集成测试清单（单一真源）。
 * 由 vitest.config.js 的 unit-node 显式排除，避免 pnpm test:unit:run 产生 27 skipped 噪音；
 * 由 scripts/run-real-api-tests.mjs 经本配置显式执行并做 executed > 0 && skipped === 0 防假绿断言。
 */
export const REAL_API_TEST_FILES = [
  'test/customers-real-api.test.js',
  'test/dashboard-stats-real-api.test.js',
  'test/folders-real-api.test.js',
  'test/full-business-regression-real-api.test.js',
  'test/manage-inventory-linkage-workflow.test.js',
  'test/manage-products-authz.test.js',
  'test/manage-products-barcode-rule.test.js',
  'test/manage-products-batch.test.js',
  'test/manage-products-concurrency-scale.test.js',
  'test/manage-products-consistency.test.js',
  'test/manage-products-replenishment.test.js',
  'test/manage-products-rollback.test.js',
  'test/manage-products-workflow.test.js',
  'test/notifications-real-api.test.js',
  'test/order-line-fulfillment-real-api.test.js',
  'test/order-module-real-api.test.js',
  'test/public-share-real-api.test.js',
  'test/public-space-real-api.test.js',
  'test/purchase-receipts-real-api.test.js',
  'test/sales-files-real-api.test.js',
  'test/sales-order-collaboration-real-api.test.js',
  'test/sales-product-availability-real-api.test.js',
  'test/sales-spaces-real-api.test.js',
  'test/salespersons-real-api.test.js',
  'test/search-tags-real-api.test.js',
  'test/uploads-real-api.test.js',
  'test/webhooks-real-api.test.js',
];

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    clearMocks: true,
    restoreMocks: true,
    maxWorkers: 1,
    include: REAL_API_TEST_FILES,
    root: fileURLToPath(new URL('./', import.meta.url)),
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
});
