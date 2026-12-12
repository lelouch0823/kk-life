/**
 * 权威商品二级分类树拓扑与辅助展开纯逻辑工具（6+2 一级大类 -> 65+5 单一原子二级品类）。
 * 保持纯逻辑零运行时依赖，供前后端/仓储层共享分类展开、专柜物料隔离与分组筛选组装。
 */

export const AUTHORITATIVE_CATEGORY_TREE = Object.freeze([
  {
    id: 'cat_tableware',
    name: '餐桌器皿',
    sortOrder: 10,
    sellable: true,
    children: [
      { id: 'cat_tw_dinner_plate', name: '餐盘', sortOrder: 105 },
      { id: 'cat_tw_flat_plate', name: '平盘', sortOrder: 110 },
      { id: 'cat_tw_dessert_plate', name: '甜品盘', sortOrder: 115 },
      { id: 'cat_tw_soup_plate', name: '汤盘', sortOrder: 120 },
      { id: 'cat_tw_deep_plate', name: '深盘', sortOrder: 125 },
      { id: 'cat_tw_tray', name: '托盘', sortOrder: 130 },
      { id: 'cat_tw_serving_platter', name: '服务盘', sortOrder: 135 },
      { id: 'cat_tw_cutting_board', name: '砧板', sortOrder: 138 },
      { id: 'cat_tw_footed_plate', name: '高足盘', sortOrder: 140 },
      { id: 'cat_tw_cake_stand', name: '蛋糕架', sortOrder: 145 },
      { id: 'cat_tw_bowl', name: '餐碗', sortOrder: 150 },
      { id: 'cat_tw_salad_bowl', name: '沙拉碗', sortOrder: 155 },
      { id: 'cat_tw_small_dish', name: '小碟', sortOrder: 160 },
      { id: 'cat_tw_saucer', name: '杯碟', sortOrder: 165 },
      { id: 'cat_tw_tea_cup', name: '茶杯', sortOrder: 170 },
      { id: 'cat_tw_coffee_cup', name: '咖啡杯', sortOrder: 172 },
      { id: 'cat_tw_espresso_cup', name: '意式浓缩杯', sortOrder: 174 },
      { id: 'cat_tw_chocolate_cup', name: '巧克力杯', sortOrder: 176 },
      { id: 'cat_tw_mugs', name: '马克杯', sortOrder: 180 },
      { id: 'cat_tw_ring_cup', name: '指环杯', sortOrder: 185 },
      { id: 'cat_tw_water_glass', name: '水杯', sortOrder: 190 },
      { id: 'cat_tw_wine_glass', name: '高脚酒杯', sortOrder: 195 },
      { id: 'cat_tw_pitcher', name: '水壶', sortOrder: 200 },
      { id: 'cat_tw_teapot', name: '茶壶', sortOrder: 205 },
      { id: 'cat_tw_coffee_pot', name: '咖啡壶', sortOrder: 208 },
      { id: 'cat_tw_tureen', name: '汤盅', sortOrder: 210 },
      { id: 'cat_tw_sauce_boat', name: '酱汁船', sortOrder: 215 },
      { id: 'cat_tw_sugar_bowl', name: '糖罐', sortOrder: 220 },
      { id: 'cat_tw_egg_cup', name: '蛋杯', sortOrder: 225 },
      { id: 'cat_tw_chopstick_rest', name: '筷架', sortOrder: 230 },
      { id: 'cat_tw_table_acc', name: '餐桌配件', sortOrder: 235 },
      { id: 'cat_tw_cutlery', name: '刀叉勺', sortOrder: 290 },
    ],
  },
  {
    id: 'cat_homedecor',
    name: '家居陈设',
    sortOrder: 20,
    sellable: true,
    children: [
      { id: 'cat_hd_vase', name: '花瓶', sortOrder: 210 },
      { id: 'cat_hd_planter', name: '花盆', sortOrder: 215 },
      { id: 'cat_hd_lamp', name: '灯具', sortOrder: 220 },
      { id: 'cat_hd_candleholder', name: '烛台', sortOrder: 225 },
      { id: 'cat_hd_lampshade', name: '灯罩', sortOrder: 230 },
      { id: 'cat_hd_storage_box', name: '储物盒', sortOrder: 235 },
      { id: 'cat_hd_jar', name: '盖罐', sortOrder: 240 },
      { id: 'cat_hd_ashtray', name: '烟灰缸', sortOrder: 245 },
      { id: 'cat_hd_sculpture', name: '雕塑摆件', sortOrder: 250 },
      { id: 'cat_hd_wall_decor', name: '壁饰浮雕', sortOrder: 255 },
      { id: 'cat_hd_furniture', name: '家居家具', sortOrder: 260 },
      { id: 'cat_hd_kintsugi', name: '金缮孤品', sortOrder: 310 },
    ],
  },
  {
    id: 'cat_fragrance',
    name: '家居香氛',
    sortOrder: 30,
    sellable: true,
    children: [
      { id: 'cat_fr_candle', name: '香氛蜡烛', sortOrder: 310 },
      { id: 'cat_fr_candle_refill', name: '蜡烛补充装', sortOrder: 315 },
      { id: 'cat_fr_world_incense', name: '世界线香', sortOrder: 320 },
      { id: 'cat_fr_gift_set', name: '香氛礼盒', sortOrder: 325 },
      { id: 'cat_fr_incense_holder', name: '线香插', sortOrder: 330 },
      { id: 'cat_fr_censer', name: '香炉', sortOrder: 335 },
      { id: 'cat_fr_candle_acc', name: '蜡烛配件', sortOrder: 340 },
    ],
  },
  {
    id: 'cat_perfume_care',
    name: '香水洗护',
    sortOrder: 40,
    sellable: true,
    children: [
      { id: 'cat_pc_eau_de_parfum', name: '香水', sortOrder: 410 },
      { id: 'cat_pc_cologne', name: '古龙水', sortOrder: 415 },
      { id: 'cat_pc_body_care', name: '身体洗护', sortOrder: 420 },
      { id: 'cat_pc_soap_dish', name: '皂碟', sortOrder: 425 },
      { id: 'cat_pc_home_clean', name: '家居清洁', sortOrder: 450 },
    ],
  },
  {
    id: 'cat_stationery',
    name: '文具出版',
    sortOrder: 50,
    sellable: true,
    children: [
      { id: 'cat_st_notebook', name: '笔记本', sortOrder: 510 },
      { id: 'cat_st_card', name: '艺术贺卡', sortOrder: 520 },
      { id: 'cat_st_writing', name: '书写笔', sortOrder: 530 },
      { id: 'cat_st_eraser', name: '香氛橡皮', sortOrder: 535 },
      { id: 'cat_st_book', name: '艺术画册', sortOrder: 540 },
    ],
  },
  {
    id: 'cat_accessories',
    name: '配饰织物',
    sortOrder: 60,
    sellable: true,
    children: [
      { id: 'cat_ac_necklace', name: '项链', sortOrder: 610 },
      { id: 'cat_ac_bag', name: '包袋', sortOrder: 620 },
      { id: 'cat_ac_apron', name: '围裙', sortOrder: 630 },
      { id: 'cat_ac_tea_towel', name: '茶巾', sortOrder: 635 },
    ],
  },
  {
    id: 'cat_boutique_vm',
    name: '专柜物料与试用装',
    sortOrder: 70,
    sellable: false,
    children: [
      { id: 'cat_vm_testers', name: '香水与香氛试用装', sortOrder: 710 },
      { id: 'cat_vm_scenting', name: '闻香瓶与试香耗材', sortOrder: 720 },
      { id: 'cat_vm_props', name: '陈列道具与展示底座', sortOrder: 730 },
      { id: 'cat_vm_packaging', name: '礼品包装与客用物料', sortOrder: 740 },
    ],
  },
  {
    id: 'cat_dev_seed',
    name: '测试与待清理商品',
    sortOrder: 90,
    sellable: false,
    children: [{ id: 'cat_dev_local_seed', name: '本地开发演示商品', sortOrder: 910 }],
  },
]);

