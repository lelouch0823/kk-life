import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSalesTransitionState,
  getSeedProduct,
  navigateBackFromProductDetail,
  navigateToProductDetail,
  useSalesTransition,
} from '../useSalesTransition';

describe('useSalesTransition (shared element view transitions & fallbacks)', () => {
  const originalStartViewTransition = document.startViewTransition;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    clearSalesTransitionState();
    document.body.innerHTML = '';
    window.matchMedia = vi.fn(() => ({
      matches: false,
      media: '(prefers-reduced-motion: reduce)',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    document.startViewTransition = originalStartViewTransition;
    window.matchMedia = originalMatchMedia;
    clearSalesTransitionState();
    vi.restoreAllMocks();
  });

  it('falls back synchronously to router.push when startViewTransition is unsupported while still seeding product', () => {
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
    const router = { push: vi.fn(), back: vi.fn() } as never;

    navigateToProductDetail(router, { id: 'prod-1', name: 'Coat', primaryImage: '/img.jpg' }, '/sales');

    expect((router as unknown as { push: ReturnType<typeof vi.fn> }).push).toHaveBeenCalledWith({
      name: 'SalesProductDetail',
      params: { id: 'prod-1' },
    });
    expect(getSeedProduct('prod-1')).toMatchObject({ id: 'prod-1', name: 'Coat' });
  });

  it('respects prefers-reduced-motion by bypassing native view transitions', () => {
    window.matchMedia = vi.fn(() => ({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    const startSpy = vi.fn();
    (document as unknown as { startViewTransition: unknown }).startViewTransition = startSpy;
    const router = { push: vi.fn(), back: vi.fn() } as never;

    navigateToProductDetail(router, { id: 'prod-2', name: 'Bag' }, '/sales');

    expect(startSpy).not.toHaveBeenCalled();
    expect((router as unknown as { push: ReturnType<typeof vi.fn> }).push).toHaveBeenCalledTimes(1);
  });

  it('sets activeHeroProductId before snapshot, invokes hero-forward transition, cleans up, and routes focus', async () => {
    const heading = document.createElement('h1');
    heading.setAttribute('tabindex', '-1');
    heading.setAttribute('data-sales-detail-heading', 'true');
    const focusSpy = vi.spyOn(heading, 'focus');
    document.body.appendChild(heading);

    const { activeHeroProductId } = useSalesTransition();
    let heroIdAtSnapshot: string | null = null;
    let capturedTypes: string[] | undefined;

    (document as unknown as { startViewTransition: unknown }).startViewTransition = vi.fn(
      (opts: { update: () => Promise<void>; types?: string[] }) => {
        heroIdAtSnapshot = activeHeroProductId.value;
        capturedTypes = opts.types;
        const finished = Promise.resolve().then(() => opts.update());
        return { finished };
      }
    );

    const router = { push: vi.fn().mockResolvedValue(undefined), back: vi.fn() } as never;
    await navigateToProductDetail(router, { id: 'prod-9', name: 'Silk Shirt' }, '/sales');

    expect(heroIdAtSnapshot).toBe('prod-9');
    expect(capturedTypes).toEqual(['hero-forward']);
    expect(activeHeroProductId.value).toBeNull();
    expect(focusSpy).toHaveBeenCalled();
  });

  it('runs hero-back transition and awaits router.afterEach when navigating back', async () => {
    const { activeHeroProductId } = useSalesTransition();
    let afterEachCb: (() => void) | null = null;
    let capturedTypes: string[] | undefined;

    (document as unknown as { startViewTransition: unknown }).startViewTransition = vi.fn(
      (opts: { update: () => Promise<void>; types?: string[] }) => {
        capturedTypes = opts.types;
        const finished = Promise.resolve().then(() => opts.update());
        return { finished };
      }
    );

    const router = {
      push: vi.fn(),
      afterEach: vi.fn((cb: () => void) => {
        afterEachCb = cb;
        return vi.fn();
      }),
      back: vi.fn(() => {
        afterEachCb?.();
      }),
    } as never;

    Object.defineProperty(window.history, 'length', { value: 2, configurable: true });
    await navigateBackFromProductDetail(router, 'prod-9', '/sales');

    expect(capturedTypes).toEqual(['hero-back']);
    expect((router as unknown as { back: ReturnType<typeof vi.fn> }).back).toHaveBeenCalledTimes(1);
    expect(activeHeroProductId.value).toBeNull();
    expect(document.documentElement.getAttribute('data-sales-transition')).toBeNull();
  });

  it('falls back to router.push instead of router.back when history.state.back is null (external direct link)', async () => {
    const pushSpy = vi.fn().mockResolvedValue(undefined);
    const backSpy = vi.fn();
    const router = { push: pushSpy, back: backSpy } as never;

    Object.defineProperty(window.history, 'length', { value: 5, configurable: true });
    const originalStateDescriptor = Object.getOwnPropertyDescriptor(window.history, 'state');
    Object.defineProperty(window.history, 'state', {
      value: { back: null, current: '/sales/products/prod-9' },
      configurable: true,
    });

    (document as unknown as { startViewTransition: unknown }).startViewTransition = vi.fn(
      (opts: { update: () => Promise<void> }) => ({
        finished: Promise.resolve().then(() => opts.update()),
      })
    );

    try {
      await navigateBackFromProductDetail(router, 'prod-9', '/sales');
      expect(backSpy).not.toHaveBeenCalled();
      expect(pushSpy).toHaveBeenCalledWith('/sales');
    } finally {
      if (originalStateDescriptor) {
        Object.defineProperty(window.history, 'state', originalStateDescriptor);
      } else {
        Object.defineProperty(window.history, 'state', { value: null, configurable: true });
      }
    }
  });

  it('sets data-sales-transition during transition and cleans up safely even if startViewTransition throws', async () => {
    const { activeHeroProductId, isTransitioning } = useSalesTransition();
    let attrDuringUpdate: string | null = null;

    (document as unknown as { startViewTransition: unknown }).startViewTransition = vi.fn(
      (opts: { update: () => Promise<void> }) => {
        attrDuringUpdate = document.documentElement.getAttribute('data-sales-transition');
        return {
          finished: Promise.resolve().then(() => opts.update()),
        };
      }
    );

    const router = { push: vi.fn().mockResolvedValue(undefined), back: vi.fn() } as never;
    await navigateToProductDetail(router, { id: 'prod-11', name: 'Scarf' }, '/sales');

    expect(attrDuringUpdate).toBe('hero-forward');
    expect(document.documentElement.getAttribute('data-sales-transition')).toBeNull();
    expect(activeHeroProductId.value).toBeNull();
    expect(isTransitioning.value).toBe(false);

    // 模拟底层 API 抛错：必须降级执行路由跳转并彻底重置状态，不能死锁
    (document as unknown as { startViewTransition: unknown }).startViewTransition = vi.fn(() => {
      throw new Error('transition failed');
    });
    const fallbackPush = vi.fn().mockResolvedValue(undefined);
    await navigateToProductDetail({ push: fallbackPush, back: vi.fn() } as never, {
      id: 'prod-12',
      name: 'Belt',
    });

    expect(fallbackPush).toHaveBeenCalledTimes(1);
    expect(activeHeroProductId.value).toBeNull();
    expect(isTransitioning.value).toBe(false);
    expect(document.documentElement.getAttribute('data-sales-transition')).toBeNull();
  });
});
