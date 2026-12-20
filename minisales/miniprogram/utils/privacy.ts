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

/**
 * 手机号隐私脱敏（展厅防窥屏：11 位大陆号码保留前 3 后 4，其余号码掩码中间段）
 */
export function maskPhone(raw?: string | null): string {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (/^\+?86[-\s]?1\d{10}$/.test(clean)) {
    const digits = clean.replace(/\D/g, '').slice(-11);
    return `${digits.slice(0, 3)}****${digits.slice(7)}`;
  }
  if (/^1\d{10}$/.test(clean)) {
    return `${clean.slice(0, 3)}****${clean.slice(7)}`;
  }
  if (clean.length >= 7) {
    const head = clean.slice(0, 3);
    const tail = clean.slice(-2);
    return `${head}${'*'.repeat(Math.min(4, clean.length - 5))}${tail}`;
  }
  return clean;
}

/**
 * 客户端 IP 地址适度脱敏（保留网段辨识度，避免完整公网 IP 裸露）
 */
export function maskIpAddress(raw?: string | null): string {
  const clean = String(raw || '').trim();
  if (!clean || clean === '未知 IP') return '未知 IP';
  const v4 = clean.split('.');
  if (v4.length === 4) {
    return `${v4[0]}.${v4[1]}.*.*`;
  }
  if (clean.includes(':')) {
    const parts = clean.split(':').filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]}:${parts[1]}:****`;
    }
  }
  return clean;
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
