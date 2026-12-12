/**
 * 官网独有 88 款 Astier de Villatte 新品的权威中文品名、二级分类与材质映射表，
 * 以及存量商品尺寸纠偏/保护白名单常量。
 */

export const NEW_CATEGORIES = [
  {
    id: 'cat_hd_christmas_ornament',
    name: '圣诞挂饰',
    parent_id: 'cat_homedecor',
    sort_order: 258,
  },
  {
    id: 'cat_ac_table_linen',
    name: '餐巾桌布',
    parent_id: 'cat_accessories',
    sort_order: 638,
  },
  {
    id: 'cat_ac_scarf',
    name: '丝巾方巾',
    parent_id: 'cat_accessories',
    sort_order: 640,
  },
];

// 15 件官网明确标错尺寸（缺 0 / 多 0 / 长宽错置 / 30ml 与 100ml 互换 / 补充装错标 60×60×60）
export const OFFICIAL_WRONG_DIMENSION_SKUS = new Set([
  'VSECTR1',
  'CPHALX2',
  'VSECMB1',
  'ASPBAC2',
  'VSEBLM0',
  'ASPJHN79',
  'PLTMRG5',
  'EDPAL100',
  'EDPAL30',
  'RCGGCH10',
  'RCGJRS10',
  'RCGMNT10',
  'RCGNAR10',
  'RCGRSH10',
  'RCGTNG10',
]);

// 2 件本地尺寸明确录入错误 -> 强制修正为官网正确 cm
export const LOCAL_WRONG_DIMENSION_FIXES = {
  PMGBSR200: '9 × 9 × 4.5 cm',
  ASCMRG1: '17.5 × 17.5 × 5.5 cm',
};

// 16 件真实尺寸差异 -> 保留本地 尺寸，额外写入 官网参考尺寸 供实物核对
export const REAL_DIMENSION_REVIEW_SKUS = new Set([
  'PLTCLB4',
  'PLTPRL4',
  'PLTADL5',
  'VSESMP21',
  'VSESMP21G',
  'ENCFNT1',
  'SPRANT1',
  'TSSCMB3',
  'TSSCLB01',
  'ASPJHN28',
  'PLTALX6',
  'CPBCQL4',
  'VSESTK12',
  'BTECQL2',
  'BTEJHN1',
  'ASPSMP4',
]);

// 10 件核心陶瓷价差复核清单（不自动调价，仅入审计报告）
export const CERAMIC_PRICE_OUTLIER_SKUS = new Set([
  'ASCNPT5',
  'ORNSTK4',
  'SSCCRS3',
  'BOLPGG01',
  'TSSEVA1',
  'SSCEVA0',
  'VSECLB23',
  'ASPEVA3',
  'SSCRIN6',
  'SSCEVA1',
]);

// 系列纠偏与细分统一规则
export const SERIES_EXACT_OVERRIDES = {
  VVBADR20: 'Adrien',
  VEUADR30: 'Adrien',
  VVRADR30: 'Adrien',
  VVRADR3: 'Adrien',
  CPHPAM1: 'Pim Pam Poum',
  SSCNTL0: 'Nathalie',
  TSSSRN510: 'Vu',
  TSSSRN520: 'Vu',
};

// John Derian Tea Party (12) & Chien et Chat (7) 细分统一
export const SERIES_SUBSET_MERGE_FROM = new Set(['John Derian', 'Chien', 'Chat']);
export const SERIES_SUBSET_MERGE_TARGET = new Set(['John Derian Tea Party', 'Chien et Chat']);

// 7 个多封面同 SKU 文具
export const MULTI_COVER_STATIONERY_SKUS = new Set([
  'AGENDA2027',
  'BLCMNG1',
  'BLCMNG2',
  'CRNADV4',
  'CRNMNG3',
  'CRNMNG4',
  'BLCWES1',
]);

// 2 件主上游码误标为 CNY 的实际 EUR 批发价 SKU（其余 22 件金缮孤品 *-JS* 不可乘汇率）
export const MISLABELED_CNY_AS_EUR_SKUS = new Set(['ORNSRN01', 'TSSSBR2']);

