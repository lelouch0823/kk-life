import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { getModKeyLabel, isMacPlatform, useKeyboardShortcuts } from '../useKeyboardShortcuts';

describe('useKeyboardShortcuts (cross-platform Mod, shifted punctuation & ref-counted listeners)', () => {
  const originalNavigator = globalThis.navigator;

  const setPlatform = (platform: string) => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform, userAgent: platform },
    });
  };

  beforeEach(() => {
    setPlatform('Win32');
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    });
    const api = useKeyboardShortcuts();
    for (const item of [...api.shortcuts.value]) {
      api.unregister(item.id);
    }
    api.enabled.value = true;
    document.body.innerHTML = '';
  });

  it('maps Mod+k to Ctrl+K on Windows/Linux and Meta+K (⌘) on macOS', () => {
    const scope = effectScope();
    const onOpen = vi.fn();
    scope.run(() => {
      const api = useKeyboardShortcuts();
      api.register('cmd-k', 'Mod+k', onOpen, {
        overrideDefault: true,
        allowInInput: true,
      });
      api.attachListener();
    });

    // Windows 平台：Ctrl+K 命中，Meta+K 不命中
    setPlatform('Win32');
    expect(isMacPlatform()).toBe(false);
    expect(getModKeyLabel()).toBe('Ctrl');

    const ctrlK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true });
    document.dispatchEvent(ctrlK);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(ctrlK.defaultPrevented).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }));
    expect(onOpen).toHaveBeenCalledTimes(1);

    // macOS 平台：Meta+K 命中，Ctrl+K 不命中
    setPlatform('MacIntel');
    expect(isMacPlatform()).toBe(true);
    expect(getModKeyLabel()).toBe('⌘');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }));
    expect(onOpen).toHaveBeenCalledTimes(2);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    expect(onOpen).toHaveBeenCalledTimes(2);

    scope.stop();
  });

  it('matches shifted punctuation keys like "?" on all platforms when shiftKey is true', () => {
    const scope = effectScope();
    const onHelp = vi.fn();
    scope.run(() => {
      const api = useKeyboardShortcuts();
      api.register('help', '?', onHelp);
      api.attachListener();
    });

    document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, code: 'Slash' }));
    expect(onHelp).toHaveBeenCalledTimes(1);

    scope.stop();
  });

  it('skips normal shortcuts while focused in an input unless allowInInput is true', () => {
    const scope = effectScope();
    const onHelp = vi.fn();
    const onPalette = vi.fn();
    scope.run(() => {
      const api = useKeyboardShortcuts();
      api.register('help', '?', onHelp);
      api.register('palette', 'Mod+k', onPalette, { allowInInput: true, overrideDefault: true });
      api.attachListener();
    });

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true }));
    expect(onHelp).not.toHaveBeenCalled();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
    expect(onPalette).toHaveBeenCalledTimes(1);

    scope.stop();
  });

  it('ref-counts shared document listener across multiple scopes without premature detach', () => {
    const scopeA = effectScope();
    const scopeB = effectScope();
    const handler = vi.fn();

    scopeA.run(() => {
      const a = useKeyboardShortcuts();
      a.register('slash', '/', handler);
      a.attachListener();
    });
    scopeB.run(() => {
      const b = useKeyboardShortcuts();
      b.attachListener();
    });

    // 销毁 A 后 B 仍然存活，快捷键继续有效
    scopeA.stop();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
    expect(handler).toHaveBeenCalledTimes(1);

    // 销毁 B 后引用计数归零，监听彻底卸载
    scopeB.stop();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
