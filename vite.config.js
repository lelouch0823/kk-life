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

const PDF_VENDOR_PACKAGES = new Set([
  'html2pdf.js',
  'jspdf',
  'canvg',
  'rgbcolor',
  'stackblur-canvas',
  'svg-pathdata',
  'raf',
  'performance-now',
]);

/**
 * 函数式严格边界分包：
 * 1. 显式将 Rollup 共享虚拟 CJS helper（commonjsHelpers）锚定在已预载的 vue-vendor（仅 ~150B），
 *    彻底禁止 Rollup 将其塞入 pdf-vendor / pdf-canvas-vendor 等按需懒加载包，从而断绝首屏污染。
 * 2. dompurify 独立归属调用方（如 AIChatWidget），禁止并入 pdf-vendor。
 * 3. 非默认英文词典按需动态导入归入具名 locale-en 分包。
 */
export function resolveManualChunk(id) {
  const normalized = String(id || '').replace(/\\/g, '/');
  if (!normalized) {
    return undefined;
  }
  if (normalized.includes('commonjsHelpers')) {
    return 'vue-vendor';
  }
  if (normalized.startsWith('\0') || normalized.includes('vite/preload-helper')) {
    return undefined;
  }
  if (normalized.includes('/src/locales/en/')) {
    return 'locale-en';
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
  if (PDF_CANVAS_VENDOR_PACKAGES.has(pkgName)) return 'pdf-canvas-vendor';
  if (PDF_VENDOR_PACKAGES.has(pkgName)) return 'pdf-vendor';
  if (pkgName === 'pinyin-pro') return 'pinyin-vendor';
  if (pkgName === 'jszip') return 'zip-vendor';

  return undefined;
}

export default defineConfig(({ command }) => ({
  plugins: [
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
    alias: {
      '@': resolve(__dirname, 'src'),
      '~': resolve(__dirname)
    }
  }
}));