/**
 * 兼容 0112 迁移前的旧大类/复合分类书签 URL 或未迁移远端库查询的别名展开表
 */
export const LEGACY_CATEGORY_ALIASES = Object.freeze({
  餐瓷与餐桌器皿: ['cat_tableware'],
  花器与家居陈设: ['cat_homedecor'],
  家居香氛与香器: ['cat_fragrance'],
  香水与个人洗护: ['cat_perfume_care'],
  文具与艺术出版: ['cat_stationery'],
  配饰与织物包袋: ['cat_accessories'],
  平盘与甜品盘: ['cat_tw_dinner_plate', 'cat_tw_flat_plate', 'cat_tw_dessert_plate'],
  深盘与汤盘: ['cat_tw_soup_plate', 'cat_tw_deep_plate'],
  托盘与大号服务盘: ['cat_tw_tray', 'cat_tw_serving_platter', 'cat_tw_cutting_board'],
  高足盘与蛋糕架: ['cat_tw_footed_plate', 'cat_tw_cake_stand'],
  碗与沙拉碗: ['cat_tw_bowl', 'cat_tw_salad_bowl'],
  杯碟与小碟: ['cat_tw_small_dish', 'cat_tw_saucer'],
  咖啡杯与茶杯: ['cat_tw_tea_cup', 'cat_tw_coffee_cup', 'cat_tw_espresso_cup', 'cat_tw_chocolate_cup'],
  水杯与高脚酒杯: ['cat_tw_water_glass', 'cat_tw_wine_glass'],
  '茶壶、咖啡壶与水壶': ['cat_tw_pitcher', 'cat_tw_teapot', 'cat_tw_coffee_pot'],
  '汤盅、酱汁船与餐桌配件': [
    'cat_tw_tureen',
    'cat_tw_sauce_boat',
    'cat_tw_sugar_bowl',
    'cat_tw_egg_cup',
    'cat_tw_chopstick_rest',
    'cat_tw_table_acc',
  ],
  刀叉勺与金属餐具: ['cat_tw_cutlery'],
  花瓶与花器: ['cat_hd_vase', 'cat_hd_planter'],
  烛台与灯具照明: ['cat_hd_lamp', 'cat_hd_candleholder', 'cat_hd_lampshade'],
  '储物盒、盖罐与烟灰缸': ['cat_hd_storage_box', 'cat_hd_jar', 'cat_hd_ashtray'],
  '雕塑摆件、壁饰与家具': ['cat_hd_sculpture', 'cat_hd_wall_decor', 'cat_hd_furniture'],
  金缮艺术孤品: ['cat_hd_kintsugi'],
  香氛蜡烛与补充装: ['cat_fr_candle', 'cat_fr_candle_refill'],
  世界线香与香氛礼盒: ['cat_fr_world_incense', 'cat_fr_gift_set'],
  '香插、香炉与蜡烛配件': ['cat_fr_incense_holder', 'cat_fr_censer', 'cat_fr_candle_acc'],
  香水与古龙水: ['cat_pc_eau_de_parfum', 'cat_pc_cologne'],
  手部身体洗护与皂碟: ['cat_pc_body_care', 'cat_pc_soap_dish'],
  家居香氛清洁: ['cat_pc_home_clean'],
  笔记本与便签纸品: ['cat_st_notebook'],
  艺术贺卡与明信片: ['cat_st_card'],
  书写工具与桌面文具: ['cat_st_writing', 'cat_st_eraser'],
  艺术画册与品牌书刊: ['cat_st_book'],
  项链与首饰配饰: ['cat_ac_necklace'],
  托特包与收纳包袋: ['cat_ac_bag'],
  围裙与餐厨织物: ['cat_ac_apron', 'cat_ac_tea_towel'],
});

