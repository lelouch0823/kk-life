import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_ICON_DEF, ICON_NAMES, ICON_REGISTRY, hasIcon, resolveIconDef } from '../icon-registry';

describe('AppIcon static registry', () => {
  it('registers all newly added missing icons including signal', () => {
    const requiredAdded = [
      'arrows-up-down',
      'x-circle',
      'minus-circle',
      'check-badge',
      'printer',
      'arrow-uturn-left',
      'document-duplicate',
      'calculator',
      'archive-box-arrow-down',
      'key',
      'device-phone-mobile',
      'banknotes',
      'table-cells',
      'signal',
    ];

    for (const name of requiredAdded) {
      expect(hasIcon(name), `Expected icon "${name}" to be registered`).toBe(true);
      expect(ICON_NAMES).toContain(name);
      const def = resolveIconDef(name);
      expect(def).not.toBe(DEFAULT_ICON_DEF);
      expect(def.path.length).toBeGreaterThan(10);
    }

    expect(Object.keys(ICON_REGISTRY).length).toBeGreaterThanOrEqual(126);
  });

  it('falls back safely to DEFAULT_ICON_DEF for unknown icon names', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const def = resolveIconDef('definitely-unregistered-icon-xyz');
    expect(def).toBe(DEFAULT_ICON_DEF);
    warnSpy.mockRestore();
  });
});
