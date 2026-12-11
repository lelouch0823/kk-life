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

  it('permanently excludes rows missing an original factory code from the merged catalog', () => {
    const rows = [
      {
        款号: 'OQ6NU2620',
        供应商款号: 'TSCALX2-DL',
        供应商: '北京本源栋梁服装有限公司',
        品名: '亚历山大手握杯',
        年份: '2026',
        标准价: 700,
        可用: '是',
      },
      {
        款号: 'AST20000188',
        供应商款号: 'P210914879130933-1',
        供应商: 'ASTIER DE VILLATTE',
        品名: '鸭子烛台',
        年份: '2022',
        标准价: 1000,
        可用: '是',
      },
      {
        款号: 'LS23113',
        供应商款号: 'LS23113',
        供应商: 'ASTIER DE VILLATTE',
        品名: '盘子',
        年份: '2023',
        标准价: 800,
        可用: '是',
      },
      {
        款号: 'OQ6NU9999',
        供应商款号: '',
        供应商: 'ASTIER DE VILLATTE',
        品名: '缺码测试件',
        年份: '2026',
        标准价: 500,
        可用: '是',
      },
    ];

    const { catalog, excludedItems, stats } = mergeUpstreamRows(rows);
    expect(stats.inputRows).toBe(4);
    expect(stats.activeInputRows).toBe(1);
    expect(stats.excludedMissingFactoryCodeCount).toBe(3);
    expect(catalog.map((p) => p.spu)).toEqual(['TSCALX2']);
    expect(excludedItems.map((e) => e.systemCode)).toEqual(['AST20000188', 'LS23113', 'OQ6NU9999']);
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

  it('matches official tester photos, compound underscore SPUs, trailing hyphens, and explicit tester fallback without false positives', () => {
    const fileEntries = [
      { relPath: 'BGEAOY10_TESTER.jpg', size: 120_000, sourcePriority: 2, sourceLabel: 'pack_3' },
      { relPath: 'BGENAP1_TESTEUR.jpg', size: 118_000, sourcePriority: 2, sourceLabel: 'pack_3' },
      { relPath: 'ENCABL1_T.jpg', size: 95_000, sourcePriority: 2, sourceLabel: 'pack_3' },
      { relPath: 'MOUILLETTES_BOITE.jpg', size: 80_000, sourcePriority: 2, sourceLabel: 'pack_3' },
      { relPath: 'PLTALX3.jpg', size: 110_000, sourcePriority: 2, sourceLabel: 'pack_3' },
      { relPath: 'VSEARC1.png', size: 130_000, sourcePriority: 2, sourceLabel: 'pack_3' },
      { relPath: 'EDPAL100.jpg', size: 140_000, sourcePriority: 2, sourceLabel: 'pack_3' },
      { relPath: 'ORNVNS1.jpg', size: 150_000, sourcePriority: 0, sourceLabel: 'pack_1' },
    ];

    const res = indexAndMatchImagePack(fileEntries, [
      { spu: 'BGEAOY10T', name: '青山香氛蜡烛 260g(试用装)', isStandaloneKintsugi: false },
      { spu: 'BGENAP10T', name: '那不勒斯香氛蜡烛 260g(试用装)', isStandaloneKintsugi: false },
      { spu: 'ENCABL1T', name: '巴尔蒂斯线香(试用装)', isStandaloneKintsugi: false },
      { spu: 'ENCABL1', name: '巴尔蒂斯线香正装', isStandaloneKintsugi: false },
      { spu: 'MOUILLETTES_BOITE', name: '非卖品_试香纸(盒装)', isStandaloneKintsugi: false },
      { spu: 'PLTALX3-', name: '亚历山大椭圆大号餐盘', isStandaloneKintsugi: false },
      { spu: 'VSEARC1-FM', name: '非卖品-大号阿奇博尔德花瓶', isStandaloneKintsugi: false },
      { spu: 'EDPAL100T', name: '琥珀香水-100试用装', isStandaloneKintsugi: false },
      { spu: 'ORNVNS10T', name: '大号维纳斯半身像', isStandaloneKintsugi: false },
    ]);

    expect(res.matchedBySpu.get('BGEAOY10T')?.[0]?.fileName).toBe('BGEAOY10_TESTER.jpg');
    expect(res.matchedBySpu.get('BGENAP10T')?.[0]?.fileName).toBe('BGENAP1_TESTEUR.jpg');
    expect(res.matchedBySpu.get('ENCABL1T')?.[0]?.fileName).toBe('ENCABL1_T.jpg');
    // 试用装专属图绝不污染同款正装商品
    expect(res.matchedBySpu.has('ENCABL1')).toBe(false);
    expect(res.matchedBySpu.get('MOUILLETTES_BOITE')?.[0]?.fileName).toBe('MOUILLETTES_BOITE.jpg');
    expect(res.matchedBySpu.get('PLTALX3-')?.[0]?.fileName).toBe('PLTALX3.jpg');
    expect(res.matchedBySpu.get('VSEARC1-FM')?.[0]?.fileName).toBe('VSEARC1.png');
    // 显式试用装无专属试用图时，回退至同款正装图
    expect(res.matchedBySpu.get('EDPAL100T')?.[0]?.fileName).toBe('EDPAL100.jpg');
    // 非试用装的 T 尾缀陶瓷大号款绝不误匹配到普通小号款
    expect(res.matchedBySpu.has('ORNVNS10T')).toBe(false);
  });

  it('CAT-BUG-04: blocks allowZeroNorm cross-product image stealing when leading-zero distinct SPUs coexist', () => {
    // 场景 A：只有 ASPPGG1.jpg，ASPPGG01 缺图且两者并存于 catalog -> ASPPGG01 绝不可偷 ASPPGG1.jpg
    const res1 = indexAndMatchImagePack(
      [
        { relPath: 'ASPPGG1.jpg', size: 120_000, sourcePriority: 0, sourceLabel: 'pack_1' },
        { relPath: 'SOLO1.jpg', size: 110_000, sourcePriority: 0, sourceLabel: 'pack_1' },
      ],
      [
        { spu: 'ASPPGG1', name: 'Peggy 一号盘', isStandaloneKintsugi: false },
        { spu: 'ASPPGG01', name: 'Peggy 零一号迷你碟', isStandaloneKintsugi: false },
        { spu: 'SOLO01', name: '无并存冲突单款', isStandaloneKintsugi: false },
      ]
    );
    expect(res1.matchedBySpu.get('ASPPGG1')?.[0]?.fileName).toBe('ASPPGG1.jpg');
    expect(res1.matchedBySpu.has('ASPPGG01')).toBe(false);
    // SOLO1 不在 catalog 中，SOLO01 仍允许合法前导零回退
    expect(res1.matchedBySpu.get('SOLO01')?.[0]?.fileName).toBe('SOLO1.jpg');

    // 场景 B（反向）：只有 ASPPGG01.jpg，ASPPGG1 缺图且两者并存 -> ASPPGG1 绝不可反偷 ASPPGG01.jpg
    const res2 = indexAndMatchImagePack(
      [{ relPath: 'ASPPGG01.jpg', size: 120_000, sourcePriority: 0, sourceLabel: 'pack_1' }],
      [
        { spu: 'ASPPGG1', name: 'Peggy 一号盘', isStandaloneKintsugi: false },
        { spu: 'ASPPGG01', name: 'Peggy 零一号迷你碟', isStandaloneKintsugi: false },
      ]
    );
    expect(res2.matchedBySpu.get('ASPPGG01')?.[0]?.fileName).toBe('ASPPGG01.jpg');
    expect(res2.matchedBySpu.has('ASPPGG1')).toBe(false);
  });
});
