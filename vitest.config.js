/// <reference types="vitest" />
import { coverageConfigDefaults, defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';
import { REAL_API_TEST_FILES } from './vitest.real-api.config.js';

const ROOT_DIR = fileURLToPath(new URL('./', import.meta.url));
const SRC_ALIAS = fileURLToPath(new URL('./src', import.meta.url));

const MOCHA_OWNED_TEST_FILES = [
  'test/api.test.js',
  'test/manage-api.test.js',
  'test/manage-goods-overview.test.js',
  'test/v1-files-folders.test.js',
  'test/v1-users-webhooks.test.js',
];

export default defineConfig({
  test: {
    coverage: {
      exclude: [
        ...coverageConfigDefaults.exclude,
        'minisales/**',
        '.worktrees/**',
      ],
    },
    projects: [
      {
        test: {
          name: 'unit-node',
          root: ROOT_DIR,
          globals: true,
          environment: 'node',
          clearMocks: true,
          restoreMocks: true,
          include: [
            'functions/**/__tests__/*.{test,spec}.js',
            'shared/**/__tests__/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}',
            'scripts/**/__tests__/*.{test,spec}.{js,mjs}',
            'test/**/__tests__/*.{test,spec}.{js,mjs}',
            'test/*.test.js',
          ],
          exclude: [
            ...MOCHA_OWNED_TEST_FILES,
            ...REAL_API_TEST_FILES,
          ],
        },
        resolve: {
          alias: {
            '@': SRC_ALIAS,
          },
        },
      },
      {
        plugins: [vue()],
        test: {
          name: 'unit-jsdom',
          root: ROOT_DIR,
          globals: true,
          environment: 'jsdom',
          // jsdom 27 对 opaque origin（无 URL）不再提供 localStorage/sessionStorage
          // ——显式指定 origin，恢复 Web Storage API（存量 composable 测试依赖）
          environmentOptions: {
            jsdom: {
              url: 'http://localhost/',
            },
          },
          clearMocks: true,
          restoreMocks: true,
          setupFiles: ['./test/setup/jsdom-storage-polyfill.js'],
          include: [
            'src/**/__tests__/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
          ],
        },
        resolve: {
          alias: {
            '@': SRC_ALIAS,
          },
        },
      },
    ],
  },
});
