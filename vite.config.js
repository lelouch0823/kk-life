import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

import { VitePWA } from 'vite-plugin-pwa';

export const pwaNavigateFallbackDenylist = [/^\/api\//, /^\/file\//];

export const pwaRuntimeCaching = [
  {
    urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
    handler: 'CacheFirst',
    options: {
      cacheName: 'google-fonts-cache',
      expiration: {
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365
      },
      cacheableResponse: {
        statuses: [0, 200]
      }
    }
  },
  {
    urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
    handler: 'CacheFirst',
    options: {
      cacheName: 'gstatic-fonts-cache',
      expiration: {
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365
      },
      cacheableResponse: {
        statuses: [0, 200]
      }
    }
  }
  // 注意：/file/ 路由需要管理员 cookie / 销售 JWT / 分享 token 鉴权，
  // 禁止添加任何运行时缓存规则——缓存会让登出/换账号后仍可读到旧内容，
  // 且权限回收或文件删除后 SWR 会先回 stale 响应。
];

export default defineConfig({
  plugins: [
    vue(),
    tailwindcss(),
    VitePWA({
      registerType: 'prompt',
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
        // 仅预缓存主入口、核心 Vue 依赖与主样式（favicon / pwa 图标 / manifest 已由
        // includeAssets 与 manifest 自动预缓存，不重复列举）；路由级重库 chunk
        // （chart / excel / pdf）按需随导航加载。
        // 严禁在 runtimeCaching 中缓存 /api/* 或 /file/*，且禁止导航回退劫持二者。
        globPatterns: [
          'index.html',
          'js/vue-vendor-*.js',
          'js/main-*.js',
          'assets/main-*.css'
        ],
        navigateFallbackDenylist: pwaNavigateFallbackDenylist,
        cleanupOutdatedCaches: true,
        runtimeCaching: pwaRuntimeCaching
      },
      devOptions: {
        enabled: false
      }
    })
  ],

  // 构建配置
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
      },
      output: {
        // 代码分割配置
        manualChunks: {
          'vue-vendor': ['vue', 'vue-router', '@vueuse/core'],
          'chart-vendor': ['chart.js', 'vue-chartjs', 'chartjs-adapter-date-fns'],
          'excel-vendor': [
            'write-excel-file/universal-single-thread',
            'read-excel-file/universal-single-thread'
          ],
          'pdf-vendor': ['html2pdf.js'],
          'pinyin-vendor': ['pinyin-pro']
        },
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
    // 压缩配置
    minify: 'terser',
    terserOptions: {
      compress: {
        drop_console: true,
        drop_debugger: true,
        passes: 2
      },
      mangle: {
        safari10: true
      },
      format: {
        comments: false
      }
    },
    // 启用 gzip 压缩
    reportCompressedSize: true,
    // 代码分割阈值
    chunkSizeWarningLimit: 1000,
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
});
