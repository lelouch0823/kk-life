import { resolveSwatchMeta, type SwatchKey } from '../../../utils/editorial';

Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    label: {
      type: String,
      value: '',
      observer: 'syncSwatch',
    },
    size: {
      type: String,
      value: 'sm', // xs | sm | md
    },
    active: {
      type: Boolean,
      value: false,
    },
  },
  data: {
    swatchKey: 'taupe' as SwatchKey,
    lightBorder: false,
  },
  lifetimes: {
    attached() {
      this.syncSwatch();
    },
  },
  methods: {
    syncSwatch() {
      const meta = resolveSwatchMeta(this.properties.label);
      this.setData({
        swatchKey: meta.key,
        lightBorder: meta.lightBorder,
      });
    },
  },
});
