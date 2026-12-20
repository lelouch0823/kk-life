import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { scanForDirectProtectedFetch } from '../check-direct-protected-fetch.mjs';

const tempDirs = [];

const writeFile = async (rootDir, relativePath, content) => {
  const filePath = path.join(rootDir, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
};

const createFixture = async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kk-fetch-guard-'));
  tempDirs.push(rootDir);
  return rootDir;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('check-direct-protected-fetch', () => {
  it('fails when src contains direct fetch to /api/manage or /api/v1/permissions', async () => {
    const rootDir = await createFixture();
    await writeFile(
      rootDir,
      'src/components/bad.js',
      "export const run = () => fetch('/api/manage/products')\n"
    );
    await writeFile(
      rootDir,
      'src/views/permissions.js',
      "export const load = () => fetch('/api/v1/permissions/user')\n"
    );

    const violations = await scanForDirectProtectedFetch({ rootDir });

    expect(violations.length).toBe(2);
    expect(violations[0]).toMatchObject({ file: 'src/components/bad.js', kind: 'fetch' });
    expect(violations[1]).toMatchObject({ file: 'src/views/permissions.js', kind: 'fetch' });
  });

  it('catches multiline variable assignments, reassignments, and split string concatenation bypasses', async () => {
    const rootDir = await createFixture();
    await writeFile(
      rootDir,
      'src/composables/indirect.ts',
      [
        "import { API } from '@/utils/constants';",
        'const endpoint =',
        '  API.MANAGE_PRODUCTS;',
        'const url =',
        '  endpoint;',
        'let dynamicUrl = "/api/public";',
        'dynamicUrl =',
        "  '/api/' +",
        "  'manage/orders';",
        'export const run = () => {',
        '  fetch(url);',
        '  window.fetch(dynamicUrl);',
        '};',
      ].join('\n')
    );

    const violations = await scanForDirectProtectedFetch({ rootDir });

    expect(violations).toHaveLength(2);
    expect(violations.map((v) => `${v.file}:${v.line}:${v.kind}`)).toEqual([
      'src/composables/indirect.ts:11:fetch',
      'src/composables/indirect.ts:12:fetch',
    ]);
  });

  it('blocks XMLHttpRequest, navigator.sendBeacon, and helper functions returning protected URLs', async () => {
    const rootDir = await createFixture();
    await writeFile(
      rootDir,
      'src/views/bypass.ts',
      [
        "import { API } from '@/utils/constants';",
        'function resolveProtectedUrl(id: string) {',
        '  const base = API.MANAGE_ORDERS;',
        '  return `${base}/${id}`;',
        '}',
        'const getSalesEndpoint = () =>',
        "  '/api/sales/orders';",
        'export function attemptBypasses() {',
        "  fetch(resolveProtectedUrl('42'));",
        "  navigator.sendBeacon(getSalesEndpoint(), '{}');",
        '  const xhr = new XMLHttpRequest();',
        "  xhr.open('POST', resolveProtectedUrl('99'), true);",
        '}',
      ].join('\n')
    );

    const violations = await scanForDirectProtectedFetch({ rootDir });

    expect(violations).toHaveLength(3);
    expect(violations.map((v) => `${v.kind}:${v.line}`)).toEqual([
      'fetch:9',
      'sendBeacon:10',
      'xhr:12',
    ]);
  });

  it('narrows useAuth.ts exemption to approved session functions only and blocks arbitrary calls or XHR/sendBeacon inside useAuth.ts', async () => {
    const rootDir = await createFixture();
    await writeFile(
      rootDir,
      'src/composables/useAuth.ts',
      [
        'export function useAuth() {',
        "  const refreshSession = () => {",
        "    fetch('/api/v1/auth/refresh', { method: 'POST' });",
        "    navigator.sendBeacon('/api/v1/auth/refresh');",
        '  };',
        "  const checkAuth = () => fetch('/api/v1/auth/me');",
        "  const logout = () => fetch('/api/v1/auth/logout', { method: 'POST' });",
        "  const arbitraryUnapproved = () => fetch('/api/manage/orders');",
        '  return { refreshSession, checkAuth, logout, arbitraryUnapproved };',
        '}',
        "export const topLevelBypass = () => fetch('/api/manage/auth-check');",
      ].join('\n')
    );

    const violations = await scanForDirectProtectedFetch({ rootDir });

    expect(violations).toHaveLength(3);
    expect(violations.map((v) => `${v.kind}:${v.line}`)).toEqual([
      'sendBeacon:4',
      'fetch:8',
      'fetch:11',
    ]);
  });

  it('permits only uploadFile XHR in useUploadQueue.ts while blocking fetch/sendBeacon or other XHR functions', async () => {
    const rootDir = await createFixture();
    await writeFile(
      rootDir,
      'src/composables/useUploadQueue.ts',
      [
        "import { API } from '@/utils/constants';",
        'export function useUploadQueue() {',
        '  const buildUploadUrl = () => API.MANAGE_UPLOAD;',
        '  const uploadFile = () => {',
        '    const xhr = new XMLHttpRequest();',
        "    xhr.open('POST', buildUploadUrl(), true);",
        '  };',
        '  const rogueFetch = () => fetch(buildUploadUrl());',
        '  const rogueXhr = () => {',
        '    const xhr = new XMLHttpRequest();',
        "    xhr.open('POST', buildUploadUrl(), true);",
        '  };',
        '  return { uploadFile, rogueFetch, rogueXhr };',
        '}',
      ].join('\n')
    );

    const violations = await scanForDirectProtectedFetch({ rootDir });

    expect(violations).toHaveLength(2);
    expect(violations.map((v) => `${v.kind}:${v.line}`)).toEqual(['fetch:8', 'xhr:11']);
  });

  it('respects lexical scoping and allows public /api/gallery and /api/space endpoints', async () => {
    const rootDir = await createFixture();
    await writeFile(
      rootDir,
      'src/views/sales/bad.vue',
      [
        '<template><div /></template>',
        '<script setup>',
        "const a = () => fetch('/api/sales/products');",
        "const b = () => fetch('/api/v1/auth/me');",
        'const salesUrl = API.SALES_ORDERS;',
        'const c = () => fetch(salesUrl);',
        '</script>',
      ].join('\n')
    );
    await writeFile(
      rootDir,
      'src/views/public.ts',
      [
        'export function usesAuth() {',
        "  const url = '/api/manage/orders';",
        '  return authFetch(url);',
        '}',
        'export function usesPublic() {',
        "  const url = '/api/gallery/demo-token';",
        '  fetch(url);',
        "  navigator.sendBeacon('/api/space/demo-token');",
        '}',
      ].join('\n')
    );

    const violations = await scanForDirectProtectedFetch({ rootDir });

    expect(violations).toHaveLength(3);
    expect(violations.every((item) => item.file === 'src/views/sales/bad.vue')).toBe(true);
    expect(violations.map((item) => item.line)).toEqual([3, 4, 6]);
  });
});
