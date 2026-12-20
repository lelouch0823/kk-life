import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('DestructiveConfirmModal design-system migration', () => {
  it('delegates to shared ConfirmDialog primitive instead of duplicating modal controls', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/components/common/DestructiveConfirmModal.vue'),
      'utf8'
    );

    expect(source).toContain("import ConfirmDialog from '@/components/ui/ConfirmDialog.vue'");
    expect(source).toContain('<ConfirmDialog');
    expect(source).not.toContain('<button');
    expect(source).not.toContain('<input');
    expect(source).not.toContain('<svg');
  });
});
