import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineComponent } from 'vue';
import { mount } from '@vue/test-utils';
import { useTheme } from '../useTheme';

describe('useTheme Composable', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    document.documentElement.className = '';

    // Mock window.matchMedia
    vi.stubGlobal('window', {
      matchMedia: vi.fn().mockReturnValue({
        matches: false,
      }),
    });
  });

  it('toggleTheme should switch theme and sync theme-color meta', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);

    try {
      const { isDark, toggleTheme } = useTheme();
      isDark.value = false;

      toggleTheme();
      expect(isDark.value).toBe(true);
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(meta.getAttribute('content')).toBe('#0c0a09');

      toggleTheme();
      expect(isDark.value).toBe(false);
      expect(document.documentElement.classList.contains('dark')).toBe(false);
      expect(meta.getAttribute('content')).toBe('#fafaf9');
    } finally {
      meta.remove();
    }
  });

  it('initTheme should load from localStorage', () => {
    localStorage.setItem('theme', 'dark');
    const { isDark, initTheme } = useTheme();

    initTheme();
    expect(isDark.value).toBe(true);
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    localStorage.setItem('theme', 'light');
    initTheme();
    expect(isDark.value).toBe(false);
  });

  it('initTheme should fallback to system preference', () => {
    vi.stubGlobal('window', {
      matchMedia: vi.fn().mockReturnValue({ matches: true }),
    });
    const { isDark, initTheme } = useTheme();

    initTheme();
    expect(isDark.value).toBe(true);
  });

  it('initTheme should default to light if no storage and no system preference', () => {
    vi.stubGlobal('window', {
      matchMedia: vi.fn().mockReturnValue({ matches: false }),
    });
    const { isDark, initTheme } = useTheme();

    initTheme();
    expect(isDark.value).toBe(false);
  });

  it('initTheme does not write localStorage and dynamically follows system preference until manually overridden', () => {
    const listeners = new Set();
    const mediaQueryList = {
      matches: false,
      addEventListener: vi.fn((event, handler) => {
        if (event === 'change') listeners.add(handler);
      }),
      removeEventListener: vi.fn((event, handler) => {
        if (event === 'change') listeners.delete(handler);
      }),
    };
    vi.stubGlobal('window', {
      matchMedia: vi.fn().mockReturnValue(mediaQueryList),
    });

    let themeApi;
    const Host = defineComponent({
      setup() {
        themeApi = useTheme();
        return () => null;
      },
    });
    const wrapper = mount(Host);

    // 初始化跟随系统，不写死 localStorage
    expect(localStorage.getItem('theme')).toBeNull();
    expect(themeApi.isDark.value).toBe(false);

    // 系统切深色 -> 自动跟随
    for (const fn of listeners) fn({ matches: true });
    expect(themeApi.isDark.value).toBe(true);
    expect(localStorage.getItem('theme')).toBeNull();

    // 用户手动切换 -> 写入 localStorage 且不再被系统变化覆写
    themeApi.toggleTheme();
    expect(themeApi.isDark.value).toBe(false);
    expect(localStorage.getItem('theme')).toBe('light');

    for (const fn of listeners) fn({ matches: true });
    expect(themeApi.isDark.value).toBe(false);

    wrapper.unmount();
    expect(mediaQueryList.removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
  });

  it('main.css should import layered token entrypoints', () => {
    const mainCss = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');

    expect(mainCss).toContain("@import './tokens/primitive.css';");
    expect(mainCss).toContain("@import './tokens/semantic.css';");
    expect(mainCss).toContain("@import './tokens/motion.css';");
    expect(mainCss).toContain("@import './tokens/charts.css';");
    expect(mainCss).toContain("@import './tokens/themes.css';");
  });
});
