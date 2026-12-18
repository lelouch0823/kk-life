import {
  resolvePrivacyAgreement,
  subscribePrivacyPrompt,
  type PrivacyPromptState,
} from '../../../utils/privacy';

Component({
  options: {
    styleIsolation: 'isolated',
  },
  data: {
    visible: false,
    contractName: '《B1OCK Index 小程序隐私保护指引》',
  },
  lifetimes: {
    attached() {
      const unsubscribe = subscribePrivacyPrompt((state: PrivacyPromptState) => {
        this.setData({
          visible: state.visible,
          contractName: state.contractName,
        });
      });
      (this as unknown as { _unsubPrivacy?: () => void })._unsubPrivacy = unsubscribe;
    },
    detached() {
      const unsub = (this as unknown as { _unsubPrivacy?: () => void })._unsubPrivacy;
      if (unsub) unsub();
    },
  },
  methods: {
    onOpenContract() {
      if (typeof wx.openPrivacyContract === 'function') {
        wx.openPrivacyContract({
          fail: () => {
            wx.showToast({ title: '暂无法打开隐私指引', icon: 'none' });
          },
        });
      }
    },
    onAgree() {
      resolvePrivacyAgreement(true, 'agree-privacy-btn');
    },
    onDisagree() {
      resolvePrivacyAgreement(false);
    },
  },
});
