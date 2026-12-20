import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectRuleFiles,
  runUiTokenIntegrityCheck,
  scanOverlayInverseConflicts,
  scanUnregisteredCssTokens,
} from '../check-ui-token-integrity.mjs';

const makeFile = (rootDir, relativePath, source) => {
  const absolutePath = path.join(rootDir, relativePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, source, 'utf8');
};

const createValidRepoFixture = (rootDir) => {
  makeFile(
    rootDir,
    'src/styles/tokens/semantic.css',
    `:root {
      --text-main: #1c1917;
      --text-inverse: #ffffff;
      --color-overlay-dim: rgba(0, 0, 0, 0.58);
      --color-overlay-ink: #faf8f5;
      --bg-card: #ffffff;
    }\n`
  );
  makeFile(
    rootDir,
    'src/views/Stats.vue',
    '<template><div class="text-(--text-main)">Stats</div></template>'
  );
  makeFile(
    rootDir,
    'src/components/ui/AppChart.vue',
    '<script setup>const indicator = "chart";</script>'
  );
  makeFile(rootDir, 'src/components/product/ProductCreateModal.vue', '<template><div /></template>');
  makeFile(rootDir, 'src/components/product/ProductDetail.vue', '<template><div /></template>');
  makeFile(rootDir, 'src/components/product/ProductTable.vue', '<template><div /></template>');
  makeFile(
    rootDir,
    'src/components/product/VariantBatchBuilderModal.vue',
    '<template><div /></template>'
  );
  makeFile(rootDir, 'src/components/space/SpaceProductDetail.vue', '<template><div /></template>');
};

describe('runUiTokenIntegrityCheck', () => {
  let rootDir;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), 'ui-token-integrity-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('passes when all targeted files exist and only registered tokens are used', () => {
    createValidRepoFixture(rootDir);

    expect(runUiTokenIntegrityCheck(rootDir)).toBe(0);
    expect(console.log).toHaveBeenCalledWith('UI token integrity check passed.');
  });

  it('fails explicitly when a targeted rule file does not exist instead of returning empty', () => {
    createValidRepoFixture(rootDir);
    rmSync(path.join(rootDir, 'src/components/ui/AppChart.vue'));

    const collected = collectRuleFiles(rootDir, {
      id: 'missing-rule',
      files: ['src/components/ui/AppChart.vue'],
      requireExistingTargets: true,
    });
    expect(collected.missingTargets).toEqual(['src/components/ui/AppChart.vue']);

    expect(runUiTokenIntegrityCheck(rootDir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[appchart-legacy-fallbacks] src/components/ui/AppChart.vue:1 matched missing-targeted-file')
    );
  });

  it('reports both global and targeted rule violations including .css and .ts files', () => {
    createValidRepoFixture(rootDir);
    makeFile(
      rootDir,
      'src/views/Stats.vue',
      '<template><div style="color:#ec5b13">legacy</div></template>'
    );
    makeFile(
      rootDir,
      'src/components/ui/AppChart.vue',
      "<script setup>const font = 'Outfit'; const color = '#3B82F6';</script>"
    );
    makeFile(
      rootDir,
      'src/styles/custom.css',
      '.legacy { color: #f97316; font-family: material-symbols-outlined; }\n'
    );
    makeFile(
      rootDir,
      'src/styles/tokens/themes.css',
      '.dark { --color-primary: #f97316; }\n'
    );
    makeFile(rootDir, 'src/utils/legacy-theme.ts', "export const brandColor = '#ec5b13';\n");

    expect(runUiTokenIntegrityCheck(rootDir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[stats-chart-fallback] src/views/Stats.vue:1')
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[appchart-legacy-fallbacks] src/components/ui/AppChart.vue:1')
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[ban-hardcoded-dark-primary-hex] src/styles/custom.css:1')
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[ban-material-symbols] src/styles/custom.css:1')
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[ban-legacy-primary-hex] src/utils/legacy-theme.ts:1')
    );
    // themes.css dark primary token definition itself is permitted
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining('src/styles/tokens/themes.css')
    );
  });

  it('ignores matching source inside __tests__ directories when scanning recursively', () => {
    createValidRepoFixture(rootDir);
    makeFile(
      rootDir,
      'src/__tests__/legacy-token.spec.vue',
      '<template><div class="material-symbols-outlined text-(--never-defined)">x</div></template>'
    );

    expect(runUiTokenIntegrityCheck(rootDir)).toBe(0);
  });

  it('blocks unregistered CSS tokens while allowing global, local, @property, and runtime inline variables', () => {
    createValidRepoFixture(rootDir);
    makeFile(
      rootDir,
      'src/styles/tokens/motion.css',
      `@property --kk-ring-progress { syntax: '<number>'; inherits: false; initial-value: 0; }
      .ring { background: conic-gradient(var(--text-main) calc(var(--kk-ring-progress, 0) * 1%)); }
      .stagger { animation-delay: calc(var(--demo-stagger, 0) * 40ms); }\n`
    );
    makeFile(
      rootDir,
      'src/components/Good.vue',
      `<template>
        <div :style="{ '--demo-stagger': 2 }" class="text-(--text-main) bg-(--local-card)">ok</div>
      </template>
      <style scoped>
      .box { --local-card: #fff; color: var(--local-card); }
      </style>`
    );
    makeFile(
      rootDir,
      'src/components/Bad.vue',
      `<template>
        <div class="text-(--text-primary) bg-(--color-primary-50)">bad</div>
      </template>
      <style scoped>
      .bad { color: var(--text-tertiary); }
      </style>`
    );

    const violations = scanUnregisteredCssTokens(rootDir);
    expect(violations.map((v) => `${v.file}:${v.line}:${v.snippet}`)).toEqual([
      expect.stringContaining('src/components/Bad.vue:2:--text-primary'),
      expect.stringContaining('src/components/Bad.vue:2:--color-primary-50'),
      expect.stringContaining('src/components/Bad.vue:5:--text-tertiary'),
    ]);
  });

  it('blocks text-(--text-inverse) combined with bg-(--color-overlay-*) on the same element or CSS rule', () => {
    createValidRepoFixture(rootDir);
    makeFile(
      rootDir,
      'src/components/OverlayGood.vue',
      `<template>
        <div class="bg-(--color-overlay-dim) text-(--color-overlay-ink)">Safe overlay</div>
        <span class="bg-primary text-(--text-inverse)">Safe primary badge</span>
      </template>`
    );
    makeFile(
      rootDir,
      'src/components/OverlayBad.vue',
      `<template>
        <div class="bg-(--color-overlay-dim) text-(--text-inverse)">Dark-mode unreadable</div>
        <button class="bg-(--color-overlay-blur)" :class="active ? 'text-(--text-inverse)' : ''">Dynamic unreadable</button>
      </template>`
    );
    makeFile(
      rootDir,
      'src/styles/overlay-bad.css',
      `.bad-overlay { background-color: var(--color-overlay-dim); color: var(--text-inverse); }\n`
    );

    const violations = scanOverlayInverseConflicts(rootDir);
    expect(violations).toHaveLength(3);
    expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      'src/components/OverlayBad.vue:2',
      'src/components/OverlayBad.vue:3',
      'src/styles/overlay-bad.css:1',
    ]);
  });
});
