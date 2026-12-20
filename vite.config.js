import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

import { VitePWA } from 'vite-plugin-pwa';

export const pwaSelfDestroying = true;
export const pwaInjectRegister = false;
export const pwaNavigateFallbackDenylist = [/^\/api\//, /^\/file\//];

// 禁用 PWA 运行时缓存：线上强依赖实时 D1/R2/API，且 /api 与 /file 均含鉴权数据
export const pwaRuntimeCaching = [];

const VUE_VENDOR_PACKAGES = new Set([
  'vue',
  '@vue/runtime-core',
  '@vue/runtime-dom',
  '@vue/reactivity',
  '@vue/shared',
  'vue-router',
  '@vueuse/core',
  '@vueuse/shared',
  '@vueuse/metadata',
]);

const CHART_VENDOR_PACKAGES = new Set([
  'chart.js',
  'vue-chartjs',
  'chartjs-adapter-date-fns',
  '@kurkle/color',
]);

const EXCEL_VENDOR_PACKAGES = new Set(['write-excel-file', 'read-excel-file']);

const PDF_CANVAS_VENDOR_PACKAGES = new Set(['html2canvas']);

const PDF_JSPDF_VENDOR_PACKAGES = new Set(['jspdf']);

const LOCALE_SALES_MODULES = new Set([
  'sales-bundle.js',
  'sales.js',
  'order.js',
  'product.js',
  'customer.js',
  'salesperson.js',
  'eventDisplay.js',
]);

const LOCALE_ADMIN_MODULES = new Set([
  'admin-bundle.js',
  'dashboard.js',
  'stats.js',
  'member.js',
  'settings.js',
  'fileManager.js',
  'trash.js',
  'goodsOverview.js',
  'purchaseOrder.js',
  'inventoryDashboard.js',
  'stocktake.js',
  'erpSync.js',
  'oauth.js',
  'audit.js',
]);

const PDF_SVG_VENDOR_PACKAGES = new Set([
  'canvg',
  'rgbcolor',
  'stackblur-canvas',
  'svg-pathdata',
  'raf',
  'performance-now',
]);

const PDF_VENDOR_PACKAGES = new Set(['html2pdf.js']);

const PINYIN_SYNC_ABS_PATH = resolve(__dirname, 'shared/utils/pinyin-match.js').replace(/\\/g, '/');
const PINYIN_BROWSER_ABS_PATH = resolve(__dirname, 'shared/utils/pinyin-match-browser.js').replace(
  /\\/g,
  '/'
);
const PINYIN_VUE_BRIDGE_ABS_PATH = resolve(__dirname, 'src/composables/usePinyinMatcher.ts').replace(
  /\\/g,
  '/'
);
const SRC_ROOT_PREFIX = `${resolve(__dirname, 'src').replace(/\\/g, '/')}/`;

/**
 * 浏览器端拼音懒加载分流插件：
 * - 所有位于 `src/**` 下（且非 `usePinyinMatcher.ts` 自身）指向 `shared/utils/pinyin-match.js` 的导入，
 *   自动分流至响应式桥接 `src/composables/usePinyinMatcher.ts`，使存量组件（如 `SalesFilterDrawer`、
 *   `ProductSearchBar`）在冷启动异步拉取 `pinyin-vendor` 后自动触发 Vue `computed`/模板重算；
 * - 位于 `shared/**` 或 `usePinyinMatcher.ts` 自身对 `shared/utils/pinyin-match.js` 的导入，
 *   分流至纯 WinterCG 懒加载引擎 `shared/utils/pinyin-match-browser.js`（零循环、零 `shared -> vue` 耦合）；
 * - Cloudflare Workers / Node 后端仍直接使用同步 `shared/utils/pinyin-match.js`，100% 向后兼容。
 */
export function browserPinyinAliasPlugin() {
  return {
    name: 'kk-browser-pinyin-alias',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!source || !importer || !source.includes('pinyin-match')) {
        return null;
      }
      const normalizedImporter = importer.split('?')[0].replace(/\\/g, '/');
      if (
        normalizedImporter === PINYIN_BROWSER_ABS_PATH ||
        normalizedImporter === PINYIN_SYNC_ABS_PATH
      ) {
        return null;
      }
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) {
        return null;
      }
      const resolvedId = resolved.id.split('?')[0].replace(/\\/g, '/');
      if (resolvedId === PINYIN_SYNC_ABS_PATH) {
        if (
          normalizedImporter.startsWith(SRC_ROOT_PREFIX) &&
          normalizedImporter !== PINYIN_VUE_BRIDGE_ABS_PATH
        ) {
          return { id: PINYIN_VUE_BRIDGE_ABS_PATH, external: false };
        }
        return { id: PINYIN_BROWSER_ABS_PATH, external: false };
      }
      return null;
    },
  };
}

