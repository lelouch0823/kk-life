// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { resolveManualChunk } from '../../../vite.config.js';

describe('vite.config.js resolveManualChunk boundary contract', () => {
  it('anchors commonjsHelpers in vue-vendor (never lazy pdf chunks) and splits en locale cleanly', () => {
    expect(resolveManualChunk('\0commonjsHelpers.js')).toBe('vue-vendor');
    expect(resolveManualChunk('commonjsHelpers.js')).toBe('vue-vendor');
    expect(resolveManualChunk('\0vite/preload-helper.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/src/locales/en/index.js')).toBe('locale-en');
    expect(resolveManualChunk('/repo/src/locales/zh-CN/index.js')).toBeUndefined();
  });

  it('isolates pdf-vendor and pdf-canvas-vendor while keeping dompurify independent', () => {
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/html2pdf.js@0.14.0/node_modules/html2pdf.js/dist/html2pdf.js')
    ).toBe('pdf-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/html2canvas@1.4.1/node_modules/html2canvas/dist/html2canvas.esm.js')
    ).toBe('pdf-canvas-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/dompurify@3.5.1/node_modules/dompurify/dist/purify.es.mjs')
    ).toBeUndefined();
  });

  it('routes core vendor groups accurately across pnpm nested node_modules paths', () => {
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/vue@3.5.47/node_modules/vue/dist/vue.runtime.esm-bundler.js')
    ).toBe('vue-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/@vueuse+core@14.1.0/node_modules/@vueuse/core/index.mjs')
    ).toBe('vue-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/chart.js@4.5.1/node_modules/chart.js/dist/chart.js')
    ).toBe('chart-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/write-excel-file@4.1.9/node_modules/write-excel-file/universal-single-thread/index.js')
    ).toBe('excel-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/pinyin-pro@3.29.5/node_modules/pinyin-pro/lib/index.js')
    ).toBe('pinyin-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/jszip@3.10.1/node_modules/jszip/dist/jszip.min.js')
    ).toBe('zip-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/nprogress@0.2.0/node_modules/nprogress/nprogress.js')
    ).toBeUndefined();
    expect(resolveManualChunk('/repo/src/views/Dashboard.vue')).toBeUndefined();
  });
});
