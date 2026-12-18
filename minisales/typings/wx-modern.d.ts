/**
 * 微信小程序基础库 3.x 现代 API 类型补充声明
 * 覆盖 wx.getWindowInfo / wx.getDeviceInfo / wx.getAppBaseInfo / 隐私授权 / 内存告警 / Canvas 2D
 */

interface ModernWxWindowInfo {
  pixelRatio: number;
  screenWidth: number;
  screenHeight: number;
  windowWidth: number;
  windowHeight: number;
  statusBarHeight: number;
  safeArea?: {
    left: number;
    right: number;
    top: number;
    bottom: number;
    width: number;
    height: number;
  };
}

interface ModernWxDeviceInfo {
  brand: string;
  model: string;
  system: string;
  platform: string;
}

interface ModernWxAppBaseInfo {
  SDKVersion: string;
  language: string;
  version: string;
  theme?: 'light' | 'dark';
}

interface PrivacySettingResult {
  needAuthorization: boolean;
  privacyContractName: string;
}

type NeedPrivacyAuthorizationResolve = (params: {
  event: 'exposureAuthorization' | 'agree' | 'disagree';
  buttonId?: string;
}) => void;

declare namespace WechatMiniprogram {
  interface Wx {
    getWindowInfo?: () => ModernWxWindowInfo;
    getDeviceInfo?: () => ModernWxDeviceInfo;
    getAppBaseInfo?: () => ModernWxAppBaseInfo;
    getPrivacySetting?: (options: {
      success?: (res: PrivacySettingResult) => void;
      fail?: (err: GeneralCallbackResult) => void;
      complete?: () => void;
    }) => void;
    requirePrivacyAuthorize?: (options: {
      success?: () => void;
      fail?: (err: GeneralCallbackResult) => void;
      complete?: () => void;
    }) => void;
    onNeedPrivacyAuthorization?: (
      listener: (resolve: NeedPrivacyAuthorizationResolve, eventInfo?: { referrer?: string }) => void
    ) => void;
    openPrivacyContract?: (options?: {
      success?: () => void;
      fail?: (err: GeneralCallbackResult) => void;
    }) => void;
    onThemeChange?: (listener: (res: { theme: 'light' | 'dark' }) => void) => void;
    offThemeChange?: (listener: (res: { theme: 'light' | 'dark' }) => void) => void;
    onMemoryWarning?: (listener: (res: { level: number }) => void) => void;
    offMemoryWarning?: (listener: (res: { level: number }) => void) => void;
    getAccountInfoSync?: () => {
      miniProgram?: {
        appId?: string;
        envVersion?: 'develop' | 'trial' | 'release';
        version?: string;
      };
    };
  }
}

declare interface IAppOption {
  globalData: {
    theme: 'light' | 'dark';
    navMetrics: {
      statusBarHeight: number;
      navBarHeight: number;
      totalNavHeight: number;
      capsuleRightInset: number;
      safeAreaBottom: number;
    };
  };
  bootstrapSession: () => Promise<void>;
}
