import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const primitiveCss = readFileSync(resolve(root, 'src/styles/tokens/primitive.css'), 'utf8');
const semanticCss = readFileSync(resolve(root, 'src/styles/tokens/semantic.css'), 'utf8');
const themesCss = readFileSync(resolve(root, 'src/styles/tokens/themes.css'), 'utf8');
const mainCss = readFileSync(resolve(root, 'src/styles/main.css'), 'utf8');

function extractVars(cssText) {
  const map = new Map();
  const regex = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match;
  while ((match = regex.exec(cssText)) !== null) {
    map.set(match[1].trim(), match[2].trim());
  }
  return map;
}

function resolveVar(name, varMap, seen = new Set()) {
  if (!name.startsWith('--')) return name;
  if (seen.has(name)) return '';
  seen.add(name);
  const raw = varMap.get(name);
  if (!raw) return '';
  const varRef = raw.match(/^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i);
  if (varRef) {
    return resolveVar(varRef[1], varMap, seen) || varRef[2]?.trim() || '';
  }
  return raw;
}

function parseColor(colorStr, bgRgb = [255, 255, 255]) {
  const hex = colorStr.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1];
    if (h.length === 3) {
      return [
        parseInt(h[0] + h[0], 16),
        parseInt(h[1] + h[1], 16),
        parseInt(h[2] + h[2], 16),
      ];
    }
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgba = colorStr.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (rgba) {
    const r = Number(rgba[1]);
    const g = Number(rgba[2]);
    const b = Number(rgba[3]);
    const a = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    return [
      Math.round(r * a + bgRgb[0] * (1 - a)),
      Math.round(g * a + bgRgb[1] * (1 - a)),
      Math.round(b * a + bgRgb[2] * (1 - a)),
    ];
  }
  throw new Error(`Unsupported color format in token test: ${colorStr}`);
}