export const SELLABLE_CATEGORY_TREE = Object.freeze(
  AUTHORITATIVE_CATEGORY_TREE.filter((group) => group.sellable)
);

/**
 * 销售端「综合推荐」默认排序的一级大类权重（数值越大越靠前）：
 * - 瓷器类（餐桌器皿）权重最大
 * - 杂志文具类（文具出版）权重最小（低于其余所有在售与未归类商品）
 */
export const SALES_RECOMMENDED_MAJOR_WEIGHTS = Object.freeze({
  cat_tableware: 100,
  cat_homedecor: 80,
  cat_fragrance: 60,
  cat_perfume_care: 50,
  cat_accessories: 40,
  cat_stationery: 10,
});

export const SALES_RECOMMENDED_DEFAULT_WEIGHT = 30;

const MAJOR_ID_BY_CATEGORY_TOKEN = (() => {
  const map = new Map();
  for (const group of AUTHORITATIVE_CATEGORY_TREE) {
    map.set(group.id, group.id);
    map.set(group.name, group.id);
    for (const child of group.children || []) {
      map.set(child.id, group.id);
      map.set(child.name, group.id);
    }
  }
  for (const [aliasName, targets] of Object.entries(LEGACY_CATEGORY_ALIASES)) {
    for (const target of targets || []) {
      const resolvedMajor = map.get(target);
      if (resolvedMajor) {
        map.set(aliasName, resolvedMajor);
        break;
      }
    }
  }
  return map;
})();

