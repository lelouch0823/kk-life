/**
 * useKeyboardShortcuts - 全局键盘快捷键注册与管理系统（SOTA 跨平台版）
 *
 * 根治修复：
 * - 显式支持 `mod` 修饰键语义（macOS -> Meta/⌘，Windows/Linux -> Ctrl），彻底修复非 Mac 平台 Ctrl+K 失效；
 * - 字符型快捷键（如 `?`、`/`）在按键字符直接命中时豁免 `shiftKey` 严格相等检查，彻底修复 `?` 全平台失效；
 * - 支持 `allowInInput`（允许 Mod+K 在输入框中唤出命令面板）与 `overrideDefault`；
 * - 模块级单一引用计数监听，消除多实例闭包泄漏；`getCurrentScope()` 保护 `onScopeDispose`。
 */
import { ref, computed, getCurrentScope, onScopeDispose } from 'vue';

// ---------- 类型定义 ----------

/** 快捷键修饰键 */
export interface ShortcutModifiers {
  /** 跨平台主修饰键：macOS 对应 ⌘ (metaKey)，Windows/Linux 对应 Ctrl (ctrlKey) */
  mod?: boolean;
  meta?: boolean; // 显式 Meta/Cmd
  ctrl?: boolean; // 显式 Ctrl
  shift?: boolean;
  alt?: boolean;
}

/** 快捷键注册项 */
export interface ShortcutItem {
  id: string;
  key: string; // 按键名（不含修饰键），如 'k', 'n', '?', '/'
  modifiers: ShortcutModifiers;
  callback: (event: KeyboardEvent) => void;
  description: string; // 快捷键描述（回退文本）
  category: 'general' | 'navigation' | 'actions' | 'editing';
  /** 命中时是否调用 event.preventDefault() */
  overrideDefault?: boolean;
  /** 当焦点在输入框/文本域时是否仍允许触发（如 Mod+k 命令面板） */
  allowInInput?: boolean;
  /** 快捷键的 i18n 描述路径（供帮助弹窗响应式翻译） */
  i18nKey?: string;
}

/** 快捷键字符串格式：'Mod+k', 'Mod+Shift+n', 'Escape', '?' 等 */
export type ShortcutString = string;

// ---------- 平台探测 ----------

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const uaDataPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData?.platform;
  const platform = uaDataPlatform || navigator.platform || navigator.userAgent || '';
  return /Mac|iPod|iPhone|iPad/i.test(platform);
}

export function getModKeyLabel(): string {
  return isMacPlatform() ? '⌘' : 'Ctrl';
}

// ---------- 全局单例状态 ----------

const shortcutsMap = ref<Map<string, ShortcutItem>>(new Map());
const enabled = ref(true);

let listenerRefCount = 0;

// ---------- 输入元素检测 ----------

/** 判断当前焦点是否在输入元素中 */
function isInInputElement(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  if (el.getAttribute('role') === 'searchbox') return true;
  return false;
}

// ---------- 快捷键字符串解析 ----------

/** 将快捷键字符串解析为 key + modifiers */
function parseShortcutString(str: ShortcutString): { key: string; modifiers: ShortcutModifiers } {
  const parts = str.split('+').map((p) => p.trim());
  const modifiers: ShortcutModifiers = {
    mod: false,
    meta: false,
    ctrl: false,
    shift: false,
    alt: false,
  };
  let key = '';

  for (const part of parts) {
    switch (part) {
      case 'Mod':
        modifiers.mod = true;
        break;
      case 'Cmd':
      case 'Meta':
        modifiers.meta = true;
        break;
      case 'Ctrl':
      case 'Control':
        modifiers.ctrl = true;
        break;
      case 'Shift':
        modifiers.shift = true;
        break;
      case 'Alt':
      case 'Option':
        modifiers.alt = true;
        break;
      default:
        key = part.toLowerCase();
    }
  }

  return { key, modifiers };
}

/**
 * 判断字符型标点键（如 `?`、`!`、`@` 等需按 Shift 产生的可见标点）
 * 对此类无修饰符快捷键，当 event.key 精确命中目标字符时不应因 event.shiftKey===true 拒绝匹配。
 */
function isShiftedPunctuationKey(key: string): boolean {
  return key.length === 1 && !/[a-z0-9\s]/i.test(key);
}

