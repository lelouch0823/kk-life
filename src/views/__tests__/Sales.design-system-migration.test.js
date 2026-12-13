import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Sales design-system migration', () => {
  it('uses the shared mobile sales shell', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/views/Sales.vue'), 'utf8');
    expect(source).toContain('MobileSalesShell');
  });

  it('keeps /sales/search as a standalone page outside bottomNavItems and hides bottom nav on search route', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/views/Sales.vue'), 'utf8');
    const bottomNavMatch = source.match(/const bottomNavItems = computed\(\(\) => \[[\s\S]*?\]\);/);
    expect(bottomNavMatch).not.toBeNull();
    expect(bottomNavMatch[0]).not.toContain("to: '/sales/search'");
    expect(source).toMatch(/const showBottomNav = computed\([\s\S]*?!isSearchPage\.value[\s\S]*?\);/);
  });
});
