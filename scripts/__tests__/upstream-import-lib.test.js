import { describe, expect, it } from 'vitest';
import {
  computeImageSortRank,
  extractCollectionDictionary,
  indexAndMatchImagePack,
  mergeUpstreamRows,
} from '../upstream-import/lib.mjs';

describe('upstream-import pipeline core library', () => {
  it('merges multi-supplier rows into unique products, isolates kintsugi items, and picks cleanest name', () => {
    const collectionDict = new Map([['ALX', 'Alexandre']]);
    const rows = [
      {
        款号: 'AST20000031',
        供应商款号: 'TSCALX2！22',
        供应商: 'ASTIER DE VILLATTE',
        品名: '杯子TSCALX2-AST20000031',
        品牌: 'ASTIER DE VILLATTE',
        大类: '生活方式',
        小类: '餐具/周边',
        年份: '2022',
        币种: 'EUR',
        采购价: 293,
        标准价: 680,
        可用: '是',
      },
      {
        款号: '0P5MU2040',
        供应商款号: 'TSCALX2',
        供应商: 'ASTIER DE VILLATTE',
        品名: '亚历山大手握杯！TSCALX2-25',
        品牌: 'ASTIER DE VILLATTE',
        大类: '生活方式',
        小类: '餐具/周边',
        年份: '2025',
        币种: 'EUR',
        采购价: 31,
        标准价: 700,
        可用: '是',
      },
      {
        款号: 'OQ6NU2620',
        供应商款号: 'TSCALX2-DL',
        供应商: '北京本源栋梁服装有限公司',
        品名: '亚历山大手握杯',
        品牌: 'ASTIER DE VILLATTE',
        大类: '生活方式',
        小类: '餐具/周边',
        年份: '2026',
        币种: 'CNY',
        采购价: 341.42,
        标准价: 700,
        可用: '是',
      },
      {
        款号: 'BQ0ADVM005U',
        供应商款号: 'TSCALX2-JS1',
        供应商: '杭州半未文化创意有限公司',
        品名: '金缮作品-亚历山大手握杯',
        品牌: 'ASTIER DE VILLATTE',
        大类: '生活方式',
        小类: '生活家居',
        年份: '2026',
        币种: 'CNY',
        采购价: 500,
        标准价: 1980,
        可用: '是',
      },
    ];

    const { catalog, stats } = mergeUpstreamRows(rows, { collectionDict });
    expect(stats.mergedProductsTotal).toBe(2);
    expect(stats.regularProducts).toBe(1);
    expect(stats.kintsugiProducts).toBe(1);
    expect(stats.multiCodeProducts).toBe(1);

    const cup = catalog.find((p) => p.spu === 'TSCALX2');
    expect(cup).toBeTruthy();
    expect(cup.name).toBe('亚历山大手握杯');
    expect(cup.series).toBe('Alexandre');
    expect(cup.price).toBe(700);
    expect(cup.upstreamCodeCount).toBe(3);
    expect(cup.upstream_codes.map((u) => u.system_code)).toEqual([
      'OQ6NU2620',
      '0P5MU2040',
      'AST20000031',
    ]);

    const kintsugi = catalog.find((p) => p.spu === 'TSCALX2-JS1');
    expect(kintsugi).toBeTruthy();
    expect(kintsugi.isStandaloneKintsugi).toBe(true);
    expect(kintsugi.price).toBe(1980);
  });

  it('deduplicates 3x mirror folders keeping highest-resolution copy and orders primary front image first', () => {
    const fileEntries = [
      {
        relPath: 'Ceramiques/Types/TSC (Gobelets)/TSCALX2 - [W][2021-02-02][2-2].jpg',
        size: 180_000,
      },
      {
        relPath: 'Ceramiques/Collections/ALX (Alexandre)/TSCALX2 - [W][2021-02-02][1-2].jpg',
        size: 150_000,
      },
      {
        relPath: 'Ceramiques/Tout/TSCALX2 - [W][2021-02-02][1-2].jpg',
        size: 240_000,
      },
      {
        relPath: 'Ceramiques/Tout/._TSCALX2 - [W][2021-02-02][1-2].jpg',
        size: 4096,
      },
    ];

    const dict = extractCollectionDictionary(fileEntries);
    expect(dict.get('ALX')).toBe('Alexandre');

    const res = indexAndMatchImagePack(fileEntries, [
      { spu: 'TSCALX2', name: '亚历山大手握杯', isStandaloneKintsugi: false },
    ]);

    expect(res.stats.rawValidImages).toBe(3);
    expect(res.stats.dedupedImages).toBe(2);
    expect(res.stats.duplicateCopiesRemoved).toBe(1);

    const matched = res.matchedBySpu.get('TSCALX2');
    expect(matched).toHaveLength(2);
    // [1-2] 排主图（且选中了 Tout 目录下 240KB 更大分辨率副本），[2-2] 排附图
    expect(matched[0].fileName).toContain('[1-2]');
    expect(matched[0].size).toBe(240_000);
    expect(matched[0].is_primary).toBe(1);
    expect(matched[1].fileName).toContain('[2-2]');
    expect(matched[1].is_primary).toBe(0);

    expect(computeImageSortRank('ITEM (Front).jpg')).toBeLessThan(
      computeImageSortRank('ITEM (Back).jpg')
    );
  });

  it('supports secondary adv-j_images fallback without duplicating primary pack matches', () => {
    const fileEntries = [
      {
        relPath: 'Ceramiques/Tout/TSCALX2 - [W][2021-02-02].jpg',
        size: 240_000,
        sourcePriority: 0,
        sourceLabel: 'fr_pack',
      },
      {
        relPath: 'Alexandre_ゴブレット_TSCALX2_1.jpg',
        size: 42_000,
        sourcePriority: 1,
        sourceLabel: 'jp_pack',
      },
      {
        relPath: 'Alexandre_スーププレート_22cm_ASCALX1_1.jpg',
        size: 38_000,
        sourcePriority: 1,
        sourceLabel: 'jp_pack',
      },
      {
        relPath: 'Alexandre_スーププレート_22cm_ASCALX1_2.jpg',
        size: 41_000,
        sourcePriority: 1,
        sourceLabel: 'jp_pack',
      },
    ];

    const res = indexAndMatchImagePack(fileEntries, [
      { spu: 'TSCALX2', name: '亚历山大手握杯', isStandaloneKintsugi: false },
      { spu: 'ASCALX1', name: '亚历山大汤盘', isStandaloneKintsugi: false },
    ]);

    expect(res.stats.matchedProducts).toBe(2);
    expect(res.stats.matchedBySource).toEqual({ fr_pack: 1, jp_pack: 1 });
    // TSCALX2 优先用法国高清原图包，不重复挂载日本图包同款白底图
    expect(res.matchedBySpu.get('TSCALX2')).toHaveLength(1);
    expect(res.matchedBySpu.get('TSCALX2')[0].sourceLabel).toBe('fr_pack');
    // ASCALX1 主包缺图，自动由日本官网图包补齐，且 _1 排为主图
    expect(res.matchedBySpu.get('ASCALX1')).toHaveLength(2);
    expect(res.matchedBySpu.get('ASCALX1')[0].fileName).toContain('_1.jpg');
    expect(res.matchedBySpu.get('ASCALX1')[0].is_primary).toBe(1);
  });
});
