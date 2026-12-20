Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    value: {
      type: Number,
      value: 1,
      observer(val: number) {
        const str = String(Number.isFinite(Number(val)) ? val : 1);
        if (this.data.displayValue !== str) {
          this.setData({ displayValue: str });
        }
      },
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
  data: {
    displayValue: '1',
  },
  lifetimes: {
    attached() {
      this.setData({ displayValue: String(this.properties.value || 1) });
    },
  },
  methods: {
    noop() {
      // 阻止点击步进输入框时冒泡触发外层卡片跳转
    },
    clamp(next: number): number {
      const min = Math.max(1, Number(this.properties.min || 1));
      const max = Math.max(min, Number(this.properties.max || 99999));
      if (!Number.isFinite(next)) return min;
      return Math.min(max, Math.max(min, Math.floor(next)));
    },
    emitValue(next: number, rawInput?: string) {
      if (this.properties.disabled) return;
      const clamped = this.clamp(next);
      const clampedStr = String(clamped);
      if (rawInput !== undefined && rawInput.trim() !== clampedStr) {
        // 即使钳制后数值等于原 value（例如清空或输入 0 回到 1），也强制回弹原生 input 显示值
        this.setData({ displayValue: clampedStr });
      } else if (this.data.displayValue !== clampedStr) {
        this.setData({ displayValue: clampedStr });
      }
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
      const raw = String(e.detail?.value || '');
      const parsed = Number.parseInt(raw, 10);
      this.emitValue(Number.isFinite(parsed) ? parsed : this.properties.min, raw);
    },
    onInputConfirm(e: WechatMiniprogram.InputConfirm) {
      const raw = String(e.detail?.value || '');
      const parsed = Number.parseInt(raw, 10);
      this.emitValue(Number.isFinite(parsed) ? parsed : this.properties.min, raw);
    },
  },
});