/**
 * 函数式严格边界分包：
 * 1. 显式将 Rollup 共享虚拟 helper（commonjsHelpers 与 vite/preload-helper）锚定在已预载的 vue-vendor，
 *    彻底禁止 Rollup 将其塞入 pdf-jspdf-vendor / pdf-vendor 等按需懒加载包，断绝首屏反向静态污染。
 * 2. dompurify 独立归属调用方（如 AIChatWidget），禁止并入 pdf-vendor。
 * 3. PDF 链路按 html2pdf.js（pdf-vendor）/ jspdf（pdf-jspdf-vendor）/ html2canvas（pdf-canvas-vendor）
 *    / canvg（pdf-svg-vendor）细粒度拆分，彻底消除 > 500 kB 单体 chunk 告警与冗余 polyfill。
 * 4. 中英词典均按门户（core / sales / admin）精确分包，首屏仅同步载入 zh-CN/core。
 */
export function resolveManualChunk(id) {
  const normalized = String(id || '').replace(/\\/g, '/');
  if (!normalized) {
    return undefined;
  }
  if (normalized.includes('commonjsHelpers') || normalized.includes('vite/preload-helper')) {
    return 'vue-vendor';
  }
  if (normalized.startsWith('\0')) {
    return undefined;
  }
  const enLocaleMatch = normalized.match(/\/src\/locales\/en\/([^/]+)$/);
  if (enLocaleMatch) {
    const file = enLocaleMatch[1];
    if (LOCALE_SALES_MODULES.has(file)) return 'locale-en-sales';
    if (LOCALE_ADMIN_MODULES.has(file)) return 'locale-en-admin';
    return 'locale-en';
  }
  const zhLocaleMatch = normalized.match(/\/src\/locales\/zh-CN\/([^/]+)$/);
  if (zhLocaleMatch) {
    const file = zhLocaleMatch[1];
    if (LOCALE_SALES_MODULES.has(file)) return 'locale-zh-sales';
    if (LOCALE_ADMIN_MODULES.has(file)) return 'locale-zh-admin';
    return undefined;
  }

  if (normalized.endsWith('/shared/utils/pinyin-pro-match-entry.js')) {
    return 'pinyin-vendor';
  }

  const nmMarker = '/node_modules/';
  const nmIndex = normalized.lastIndexOf(nmMarker);
  if (nmIndex === -1) {
    return undefined;
  }

  const pkgPath = normalized.slice(nmIndex + nmMarker.length);
  const pkgName = pkgPath.startsWith('@')
    ? pkgPath.split('/').slice(0, 2).join('/')
    : pkgPath.split('/')[0];

  if (VUE_VENDOR_PACKAGES.has(pkgName)) return 'vue-vendor';
  if (CHART_VENDOR_PACKAGES.has(pkgName)) return 'chart-vendor';
  if (EXCEL_VENDOR_PACKAGES.has(pkgName)) return 'excel-vendor';
  if (pkgName === 'fflate') return 'fflate-vendor';
  if (PDF_CANVAS_VENDOR_PACKAGES.has(pkgName)) return 'pdf-canvas-vendor';
  if (PDF_JSPDF_VENDOR_PACKAGES.has(pkgName)) return 'pdf-jspdf-vendor';
  if (PDF_SVG_VENDOR_PACKAGES.has(pkgName)) return 'pdf-svg-vendor';
  if (PDF_VENDOR_PACKAGES.has(pkgName)) return 'pdf-vendor';
  if (pkgName === 'pinyin-pro') return 'pinyin-vendor';
  if (pkgName === 'browser-image-compression') return 'image-compression-vendor';
  if (pkgName === 'jszip') return 'zip-vendor';

  return undefined;
}

