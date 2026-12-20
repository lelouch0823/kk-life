import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runUiFoundationUsageCheck,
  scanEmptyStateUndeclaredTypeProp,
  scanModalAccessibilityIntegrity,
  scanNativeDialogCalls,
  scanRawFixedOverlays,
  scanRawViewportHeightUnits,
} from '../check-ui-foundation-usage.mjs';

const makeFile = (rootDir, relativePath, source) => {
  const absolutePath = path.join(rootDir, relativePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, source, 'utf8');
};

describe('runUiFoundationUsageCheck', () => {
  let rootDir;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), 'ui-foundation-usage-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('passes when remediated files use shared foundation components and accessible contracts only', () => {
    makeFile(rootDir, 'src/views/Dashboard.vue', '<template><AppButton>OK</AppButton></template>');
    makeFile(
      rootDir,
      'src/components/common/AIChatWidget.vue',
      '<template><AppButton>AI</AppButton><input type="file" class="hidden" /></template>'
    );
    makeFile(
      rootDir,
      'src/components/ShareFileModal.vue',
      '<template><Modal v-model="open" title="Share"><AppInput /></Modal></template>'
    );

    expect(runUiFoundationUsageCheck(rootDir)).toBe(0);
    expect(console.log).toHaveBeenCalledWith('UI foundation usage check passed.');
  });

  it('reports raw svg, button, and form-control violations and enforces exact count ratchets', () => {
    makeFile(
      rootDir,
      'src/views/Dashboard.vue',
      '<template><svg /><button>Legacy</button></template>'
    );
    // AIChatWidget.vue has ratchet max 1 for form controls; 2 inputs must fail!
    makeFile(
      rootDir,
      'src/components/common/AIChatWidget.vue',
      '<template><button>Ask</button><input type="file" /><input type="text" /></template>'
    );
    // NotificationSettings.vue is now 0-tolerance (exemption removed)
    makeFile(
      rootDir,
      'src/components/settings/tabs/NotificationSettings.vue',
      '<template><input type="checkbox" /></template>'
    );
    makeFile(rootDir, 'src/components/ShareFileModal.vue', '<template><input /></template>');

    expect(runUiFoundationUsageCheck(rootDir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith('UI foundation usage check failed:');
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        '[no-raw-svg-in-remediated-web-files] src/views/Dashboard.vue:1 contains <svg'
      )
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        '[no-raw-buttons-in-remediated-web-files] src/views/Dashboard.vue:1 contains <button'
      )
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        '[no-raw-buttons-in-remediated-web-files] src/components/common/AIChatWidget.vue:1 contains <button'
      )
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        '[no-raw-form-controls-in-remediated-web-files] src/components/common/AIChatWidget.vue:1 contains <input (count 2 exceeds ratchet max 1)'
      )
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        '[no-raw-form-controls-in-remediated-web-files] src/components/settings/tabs/NotificationSettings.vue:1 contains <input'
      )
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        '[no-raw-form-controls-in-remediated-web-files] src/components/ShareFileModal.vue:1 contains <input'
      )
    );
  });

  it('catches violations in newly added vue files while exempting ui primitives for raw HTML controls', () => {
    makeFile(
      rootDir,
      'src/components/ui/AppButton.vue',
      '<template><button><svg /></button></template>'
    );
    makeFile(
      rootDir,
      'src/views/BrandNewFeature.vue',
      '<template><button>Click</button></template>'
    );

    expect(runUiFoundationUsageCheck(rootDir)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        '[no-raw-buttons-in-remediated-web-files] src/views/BrandNewFeature.vue:1 contains <button'
      )
    );
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining('src/components/ui/AppButton.vue')
    );
  });

  it('blocks unexempted fixed z-* overlays and hardcoded numeric high z-index even in ratcheted banners', () => {
    makeFile(
      rootDir,
      'src/components/PwaInstallPrompt.vue',
      '<template><div class="fixed inset-x-4 z-[var(--z-banner,250)]">ok</div></template>'
    );
    makeFile(
      rootDir,
      'src/components/ReloadPrompt.vue',
      '<template><div class="fixed inset-x-4 z-[100]">hardcoded high z</div></template>'
    );
    makeFile(
      rootDir,
      'src/layouts/AdminLayout.vue',
      '<template><a class="sr-only focus:fixed focus:z-[var(--z-toast,300)]">skip</a></template>'
    );
    makeFile(
      rootDir,
      'src/components/AdHocOverlay.vue',
      '<template><div class="fixed inset-0 z-50">bad</div></template>'
    );

    const violations = scanRawFixedOverlays(rootDir, [
      'src/components/PwaInstallPrompt.vue',
      'src/components/ReloadPrompt.vue',
      'src/layouts/AdminLayout.vue',
      'src/components/AdHocOverlay.vue',
    ]);
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.file)).toEqual([
      'src/components/ReloadPrompt.vue',
      'src/components/AdHocOverlay.vue',
    ]);
  });

  it('blocks bare min-h-screen / vh] while allowing dvh and svh', () => {
    makeFile(
      rootDir,
      'src/views/ViewportGood.vue',
      '<template><div class="min-h-dvh max-h-[90svh] h-[80dvh]">ok</div></template>'
    );
    makeFile(
      rootDir,
      'src/views/ViewportBad.vue',
      '<template><div class="min-h-screen max-h-[80vh]">bad</div></template>'
    );

    const violations = scanRawViewportHeightUnits(rootDir, [
      'src/views/ViewportGood.vue',
      'src/views/ViewportBad.vue',
    ]);
    expect(violations).toHaveLength(2);
    expect(violations.every((v) => v.file === 'src/views/ViewportBad.vue')).toBe(true);
  });

  it('blocks native window.confirm and window.alert calls while ignoring comments', () => {
    makeFile(
      rootDir,
      'src/views/DialogGood.vue',
      '<script setup>\n// window.confirm("commented")\nconst ok = true;\n</script>'
    );
    makeFile(
      rootDir,
      'src/views/DialogBad.vue',
      '<script setup>\nconst a = window.confirm("Sure?");\nwindow.alert("Done");\n</script>'
    );

    const violations = scanNativeDialogCalls(rootDir, [
      'src/views/DialogGood.vue',
      'src/views/DialogBad.vue',
    ]);
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      'src/views/DialogBad.vue:2',
      'src/views/DialogBad.vue:3',
    ]);
  });

  it('blocks EmptyState undeclared type= prop and validates Modal accessible name contracts', () => {
    makeFile(
      rootDir,
      'src/views/EmptyStateTest.vue',
      `<template>
        <EmptyState tone="danger" title="Good" />
        <EmptyState type="danger" title="Bad" />
      </template>`
    );
    const emptyViolations = scanEmptyStateUndeclaredTypeProp(rootDir, [
      'src/views/EmptyStateTest.vue',
    ]);
    expect(emptyViolations).toHaveLength(1);
    expect(emptyViolations[0].line).toBe(3);

    makeFile(
      rootDir,
      'src/views/ModalGood.vue',
      `<template>
        <Modal v-model="a" title="Titled">
          <AppTable><template #header-selection /></AppTable>
        </Modal>
        <Modal v-model="b" aria-label="Aria named" />
        <Modal v-model="c" labelled-by="ext-title" />
        <Modal v-model="d" :title="t('ok')">
          <template #header="{ titleId }"><h3 :id="titleId">Bound</h3></template>
        </Modal>
        <Modal v-model="e">
          <template #header="{ titleId }"><h2 :id="titleId">Slot Bound</h2></template>
        </Modal>
      </template>`
    );
    makeFile(
      rootDir,
      'src/views/ModalBad.vue',
      `<template>
        <Modal v-model="x"><div>Unnamed</div></Modal>
        <Modal v-model="y" title="Dangling">
          <template #header><h3>Unbound</h3></template>
        </Modal>
      </template>`
    );

    const modalViolations = scanModalAccessibilityIntegrity(rootDir, [
      'src/views/ModalGood.vue',
      'src/views/ModalBad.vue',
    ]);
    expect(modalViolations).toHaveLength(2);
    expect(modalViolations.map((v) => `${v.file}:${v.line}`)).toEqual([
      'src/views/ModalBad.vue:2',
      'src/views/ModalBad.vue:3',
    ]);
  });
});
