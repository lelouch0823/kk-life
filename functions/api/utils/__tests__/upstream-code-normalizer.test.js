import { describe, expect, it } from 'vitest';
import {
  cleanProductDisplayName,
  extractCanonicalProductKey,
  findMatchedUpstreamCode,
  hasDirtyNameArtifacts,
  isStandaloneKintsugiRow,
  normalizeLookupToken,
  sortUpstreamCodeRecords,
} from '../../../../shared/utils/upstream-code-normalizer.js';

describe('upstream-code-normalizer', () => {
  it('normalizes full-width exclamation marks, hyphens, spaces, and case identically', () => {
    expect(normalizeLookupToken('TSCALX2！22')).toBe('TSCALX222');
    expect(normalizeLookupToken('tscalx2!22')).toBe('TSCALX222');
    expect(normalizeLookupToken(' TSCALX2 - DL ')).toBe('TSCALX2DL');
    expect(normalizeLookupToken('OQ6NU2620')).toBe('OQ6NU2620');
  });

  it('merges multi-supplier and multi-year suffixes into one canonical SPU', () => {
    const k1 = extractCanonicalProductKey({
      supplierCode: 'TSCALX2-DL',
      systemCode: 'OQ6NU2620',
      supplierName: '北京本源栋梁服装有限公司',
      productName: '亚历山大手握杯',
    });
    const k2 = extractCanonicalProductKey({
      supplierCode: 'TSCALX2',
      systemCode: '0P5MU2040',
      supplierName: 'ASTIER DE VILLATTE',
      productName: '亚历山大手握杯！TSCALX2-25',
    });
    const k3 = extractCanonicalProductKey({
      supplierCode: 'TSCALX2！22',
      systemCode: 'AST20000031',
      supplierName: 'ASTIER DE VILLATTE',
      productName: '杯子TSCALX2-AST20000031',
    });

    expect(k1.canonicalSpu).toBe('TSCALX2');
    expect(k2.canonicalSpu).toBe('TSCALX2');
    expect(k3.canonicalSpu).toBe('TSCALX2');
    expect(k1.isStandaloneKintsugi).toBe(false);
    expect(k1.strippedDirtySuffix).toBe(true);
    expect(k2.strippedDirtySuffix).toBe(false);
    expect(k3.strippedDirtySuffix).toBe(true);
  });

  it('keeps kintsugi items strictly isolated as standalone products', () => {
    const js1 = extractCanonicalProductKey({
      supplierCode: 'CVRSNPY2-JS1',
      systemCode: 'BQ0ADVM005U',
      supplierName: '杭州半未文化创意有限公司',
      productName: '金缮作品-查理布朗玻璃烛盖',
    });
    const js2 = extractCanonicalProductKey({
      supplierCode: 'CPHEVA01-JS-1',
      systemCode: 'OQ6NU3820',
      supplierName: '杭州半未文化创意有限公司',
      productName: '金缮作品-大号伊娃支架',
    });

    expect(isStandaloneKintsugiRow({ supplierCode: 'CVRSNPY2-JS2' })).toBe(true);
    expect(js1.isStandaloneKintsugi).toBe(true);
    expect(js1.canonicalSpu).toBe('CVRSNPY2-JS1');
    expect(js2.isStandaloneKintsugi).toBe(true);
    expect(js2.canonicalSpu).toBe('CPHEVA01-JS-1');
  });

  it('recovers embedded factory codes from P21 legacy rows and flags unrecoverable ones for review', () => {
    const recovered = extractCanonicalProductKey({
      supplierCode: 'P210914900799435-1',
      systemCode: 'AST20000065',
      productName: '碗碟ASPCHO5-AST20000065',
    });
    expect(recovered.canonicalSpu).toBe('ASPCHO5');
    expect(recovered.extractedFromName).toBe(true);
    expect(recovered.needsManualReview).toBe(false);

    const needsReview = extractCanonicalProductKey({
      supplierCode: 'P210914879130933-1',
      systemCode: 'AST20000188',
      productName: '鸭子烛台',
    });
    expect(needsReview.canonicalSpu).toBe('AST20000188');
    expect(needsReview.needsManualReview).toBe(true);
  });

  it('cleans upstream dirty tails from product display names', () => {
    expect(cleanProductDisplayName('海豚香插！ENCDPH0-25', 'ENCDPH0')).toBe('海豚香插');
    expect(cleanProductDisplayName('小心形盘-LS24347！CPBCOR1-25', 'CPBCOR1')).toBe('小心形盘');
    expect(cleanProductDisplayName('碗碟ASPCHO5-AST20000065', 'ASPCHO5')).toBe('碗碟');
    expect(hasDirtyNameArtifacts('亚历山大手握杯')).toBe(false);
    expect(hasDirtyNameArtifacts('海豚香插！ENCDPH0-25')).toBe(true);
  });

  it('sorts upstream code groups deterministically and detects folded search hits', () => {
    const sorted = sortUpstreamCodeRecords([
      { id: 'c3', system_code: 'AST20000031', supplier_code: 'TSCALX2！22', year: '2022', status: 'active' },
      { id: 'c1', system_code: 'OQ6NU2620', supplier_code: 'TSCALX2-DL', year: '2026', is_primary: 1, status: 'active' },
      { id: 'c2', system_code: '0P5MU2040', supplier_code: 'TSCALX2', year: '2025', status: 'active' },
    ]);

    expect(sorted.map((r) => r.id)).toEqual(['c1', 'c2', 'c3']);

    const primaryHit = findMatchedUpstreamCode(sorted, 'OQ6NU2620');
    expect(primaryHit).toMatchObject({
      id: 'c1',
      code: 'OQ6NU2620',
      field: 'system_code',
      index: 0,
      isFolded: false,
    });

    const foldedHit = findMatchedUpstreamCode(sorted, 'tscalx2!22');
    expect(foldedHit).toMatchObject({
      id: 'c3',
      code: 'TSCALX2！22',
      field: 'supplier_code',
      index: 2,
      isFolded: true,
    });
  });
});