/**
 * 按权重降序组织的销售端综合推荐分类桶（每桶含对应一级大类、所有原子子类及历史旧别名），
 * 供后端 SQL 参数化 json_each(?) 直接消费，零硬编码重复维护。
 */
export const SALES_RECOMMENDED_CATEGORY_TIERS = Object.freeze(
  Object.entries(SALES_RECOMMENDED_MAJOR_WEIGHTS)
    .sort(([, weightA], [, weightB]) => weightB - weightA)
    .map(([majorId, weight]) => {
      const tokens = [];
      for (const [token, mappedMajorId] of MAJOR_ID_BY_CATEGORY_TOKEN.entries()) {
        if (mappedMajorId === majorId) {
          tokens.push(token);
        }
      }
      return Object.freeze({
        majorId,
        weight,
        tokens: Object.freeze(tokens),
      });
    })
);

/**
 * 计算单个分类名或分类 ID 在销售端「综合推荐」排序中的权重（瓷器最大 100，杂志文具最小 10）。
 *
 * @param {string|null|undefined} categoryOrId
 * @returns {number}
 */
export function getSalesRecommendedCategoryWeight(categoryOrId) {
  const normalized = String(categoryOrId ?? '').trim();
  if (!normalized) return SALES_RECOMMENDED_DEFAULT_WEIGHT;

  const majorId = MAJOR_ID_BY_CATEGORY_TOKEN.get(normalized);
  if (majorId && Object.prototype.hasOwnProperty.call(SALES_RECOMMENDED_MAJOR_WEIGHTS, majorId)) {
    return SALES_RECOMMENDED_MAJOR_WEIGHTS[majorId];
  }

  if (normalized.includes('瓷')) {
    return SALES_RECOMMENDED_MAJOR_WEIGHTS.cat_tableware;
  }
  if (/杂志|文具|书刊|画册/.test(normalized)) {
    return SALES_RECOMMENDED_MAJOR_WEIGHTS.cat_stationery;
  }
  return SALES_RECOMMENDED_DEFAULT_WEIGHT;
}

const NON_SELLABLE_GROUPS = AUTHORITATIVE_CATEGORY_TREE.filter((group) => !group.sellable);

export const NON_SELLABLE_CATEGORY_IDS = Object.freeze([
  ...NON_SELLABLE_GROUPS.flatMap((group) => [group.id, ...group.children.map((c) => c.id)]),
  'cat_dev_cleanup',
]);

