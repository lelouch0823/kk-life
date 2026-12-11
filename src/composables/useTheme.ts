import { ref, onMounted, onUnmounted, type Ref } from 'vue';
import { getItem, setItem } from '@/utils/storage';

const isDark: Ref<boolean> = ref(false);

export function useTheme() {
  const toggleTheme = (): void => {
    isDark.value = !isDark.value;
    updateTheme();
  };

  const updateTheme = (): void => {
    const html = document.documentElement;
    if (isDark.value) {
      html.classList.add('dark');
      setItem('theme', 'dark');
    } else {
      html.classList.remove('dark');
      setItem('theme', 'light');
    }
    // 同步移动端浏览器地址栏颜色（与 index.html 首屏脚本保持一致）
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', isDark.value ? '#0c0a09' : '#fafaf9');
    }
  };

  const initTheme = (): void => {
    const savedTheme = getItem('theme');
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;

    if (savedTheme === 'dark' || (!savedTheme && prefersDark)) {
      isDark.value = true;
    } else {
      isDark.value = false;
    }
    updateTheme();
  };

  // 监听系统主题变化
  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const handleSystemThemeChange = (e: MediaQueryListEvent): void => {
    // 仅在用户未手动设置主题时跟随系统
    const savedTheme = getItem('theme');
    if (!savedTheme) {
      isDark.value = e.matches;
      updateTheme();
    }
  };

  onMounted(() => {
    initTheme();
    mediaQuery.addEventListener('change', handleSystemThemeChange);
  });

  onUnmounted(() => {
    mediaQuery.removeEventListener('change', handleSystemThemeChange);
  });

  return {
    isDark,
    toggleTheme,
    initTheme,
    updateTheme
  };
}
