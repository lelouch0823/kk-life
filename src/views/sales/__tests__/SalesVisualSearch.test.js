import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import SalesCatalogView from '@/views/sales/SalesCatalogView.vue';
import SalesSearchView from '@/views/sales/SalesSearchView.vue';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn().mockResolvedValue(undefined),
  loadSalesProducts: vi.fn(),
  previewSalesFilterFacets: vi.fn(),
  fetchSalesSearchSuggestions: vi.fn(),
  fetchSalesVisualSearchStatus: vi.fn(),
  searchSalesProductsByImage: vi.fn(),
  showWarningToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

const mockRoute = reactive({
  name: 'SalesSearch',
  path: '/sales/search',
  fullPath: '/sales/search',
  query: {},
});

const productsRef = ref([]);
const loadingRef = ref(false);
const loadingMoreRef = ref(false);
const visualLoadingRef = ref(false);
const errorRef = ref('');
const metaRef = ref({ total: 0, page: 1, limit: 12, totalPages: 1 });
const filterOptionsRef = ref({
  brands: ['ASTIER DE VILLATTE'],
  categories: ['深盘与汤盘'],
  series: ['CLAUDINE'],
});

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: mocks.routerPush,
    replace: mocks.routerReplace,
  }),
  useRoute: () => mockRoute,
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallbackOrParams) => {
      if (typeof fallbackOrParams === 'string') return fallbackOrParams;
      if (fallbackOrParams && typeof fallbackOrParams === 'object') {
        return `${key}:${JSON.stringify(fallbackOrParams)}`;
      }
      return key;
    },
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    success: mocks.showSuccessToast,
    warning: mocks.showWarningToast,
    error: vi.fn(),
  }),
}));

vi.mock('@/composables/useSalesProducts', () => ({
  useSalesProducts: () => ({
    products: productsRef,
    loading: loadingRef,
    loadingMore: loadingMoreRef,
    visualLoading: visualLoadingRef,
    error: errorRef,
    meta: metaRef,
    filterOptions: filterOptionsRef,
    loadSalesProducts: mocks.loadSalesProducts,
    previewSalesFilterFacets: mocks.previewSalesFilterFacets,
    fetchSalesSearchSuggestions: mocks.fetchSalesSearchSuggestions,
    fetchSalesVisualSearchStatus: mocks.fetchSalesVisualSearchStatus,
    searchSalesProductsByImage: mocks.searchSalesProductsByImage,
  }),
}));

const createSearchStubs = () => ({
  AppIcon: true,
  AsyncStatePanel: {
    props: ['state', 'title', 'description'],
    template: '<div data-testid="async-panel" :data-state="state">{{ title }} {{ description }}<slot name="action" /></div>',
  },
  SalesFilterDrawer: true,
  SalesVisualCropModal: {
    props: ['modelValue', 'file', 'initialCrop'],
    emits: ['update:modelValue', 'confirm', 'repick'],
    methods: {
      emitConfirm() {
        this.$emit('confirm', {
          blob: new Blob(['cropped-webp'], { type: 'image/webp' }),
          previewUrl: 'blob:mock-preview-1',
          cropRect: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
        });
      },
    },
    template: `
      <div v-if="modelValue" data-testid="stub-crop-modal">
        <span data-testid="stub-crop-filename">{{ file?.name }}</span>
        <span data-testid="stub-crop-initial">{{ initialCrop ? JSON.stringify(initialCrop) : '' }}</span>
        <button data-testid="stub-crop-confirm" @click="emitConfirm">confirm</button>
      </div>
    `,
  },
});

