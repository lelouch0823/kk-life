import type { SalesProductCard } from '../../../services/sales/products';

Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    product: {
      type: Object,
      value: {},
    },
    favorited: {
      type: Boolean,
      value: false,
    },
    mode: {
      type: String,
      value: 'grid', // grid | list
    },
    rank: {
      type: Number,
      value: 0,
    },
  },
  methods: {
    onCardTap() {
      const p = this.properties.product as SalesProductCard | null;
      if (!p?.id) return;
      this.triggerEvent('open', { productId: p.id, product: p });
    },
    onToggleFavorite() {
      const p = this.properties.product as SalesProductCard | null;
      if (!p?.id) return;
      this.triggerEvent('favorite', { productId: p.id });
    },
    onQuickAction() {
      const p = this.properties.product as SalesProductCard | null;
      if (!p?.id) return;
      if (p.singleVariant?.id) {
        this.triggerEvent('quickadd', { product: p });
      } else {
        this.triggerEvent('open', { productId: p.id, product: p });
      }
    },
  },
});