// 官网新品 88 件精确映射（每件均经人工核对品名、细类与材质）
export const NEW_PRODUCT_DEFS = {
  // Books (6)
  LVCE001: {
    name: '布鲁诺·穆纳里《意语词典增补》',
    category: '艺术画册',
    categoryId: 'cat_st_book',
    series: 'Bruno Munari',
    material: '法国 / 意大利艺术出版物 · 纸质装帧',
  },
  MGHF001: {
    name: '《Elle Decor Japan》第 183 期杂志',
    category: '艺术画册',
    categoryId: 'cat_st_book',
    series: 'Astier de Villatte',
    material: '艺术与家居设计期刊 · 纸质装帧',
  },
  LVHE002: {
    name: '《甘斯布：韦尔讷伊街 5 号之二》画册',
    category: '艺术画册',
    categoryId: 'cat_st_book',
    series: 'Astier de Villatte',
    material: '艺术摄影与历史画册 · 精装纸品',
  },
  MAVIEAPARIS4EN: {
    name: '《我的巴黎生活》英文第 4 版城市指南',
    category: '艺术画册',
    categoryId: 'cat_st_book',
    series: 'Ma Vie à Paris',
    material: '巴黎铅字活版印刷封面 · 织布精装指南',
  },
  LVAM001: {
    name: '《艾尔莎·佩雷蒂的意式室内空间》画册',
    category: '艺术画册',
    categoryId: 'cat_st_book',
    series: 'Astier de Villatte',
    material: '艺术摄影与室内设计画册 · 精装纸品',
  },
  LVIT003: {
    name: '查理·波特《艺术家穿什么》时尚专著',
    category: '艺术画册',
    categoryId: 'cat_st_book',
    series: 'Astier de Villatte',
    material: '艺术评论与摄影出版物 · 纸质装帧',
  },

  // Candles (1)
  BGEHNG10: {
    name: '香港香氛蜡烛 260g',
    category: '香氛蜡烛',
    categoryId: 'cat_fr_candle',
    series: 'Bougies',
    material: '天然植物蜡 · 托斯卡纳手工吹制玻璃杯',
  },

  // Perfume (5)
  EDPDLH10: {
    name: '德里香水 10ml 便携喷雾',
    category: '香水',
    categoryId: 'cat_pc_eau_de_parfum',
    series: 'Parfums',
    material: '法国调制淡香精 · 10ml 便携玻璃喷雾瓶',
  },
  EDC5C10: {
    name: '五款经典古龙水探索礼盒 (5×10ml)',
    category: '香氛礼盒',
    categoryId: 'cat_fr_gift_set',
    series: 'Colognes',
    material: '法国调制古龙水探索套装 · 礼盒装',
  },
  EDPAL10: {
    name: '琥珀香型香水 10ml 便携喷雾',
    category: '香水',
    categoryId: 'cat_pc_eau_de_parfum',
    series: 'Parfums',
    material: '法国调制淡香精 · 10ml 便携玻璃喷雾瓶',
  },
  EDPAR10: {
    name: '阿尔塔班香水 10ml 便携喷雾',
    category: '香水',
    categoryId: 'cat_pc_eau_de_parfum',
    series: 'Parfums',
    material: '法国调制淡香精 · 10ml 便携玻璃喷雾瓶',
  },
  EDPDB10: {
    name: '勒迪厄布鲁香水 10ml 便携喷雾',
    category: '香水',
    categoryId: 'cat_pc_eau_de_parfum',
    series: 'Parfums',
    material: '法国调制淡香精 · 10ml 便携玻璃喷雾瓶',
  },

  // Ceramics (18)
  LVMSBR1: {
    name: '索布雷陶瓷洗手盆',
    category: '家居家具',
    categoryId: 'cat_hd_furniture',
    series: 'Sobre',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  TSSSTP4: {
    name: '圣特罗佩马克杯 - 特里同',
    category: '马克杯',
    categoryId: 'cat_tw_mugs',
    series: 'Saint-Tropez',
    material: '巴黎手工黑陶 · 乳白釉与手工彩绘',
  },
  VSESTP04: {
    name: '小号圣特罗佩花瓶 - 特里同右侧像',
    category: '花瓶',
    categoryId: 'cat_hd_vase',
    series: 'Saint-Tropez',
    material: '巴黎手工黑陶 · 乳白釉与手工彩绘',
  },
  TSCCRS2: {
    name: '克雷苏斯大口水杯',
    category: '水杯',
    categoryId: 'cat_tw_water_glass',
    series: 'Crésus',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  TSSPTL4: {
    name: '大号佩图拉水杯',
    category: '水杯',
    categoryId: 'cat_tw_water_glass',
    series: 'Petulla',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  TSSCLB23: {
    name: '科尔伯特低矮印花茶杯',
    category: '茶杯',
    categoryId: 'cat_tw_tea_cup',
    series: 'Colbert',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  TSSMRG30: {
    name: '玛格丽特无柄茶杯',
    category: '茶杯',
    categoryId: 'cat_tw_tea_cup',
    series: 'Marguerite',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  TSSFLR1: {
    name: '小号花卉茶杯',
    category: '茶杯',
    categoryId: 'cat_tw_tea_cup',
    series: 'Fleurs',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  TSCSBR4: {
    name: '索布雷高足水杯',
    category: '水杯',
    categoryId: 'cat_tw_water_glass',
    series: 'Sobre',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  ASPGCH10: {
    name: '素面宏伟小屋甜品盘',
    category: '甜品盘',
    categoryId: 'cat_tw_dessert_plate',
    series: 'Grand Chalet',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  ASPGCH20: {
    name: '素面宏伟小屋餐盘',
    category: '餐盘',
    categoryId: 'cat_tw_dinner_plate',
    series: 'Grand Chalet',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  ASCGCH10: {
    name: '素面宏伟小屋汤盘',
    category: '汤盘',
    categoryId: 'cat_tw_soup_plate',
    series: 'Grand Chalet',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  ASPGCH30: {
    name: '素面大号宏伟小屋餐盘',
    category: '餐盘',
    categoryId: 'cat_tw_dinner_plate',
    series: 'Grand Chalet',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  ASPRVR3: {
    name: '大号里维埃拉餐盘',
    category: '餐盘',
    categoryId: 'cat_tw_dinner_plate',
    series: 'Rivière',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  SPRRGN2: {
    name: '小号摄政王汤盅',
    category: '汤盅',
    categoryId: 'cat_tw_tureen',
    series: 'Régence',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  CPBVCT1: {
    name: '小号维克多沙拉碗',
    category: '沙拉碗',
    categoryId: 'cat_tw_salad_bowl',
    series: 'Victor',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  CPBVCT2: {
    name: '维克多沙拉碗',
    category: '沙拉碗',
    categoryId: 'cat_tw_salad_bowl',
    series: 'Victor',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },
  SSCSBR2: {
    name: '索布雷高脚杯碟',
    category: '杯碟',
    categoryId: 'cat_tw_saucer',
    series: 'Sobre',
    material: '巴黎手工黑陶 · 经典乳白釉',
  },

  // Maison Glasses / Cutlery / Textiles (8)
  VVRADR40: {
    name: '阿德里安宽口葡萄酒杯',
    category: '高脚酒杯',
    categoryId: 'cat_tw_wine_glass',
    series: 'Adrien',
    material: '手工吹制无铅水晶玻璃',
  },
  VVRSMP2: {
    name: '大号简约葡萄酒杯',
    category: '高脚酒杯',
    categoryId: 'cat_tw_wine_glass',
    series: 'Simple',
    material: '手工吹制无铅水晶玻璃',
  },
  SETWE001: {
    name: 'Eichenlaub 乌木手柄刀叉勺套装',
    category: '刀叉勺',
    categoryId: 'cat_tw_cutlery',
    series: 'Eichenlaub',
    material: '德国手工锻造不锈钢 · 黑檀木手柄',
  },
  BDNMNGNR: {
    name: '黑红字母印花纯棉方巾',
    category: '丝巾方巾',
    categoryId: 'cat_ac_scarf',
    series: 'Monogramme',
    material: '100% 印度手工木版印花纯棉织物',
  },
  BDNMNGNB: {
    name: '黑白字母印花纯棉方巾',
    category: '丝巾方巾',
    categoryId: 'cat_ac_scarf',
    series: 'Monogramme',
    material: '100% 印度手工木版印花纯棉织物',
  },
  SRVSMB01: {
    name: 'S&B 圣诞装饰亚麻餐巾 (50×50cm)',
    category: '餐巾桌布',
    categoryId: 'cat_ac_table_linen',
    series: 'Nostalgie Christbaumschmuck',
    material: '100% 欧洲亚麻印花织物',
    fixedDimension: '50 × 50 cm',
  },
  NPPSMB01: {
    name: 'S&B 圣诞装饰亚麻桌布 (300×165cm)',
    category: '餐巾桌布',
    categoryId: 'cat_ac_table_linen',
    series: 'Nostalgie Christbaumschmuck',
    material: '100% 欧洲亚麻印花织物',
    fixedDimension: '300 × 165 cm',
  },
  NPPSMB02: {
    name: 'S&B 圣诞装饰亚麻桌布 (380×165cm)',
    category: '餐巾桌布',
    categoryId: 'cat_ac_table_linen',
    series: 'Nostalgie Christbaumschmuck',
    material: '100% 欧洲亚麻印花织物',
    fixedDimension: '380 × 165 cm',
  },

  // John Derian (6)
  CTJD01065: {
    name: 'John Derian 双生玫瑰明信片',
    category: '艺术贺卡',
    categoryId: 'cat_st_card',
    series: 'John Derian',
    material: '艺术典藏复刻厚卡纸',
  },
  CTJD01063: {
    name: 'John Derian 昆虫图鉴明信片',
    category: '艺术贺卡',
    categoryId: 'cat_st_card',
    series: 'John Derian',
    material: '艺术典藏复刻厚卡纸',
  },
  CTJD01051: {
    name: 'John Derian 豌豆荚明信片',
    category: '艺术贺卡',
    categoryId: 'cat_st_card',
    series: 'John Derian',
    material: '艺术典藏复刻厚卡纸',
  },
  CTJD01058: {
    name: 'John Derian 红海藻明信片',
    category: '艺术贺卡',
    categoryId: 'cat_st_card',
    series: 'John Derian',
    material: '艺术典藏复刻厚卡纸',
  },
  APJD02134: {
    name: 'John Derian 小号肉桂杜鹃花小碟',
    category: '小碟',
    categoryId: 'cat_tw_small_dish',
    series: 'John Derian',
    material: '巴黎手工黑陶 · 经典乳白釉与手工彩绘',
  },
  APJD02104: {
    name: 'John Derian 小号扁豆花叶小碟',
    category: '小碟',
    categoryId: 'cat_tw_small_dish',
    series: 'John Derian',
    material: '巴黎手工黑陶 · 经典乳白釉与手工彩绘',
  },

  // Christmas Ornaments (44)
  NOWK05019: {
    name: '圣诞玻璃挂饰 - 英国牧羊犬',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD14010: {
    name: '圣诞玻璃挂饰 - 双色圆形曲奇',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM05008MR: {
    name: '圣诞玻璃挂饰 - 项链小猫',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NONS19049: {
    name: '圣诞玻璃挂饰 - 双面奇趣脸谱',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM13011: {
    name: '圣诞玻璃挂饰 - 金色香槟酒瓶',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM17014: {
    name: '圣诞玻璃挂饰 - 巴黎圣母院',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIC11006: {
    name: '圣诞玻璃挂饰 - 红色番茄',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD25003: {
    name: '圣诞玻璃挂饰 - 梵高画笔',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD30001: {
    name: '圣诞玻璃挂饰 - 哑光银火箭',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIC26002: {
    name: '圣诞玻璃挂饰 - 红桃 A 扑克牌',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOCF16011: {
    name: '圣诞玻璃挂饰 - 酷炫调味酱瓶',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOCF11066: {
    name: '圣诞玻璃挂饰 - 底座香蕉簇',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM24024: {
    name: '圣诞玻璃挂饰 - 沐浴海绵',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM13009: {
    name: '圣诞玻璃挂饰 - 香槟酒瓶',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD11002: {
    name: '圣诞玻璃挂饰 - 双颗红樱桃',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOCF12040: {
    name: '圣诞玻璃挂饰 - 炸鸡块与烧烤蘸酱',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM12022: {
    name: '圣诞玻璃挂饰 - 可颂三明治',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM24025: {
    name: '圣诞玻璃挂饰 - 面膜护理片',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD13029: {
    name: '圣诞玻璃挂饰 - 金汤力鸡尾酒',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD18007: {
    name: '圣诞玻璃挂饰 - 金色小号',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD22002: {
    name: '圣诞玻璃挂饰 - 金色冠军奖杯',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIC05042: {
    name: '圣诞玻璃挂饰 - 幸运七星瓢虫',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM13017: {
    name: '圣诞玻璃挂饰 - 盒装鲜牛奶',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOMG00001: {
    name: '圣诞玻璃挂饰 - 迷你红色消防栓',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD24015: {
    name: '圣诞玻璃挂饰 - 彩色烤面包机',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD23001: {
    name: '圣诞玻璃挂饰 - 橙蓝菱格购物袋',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD13028: {
    name: '圣诞玻璃挂饰 - 橙汁气泡饮',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIC05082: {
    name: '圣诞玻璃挂饰 - 粉色小爪印',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOCF14070: {
    name: '圣诞玻璃挂饰 - 花生酱威化饼干',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOMG11025: {
    name: '圣诞玻璃挂饰 - 紫李子',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOCF13080: {
    name: '圣诞玻璃挂饰 - 气泡香槟狂欢瓶',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIC05039: {
    name: '圣诞玻璃挂饰 - 巴哥犬 Pugsie',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM12026: {
    name: '圣诞玻璃挂饰 - 意式饺子餐盘',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD11006: {
    name: '圣诞玻璃挂饰 - 红彩椒',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD13008: {
    name: '圣诞玻璃挂饰 - 红葡萄酒杯',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD13007: {
    name: '圣诞玻璃挂饰 - 桃红葡萄酒杯',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM15012: {
    name: '圣诞玻璃挂饰 - 意式萨拉米香肠',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD14021: {
    name: '圣诞玻璃挂饰 - 彩糖三明治蛋糕',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM05039: {
    name: '圣诞玻璃挂饰 - 大脚怪萨斯夸奇',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIM12023: {
    name: '圣诞玻璃挂饰 - 北非蛋料理盘',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOVD13027: {
    name: '圣诞玻璃挂饰 - 银金香槟酒瓶',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOWK12001: {
    name: '圣诞玻璃挂饰 - 煎牛排',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOIC11008: {
    name: '圣诞玻璃挂饰 - 糖霜草莓',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
  NOCF13056: {
    name: '圣诞玻璃挂饰 - 威士忌酒瓶',
    category: '圣诞挂饰',
    categoryId: 'cat_hd_christmas_ornament',
    series: 'Christmas Ornaments',
    material: '手工吹制玻璃 · 手绘彩漆与亮粉饰面',
  },
};

export function inferMaterialByCategory(categoryName) {
  const cat = String(categoryName || '').trim();
  if (cat === '刀叉勺') return '德国手工精钢 / 镀银餐具';
  if (cat === '高脚酒杯' || cat === '水杯') return '手工吹制无铅水晶玻璃 / 巴黎手工黑陶';
  if (cat === '笔记本' || cat === '艺术画册' || cat === '艺术贺卡') {
    return '巴黎铅字活版印刷（Letterpress）艺术纸品';
  }
  if (cat === '书写笔') return '定制书写文具';
  if (cat === '香氛橡皮') return '法国香氛橡胶';
  if (cat === '围裙' || cat === '茶巾' || cat === '包袋') return '100% 欧洲亚麻 / 重磅纯棉织物';
  if (cat === '香氛蜡烛') return '天然植物蜡 · 托斯卡纳手工吹制玻璃杯';
  if (cat === '项链') return '925 纯银 / 手工陶瓷吊坠';
  if (cat === '身体洗护' || cat === '家居清洁') return '法国植萃洁净洗护配方';
  return '巴黎手工黑陶 · 经典乳白釉';
}
