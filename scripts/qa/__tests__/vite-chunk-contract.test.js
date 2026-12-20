// @vitest-environment node
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { browserPinyinAliasPlugin, resolveManualChunk } from '../../../vite.config.js';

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

  it('splits pdf pipeline into sub-500kB chunks, isolates shared fflate, and keeps dompurify independent', () => {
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
      resolveManualChunk('/repo/node_modules/.pnpm/fflate@0.8.4/node_modules/fflate/esm/browser.js')
    ).toBe('fflate-vendor');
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

  it('redirects src/** pinyin-match imports to reactive Vue bridge and shared/** + bridge itself to pure WinterCG lazy engine', async () => {
    const root = process.cwd().replace(/\\/g, '/');
    const syncTarget = path.resolve(root, 'shared/utils/pinyin-match.js').replace(/\\/g, '/');
    const browserTarget = path
      .resolve(root, 'shared/utils/pinyin-match-browser.js')
      .replace(/\\/g, '/');
    const vueBridgeTarget = path
      .resolve(root, 'src/composables/usePinyinMatcher.ts')
      .replace(/\\/g, '/');

    const plugin = browserPinyinAliasPlugin();
    const ctx = {
      async resolve(source, importer) {
        const baseDir = path.dirname(importer.split('?')[0]);
        return { id: path.resolve(baseDir, source), external: false };
      },
    };

    // src/ 下存量组件（含带 SFC query 后缀）重定向至响应式桥接，确保 computed 自动重算
    const salesDrawerRes = await plugin.resolveId.call(
      ctx,
      '../../../shared/utils/pinyin-match.js',
      `${root}/src/components/sales/SalesFilterDrawer.vue?vue&type=script&setup=true&lang.js`,
      {}
    );
    expect(salesDrawerRes).toEqual({ id: vueBridgeTarget, external: false });

    const searchBarRes = await plugin.resolveId.call(
      ctx,
      '../../../shared/utils/pinyin-match.js',
      `${root}/src/components/product/ProductSearchBar.vue`,
      {}
    );
    expect(searchBarRes).toEqual({ id: vueBridgeTarget, external: false });

    // usePinyinMatcher.ts 自身与 shared/** 指向纯 WinterCG 浏览器引擎（零循环、零 shared -> vue 依赖）
    const bridgeSelfRes = await plugin.resolveId.call(
      ctx,
      '../../shared/utils/pinyin-match.js',
      vueBridgeTarget,
      {}
    );
    expect(bridgeSelfRes).toEqual({ id: browserTarget, external: false });

    const sharedRes = await plugin.resolveId.call(
      ctx,
      './pinyin-match.js',
      `${root}/shared/utils/sales-catalog-query.js`,
      {}
    );
    expect(sharedRes).toEqual({ id: browserTarget, external: false });

    // 非 pinyin-match 模块或 pinyin-match 自身不拦截
    expect(
      await plugin.resolveId.call(ctx, './category-taxonomy.js', `${root}/shared/utils/sales-catalog-query.js`, {})
    ).toBeNull();
    expect(await plugin.resolveId.call(ctx, './pinyin-query-utils.js', syncTarget, {})).toBeNull();
  });
});
