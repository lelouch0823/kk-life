import type {
  ProductFilterFacets,
  ProductSortKey,
  StockStateFilter,
} from '../../../services/sales/products';

export interface FilterDraft {
  stockState: StockStateFilter;
  categories: string[];
  brands: string[];
  series: string[];
  minPrice: string;
  maxPrice: string;
  sortKey: ProductSortKey;
}

const PRICE_PRESETS = [
  { id: 'p1', label: '¥500 以下', min: '', max: '500' },
  { id: 'p2', label: '¥500 - 1,500', min: '500', max: '1500' },
  { id: 'p3', label: '¥1,500 - 3,000', min: '1500', max: '3000' },
  { id: 'p4', label: '¥3,000 以上', min: '3000', max: '' },
];

const STOCK_OPTIONS: Array<{ value: StockStateFilter; label: string }> = [
  { value: 'all', label: '全部在售' },
  { value: 'in_stock', label: '仅看现货' },
  { value: 'low_stock', label: '低库存预警' },
  { value: 'out_of_stock', label: '无现货可预订' },
];

const SORT_OPTIONS: Array<{ value: ProductSortKey; label: string }> = [
  { value: 'recommended', label: '综合推荐' },
  { value: 'price_asc', label: '价格从低到高' },
  { value: 'price_desc', label: '价格从高到低' },
  { value: 'stock', label: '库存优先' },
  { value: 'updatedAt', label: '最新上架' },
  { value: 'name', label: '名称排序' },
];

const RAILS = [
  { id: 'all', label: '全部' },
  { id: 'category', label: '品类' },
  { id: 'price', label: '价格' },
  { id: 'stock', label: '库存' },
  { id: 'brand', label: '品牌' },
  { id: 'series', label: '系列' },
  { id: 'sort', label: '排序' },
];

