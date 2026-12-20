import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import AppIcon from '../AppIcon.vue';
import {
  DEFAULT_ICON_DEF,
  ICON_NAMES,
  ICON_REGISTRY,
  hasIcon,
  parseIconNodes,
  resolveIconDef,
  resolveIconNodes,
} from '../icon-registry';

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
      expect(resolveIconNodes(def).length).toBeGreaterThan(0);
    }

    expect(Object.keys(ICON_REGISTRY).length).toBeGreaterThanOrEqual(126);
  });

  it('parses every registered icon and fallback into non-empty declarative SVG nodes', () => {
    for (const name of ICON_NAMES) {
      const def = resolveIconDef(name);
      const nodes = resolveIconNodes(def);
      expect(nodes.length, `Expected parsed nodes for icon "${name}"`).toBeGreaterThan(0);
    }
    expect(resolveIconNodes(DEFAULT_ICON_DEF)).toHaveLength(3);
  });

  it('strips disallowed tags and event/script attributes during declarative SVG parsing', () => {
    const nodes = parseIconNodes(
      '<script>alert(1)</script><path d="M0 0L10 10" onclick="alert(1)" style="fill:red" stroke-linecap="round" /><foreignObject><img onerror="x" /></foreignObject><circle cx="12" cy="12" r="5" onload="bad()" />'
    );
    expect(nodes).toEqual([
      { tag: 'path', attrs: { d: 'M0 0L10 10', 'stroke-linecap': 'round' } },
      { tag: 'circle', attrs: { cx: '12', cy: '12', r: '5' } },
    ]);
  });

  it('renders AppIcon declaratively with path, circle, and rect primitives without v-html', () => {
    const spinnerWrapper = mount(AppIcon, { props: { name: 'spinner' } });
    expect(spinnerWrapper.findAll('circle')).toHaveLength(1);
    expect(spinnerWrapper.findAll('path')).toHaveLength(1);

    const banknotesWrapper = mount(AppIcon, { props: { name: 'banknotes' } });
    expect(banknotesWrapper.findAll('rect')).toHaveLength(1);
    expect(banknotesWrapper.findAll('circle')).toHaveLength(1);
    expect(banknotesWrapper.findAll('path')).toHaveLength(1);
  });

  it('falls back safely to DEFAULT_ICON_DEF for unknown icon names', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const def = resolveIconDef('definitely-unregistered-icon-xyz');
    expect(def).toBe(DEFAULT_ICON_DEF);
    warnSpy.mockRestore();
  });
});
