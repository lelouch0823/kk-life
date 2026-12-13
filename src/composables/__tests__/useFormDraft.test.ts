import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { computed, nextTick, reactive, ref, watch } from 'vue';

// 模拟 useI18n - 返回 key 作为翻译结果
vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params?.count !== undefined) return `${params.count}${key}`;
      return key;
    },
    locale: ref('zh-CN'),
  }),
}));

import { clearAllFormDrafts, useFormDraft } from '../useFormDraft';
import { runSessionCleanup } from '@/utils/session-cleanup';

/**
 * useFormDraft 测试
 *
 * 覆盖场景：
 * - 基本存取：草稿检测、恢复、清除
 * - 版本控制：版本不匹配时旧草稿自动失效
 * - 自动保存：防抖写入 localStorage
 * - 边界场景：损坏数据、quota 超限、空数据
 */

// 模拟 localStorage
let store: Record<string, string>;
const localStorageMock: Storage = {
  getItem: vi.fn((key: string) => store[key] ?? null),
  setItem: vi.fn((key: string, value: string) => {
    store[key] = value;
  }),
  removeItem: vi.fn((key: string) => {
    delete store[key];
  }),
  clear: vi.fn(() => {
    store = {};
  }),
  get length() {
    return Object.keys(store).length;
  },
  key: vi.fn((index: number) => Object.keys(store)[index] ?? null),
};

