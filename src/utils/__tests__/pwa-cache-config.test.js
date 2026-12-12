// @vitest-environment node

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  pwaInjectRegister,
  pwaNavigateFallbackDenylist,
  pwaRuntimeCaching,
  pwaSelfDestroying,
} from '../../../vite.config.js';

const readPublicFile = (name) => readFileSync(resolve(process.cwd(), 'public', name), 'utf8');

function extractHeaderBlock(content, routePath) {
  const lines = content.split(/\r?\n/);
  const startIndex = lines.findIndex((line) => line.trim() === routePath);
  if (startIndex === -1) return null;
  const headers = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.startsWith('#')) break;
    if (!/^\s+/.test(line)) break;
    headers.push(line.trim());
  }
  return headers;
}

describe('PWA & static cache headers contract', () => {
  it('enables self-destroying SW without injecting new registration', () => {
    expect(pwaSelfDestroying).toBe(true);
    expect(pwaInjectRegister).toBe(false);
  });

  it('does not cache private API responses', () => {
    expect(pwaRuntimeCaching.map((rule) => rule.options?.cacheName)).not.toContain('api-cache');
    expect(pwaRuntimeCaching.some((rule) => String(rule.urlPattern).includes('/api'))).toBe(false);
  });

  it('does not cache authenticated private file routes', () => {
    // /file/ 路由需要管理员 cookie / 销售 JWT / 分享 token 鉴权：
    // 任何缓存都会在登出或权限回收后泄露旧内容，且 SWR 会先回 stale 响应
    expect(pwaRuntimeCaching.map((rule) => rule.options?.cacheName)).not.toContain('file-cache');
    expect(pwaRuntimeCaching.some((rule) => /\/file\//.test(String(rule.urlPattern)))).toBe(false);
  });

  it('excludes /api/* and /file/* from NavigationRoute navigateFallbackDenylist', () => {
    const matchesDenylist = (pathname) =>
      pwaNavigateFallbackDenylist.some((pattern) => pattern.test(pathname));

    expect(matchesDenylist('/file/abc-123')).toBe(true);
    expect(matchesDenylist('/file/preview?access=signed')).toBe(true);
    expect(matchesDenylist('/api/manage/orders')).toBe(true);
    expect(matchesDenylist('/api/v1/auth/me')).toBe(true);

    // SPA 路由仍正常走 index.html 导航回退
    expect(matchesDenylist('/admin/dashboard')).toBe(false);
    expect(matchesDenylist('/login')).toBe(false);
    expect(matchesDenylist('/sales/token-1')).toBe(false);
  });

  it('never applies immutable long-cache to wildcard /*.js or root SW/SPA entrypoints', () => {
    const headersContent = readPublicFile('_headers');

    // 严禁全局 /*.js / /*.css 通配强缓存误伤根目录 /sw.js、/registerSW.js
    expect(extractHeaderBlock(headersContent, '/*.js')).toBeNull();
    expect(extractHeaderBlock(headersContent, '/*.css')).toBeNull();

    // 带内容 hash 的构建目录保留 1 年 immutable
    for (const hashedPrefix of ['/js/*', '/assets/*']) {
      const block = extractHeaderBlock(headersContent, hashedPrefix);
      expect(block).not.toBeNull();
      expect(block.join('\n')).toContain('max-age=31536000, immutable');
    }

    // SW、manifest 与 SPA HTML 入口必须禁止强缓存
    for (const noStorePath of [
      '/sw.js',
      '/registerSW.js',
      '/manifest.webmanifest',
      '/',
      '/index.html',
      '/login',
      '/admin',
      '/admin/*',
      '/sales',
      '/sales/*',
      '/gallery/*',
      '/space/*',
    ]) {
      const block = extractHeaderBlock(headersContent, noStorePath);
      expect(block, `missing header block for ${noStorePath}`).not.toBeNull();
      expect(block.join('\n')).toContain('no-store');
      expect(block.join('\n')).not.toContain('immutable');
    }
  });

  it('uses explicit SPA redirects + static 404.html so missing old chunks return 404 instead of 200 HTML', () => {
    const redirectsContent = readPublicFile('_redirects');
    const activeLines = redirectsContent
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));

    expect(activeLines).not.toContain('/* /index.html 200');
    expect(activeLines).not.toContain('/* / 200');
    expect(activeLines.some((line) => /\/\* .*\/index(\.html)?\b/.test(line))).toBe(false);
    expect(activeLines).toContain('/login / 200');
    expect(activeLines).toContain('/admin/* / 200');
    expect(activeLines).toContain('/sales/* / 200');
    expect(existsSync(resolve(process.cwd(), 'public', '404.html'))).toBe(true);
  });
});
