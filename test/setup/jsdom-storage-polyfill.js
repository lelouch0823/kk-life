/**
 * vitest 全局 setup：jsdom Web Storage 兜底。
 *
 * jsdom 27 + vitest VM 上下文组合下（Node 26 实测），window 上的
 * localStorage/sessionStorage getter 会返回 undefined（裸 JSDOM 实例正常，
 * 仅经 vitest populateGlobal 的 VM 路径失效）。这里在检测到缺失时注入
 * 与 jsdom 同语义的内存 Storage，恢复浏览器环境对等——仅影响测试环境，
 * 不触碰产品代码。
 */

class MemoryStorage {
  constructor() {
    this._data = new Map();
  }
  get length() {
    return this._data.size;
  }
  clear() {
    this._data.clear();
  }
  getItem(key) {
    const value = this._data.get(String(key));
    return value === undefined ? null : value;
  }
  key(index) {
    return Array.from(this._data.keys())[Number(index)] ?? null;
  }
  removeItem(key) {
    this._data.delete(String(key));
  }
  setItem(key, value) {
    this._data.set(String(key), String(value));
  }
}

function ensureStorage(name) {
  const existing = globalThis[name];
  if (existing !== undefined && existing !== null) return;
  try {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: new MemoryStorage(),
    });
  } catch {
    // 极端环境（只读全局）下放弃——测试会显式暴露缺失
  }
}

ensureStorage('localStorage');
ensureStorage('sessionStorage');

// 单元测试默认同步水合基准语言（zh-CN）全部门户词典，确保直接挂载管理端/销售端组件的单测
// 无需经过 Vue Router 守卫即可解析完整文案（门户拆包专项单测可调用 resetLocaleScopesForTests 测冷启动）。
import * as i18nModule from '../../src/composables/useI18n';
import zhSalesBundle from '../../src/locales/zh-CN/sales-bundle.js';
import zhAdminBundle from '../../src/locales/zh-CN/admin-bundle.js';

if (typeof i18nModule.registerLocaleScopeMessages === 'function') {
  i18nModule.registerLocaleScopeMessages('zh-CN', 'sales', zhSalesBundle);
  i18nModule.registerLocaleScopeMessages('zh-CN', 'admin', zhAdminBundle);
}