// 等待指定毫秒（使用真实 setTimeout）
function waitReal(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('useFormDraft', () => {
  beforeEach(() => {
    store = {};
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue(localStorageMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ---- 基本存取 ----

  it('should detect existing draft on init', () => {
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: Date.now(),
      data: { name: '已保存', remark: '草稿内容' },
    });

    const data = reactive({ name: '', remark: '' });
    const { hasDraft, draftData, getDraftAgeText } = useFormDraft({
      key: 'test',
      data,
    });

    expect(hasDraft.value).toBe(true);
    expect(draftData.value).toEqual({ name: '已保存', remark: '草稿内容' });
    expect(getDraftAgeText()).toBeTruthy();
  });

  it('should restore draft data to form', () => {
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: Date.now(),
      data: { name: '恢复的名称', count: 5 },
    });

    const data = reactive({ name: '', count: 0 });
    const { hasDraft, restoreDraft } = useFormDraft({
      key: 'test',
      data,
    });

    expect(hasDraft.value).toBe(true);

    restoreDraft();

    expect(data.name).toBe('恢复的名称');
    expect(data.count).toBe(5);
    expect(hasDraft.value).toBe(false);
  });

  it('should clear draft', () => {
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: Date.now(),
      data: { name: '待清除' },
    });

    const data = reactive({ name: '' });
    const { hasDraft, clearDraft } = useFormDraft({
      key: 'test',
      data,
    });

    expect(hasDraft.value).toBe(true);

    clearDraft();

    expect(hasDraft.value).toBe(false);
    expect(store['kk-draft:test']).toBeUndefined();
  });

  // ---- 自动保存 ----

  it('should auto-save after debounce', async () => {
    const data = reactive({ name: '' });
    useFormDraft({ key: 'test', data, debounce: 100 });

    data.name = '新名称';

    // debounce 前不应写入
    await waitReal(50);
    expect(store['kk-draft:test']).toBeUndefined();

    // 等待 debounce 完成
    await waitReal(100);

    expect(store['kk-draft:test']).toBeDefined();
    const saved = JSON.parse(store['kk-draft:test']);
    expect(saved.data.name).toBe('新名称');
    expect(saved.timestamp).toBeGreaterThan(0);
  });

  it('should debounce multiple rapid changes', async () => {
    const data = reactive({ name: '' });
    useFormDraft({ key: 'test', data, debounce: 100 });

    data.name = '第一次';
    await waitReal(30);
    data.name = '第二次';
    await waitReal(30);
    data.name = '最终值';

    // 等待 debounce 完成
    await waitReal(150);

    const saved = JSON.parse(store['kk-draft:test']);
    expect(saved.data.name).toBe('最终值');
  });

  // ---- 版本控制 ----

  it('should discard draft with mismatched version', () => {
    store['kk-draft:test'] = JSON.stringify({
      version: 99,
      timestamp: Date.now(),
      data: { name: '旧版本' },
    });

    const data = reactive({ name: '' });
    const { hasDraft } = useFormDraft({ key: 'test', data, version: 1 });

    expect(hasDraft.value).toBe(false);
    expect(store['kk-draft:test']).toBeUndefined();
  });

  it('should use custom version in snapshot', async () => {
    const data = reactive({ name: '测试' });
    useFormDraft({ key: 'test', data, debounce: 50, version: 3 });

    data.name = '版本3';
    await waitReal(100);

    const saved = JSON.parse(store['kk-draft:test']);
    expect(saved.version).toBe(3);
  });

  // ---- exclude 排除字段 ----

  it('should exclude specified fields from draft', async () => {
    const data = reactive({ name: '名称', files: ['file1.jpg'] });
    useFormDraft({ key: 'test', data, debounce: 50, exclude: ['files'] });

    data.name = '包含排除';
    await waitReal(100);

    const saved = JSON.parse(store['kk-draft:test']);
    expect(saved.data.name).toBe('包含排除');
    expect(saved.data.files).toBeUndefined();
  });

  // ---- 边界场景 ----

  it('should handle corrupted JSON gracefully', () => {
    store['kk-draft:test'] = '{ invalid json !!!';

    const data = reactive({ name: '' });
    const { hasDraft } = useFormDraft({ key: 'test', data });

    expect(hasDraft.value).toBe(false);
    expect(store['kk-draft:test']).toBeUndefined();
  });

  it('should handle malformed draft structure', () => {
    store['kk-draft:test'] = JSON.stringify({ version: 1, timestamp: 123 });

    const data = reactive({ name: '' });
    const { hasDraft } = useFormDraft({ key: 'test', data });

    expect(hasDraft.value).toBe(false);
  });

  it('should not propose restore for empty draft data', () => {
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: Date.now(),
      data: { name: '', count: 0, active: false },
    });

    const data = reactive({ name: '', count: 0, active: false });
    const { hasDraft } = useFormDraft({ key: 'test', data });

    expect(hasDraft.value).toBe(false);
  });

  it('should handle QuotaExceededError on save', async () => {
    vi.spyOn(localStorageMock, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    const data = reactive({ name: '' });
    useFormDraft({ key: 'test', data, debounce: 50 });

    data.name = '超限测试';
    await expect(waitReal(100)).resolves.not.toThrow();
  });

  it('should not propose draft for different key', () => {
    store['kk-draft:other-key'] = JSON.stringify({
      version: 1,
      timestamp: Date.now(),
      data: { name: '其他表单' },
    });

    const data = reactive({ name: '' });
    const { hasDraft } = useFormDraft({ key: 'test', data });

    expect(hasDraft.value).toBe(false);
  });

  // ---- relative time ----

  it('should format relative time correctly', () => {
    const now = Date.now();
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: now - 30_000,
      data: { name: '草稿' },
    });

    const data = reactive({ name: '' });
    const { getDraftAgeText } = useFormDraft({ key: 'test', data });

    expect(getDraftAgeText()).toBe('formDraft.justNow');
  });

  it('should format minutes ago', () => {
    const now = Date.now();
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: now - 5 * 60_000,
      data: { name: '草稿' },
    });

    const data = reactive({ name: '' });
    const { getDraftAgeText } = useFormDraft({ key: 'test', data });

    expect(getDraftAgeText()).toBe('5formDraft.minutesAgo');
  });

  it('should format hours ago', () => {
    const now = Date.now();
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: now - 3 * 3600_000,
      data: { name: '草稿' },
    });

    const data = reactive({ name: '' });
    const { getDraftAgeText } = useFormDraft({ key: 'test', data });

    expect(getDraftAgeText()).toBe('3formDraft.hoursAgo');
  });

  it('should format days ago', () => {
    const now = Date.now();
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: now - 2 * 86400_000,
      data: { name: '草稿' },
    });

    const data = reactive({ name: '' });
    const { getDraftAgeText } = useFormDraft({ key: 'test', data });

    expect(getDraftAgeText()).toBe('2formDraft.daysAgo');
  });

  // ---- restoreDraft is idempotent ----

  it('should be safe to call restoreDraft when no draft', () => {
    const data = reactive({ name: '' });
    const { restoreDraft } = useFormDraft({ key: 'test', data });

    expect(() => restoreDraft()).not.toThrow();
  });

  // ---- Ref data ----

  it('should work with Ref data', () => {
    store['kk-draft:test'] = JSON.stringify({
      version: 1,
      timestamp: Date.now(),
      data: { title: 'Ref 数据' },
    });

    const data = ref({ title: '' });
    const { hasDraft, restoreDraft } = useFormDraft({
      key: 'test',
      data: data as Parameters<typeof useFormDraft>[0]['data'],
    });

    expect(hasDraft.value).toBe(true);

    restoreDraft();

    expect(data.value.title).toBe('Ref 数据');
  });

  // ---- draft data isolation ----

  it('should store snapshot copy, not reference to original data', async () => {
    const data = reactive({ name: '原始' });
    useFormDraft({ key: 'test', data, debounce: 50 });

    data.name = '快照测试';
    await waitReal(100);

    // 修改原数据不应影响已保存的快照
    data.name = '再次修改';
    const saved = JSON.parse(store['kk-draft:test']);
    expect(saved.data.name).toBe('快照测试');
  });

  // ---- multiple instances ----

  it('should isolate drafts by key', async () => {
    const dataA = reactive({ name: 'A' });
    const dataB = reactive({ name: 'B' });

    useFormDraft({ key: 'form-a', data: dataA, debounce: 50 });
    useFormDraft({ key: 'form-b', data: dataB, debounce: 50 });

    dataA.name = '更新A';
    dataB.name = '更新B';
    await waitReal(100);

    const savedA = JSON.parse(store['kk-draft:form-a']);
    const savedB = JSON.parse(store['kk-draft:form-b']);

    expect(savedA.data.name).toBe('更新A');
    expect(savedB.data.name).toBe('更新B');
  });

  // ---- P1 回归：getter-only 对象、onRestore 回调、响应式保留、嵌套排除与全量清理 ----

  it('should not throw when restoring onto getter-only reactive wrapper and keep reactivity', async () => {
    store['kk-draft:getter-wrapper'] = JSON.stringify({
      version: 1,
      timestamp: Date.now(),
      data: {
        form: { name: '恢复商品', remark: '备注内容' },
        items: [{ sku: 'SKU-01', quantity: 3 }],
      },
    });

    const form = reactive({ name: '', remark: '' });
    const items = reactive<Array<{ sku: string; quantity: number }>>([]);
    const wrapper = reactive({
      get form() {
        return form;
      },
      get items() {
        return items;
      },
    });

    const observedNames: string[] = [];
    watch(
      () => form.name,
      (val) => observedNames.push(val)
    );

    const { hasDraft, restoreDraft } = useFormDraft({
      key: 'getter-wrapper',
      data: wrapper,
    });

    expect(hasDraft.value).toBe(true);
    expect(() => restoreDraft()).not.toThrow();
    await nextTick();

    expect(form.name).toBe('恢复商品');
    expect(form.remark).toBe('备注内容');
    expect(items).toEqual([{ sku: 'SKU-01', quantity: 3 }]);
    expect(observedNames).toEqual(['恢复商品']);
  });

  it('should support explicit onRestore callback with computed data source', async () => {
    store['kk-draft:order-admin'] = JSON.stringify({
      version: 1,
      timestamp: Date.now(),
      data: {
        form: { name: '手袋', brand: 'KK', customerPhone: '13800138000' },
        lines: [{ name: '手袋', sku: 'KK-001', quantity: 2 }],
      },
    });

    const form = reactive({ name: '', brand: '' });
    const lines = ref<Array<Record<string, unknown>>>([]);
    const draftSource = computed(() => ({ form, lines: lines.value }));

    const { hasDraft, restoreDraft } = useFormDraft({
      key: 'order-admin',
      data: draftSource,
      exclude: ['customerPhone', 'uploadedFiles'],
      onRestore: (snapshot) => {
        const restoredForm = snapshot.form as Record<string, unknown> | undefined;
        if (restoredForm) {
          form.name = String(restoredForm.name ?? '');
          form.brand = String(restoredForm.brand ?? '');
        }
        if (Array.isArray(snapshot.lines)) {
          lines.value = snapshot.lines as Array<Record<string, unknown>>;
        }
      },
    });

    expect(hasDraft.value).toBe(true);
    restoreDraft();

    expect(form).toEqual({ name: '手袋', brand: 'KK' });
    expect(lines.value).toEqual([{ name: '手袋', sku: 'KK-001', quantity: 2 }]);
    expect(hasDraft.value).toBe(false);
  });

  it('should recursively exclude nested keys and dot-paths from saved snapshots', async () => {
    const data = reactive({
      form: {
        name: '商品A',
        customerPhone: '13900001111',
        meta: { secret: 'hide-me', note: 'keep-me' },
      },
      items: [
        { sku: 'A-1', image: 'https://cdn.example.com/a.jpg', uploadedFiles: [{ id: 'f1' }] },
        { sku: 'A-2', image: 'https://cdn.example.com/b.jpg', uploadedFiles: [] },
      ],
    });

    useFormDraft({
      key: 'nested-exclude',
      data,
      debounce: 30,
      exclude: ['image', 'uploadedFiles', 'form.customerPhone', 'form.meta.secret'],
    });

    data.form.name = '商品A-更新';
    await waitReal(80);

    const saved = JSON.parse(store['kk-draft:nested-exclude']);
    expect(saved.data).toEqual({
      form: {
        name: '商品A-更新',
        meta: { note: 'keep-me' },
      },
      items: [{ sku: 'A-1' }, { sku: 'A-2' }],
    });
  });

  it('should clear all kk-draft:* entries via clearAllFormDrafts without touching other keys', () => {
    store['kk-draft:order-admin'] = JSON.stringify({ version: 1, timestamp: 1, data: { name: '1' } });
    store['kk-draft:purchase-order-create'] = JSON.stringify({
      version: 1,
      timestamp: 2,
      data: { remark: '2' },
    });
    store['kk-theme'] = 'dark';

    clearAllFormDrafts();

    expect(store['kk-draft:order-admin']).toBeUndefined();
    expect(store['kk-draft:purchase-order-create']).toBeUndefined();
    expect(store['kk-theme']).toBe('dark');
  });

  it('cancels pending debounce timer in clearDraft so cleared draft does not resurrect', async () => {
    const data = reactive({ name: '' });
    const { clearDraft } = useFormDraft({ key: 'no-resurrect', data, debounce: 60 });

    data.name = '刚编辑的内容';
    await nextTick();
    // 在防抖触发前立即清除草稿（如提交成功或点丢弃）
    clearDraft();

    await waitReal(120);
    expect(store['kk-draft:no-resurrect']).toBeUndefined();
  });

  it('does not save ghost draft when reset back to default values with custom isMeaningful', async () => {
    const createForm = reactive({
      remark: '',
      currency: 'CNY',
      estimated_shipping_cost: 0,
      estimated_tariff_cost: 0,
      allocation_method: 'by_quantity',
    });
    const items = reactive<Array<{ sku: string }>>([]);
    const draftSource = computed(() => ({ createForm, items }));

    const { clearDraft } = useFormDraft({
      key: 'po-ghost-check',
      data: draftSource,
      debounce: 40,
      isMeaningful: (snapshot) => {
        const f = (snapshot.createForm || {}) as Record<string, unknown>;
        const list = Array.isArray(snapshot.items) ? snapshot.items : [];
        return (
          list.length > 0 ||
          Boolean(String(f.remark || '').trim()) ||
          (Boolean(f.currency) && f.currency !== 'CNY') ||
          (Boolean(f.allocation_method) && f.allocation_method !== 'by_quantity') ||
          Number(f.estimated_shipping_cost || 0) > 0 ||
          Number(f.estimated_tariff_cost || 0) > 0
        );
      },
    });

    // 先编辑触发一次真实保存
    createForm.remark = '供应商加急';
    await waitReal(80);
    expect(store['kk-draft:po-ghost-check']).toBeDefined();

    // 建单成功后重置回默认值并 clearDraft，即使 deep watch 触发也不得落盘幽灵草稿
    createForm.remark = '';
    createForm.currency = 'CNY';
    createForm.allocation_method = 'by_quantity';
    items.splice(0, items.length);
    clearDraft();

    await waitReal(80);
    expect(store['kk-draft:po-ghost-check']).toBeUndefined();
  });

  it('cancels pending debounced draft saves during two-phase runSessionCleanup so logout never writes back', async () => {
    const data = reactive({ name: '' });
    useFormDraft({ key: 'logout-race', data, debounce: 60 });

    data.name = '敏感客户隐私草稿';
    await nextTick();

    // 在防抖到期前触发登出两阶段清理
    runSessionCleanup();
    expect(store['kk-draft:logout-race']).toBeUndefined();

    // 等待超过防抖窗口，确认没有任何残留定时器写回 localStorage
    await waitReal(120);
    expect(store['kk-draft:logout-race']).toBeUndefined();
  });
});
