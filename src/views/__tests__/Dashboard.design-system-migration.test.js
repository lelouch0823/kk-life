import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Dashboard design-system migration', () => {
  it('uses the shared dashboard shell, MetricTile, and avoids raw buttons or inline svgs across dashboard modules', () => {
    const viewSource = readFileSync(resolve(process.cwd(), 'src/views/Dashboard.vue'), 'utf8');
    const legacyMaterialSymbolsClass = ['material', 'symbols', 'outlined'].join('-');

    expect(viewSource).toContain('DashboardShell');
    expect(viewSource).toContain('MetricTile');
    expect(viewSource).not.toContain('<button');
    expect(viewSource).not.toContain('<svg');
    expect(viewSource).not.toContain(legacyMaterialSymbolsClass);
    expect(viewSource).not.toContain('<template #append>');

    const componentsDir = resolve(process.cwd(), 'src/components/dashboard');
    const componentFiles = readdirSync(componentsDir).filter((name) => name.endsWith('.vue'));
    expect(componentFiles.length).toBeGreaterThanOrEqual(5);

    for (const file of componentFiles) {
      const src = readFileSync(resolve(componentsDir, file), 'utf8');
      expect(src, `${file} should not contain raw <button>`).not.toContain('<button');
      expect(src, `${file} should not contain raw <svg>`).not.toContain('<svg');
      expect(src, `${file} should not use legacy material symbols`).not.toContain(
        legacyMaterialSymbolsClass
      );
    }
  });
});
