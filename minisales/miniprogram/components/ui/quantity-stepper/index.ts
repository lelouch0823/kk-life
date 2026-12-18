Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    value: {
      type: Number,
      value: 1,
    },
    min: {
      type: Number,
      value: 1,
    },
    max: {
      type: Number,
      value: 99999,
    },
    disabled: {
      type: Boolean,
      value: false,
    },
    compact: {
      type: Boolean,
      value: false,
    },
  },
  methods: {
    clamp(next: number): number {
      const min = Math.max(1, Number(this.properties.min || 1));
      const max = Math.max(min, Number(this.properties.max || 99999));
      if (!Number.isFinite(next)) return min;
      return Math.min(max, Math.max(min, Math.floor(next)));
    },
    emitValue(next: number) {
      if (this.properties.disabled) return;
      const clamped = this.clamp(next);
      if (clamped !== this.properties.value) {
        this.triggerEvent('change', { value: clamped });
      }
    },
    onDecrease() {
      this.emitValue(Number(this.properties.value || 1) - 1);
    },
    onIncrease() {
      this.emitValue(Number(this.properties.value || 1) + 1);
    },
    onInputBlur(e: WechatMiniprogram.InputBlur) {
      const parsed = Number.parseInt(String(e.detail?.value || ''), 10);
      this.emitValue(Number.isFinite(parsed) ? parsed : this.properties.min);
    },
    onInputConfirm(e: WechatMiniprogram.InputConfirm) {
      const parsed = Number.parseInt(String(e.detail?.value || ''), 10);
      this.emitValue(Number.isFinite(parsed) ? parsed : this.properties.min);
    },
  },
});
