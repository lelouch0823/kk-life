// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRegisteredIconNames, scanUiIconReferences } from '../check-ui-icons.mjs';

describe('scripts/qa/check-ui-icons.mjs', () => {
  it('loads icons from icon-registry.ts and detects unregistered static & ternary AppIcon names', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'ui-icons-test-'));
    try {
      mkdirSync(join(workDir, 'src/components/ui'), { recursive: true });
      mkdirSync(join(workDir, 'src/views'), { recursive: true });
      mkdirSync(join(workDir, 'src/config'), { recursive: true });

      writeFileSync(
        join(workDir, 'src/components/ui/icon-registry.ts'),
        `export const ICON_REGISTRY = {\n  'check-circle': { viewBox: '0 0 24 24', path: '<path />' },\n  plus: { viewBox: '0 0 24 24', path: '<path />' },\n};\n`
      );
      writeFileSync(
        join(workDir, 'src/views/Demo.vue'),
        `<template>\n  <AppIcon name="check-circle" />\n  <AppIcon name="missing-icon" />\n  <AppIcon :name="ok ? 'plus' : 'ghost-icon'" />\n</template>\n`
      );
      writeFileSync(
        join(workDir, 'src/config/admin-features.ts'),
        `export const FEATURES = [{ id: 'a', icon: 'plus' }, { id: 'b', icon: 'bad-nav-icon' }];\n`
      );

      const { registered, sourcesUsed } = loadRegisteredIconNames(workDir);
      expect(sourcesUsed).toEqual(['src/components/ui/icon-registry.ts']);
      expect([...registered].sort()).toEqual(['check-circle', 'plus']);

      const report = scanUiIconReferences(workDir);
      expect(report.totalChecked).toBe(6);
      expect(report.missing).toEqual([
        { name: 'bad-nav-icon', file: 'src/config/admin-features.ts', line: 1 },
        { name: 'missing-icon', file: 'src/views/Demo.vue', line: 3 },
        { name: 'ghost-icon', file: 'src/views/Demo.vue', line: 4 },
      ]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('falls back seamlessly to AppIcon.vue when icon-registry.ts does not exist yet', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'ui-icons-legacy-test-'));
    try {
      mkdirSync(join(workDir, 'src/components/ui'), { recursive: true });
      mkdirSync(join(workDir, 'src/views'), { recursive: true });

      writeFileSync(
        join(workDir, 'src/components/ui/AppIcon.vue'),
        `<script setup>\nconst icons = {\n  bell: { viewBox: '0 0 24 24', path: '<path />' },\n};\n</script>\n`
      );
      writeFileSync(
        join(workDir, 'src/views/Clean.vue'),
        `<template><AppIcon name="bell" /></template>\n`
      );

      const report = scanUiIconReferences(workDir);
      expect(report.registeredCount).toBe(1);
      expect(report.sourcesUsed).toEqual(['src/components/ui/AppIcon.vue']);
      expect(report.missing).toEqual([]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