describe('Sales Visual Search UI Integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockRoute.name = 'SalesSearch';
    mockRoute.path = '/sales/search';
    mockRoute.fullPath = '/sales/search';
    mockRoute.query = {};
    productsRef.value = [];
    loadingRef.value = false;
    loadingMoreRef.value = false;
    visualLoadingRef.value = false;
    errorRef.value = '';
    metaRef.value = { total: 0, page: 1, limit: 12, totalPages: 1 };

    mocks.loadSalesProducts.mockResolvedValue({ ok: true, items: [] });
    mocks.previewSalesFilterFacets.mockResolvedValue({ ok: true, total: 0 });
    mocks.fetchSalesSearchSuggestions.mockResolvedValue({
      ok: true,
      mode: 'discovery',
      query: '',
      totalMatched: 0,
      suggestions: [],
      discovery: { hotKeywords: [], categories: [], featuredProducts: [] },
    });
    mocks.fetchSalesVisualSearchStatus.mockResolvedValue({
      enabled: true,
      available: true,
      indexedImageCount: 2699,
      quotaRemainingRatio: 1,
    });
  });

  it('hides visual search entry points when feature switch is disabled', async () => {
    mocks.fetchSalesVisualSearchStatus.mockResolvedValue({
      enabled: false,
      available: false,
      reason: 'VISUAL_SEARCH_DISABLED',
      indexedImageCount: 0,
      quotaRemainingRatio: 0,
    });

    const catalogWrapper = mount(SalesCatalogView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: '林顾问', store: '上海店' }),
            notificationUnreadCount: ref(0),
            toggleNotifications: vi.fn(),
          },
        },
        stubs: {
          'router-link': { props: ['to'], template: '<a :href="to"><slot /></a>' },
          AppIcon: true,
          AsyncStatePanel: true,
          SalesFilterDrawer: true,
          SalesProductCard: true,
        },
      },
    });
    const searchWrapper = mount(SalesSearchView, {
      global: { stubs: createSearchStubs() },
    });

    await flushPromises();
    expect(catalogWrapper.find('[data-testid="catalog-visual-search-trigger"]').exists()).toBe(false);
    expect(searchWrapper.find('[data-testid="search-visual-trigger"]').exists()).toBe(false);
    expect(searchWrapper.find('[data-testid="search-visual-discovery-card"]').exists()).toBe(false);
  });

  it('renders camera entry in SalesCatalogView and navigates to /sales/search?visual=1', async () => {
    const wrapper = mount(SalesCatalogView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: '林顾问', store: '上海店' }),
            notificationUnreadCount: ref(0),
            toggleNotifications: vi.fn(),
          },
        },
        stubs: {
          'router-link': { props: ['to'], template: '<a :href="to"><slot /></a>' },
          AppIcon: true,
          AsyncStatePanel: true,
          SalesFilterDrawer: true,
          SalesProductCard: true,
        },
      },
    });

    await flushPromises();
    const cameraBtn = wrapper.find('[data-testid="catalog-visual-search-trigger"]');
    expect(cameraBtn.exists()).toBe(true);

    await cameraBtn.trigger('click');
    expect(mocks.routerPush).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'SalesSearch',
        query: expect.objectContaining({ visual: '1' }),
      })
    );
  });

  it('runs crop -> visual search -> similarity badge -> secondary in_stock filter -> recrop -> exit', async () => {
    mocks.searchSalesProductsByImage
      .mockResolvedValueOnce({
        ok: true,
        items: [
          {
            id: 'prod-claudine',
            name: '大号克劳丁汤盘',
            brand: 'ASTIER DE VILLATTE',
            series: 'CLAUDINE',
            sku: 'ASCCLD1',
            price: 1100,
            currency: 'CNY',
            availableQuantity: 3,
            visualMatch: { similarity: 0.91, tier: 'high', matchedFileId: 'img-1' },
          },
        ],
        meta: {
          cacheHit: true,
          edgeCacheHit: true,
          snapshotId: 'snap-1',
          indexedImages: 2699,
          totalMatched: 1,
          latencyMs: 12,
        },
        error: null,
        errorCode: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        items: [
          {
            id: 'prod-claudine',
            name: '大号克劳丁汤盘',
            brand: 'ASTIER DE VILLATTE',
            series: 'CLAUDINE',
            sku: 'ASCCLD1',
            price: 1100,
            currency: 'CNY',
            availableQuantity: 3,
            visualMatch: { similarity: 0.91, tier: 'high', matchedFileId: 'img-1' },
          },
        ],
        meta: {
          cacheHit: true,
          edgeCacheHit: true,
          snapshotId: 'snap-1',
          indexedImages: 2699,
          totalMatched: 1,
          latencyMs: 8,
        },
        error: null,
        errorCode: null,
      });

    const wrapper = mount(SalesSearchView, {
      global: { stubs: createSearchStubs() },
    });
    await flushPromises();

    // Discovery visual card & header trigger visible
    expect(wrapper.find('[data-testid="search-visual-trigger"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="search-visual-discovery-card"]').exists()).toBe(true);

    // Emit valid image selection from FilePickerTrigger
    const validFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'plate.jpg', {
      type: 'image/jpeg',
    });
    wrapper.findComponent({ name: 'FilePickerTrigger' }).vm.$emit('select', validFile);
    await flushPromises();

    // Crop modal opens with selected file
    expect(wrapper.find('[data-testid="stub-crop-modal"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="stub-crop-filename"]').text()).toBe('plate.jpg');

    // Confirm crop -> triggers searchSalesProductsByImage
    await wrapper.find('[data-testid="stub-crop-confirm"]').trigger('click');
    await flushPromises();

    expect(mocks.searchSalesProductsByImage).toHaveBeenCalledTimes(1);
    expect(mocks.searchSalesProductsByImage.mock.calls[0][0]).toBeInstanceOf(Blob);
    expect(mocks.searchSalesProductsByImage.mock.calls[0][1]).toMatchObject({
      stockState: 'all',
    });

    // Visual banner, cache badge, and card visual similarity badge rendered
    expect(wrapper.find('[data-testid="visual-search-banner"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="visual-cache-hit-badge"]').exists()).toBe(true);
    const badge = wrapper.find('[data-testid="sales-card-visual-badge"]');
    expect(badge.exists()).toBe(true);
    expect(badge.text()).toContain('高度相似');
    expect(badge.attributes('data-tier')).toBe('high');

    // Toggle secondary "仅看现货" filter -> reuses cached blob via searchSalesProductsByImage (not text loadSalesProducts)
    mocks.loadSalesProducts.mockClear();
    await wrapper.find('[data-testid="search-quick-instock"]').trigger('click');
    await flushPromises();

    expect(mocks.loadSalesProducts).not.toHaveBeenCalled();
    expect(mocks.searchSalesProductsByImage).toHaveBeenCalledTimes(2);
    expect(mocks.searchSalesProductsByImage.mock.calls[1][1]).toMatchObject({
      stockState: 'in_stock',
    });

    // Reopen crop modal keeps last cropRect
    await wrapper.find('[data-testid="visual-recrop-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="stub-crop-modal"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="stub-crop-initial"]').text()).toContain('"w":0.8');

    // Exit visual mode cleanly
    await wrapper.find('[data-testid="visual-exit-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="visual-search-banner"]').exists()).toBe(false);
  });

  it('shows graceful 429 zero-overage fallback and switches back to text search', async () => {
    mocks.searchSalesProductsByImage.mockResolvedValueOnce({
      ok: false,
      items: [],
      meta: null,
      error: '今日以图搜图免费额度已用完，请改用拼音或关键词搜索',
      errorCode: 'VISUAL_SEARCH_QUOTA_EXCEEDED',
      retryAfterSeconds: 3600,
    });

    const wrapper = mount(SalesSearchView, {
      global: { stubs: createSearchStubs() },
    });
    await flushPromises();

    const validFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'vase.jpg', {
      type: 'image/jpeg',
    });
    wrapper.findComponent({ name: 'FilePickerTrigger' }).vm.$emit('select', validFile);
    await flushPromises();
    await wrapper.find('[data-testid="stub-crop-confirm"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="visual-quota-fallback"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="visual-quota-fallback"]').text()).toContain(
      '今日以图搜图免费额度已用完'
    );

    await wrapper.find('[data-testid="visual-switch-to-text-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="visual-quota-fallback"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="search-discovery-panel"]').exists()).toBe(true);
  });

  it('rejects unsupported file MIME types with warning toast before opening crop modal', async () => {
    const wrapper = mount(SalesSearchView, {
      global: { stubs: createSearchStubs() },
    });
    await flushPromises();

    const badFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    wrapper.findComponent({ name: 'FilePickerTrigger' }).vm.$emit('select', badFile);
    await flushPromises();

    expect(mocks.showWarningToast).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="stub-crop-modal"]').exists()).toBe(false);
  });
});
