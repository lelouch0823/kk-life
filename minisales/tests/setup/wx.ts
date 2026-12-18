import { vi } from 'vitest';

const storage = new Map<string, unknown>();

export function resetWxMockStorage(): void {
  storage.clear();
}

const wxMock = {
  getStorageSync: vi.fn((key: string) => storage.get(key)),
  setStorageSync: vi.fn((key: string, value: unknown) => {
    storage.set(key, value);
  }),
  removeStorageSync: vi.fn((key: string) => {
    storage.delete(key);
  }),
  clearStorageSync: vi.fn(() => {
    storage.clear();
  }),
  request: vi.fn(),
  uploadFile: vi.fn(),
  downloadFile: vi.fn(),
  login: vi.fn(),
  reLaunch: vi.fn((opts?: { complete?: () => void }) => {
    opts?.complete?.();
  }),
  switchTab: vi.fn(),
  navigateTo: vi.fn(),
  redirectTo: vi.fn(),
  navigateBack: vi.fn(),
  showToast: vi.fn(),
  showLoading: vi.fn(),
  hideLoading: vi.fn(),
  showModal: vi.fn(),
  previewImage: vi.fn(),
  openDocument: vi.fn(),
  setClipboardData: vi.fn((opts?: { success?: () => void }) => {
    opts?.success?.();
  }),
  getWindowInfo: vi.fn(() => ({
    pixelRatio: 3,
    screenWidth: 390,
    screenHeight: 844,
    windowWidth: 390,
    windowHeight: 844,
    statusBarHeight: 47,
    safeArea: { left: 0, right: 390, top: 47, bottom: 810, width: 390, height: 763 },
  })),
  getAppBaseInfo: vi.fn(() => ({
    SDKVersion: '3.8.12',
    language: 'zh_CN',
    version: '8.0.50',
    theme: 'light',
  })),
  getMenuButtonBoundingClientRect: vi.fn(() => ({
    top: 51,
    left: 296,
    right: 383,
    bottom: 83,
    width: 87,
    height: 32,
  })),
  getAccountInfoSync: vi.fn(() => ({
    miniProgram: {
      appId: 'wxc6042576446db9bc',
      envVersion: 'develop',
      version: '',
    },
  })),
  requirePrivacyAuthorize: vi.fn((opts?: { success?: () => void }) => {
    opts?.success?.();
  }),
  getPrivacySetting: vi.fn((opts?: { success?: (res: { needAuthorization: boolean; privacyContractName: string }) => void }) => {
    opts?.success?.({ needAuthorization: false, privacyContractName: '《隐私保护指引》' });
  }),
  onNeedPrivacyAuthorization: vi.fn(),
  onThemeChange: vi.fn(),
  onMemoryWarning: vi.fn(),
};

Object.defineProperty(globalThis, 'wx', {
  value: wxMock,
  writable: true,
  configurable: true,
});

Object.defineProperty(globalThis, 'getCurrentPages', {
  value: vi.fn(() => []),
  writable: true,
  configurable: true,
});
