import { describe, it, expect } from 'vitest';
import { getItemMatchKey } from '../import-match-keys';
import { neutralizeSpreadsheetFormula } from '../spreadsheet';

describe('import-match-keys & spreadsheet formula neutralization', () => {
  it('isolates multiple variants under the same SPU using sku before spu', () => {
    const redVariant = { name: 'T恤', spu: 'SPU-100', sku: 'SKU-100-RED' };
    const blueVariant = { name: 'T恤', spu: 'SPU-100', sku: 'SKU-100-BLUE' };

    expect(getItemMatchKey(redVariant)).toBe('SKU-100-RED');
    expect(getItemMatchKey(blueVariant)).toBe('SKU-100-BLUE');
    expect(getItemMatchKey(redVariant)).not.toBe(getItemMatchKey(blueVariant));
  });

  it('prefers variant_code over sku and falls back cleanly', () => {
    expect(
      getItemMatchKey({ variant_code: 'VC-01', sku: 'SKU-1', product_code: 'PC-1', spu: 'SPU-1' })
    ).toBe('VC-01');
    expect(getItemMatchKey({ product_code: 'PC-1', spu: 'SPU-1', name: 'Item' })).toBe('PC-1');
    expect(getItemMatchKey({ spu: 'SPU-1', name: 'Item' })).toBe('SPU-1');
    expect(getItemMatchKey({ name: 'Solo Item' })).toBe('Solo Item');
  });

  it('neutralizes formula prefixes including leading whitespace, tabs, and carriage returns', () => {
    expect(neutralizeSpreadsheetFormula('=1+1')).toBe("'=1+1");
    expect(neutralizeSpreadsheetFormula('  =CMD|"/c calc"')).toBe("'  =CMD|\"/c calc\"");
    expect(neutralizeSpreadsheetFormula('\t+SUM(A1:A2)')).toBe("'\t+SUM(A1:A2)");
    expect(neutralizeSpreadsheetFormula('\r-100')).toBe("'\r-100");
    expect(neutralizeSpreadsheetFormula('@IMPORT')).toBe("'@IMPORT");
    expect(neutralizeSpreadsheetFormula('Normal SKU-001')).toBe('Normal SKU-001');
    expect(neutralizeSpreadsheetFormula('')).toBe('');
  });
});
