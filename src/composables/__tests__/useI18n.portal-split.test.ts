import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import zhSalesBundle from '@/locales/zh-CN/sales-bundle';
import zhAdminBundle from '@/locales/zh-CN/admin-bundle';
import {
  ensureRouteLocaleReady,
  getLoadedLocaleScopesForTests,
  registerLocaleScopeMessages,
  resetLocaleScopesForTests,
  resolveLocaleScopesForPath,
  useI18n,
} from '../useI18n';

describe('useI18n portal-based code splitting (0 FOUC)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetLocaleScopesForTests();
  });

  afterEach(async () => {
    localStorage.clear();
    resetLocaleScopesForTests();
    // 恢复全量 zh-CN 词典，避免影响同进程后续单测
    registerLocaleScopeMessages('zh-CN', 'sales', zhSalesBundle);
    registerLocaleScopeMessages('zh-CN', 'admin', zhAdminBundle);
    await useI18n().setLocale('zh-CN');
  });

  it('maps route paths to minimal required portal scopes', () => {
    expect(resolveLocaleScopesForPath('/login')).toEqual(['core']);
    expect(resolveLocaleScopesForPath('/gallery/abc')).toEqual(['core']);
    expect(resolveLocaleScopesForPath('/space/xyz')).toEqual(['core']);
    expect(resolveLocaleScopesForPath('/sales')).toEqual(['core', 'sales']);
    expect(resolveLocaleScopesForPath('/sales/search')).toEqual(['core', 'sales']);
    expect(resolveLocaleScopesForPath('/admin/products')).toEqual(['core', 'sales', 'admin']);
  });

  it('keeps initial cold boot on core only and loads sales bundle without pulling admin bundle', async () => {
    const { t } = useI18n();

    expect(getLoadedLocaleScopesForTests('zh-CN')).toEqual(['core']);
    expect(t('common.confirm')).toBe('确认');
    expect(t('router.login')).not.toBe('router.login');

    // 进入 /sales 前预载 sales 分包：订单/销售键立即可用，且不拉取 admin 运维词典
    expect(await ensureRouteLocaleReady('/sales/search')).toBe(true);
    expect(getLoadedLocaleScopesForTests('zh-CN')).toEqual(['core', 'sales']);
    expect(t('order.form.pendingLines', { count: 3 })).toBe('还有 3 行待完善');
    expect(t('sales.nav.catalog')).not.toBe('sales.nav.catalog');
  });

  it('loads admin + sales scopes before entering /admin and keeps en-US switches FOUC-free across active scopes', async () => {
    const { t, setLocale } = useI18n();

    expect(await ensureRouteLocaleReady('/admin/purchase-orders')).toBe(true);
    expect(getLoadedLocaleScopesForTests('zh-CN')).toEqual(['core', 'sales', 'admin']);
    expect(t('purchaseOrder.title')).not.toBe('purchaseOrder.title');

    // 切换英文时自动拉齐全部活跃作用域（core + sales + admin），切换后立即 0 键名闪烁
    expect(await setLocale('en-US')).toBe(true);
    expect(getLoadedLocaleScopesForTests('en-US').sort()).toEqual(['admin', 'core', 'sales']);
    expect(t('common.confirm')).toBe('Confirm');
    expect(t('order.form.pendingLines', { count: 2 })).toBe('2 line(s) still incomplete');
    expect(t('purchaseOrder.title')).not.toBe('purchaseOrder.title');
  });
});