function matchShortcutEvent(shortcut: ShortcutItem, event: KeyboardEvent): boolean {
  const { key, modifiers } = shortcut;
  const eventKey = (event.key || '').toLowerCase();
  const eventCode = (event.code || '').toLowerCase();

  const matchKey = eventKey === key || eventCode === key || (key.length === 1 && eventCode === `key${key}`);
  if (!matchKey) return false;

  // 1. 跨平台 Mod / Meta / Ctrl 精确匹配
  if (modifiers.mod) {
    // Mac 下匹配 metaKey (⌘)，非 Mac 下匹配 ctrlKey；兼容跨端外接键盘时允许任一且互斥另一方（除非显式同时声明）
    const primaryPressed = isMacPlatform() ? event.metaKey : event.ctrlKey;
    const secondaryPressed = isMacPlatform() ? event.ctrlKey : event.metaKey;
    if (!primaryPressed) return false;
    if (!modifiers.ctrl && !modifiers.meta && secondaryPressed) return false;
  } else {
    if ((modifiers.meta ?? false) !== event.metaKey) return false;
    if ((modifiers.ctrl ?? false) !== event.ctrlKey) return false;
  }

  // 2. Alt 键匹配
  if ((modifiers.alt ?? false) !== event.altKey) return false;

  // 3. Shift 键匹配：字符型标点（如 '?' 由 Shift+/ 产生）直接命中 event.key 时豁免 shiftKey 强等
  const expectsShift = modifiers.shift ?? false;
  if (expectsShift) {
    if (!event.shiftKey) return false;
  } else if (event.shiftKey && !(isShiftedPunctuationKey(key) && eventKey === key)) {
    return false;
  }

  return true;
}

// 全局唯一稳定事件处理函数（避免多实例各自创建闭包导致 removeEventListener 失败）
function handleGlobalKeydown(event: KeyboardEvent): void {
  if (!enabled.value) return;
  if (event.isComposing) return;

  const inInput = isInInputElement();

  for (const shortcut of shortcutsMap.value.values()) {
    if (inInput && !shortcut.allowInInput && event.key !== 'Escape') {
      continue;
    }

    if (!matchShortcutEvent(shortcut, event)) continue;

    if (shortcut.overrideDefault) {
      event.preventDefault();
    }
    shortcut.callback(event);
    return;
  }
}

// ---------- 主 composable ----------

export function useKeyboardShortcuts() {
  let attachedByThisInstance = false;

  const register = (
    id: string,
    shortcut: ShortcutString | ({ key: string } & ShortcutModifiers),
    callback: (event: KeyboardEvent) => void,
    options?: {
      description?: string;
      category?: ShortcutItem['category'];
      overrideDefault?: boolean;
      allowInInput?: boolean;
      i18nKey?: string;
    }
  ) => {
    let key: string;
    let modifiers: ShortcutModifiers;

    if (typeof shortcut === 'string') {
      const parsed = parseShortcutString(shortcut);
      key = parsed.key;
      modifiers = parsed.modifiers;
    } else {
      key = shortcut.key.toLowerCase();
      modifiers = {
        mod: shortcut.mod,
        meta: shortcut.meta,
        ctrl: shortcut.ctrl,
        shift: shortcut.shift,
        alt: shortcut.alt,
      };
    }

    shortcutsMap.value.set(id, {
      id,
      key,
      modifiers,
      callback,
      description: options?.description ?? id,
      category: options?.category ?? 'general',
      overrideDefault: options?.overrideDefault,
      allowInInput: options?.allowInInput,
      i18nKey: options?.i18nKey,
    });
  };

  const unregister = (id: string) => {
    shortcutsMap.value.delete(id);
  };

  const shortcuts = computed<ShortcutItem[]>(() => {
    return Array.from(shortcutsMap.value.values());
  });

  const attachListener = () => {
    if (attachedByThisInstance || typeof document === 'undefined') return;
    attachedByThisInstance = true;
    listenerRefCount += 1;
    if (listenerRefCount === 1) {
      document.addEventListener('keydown', handleGlobalKeydown, { capture: true });
    }
  };

  const detachListener = () => {
    if (!attachedByThisInstance || typeof document === 'undefined') return;
    attachedByThisInstance = false;
    listenerRefCount = Math.max(0, listenerRefCount - 1);
    if (listenerRefCount === 0) {
      document.removeEventListener('keydown', handleGlobalKeydown, { capture: true });
    }
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      detachListener();
    });
  }

  return {
    shortcuts,
    enabled,
    register,
    unregister,
    handleKeydown: handleGlobalKeydown,
    attachListener,
    detachListener,
    isInInputElement,
    isMacPlatform,
    getModKeyLabel,
  };
}
