Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    label: {
      type: String,
      value: '',
    },
    tone: {
      type: String,
      value: 'neutral', // primary | success | warning | danger | info | neutral
    },
    dot: {
      type: Boolean,
      value: false,
    },
    size: {
      type: String,
      value: 'sm', // xs | sm | md
    },
  },
});
