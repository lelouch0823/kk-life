import { beforeEach, describe, expect, it } from 'vitest';
import { useSalesFlyToBag } from '../useSalesFlyToBag';

function mountMockElement(
  attrs: Record<string, string> = {},
  rect = { left: 0, top: 0, width: 40, height: 40 }
) {
  const el = document.createElement('button');
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  Object.defineProperty(el, 'offsetParent', { value: document.body, configurable: true });
  el.getBoundingClientRect = () => ({
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  });
  document.body.appendChild(el);
  return el;
}

describe('useSalesFlyToBag', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    const fly = useSalesFlyToBag();
    fly.flushFlights();
  });

  it('holds visual bag count in pendingQty during flight and increments on landing', () => {
    const bagTarget = mountMockElement(
      { 'data-sales-bag-target': 'true' },
      { left: 320, top: 12, width: 40, height: 40 }
    );
    const sourceBtn = mountMockElement({}, { left: 100, top: 480, width: 80, height: 32 });

    const fly = useSalesFlyToBag();
    const initialPulse = fly.bagCatchPulse.value;

    const launched = fly.launchFlyToBag({
      sourceEl: sourceBtn,
      imageUrl: '/file/demo.jpg',
      qty: 2,
    });
    expect(launched).toBe(true);
    expect(fly.flights.value).toHaveLength(1);
    expect(fly.pendingQty.value).toBe(2);
    // 真实预订袋数量已为 5，但视觉暂显示 3（待落袋后再涨至 5）
    expect(fly.resolveDisplayBagQty(5)).toBe(3);

    fly.completeFlight(fly.flights.value[0].id);
    expect(fly.flights.value).toHaveLength(0);
    expect(fly.pendingQty.value).toBe(0);
    expect(fly.resolveDisplayBagQty(5)).toBe(5);
    expect(fly.bagCatchPulse.value).toBe(initialPulse + 1);

    bagTarget.remove();
    sourceBtn.remove();
  });

  it('gracefully falls back to immediate bag catch pulse when target is absent', () => {
    const fly = useSalesFlyToBag();
    const initialPulse = fly.bagCatchPulse.value;

    const launched = fly.launchFlyToBag({ qty: 1 });
    expect(launched).toBe(false);
    expect(fly.pendingQty.value).toBe(0);
    expect(fly.bagCatchPulse.value).toBe(initialPulse + 1);
  });
});
