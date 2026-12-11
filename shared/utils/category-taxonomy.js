/**
 * 权威商品二级分类树拓扑与辅助展开纯逻辑工具（7+1 一级大类 -> 34+1 二级细类）。
 * 保持纯逻辑零运行时依赖，供前后端/仓储层共享分类展开、专柜物料隔离与分组筛选组装。
 */

export const AUTHORITATIVE_CATEGORY_TREE = Object.freeze([
  {
    id: 'cat_tableware',
    name: '餐瓷与餐桌器皿',
    sortOrder: 10,
    sellable: true,
    children: [
      { id: 'cat_tw_flat_plates', name: '平盘与甜品盘', sortOrder: 110 },
      { id: 'cat_tw_deep_plates', name: '深盘与汤盘', sortOrder: 120 },
      { id: 'cat_tw_platters', name: '托盘与大号服务盘', sortOrder: 130 },
      { id: 'cat_tw_stands', name: '高足盘与蛋糕架', sortOrder: 140 },
      { id: 'cat_tw_bowls', name: '碗与沙拉碗', sortOrder: 150 },
      { id: 'cat_tw_saucers', name: '杯碟与小碟', sortOrder: 160 },
      { id: 'cat_tw_cups', name: '咖啡杯与茶杯', sortOrder: 170 },
      { id: 'cat_tw_mugs', name: '马克杯', sortOrder: 180 },
      { id: 'cat_tw_tumblers_stemware', name: '水杯与高脚酒杯', sortOrder: 190 },
      { id: 'cat_tw_pots_pitchers', name: '茶壶、咖啡壶与水壶', sortOrder: 200 },
      { id: 'cat_tw_tureens_acc', name: '汤盅、酱汁船与餐桌配件', sortOrder: 210 },
      { id: 'cat_tw_cutlery', name: '刀叉勺与金属餐具', sortOrder: 220 },
    ],
  },
  {
    id: 'cat_homedecor',
    name: '花器与家居陈设',
    sortOrder: 20,
    sellable: true,
    children: [
      { id: 'cat_hd_vases', name: '花瓶与花器', sortOrder: 210 },
      { id: 'cat_hd_lighting', name: '烛台与灯具照明', sortOrder: 220 },
      { id: 'cat_hd_boxes', name: '储物盒、盖罐与烟灰缸', sortOrder: 230 },
      { id: 'cat_hd_sculptures', name: '雕塑摆件、壁饰与家具', sortOrder: 240 },
      { id: 'cat_hd_kintsugi', name: '金缮艺术孤品', sortOrder: 250 },
    ],
  },
  {
    id: 'cat_fragrance',
    name: '家居香氛与香器',
    sortOrder: 30,
    sellable: true,
    children: [
      { id: 'cat_fr_candles', name: '香氛蜡烛与补充装', sortOrder: 310 },
      { id: 'cat_fr_incense', name: '世界线香与香氛礼盒', sortOrder: 320 },
      { id: 'cat_fr_holders_acc', name: '香插、香炉与蜡烛配件', sortOrder: 330 },
    ],
  },
  {
    id: 'cat_perfume_care',
    name: '香水与个人洗护',
    sortOrder: 40,
    sellable: true,
    children: [
      { id: 'cat_pc_perfume', name: '香水与古龙水', sortOrder: 410 },
      { id: 'cat_pc_body_bath', name: '手部身体洗护与皂碟', sortOrder: 420 },
      { id: 'cat_pc_home_clean', name: '家居香氛清洁', sortOrder: 430 },
    ],
  },
  {
    id: 'cat_stationery',
    name: '文具与艺术出版',
    sortOrder: 50,
    sellable: true,
    children: [
      { id: 'cat_st_notebooks', name: '笔记本与便签纸品', sortOrder: 510 },
      { id: 'cat_st_cards', name: '艺术贺卡与明信片', sortOrder: 520 },
      { id: 'cat_st_writing', name: '书写工具与桌面文具', sortOrder: 530 },
      { id: 'cat_st_books', name: '艺术画册与品牌书刊', sortOrder: 540 },
    ],
  },
  {
    id: 'cat_accessories',
    name: '配饰与织物包袋',
    sortOrder: 60,
    sellable: true,
    children: [
      { id: 'cat_ac_jewelry', name: '项链与首饰配饰', sortOrder: 610 },
      { id: 'cat_ac_bags', name: '托特包与收纳包袋', sortOrder: 620 },
      { id: 'cat_ac_textiles', name: '围裙与餐厨织物', sortOrder: 630 },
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

export const SELLABLE_CATEGORY_TREE = Object.freeze(
  AUTHORITATIVE_CATEGORY_TREE.filter((group) => group.sellable)
);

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
 * 基于静态权威分类树展开输入的分类名或分类 ID（一级大类自动展开为自身 + 全部子细类的 names 与 ids）。
 *
 * @param {string[]} rawTokens
 * @returns {{ names: string[], ids: string[], recognized: boolean }}
 */
export function expandStaticCategoryTokens(rawTokens = []) {
  const names = new Set();
  const ids = new Set();
  let recognized = false;

  for (const raw of rawTokens) {
    const token = String(raw ?? '').trim();
    if (!token) continue;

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
 * 根据搜索关键词模糊匹配在售一级大类或二级细类，返回命中的细类/大类名称与 ID 列表（供搜索关键词展开品类与 product_categories 关联匹配）。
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
 * 根据搜索关键词模糊匹配在售一级大类或二级细类，返回命中的细类/大类名称列表。
 *
 * @param {string} rawKeyword
 * @returns {string[]}
 */
export function matchSellableCategoryNamesByKeyword(rawKeyword = '') {
  return matchSellableCategoriesByKeyword(rawKeyword).names;
}
