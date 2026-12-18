Component({
  options: {
    styleIsolation: 'isolated',
    multipleSlots: true,
  },
  properties: {
    visible: {
      type: Boolean,
      value: false,
    },
    position: {
      type: String,
      value: 'bottom', // bottom | center | right
    },
    title: {
      type: String,
      value: '',
    },
    subtitle: {
      type: String,
      value: '',
    },
    showClose: {
      type: Boolean,
      value: true,
    },
    maskClosable: {
      type: Boolean,
      value: true,
    },
    zLevel: {
      type: String,
      value: 'drawer', // drawer | modal | privacy
    },
  },
  methods: {
    onMaskTap() {
      if (this.properties.maskClosable) {
        this.triggerEvent('close');
      }
    },
    onCloseTap() {
      this.triggerEvent('close');
    },
    noop() {
      // 阻止穿透点击与滚动冒泡
    },
  },
});
