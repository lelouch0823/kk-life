import { createApp } from 'vue';
import App from './App.vue';
import router from './router';
import './styles/main.css';
import {
  cleanupLegacyServiceWorkers,
  isChunkLoadError,
  recoverFromChunkError,
} from '@/utils/chunk-recovery';

// 全环境清理存量旧版 Service Worker 与历史 Workbox 缓存（不再注册新 SW），
// 配合服务端自毁 /sw.js 彻底解除发版后旧缓存锁死问题。
void cleanupLegacyServiceWorkers();

// Vite 动态导入预加载失败（发版后旧 chunk 404 / MIME 不匹配）时自动重载恢复
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    recoverFromChunkError();
  });

  // 兜底非路由异步组件（如 defineAsyncComponent）的动态 chunk 加载失败
  window.addEventListener('unhandledrejection', (event) => {
    if (isChunkLoadError(event.reason)) {
      event.preventDefault();
      recoverFromChunkError();
    }
  });
}

const app = createApp(App);

// 全局错误处理
app.config.errorHandler = (err, instance, info) => {
  if (isChunkLoadError(err)) {
    recoverFromChunkError();
    return;
  }
  console.error('[Vue Error]', err, info, instance);
};

app.use(router);
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__VUE_APP__ = app;
}
app.mount('#app');
