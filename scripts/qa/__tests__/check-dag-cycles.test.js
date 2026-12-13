// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectDependencyCycles, extractStaticRelativeImports } from '../check-dag-cycles.mjs';

describe('scripts/qa/check-dag-cycles.mjs', () => {
  it('extracts static relative imports/re-exports while ignoring comments and bare specifiers', () => {
    const source = `
      // import './ignored-comment.js';
      /* export * from './ignored-block.js'; */
      import foo from './foo.js';
      import { bar } from '../shared/bar.mjs';
      export { baz } from './baz.js';
      export * from './qux.js';
      import './side-effect.js';
      import { z } from 'zod';
      const dyn = await import('./dynamic.js');
    `;
    expect(extractStaticRelativeImports(source)).toEqual([
      './foo.js',
      '../shared/bar.mjs',
      './baz.js',
      './qux.js',
      './side-effect.js',
    ]);
  });

  it('detects 2-node and 3-node SCC cycles and passes cleanly on acyclic graphs', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'dag-cycle-test-'));
    try {
      const acyclicDir = join(workDir, 'acyclic');
      mkdirSync(acyclicDir, { recursive: true });
      writeFileSync(join(acyclicDir, 'a.js'), "import './b.js';\n");
      writeFileSync(join(acyclicDir, 'b.js'), "import './c.js';\n");
      writeFileSync(join(acyclicDir, 'c.js'), 'export const c = 1;\n');

      const clean = detectDependencyCycles({ rootDir: workDir, scanRoots: ['acyclic'] });
      expect(clean.cycles).toEqual([]);
      expect(clean.scannedFiles).toBe(3);

      const cyclicDir = join(workDir, 'cyclic');
      mkdirSync(cyclicDir, { recursive: true });
      writeFileSync(join(cyclicDir, 'x.js'), "import './y.js';\n");
      writeFileSync(join(cyclicDir, 'y.js'), "import './z.js';\n");
      writeFileSync(join(cyclicDir, 'z.js'), "import './x.js';\n");
      writeFileSync(join(cyclicDir, 'leaf.js'), 'export const leaf = true;\n');

      const detected = detectDependencyCycles({ rootDir: workDir, scanRoots: ['cyclic'] });
      expect(detected.cycles).toHaveLength(1);
      expect(detected.cycles[0]).toEqual(['cyclic/x.js', 'cyclic/y.js', 'cyclic/z.js']);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('supports frontend .ts/.vue files, @/ alias resolution, and ignores import type cycles', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'dag-cycle-vue-test-'));
    try {
      const srcDir = join(workDir, 'src');
      mkdirSync(join(srcDir, 'components'), { recursive: true });
      mkdirSync(join(srcDir, 'utils'), { recursive: true });

      // Type-only back-reference must NOT be flagged as a runtime cycle
      writeFileSync(
        join(srcDir, 'utils/a.ts'),
        "import type { B } from '@/utils/b';\nexport const a: B | null = null;\n"
      );
      writeFileSync(
        join(srcDir, 'utils/b.ts'),
        "import { a } from '@/utils/a';\nexport interface B { ok: boolean }\nexport const b = a;\n"
      );

      // Runtime cycle across .vue and .ts via @/ alias MUST be caught
      writeFileSync(
        join(srcDir, 'components/Alpha.vue'),
        '<template><div /></template>\n<script setup>\nimport { beta } from "@/utils/beta";\nvoid beta;\n</script>\n'
      );
      writeFileSync(
        join(srcDir, 'utils/beta.ts'),
        "import Alpha from '@/components/Alpha.vue';\nexport const beta = Alpha;\n"
      );

      const report = detectDependencyCycles({ rootDir: workDir, scanRoots: ['src'] });
      expect(report.scannedFiles).toBe(4);
      expect(report.cycles).toEqual([['src/components/Alpha.vue', 'src/utils/beta.ts']]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