export const NON_SELLABLE_CATEGORY_NAMES = Object.freeze(
  NON_SELLABLE_GROUPS.flatMap((group) => [group.name, ...group.children.map((c) => c.name)])
);

const NON_SELLABLE_NAME_SET = new Set(NON_SELLABLE_CATEGORY_NAMES);
const NON_SELLABLE_ID_SET = new Set(NON_SELLABLE_CATEGORY_IDS);

export function isNonSellableBoutiqueCategory(categoryOrId) {
  const normalized = String(categoryOrId ?? '').trim();
  if (!normalized) return false;
  return NON_SELLABLE_NAME_SET.has(normalized) || NON_SELLABLE_ID_SET.has(normalized);
}

/**
 * 基于静态权威分类树展开输入的分类名或分类 ID（一级大类自动展开为自身 + 全部子细类的 names 与 ids；
 * 同步向后兼容 0112 迁移前的旧复合分类名书签展开）。
 *
 * @param {string[]} rawTokens
 * @returns {{ names: string[], ids: string[], recognized: boolean }}
 */
export function expandStaticCategoryTokens(rawTokens = []) {
  const names = new Set();
  const ids = new Set();
  let recognized = false;

  const expandedInputs = [];
  for (const raw of rawTokens) {
    const token = String(raw ?? '').trim();
    if (!token) continue;
    expandedInputs.push(token);
    const aliasTargets = LEGACY_CATEGORY_ALIASES[token];
    if (Array.isArray(aliasTargets)) {
      recognized = true;
      names.add(token);
      for (const target of aliasTargets) {
        expandedInputs.push(target);
      }
    }
  }

  for (const token of expandedInputs) {
    let matched = false;
    for (const group of AUTHORITATIVE_CATEGORY_TREE) {
      if (token === group.id || token === group.name) {
        matched = true;
        recognized = true;
        ids.add(group.id);
        names.add(group.name);
        for (const child of group.children) {
          ids.add(child.id);
          names.add(child.name);
        }
        break;
      }
      const childHit = group.children.find((c) => token === c.id || token === c.name);
      if (childHit) {
        matched = true;
        recognized = true;
        ids.add(childHit.id);
        names.add(childHit.name);
        break;
      }
    }

    if (!matched) {
      names.add(token);
    }
  }

  return {
    names: [...names],
    ids: [...ids],
    recognized,
  };
}

/**
 * 根据搜索关键词模糊匹配在售一级大类或原子二级品类，返回命中的细类/大类名称与 ID 列表（供搜索关键词展开品类与 product_categories 关联匹配）。
 * 仅在关键词长度 >= 2 时启用，避免单字过宽匹配噪音。
 *
 * @param {string} rawKeyword
 * @returns {{ names: string[], ids: string[] }}
 */
export function matchSellableCategoriesByKeyword(rawKeyword = '') {
  const q = String(rawKeyword ?? '').trim().toLowerCase();
  if (q.length < 2) return { names: [], ids: [] };
  const names = new Set();
  const ids = new Set();
  for (const group of SELLABLE_CATEGORY_TREE) {
    if (group.name.toLowerCase().includes(q)) {
      names.add(group.name);
      ids.add(group.id);
      for (const child of group.children) {
        names.add(child.name);
        ids.add(child.id);
      }
      continue;
    }
    for (const child of group.children) {
      if (child.name.toLowerCase().includes(q)) {
        names.add(child.name);
        ids.add(child.id);
      }
    }
  }
  return { names: [...names], ids: [...ids] };
}

/**
 * 根据搜索关键词模糊匹配在售一级大类或原子二级品类，返回命中的细类/大类名称列表。
 *
 * @param {string} rawKeyword
 * @returns {string[]}
 */
export function matchSellableCategoryNamesByKeyword(rawKeyword = '') {
  return matchSellableCategoriesByKeyword(rawKeyword).names;
}