Component({
  options: {
    styleIsolation: 'isolated',
  },
  properties: {
    visible: {
      type: Boolean,
      value: false,
      observer(val: boolean) {
        if (val) {
          this.syncDraftFromProps();
        }
      },
    },
    facets: {
      type: Object,
      value: {},
      observer() {
        this.rebuildViewLists();
      },
    },
    value: {
      type: Object,
      value: {},
    },
    previewCount: {
      type: Number,
      value: -1,
    },
  },
  data: {
    rails: RAILS,
    activeRail: 'all',
    pricePresets: PRICE_PRESETS,
    stockOptions: STOCK_OPTIONS,
    sortOptions: SORT_OPTIONS,
    optionKeyword: '',
    brandsExpanded: false,
    draft: {
      stockState: 'all',
      categories: [],
      brands: [],
      series: [],
      minPrice: '',
      maxPrice: '',
      sortKey: 'recommended',
    } as FilterDraft,
    filteredCategories: [] as Array<{ name: string; count: number; selected: boolean }>,
    filteredBrands: [] as Array<{ name: string; count: number; selected: boolean }>,
    filteredSeries: [] as Array<{ name: string; count: number; selected: boolean }>,
    hasMoreBrands: false,
  },
  methods: {
    syncDraftFromProps() {
      const val = (this.properties.value || {}) as Partial<FilterDraft>;
      this.setData(
        {
          optionKeyword: '',
          draft: {
            stockState: val.stockState || 'all',
            categories: Array.isArray(val.categories) ? [...val.categories] : [],
            brands: Array.isArray(val.brands) ? [...val.brands] : [],
            series: Array.isArray(val.series) ? [...val.series] : [],
            minPrice: val.minPrice || '',
            maxPrice: val.maxPrice || '',
            sortKey: val.sortKey || 'recommended',
          },
        },
        () => this.rebuildViewLists()
      );
    },
    rebuildViewLists() {
      const facets = (this.properties.facets || {}) as Partial<ProductFilterFacets>;
      const kw = this.data.optionKeyword.trim().toLowerCase();
      const { draft, brandsExpanded } = this.data;

      const filterByKw = (arr?: Array<{ name: string; count: number }>) =>
        (Array.isArray(arr) ? arr : []).filter((item) =>
          !kw ? true : item.name.toLowerCase().includes(kw)
        );

      const cats = filterByKw(facets.categories).map((c) => ({
        ...c,
        selected: draft.categories.includes(c.name),
      }));
      const allBrands = filterByKw(facets.brands).map((b) => ({
        ...b,
        selected: draft.brands.includes(b.name),
      }));
      const visibleBrands = !kw && !brandsExpanded ? allBrands.slice(0, 8) : allBrands;
      const series = filterByKw(facets.series).map((s) => ({
        ...s,
        selected: draft.series.includes(s.name),
      }));

      this.setData({
        filteredCategories: cats,
        filteredBrands: visibleBrands,
        hasMoreBrands: !kw && allBrands.length > 8,
        filteredSeries: series,
      });
    },
    emitPreview() {
      this.triggerEvent('preview', { draft: this.data.draft });
    },
    onClose() {
      this.triggerEvent('close');
    },
    onSelectRail(e: WechatMiniprogram.TouchEvent) {
      this.setData({ activeRail: String(e.currentTarget.dataset.id || 'all') });
    },
    onOptionKeywordInput(e: WechatMiniprogram.Input) {
      this.setData({ optionKeyword: String(e.detail?.value || '') }, () => this.rebuildViewLists());
    },
    onToggleMulti(e: WechatMiniprogram.TouchEvent) {
      const field = String(e.currentTarget.dataset.field || '') as 'categories' | 'brands' | 'series';
      const val = String(e.currentTarget.dataset.value || '');
      if (!field || !val) return;
      const current = [...this.data.draft[field]];
      const idx = current.indexOf(val);
      if (idx >= 0) current.splice(idx, 1);
      else current.push(val);
      this.setData({ [`draft.${field}`]: current }, () => {
        this.rebuildViewLists();
        this.emitPreview();
      });
    },
    onSelectStock(e: WechatMiniprogram.TouchEvent) {
      const value = String(e.currentTarget.dataset.value || 'all') as StockStateFilter;
      this.setData({ 'draft.stockState': value }, () => this.emitPreview());
    },
    onSelectSort(e: WechatMiniprogram.TouchEvent) {
      const value = String(e.currentTarget.dataset.value || 'recommended') as ProductSortKey;
      this.setData({ 'draft.sortKey': value }, () => this.emitPreview());
    },
    onSelectPricePreset(e: WechatMiniprogram.TouchEvent) {
      const min = String(e.currentTarget.dataset.min || '');
      const max = String(e.currentTarget.dataset.max || '');
      const isSame = this.data.draft.minPrice === min && this.data.draft.maxPrice === max;
      this.setData(
        {
          'draft.minPrice': isSame ? '' : min,
          'draft.maxPrice': isSame ? '' : max,
        },
        () => this.emitPreview()
      );
    },
    onPriceInput(e: WechatMiniprogram.Input) {
      const bound = String(e.currentTarget.dataset.bound || '');
      const clean = String(e.detail?.value || '').replace(/[^\d.]/g, '');
      if (bound === 'min') {
        this.setData({ 'draft.minPrice': clean }, () => this.emitPreview());
      } else if (bound === 'max') {
        this.setData({ 'draft.maxPrice': clean }, () => this.emitPreview());
      }
    },
    onToggleBrandsExpand() {
      this.setData({ brandsExpanded: !this.data.brandsExpanded }, () => this.rebuildViewLists());
    },
    onReset() {
      this.setData(
        {
          optionKeyword: '',
          draft: {
            stockState: 'all',
            categories: [],
            brands: [],
            series: [],
            minPrice: '',
            maxPrice: '',
            sortKey: 'recommended',
          },
        },
        () => {
          this.rebuildViewLists();
          this.emitPreview();
        }
      );
    },
    onApply() {
      this.triggerEvent('apply', { draft: this.data.draft });
    },
  },
});
