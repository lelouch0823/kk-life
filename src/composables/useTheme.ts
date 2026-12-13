import { getCurrentInstance, onMounted, onUnmounted, ref, type Ref } from 'vue';
import { getItem, setItem } from '@/utils/storage';

const isDark: Ref<boolean> = ref(false);

// 模块级单主系统主题监听器（引用计数，避免多处调用 useTheme 重复绑定或无组件实例告警）
let activeMediaQuery: MediaQueryList | null = null;
let listenerRefCount = 0;

function getColorSchemeMediaQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null;
  }
  return window.matchMedia('(prefers-color-scheme: dark)');
}

function applyThemeToDom(): void {
  if (typeof document === 'undefined') return;
  const html = document.documentElement;
  if (isDark.value) {
    html.classList.add('dark');
  } else {
    html.classList.remove('dark');
  }
  // 同步移动端浏览器地址栏颜色（与 index.html 首屏脚本保持一致）
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', isDark.value ? '#0c0a09' : '#fafaf9');
  }
}

const handleSystemThemeChange = (e: MediaQueryListEvent): void => {
  // 仅在用户未手动持久化主题偏好时跟随系统切换
  const savedTheme = getItem('theme');
  if (!savedTheme) {
    isDark.value = e.matches;
    applyThemeToDom();
  }
};

function retainSystemThemeListener(): void {
  listenerRefCount += 1;
  if (listenerRefCount > 1) return;
  const mq = getColorSchemeMediaQuery();
  if (mq && typeof mq.addEventListener === 'function') {
    activeMediaQuery = mq;
    mq.addEventListener('change', handleSystemThemeChange);
  }
}

function releaseSystemThemeListener(): void {
  listenerRefCount = Math.max(0, listenerRefCount - 1);
  if (listenerRefCount === 0 && activeMediaQuery) {
    if (typeof activeMediaQuery.removeEventListener === 'function') {
      activeMediaQuery.removeEventListener('change', handleSystemThemeChange);
    }
    activeMediaQuery = null;
  }
}

export function useTheme() {
  /**
   * 同步 DOM 主题并在显式持久化时写入 localStorage
   */
  const updateTheme = (persist: boolean = true): void => {
    applyThemeToDom();
    if (persist) {
      setItem('theme', isDark.value ? 'dark' : 'light');
    }
  };

  /**
   * 用户手动切换主题：明确持久化用户偏好，不再自动覆盖
   */
  const toggleTheme = (): void => {
    isDark.value = !isDark.value;
    updateTheme(true);
  };

  /**
   * 初始化主题：优先读取用户持久化偏好，其次跟随系统深浅色。
   * 关键修复：初始化阶段不向 localStorage 写入 'theme'，确保未手动选过的用户持续跟随系统主题变更。
   */
  const initTheme = (): void => {
    const savedTheme = getItem('theme');
    const prefersDark = Boolean(getColorSchemeMediaQuery()?.matches);

    if (savedTheme === 'dark') {
      isDark.value = true;
    } else if (savedTheme === 'light') {
      isDark.value = false;
    } else {
      isDark.value = prefersDark;
    }
    applyThemeToDom();
  };

  if (getCurrentInstance()) {
    onMounted(() => {
      initTheme();
      retainSystemThemeListener();
    });

    onUnmounted(() => {
      releaseSystemThemeListener();
    });
  }

  return {
    isDark,
    toggleTheme,
    initTheme,
    updateTheme,
  };
}