export default defineConfig(({ command }) => ({
  plugins: [
    browserPinyinAliasPlugin(),
    vue(),
    tailwindcss(),
    VitePWA({
      // 方案 A：生成自毁版 /sw.js（skipWaiting -> unregister -> 清理历史 Workbox 缓存）
      // 以自动解救已注册旧 SW 的存量浏览器；同时关闭 registerSW 注入，新访客不再注册 SW。
      // manifest.webmanifest 仍正常输出，桌面安装与图标不受影响。
      selfDestroying: pwaSelfDestroying,
      injectRegister: pwaInjectRegister,
      includeAssets: ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'masked-icon.svg'],
      manifest: {
        name: 'B1OCK Index',
        short_name: 'B1OCK Index',
        description: 'B1OCK Index - 货品图鉴、款号检索、销售选品与订单管理',
        theme_color: '#fafaf9',
        background_color: '#fafaf9',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        categories: ['business', 'productivity'],
        icons: [
          {
            src: 'pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png'
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png'
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          }
        ]
      },
      workbox: {
        navigateFallbackDenylist: pwaNavigateFallbackDenylist,
        cleanupOutdatedCaches: true,
        runtimeCaching: pwaRuntimeCaching
      },
      devOptions: {
        enabled: false
      }
    })
  ],

  esbuild:
    command === 'build'
      ? {
          drop: ['console', 'debugger'],
        }
      : undefined,

  // 构建配置
  build: {
    target: 'es2023',
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
      },
      output: {
        // 函数式严格边界代码分割（避免虚拟 helper 污染按需懒加载 chunk）
        manualChunks: resolveManualChunk,
        // 静态资源文件名
        assetFileNames: (assetInfo) => {
          const info = assetInfo.name.split('.');
          const ext = info[info.length - 1];
          if (/\.(mp4|webm|ogg|mp3|wav|flac|aac)(\?.*)?$/i.test(assetInfo.name)) {
            return `media/[name]-[hash].${ext}`;
          }
          if (/\.(png|jpe?g|gif|svg)(\?.*)?$/i.test(assetInfo.name)) {
            return `images/[name]-[hash].${ext}`;
          }
          if (/\.(woff2?|eot|ttf|otf)(\?.*)?$/i.test(assetInfo.name)) {
            return `fonts/[name]-[hash].${ext}`;
          }
          return `assets/[name]-[hash].${ext}`;
        },
        chunkFileNames: 'js/[name]-[hash].js',
        entryFileNames: 'js/[name]-[hash].js'
      }
    },
    // 使用内置 esbuild 压缩（相比 terser passes:2 提速 4-5x）
    minify: 'esbuild',
    // 启用 gzip 压缩体积汇报
    reportCompressedSize: true,
    // 恢复标准 500 kB 代码分割告警阈值
    chunkSizeWarningLimit: 500,
    // 静态资源内联阈值
    assetsInlineLimit: 4096
  },

  // 开发服务器配置
  server: {
    host: '0.0.0.0',
    port: 3000,
    open: true,
    cors: true,
    // 代理配置：将 API 请求转发到 Wrangler Pages 服务
    proxy: {
      '/file': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true
      },
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true
      }
    }
  },

  // 预览服务器配置
  preview: {
    host: '0.0.0.0',
    port: 4173,
    open: true
  },

  // 路径解析
  resolve: {
    alias: [
      // 使用 html2pdf.js 原生 ESM 源码入口，避免打入 747 kB Webpack UMD 单体包，
      // 让 jspdf / html2canvas / canvg 各自按需分包并彻底消除 > 500 kB chunk 告警
      { find: /^html2pdf\.js$/, replacement: 'html2pdf.js/src/index.js' },
      { find: '@', replacement: resolve(__dirname, 'src') },
      { find: '~', replacement: resolve(__dirname) },
    ],
  },
}));
