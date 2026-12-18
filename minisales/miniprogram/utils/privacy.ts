/**
 * 微信小程序《用户隐私保护指引》全局合规控制器
 * 对接 wx.onNeedPrivacyAuthorization / wx.requirePrivacyAuthorize / wx.getPrivacySetting
 * 覆盖 wx.chooseMedia / wx.setClipboardData / wx.saveImageToPhotosAlbum 等全部隐私接口。
 */

export interface PrivacyPromptState {
  visible: boolean;
  contractName: string;
}

type PrivacyListener = (state: PrivacyPromptState) => void;
type WxPrivacyResolve = (params: {
  event: 'exposureAuthorization' | 'agree' | 'disagree';
  buttonId?: string;
}) => void;

const listeners = new Set<PrivacyListener>();
const pendingResolvers: WxPrivacyResolve[] = [];
let initialized = false;
let currentState: PrivacyPromptState = {
  visible: false,
  contractName: '《B1OCK Index 小程序隐私保护指引》',
};

function notify(): void {
  const snapshot = { ...currentState };
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {
      // ignore subscriber error
    }
  });
}

export function initPrivacyListener(): void {
  if (initialized) return;
  initialized = true;

  try {
    if (typeof wx !== 'undefined' && typeof wx.getPrivacySetting === 'function') {
      wx.getPrivacySetting({
        success: (res) => {
          if (res?.privacyContractName) {
            currentState = { ...currentState, contractName: res.privacyContractName };
            notify();
          }
        },
      });
    }

    if (typeof wx !== 'undefined' && typeof wx.onNeedPrivacyAuthorization === 'function') {
      wx.onNeedPrivacyAuthorization((resolve) => {
        pendingResolvers.push(resolve);
        currentState = { ...currentState, visible: true };
        notify();
      });
    }
  } catch {
    // 低版本或单测环境安全降级
  }
}

export function subscribePrivacyPrompt(listener: PrivacyListener): () => void {
  listeners.add(listener);
  listener({ ...currentState });
  return () => {
    listeners.delete(listener);
  };
}

export function resolvePrivacyAgreement(agreed: boolean, buttonId = 'agree-privacy-btn'): void {
  const resolvers = pendingResolvers.splice(0, pendingResolvers.length);
  currentState = { ...currentState, visible: false };
  notify();

  for (const resolve of resolvers) {
    try {
      resolve(agreed ? { event: 'agree', buttonId } : { event: 'disagree' });
    } catch {
      // ignore
    }
  }
}

export function ensurePrivacyAuthorized(): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof wx === 'undefined' || typeof wx.requirePrivacyAuthorize !== 'function') {
      resolve(true);
      return;
    }

    wx.requirePrivacyAuthorize({
      success: () => resolve(true),
      fail: () => resolve(false),
    });
  });
}

export async function copyTextWithPrivacy(data: string, successToast = '已复制'): Promise<boolean> {
  const ok = await ensurePrivacyAuthorized();
  if (!ok) return false;

  return new Promise((resolve) => {
    wx.setClipboardData({
      data,
      success: () => {
        if (successToast) {
          wx.showToast({ title: successToast, icon: 'none' });
        }
        resolve(true);
      },
      fail: () => resolve(false),
    });
  });
}

export function resetPrivacyStateForTest(): void {
  initialized = false;
  pendingResolvers.length = 0;
  listeners.clear();
  currentState = {
    visible: false,
    contractName: '《B1OCK Index 小程序隐私保护指引》',
  };
}