function relativeLuminance([r, g, b]) {
  const linearize = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function contrastRatio(fgStr, bgStr, surfaceStr = '#ffffff') {
  const surface = parseColor(surfaceStr);
  const bg = parseColor(bgStr, surface);
  const fg = parseColor(fgStr, bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('Design tokens WCAG 2.1 AA contrast & Tailwind v4 contract', () => {
  const lightVars = new Map([...extractVars(primitiveCss), ...extractVars(semanticCss)]);
  const darkVars = new Map([...lightVars, ...extractVars(themesCss)]);

  it('satisfies WCAG 2.1 AA (>= 4.5:1) for light mode text and solid button fills', () => {
    const pairs = [
      ['--text-main', '--bg-card', 4.5],
      ['--text-secondary', '--bg-card', 4.5],
      ['--text-muted', '--bg-card', 4.5],
      ['--text-main', '--bg-page', 4.5],
      ['--text-muted', '--bg-muted', 4.5],
      ['--text-inverse', '--color-primary', 4.5],
      ['--text-inverse', '--color-primary-hover', 4.5],
      ['--text-inverse', '--color-success', 4.5],
      ['--text-inverse', '--color-warning', 4.5],
      ['--text-inverse', '--color-danger', 4.5],
      ['--text-inverse', '--color-info', 4.5],
      ['--color-primary-text', '--bg-card', 4.5],
      ['--color-success-text', '--bg-card', 4.5],
      ['--color-warning-text', '--bg-card', 4.5],
      ['--color-danger-text', '--bg-card', 4.5],
      ['--color-info-text', '--bg-card', 4.5],
      ['--color-purple-text', '--bg-card', 4.5],
      ['--color-cyan-text', '--bg-card', 4.5],
      // 所有语义 Badge 前景对柔和底色
      ['--color-primary-text', '--color-primary-bg', 4.5],
      ['--color-success-text', '--color-success-bg', 4.5],
      ['--color-warning-text', '--color-warning-bg', 4.5],
      ['--color-danger-text', '--color-danger-bg', 4.5],
      ['--color-info-text', '--color-info-bg', 4.5],
      ['--color-purple-text', '--color-purple-bg', 4.5],
      ['--color-cyan-text', '--color-cyan-bg', 4.5],
      // 恒定媒体蒙层前景色对半透明暗罩（即使叠在纯白图上也满足 WCAG AA）
      ['--color-overlay-ink', '--color-overlay-dim', 4.5],
      ['--color-overlay-ink', '--color-overlay-blur', 4.5],
      ['--lightbox-ink', '--lightbox-chrome-bg', 4.5],
      // WCAG 1.4.11 非文本控件边界 >= 3:1
      ['--border-control', '--bg-card', 3.0],
    ];

    const lightSurface = resolveVar('--bg-card', lightVars);
    for (const [fgVar, bgVar, minRatio] of pairs) {
      const fg = resolveVar(fgVar, lightVars);
      const bg = resolveVar(bgVar, lightVars);
      const ratio = contrastRatio(fg, bg, lightSurface);
      expect(ratio, `Light ${fgVar}(${fg}) on ${bgVar}(${bg})`).toBeGreaterThanOrEqual(minRatio);
    }
  });

  it('satisfies WCAG 2.1 AA (>= 4.5:1) for dark mode text, buttons, and control borders', () => {
    const pairs = [
      ['--text-main', '--bg-card', 4.5],
      ['--text-secondary', '--bg-card', 4.5],
      ['--text-muted', '--bg-card', 4.5],
      ['--text-main', '--bg-page', 4.5],
      ['--text-muted', '--bg-muted', 4.5],
      ['--text-inverse', '--color-primary', 4.5],
      ['--text-inverse', '--color-success', 4.5],
      ['--text-inverse', '--color-warning', 4.5],
      ['--text-inverse', '--color-danger', 4.5],
      ['--text-inverse', '--color-info', 4.5],
      ['--color-primary-text', '--bg-card', 4.5],
      ['--color-success-text', '--bg-card', 4.5],
      ['--color-warning-text', '--bg-card', 4.5],
      ['--color-danger-text', '--bg-card', 4.5],
      ['--color-info-text', '--bg-card', 4.5],
      ['--color-purple-text', '--bg-card', 4.5],
      ['--color-cyan-text', '--bg-card', 4.5],
      // 所有语义 Badge 前景对暗色柔和底色（在暗色卡片底上合成）
      ['--color-primary-text', '--color-primary-bg', 4.5],
      ['--color-success-text', '--color-success-bg', 4.5],
      ['--color-warning-text', '--color-warning-bg', 4.5],
      ['--color-danger-text', '--color-danger-bg', 4.5],
      ['--color-info-text', '--color-info-bg', 4.5],
      ['--color-purple-text', '--color-purple-bg', 4.5],
      ['--color-cyan-text', '--color-cyan-bg', 4.5],
      // 暗黑模式下媒体蒙层恒定使用 --color-overlay-ink，严禁退化为黑底黑字
      ['--color-overlay-ink', '--color-overlay-dim', 4.5],
      ['--color-overlay-ink', '--color-overlay-blur', 4.5],
      ['--lightbox-ink', '--lightbox-chrome-bg', 4.5],
      // WCAG 1.4.11 非文本控件边界 >= 3:1
      ['--border-control', '--bg-card', 3.0],
    ];

    const darkSurface = resolveVar('--bg-card', darkVars);
    for (const [fgVar, bgVar, minRatio] of pairs) {
      const fg = resolveVar(fgVar, darkVars);
      const bg = resolveVar(bgVar, darkVars);
      const ratio = contrastRatio(fg, bg, darkSurface);
      expect(ratio, `Dark ${fgVar}(${fg}) on ${bgVar}(${bg})`).toBeGreaterThanOrEqual(minRatio);
    }
  });

  it('maintains a strictly ordered single-source z-index token ladder', () => {
    const ladder = [
      '--z-sticky',
      '--z-floating',
      '--z-drawer',
      '--z-modal-base',
      '--z-popover',
      '--z-banner',
      '--z-tooltip',
      '--z-toast',
    ].map((name) => [name, Number(resolveVar(name, lightVars))]);

    for (let i = 0; i < ladder.length; i += 1) {
      expect(Number.isFinite(ladder[i][1]), `${ladder[i][0]} should be numeric`).toBe(true);
      if (i > 0) {
        expect(
          ladder[i][1],
          `${ladder[i][0]} (${ladder[i][1]}) must be > ${ladder[i - 1][0]} (${ladder[i - 1][1]})`
        ).toBeGreaterThan(ladder[i - 1][1]);
      }
    }
  });

  it('declares color-scheme, removes deprecated --bg-input, and avoids self-referential @theme cycles', () => {
    expect(semanticCss).toMatch(/color-scheme\s*:\s*light/);
    expect(themesCss).toMatch(/color-scheme\s*:\s*dark/);
    expect(semanticCss).not.toContain('--bg-input');
    expect(themesCss).not.toContain('--bg-input');

    // 检查 main.css 中所有 @theme / @theme inline 声明均无 --x: var(--x) 自循环
    const themeBlocks = mainCss.match(/@theme(?:\s+inline)?\s*\{[\s\S]*?\}/g) || [];
    expect(themeBlocks.length).toBeGreaterThan(0);
    for (const block of themeBlocks) {
      const decls = block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi);
      for (const [, lhs, rhs] of decls) {
        expect(rhs.trim(), `Cyclic @theme declaration for ${lhs}`).not.toBe(`var(${lhs})`);
      }
    }

    // 禁止全局通配 0.01ms !important 核弹式动效覆盖
    expect(mainCss).not.toMatch(/animation-duration:\s*0\.01ms\s*!important/);
  });
});
