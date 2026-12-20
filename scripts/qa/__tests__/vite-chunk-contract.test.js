// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { resolveManualChunk } from '../../../vite.config.js';

describe('vite.config.js resolveManualChunk boundary contract', () => {
  it('anchors commonjsHelpers and vite/preload-helper in vue-vendor (never lazy pdf chunks) and splits portal locales cleanly', () => {
    expect(resolveManualChunk('\0commonjsHelpers.js')).toBe('vue-vendor');
    expect(resolveManualChunk('commonjsHelpers.js')).toBe('vue-vendor');
    expect(resolveManualChunk('\0vite/preload-helper.js')).toBe('vue-vendor');
    expect(resolveManualChunk('/repo/src/locales/en/index.js')).toBe('locale-en');
    expect(resolveManualChunk('/repo/src/locales/en/core.js')).toBe('locale-en');
    expect(resolveManualChunk('/repo/src/locales/en/sales-bundle.js')).toBe('locale-en-sales');
    expect(resolveManualChunk('/repo/src/locales/en/order.js')).toBe('locale-en-sales');
    expect(resolveManualChunk('/repo/src/locales/en/admin-bundle.js')).toBe('locale-en-admin');
    expect(resolveManualChunk('/repo/src/locales/en/purchaseOrder.js')).toBe('locale-en-admin');
    expect(resolveManualChunk('/repo/src/locales/zh-CN/index.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/src/locales/zh-CN/core.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/src/locales/zh-CN/sales-bundle.js')).toBe('locale-zh-sales');
    expect(resolveManualChunk('/repo/src/locales/zh-CN/admin-bundle.js')).toBe('locale-zh-admin');
  });

  it('splits pdf pipeline into sub-500kB chunks while keeping dompurify independent', () => {
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/html2pdf.js@0.14.0/node_modules/html2pdf.js/src/index.js'
      )
    ).toBe('pdf-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/jspdf@4.2.1/node_modules/jspdf/dist/jspdf.es.min.js'
      )
    ).toBe('pdf-jspdf-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/canvg@3.0.11/node_modules/canvg/lib/index.es.js'
      )
    ).toBe('pdf-svg-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/html2canvas@1.4.1/node_modules/html2canvas/dist/html2canvas.esm.js'
      )
    ).toBe('pdf-canvas-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/dompurify@3.5.1/node_modules/dompurify/dist/purify.es.mjs'
      )
    ).toBeUndefined();
  });

  it('routes core vendor groups and lazy pinyin/image-compression wrappers accurately across pnpm paths', () => {
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/vue@3.5.47/node_modules/vue/dist/vue.runtime.esm-bundler.js'
      )
    ).toBe('vue-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/@vueuse+core@14.1.0/node_modules/@vueuse/core/index.mjs'
      )
    ).toBe('vue-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/chart.js@4.5.1/node_modules/chart.js/dist/chart.js'
      )
    ).toBe('chart-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/write-excel-file@4.1.9/node_modules/write-excel-file/universal-single-thread/index.js'
      )
    ).toBe('excel-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/pinyin-pro@3.29.5/node_modules/pinyin-pro/lib/index.js'
      )
    ).toBe('pinyin-vendor');
    expect(resolveManualChunk('/repo/shared/utils/pinyin-pro-match-entry.js')).toBe(
      'pinyin-vendor'
    );
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/browser-image-compression@2.0.2/node_modules/browser-image-compression/dist/browser-image-compression.mjs'
      )
    ).toBe('image-compression-vendor');
    expect(
      resolveManualChunk('/repo/node_modules/.pnpm/jszip@3.10.1/node_modules/jszip/dist/jszip.min.js')
    ).toBe('zip-vendor');
    expect(
      resolveManualChunk(
        '/repo/node_modules/.pnpm/nprogress@0.2.0/node_modules/nprogress/nprogress.js'
      )
    ).toBeUndefined();
    expect(resolveManualChunk('/repo/src/views/Dashboard.vue')).toBeUndefined();
  });
});
