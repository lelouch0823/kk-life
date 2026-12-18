Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    type: {
      type: String,
      value: 'empty', // loading | empty | error
    },
    icon: {
      type: String,
      value: 'sparkle',
    },
    title: {
      type: String,
      value: '',
    },
    description: {
      type: String,
      value: '',
    },
    actionText: {
      type: String,
      value: '',
    },
    secondaryActionText: {
      type: String,
      value: '',
    },
    compact: {
      type: Boolean,
      value: false,
    },
  },
  methods: {
    onActionTap() {
      this.triggerEvent('action');
    },
    onSecondaryTap() {
      this.triggerEvent('secondary');
    },
  },
});
