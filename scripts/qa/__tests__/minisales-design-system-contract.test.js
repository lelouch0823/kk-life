import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectMinisalesContractViolations } from '../check-minisales-ui-contract.mjs';

const readSource = (relativePath) => readFileSync(resolve(process.cwd(), relativePath), 'utf8');

describe('minisales design-system & WeChat compliance contract', () => {
  it('passes full minisales token, WXML, deprecated-API, and route contract scan', () => {
    const violations = collectMinisalesContractViolations(process.cwd());
    expect(violations).toEqual([]);
  });

  it('keeps Editorial Ivory/Obsidian tokens in variables.scss and darkmode theme.json', () => {
    const vars = readSource('minisales/miniprogram/styles/variables.scss');
    const appJson = JSON.parse(readSource('minisales/miniprogram/app.json'));

    expect(vars).toContain('$surface-page');
    expect(vars).toContain('$surface-photo');
    expect(vars).toContain('$accent-gold-deep');
    expect(vars).toContain('$tone-success-surface');

    expect(appJson.darkmode).toBe(true);
    expect(appJson.themeLocation).toBe('theme.json');
    expect(appJson.componentFramework).toBe('glass-easel');
    expect(appJson.lazyCodeLoading).toBe('requiredComponents');
    expect(appJson.__usePrivacyCheck__).toBe(true);
    expect(appJson.tabBar?.list).toHaveLength(4);
    expect(existsSync(resolve(process.cwd(), 'minisales/package-lock.json'))).toBe(false);
  });
});
