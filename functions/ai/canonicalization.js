const TERM_GROUPS = [
  { canonical: 'variant', aliases: ['商品规格', '款式规格', '规格', '变体'] },
  { canonical: 'salesperson', aliases: ['业务员', '销售员', '导购'] },
  { canonical: 'purchase_order', aliases: ['备货单', '补货单', '采购单'] },
];

const CREATE_PREFIXES = ['创建', '新建', '新增', '添加', '帮我建', '帮我新增', '帮我创建'];

/** 咨询、问句、教程类表达：禁止误触发写操作 Action 状态机 */
const CONSULTATIVE_OR_QUESTION_PATTERN =
  /(?:怎么|如何|怎样|怎樣|能否|能不能|可以吗|可以嗎|吗[？?]?$|嗎[？?]?$|[？?]$|是什么|是什麼|为什么|為什麼|教程|步骤|步驟|流程|说明|說明|介绍一下|解释一下)/;

const ENTITY_CREATE_MAP = [
  {
    entityType: 'salesperson',
    actionType: 'create_salesperson',
    aliases: ['业务员', '销售员', '导购', '销售账号'],
  },
  {
    entityType: 'customer',
    actionType: 'create_customer',
    aliases: ['客户', '客户档案', '联系人'],
  },
  { entityType: 'order', actionType: 'create_order', aliases: ['订单', '预订单', '建单'] },
  {
    entityType: 'product',
    actionType: 'create_product',
    aliases: ['商品', '产品', '新款', '款式'],
  },
  {
    entityType: 'purchase_order',
    actionType: 'create_purchase_order',
    aliases: ['采购单', '备货单', '补货单'],
  },
];

function includesAny(text, candidates = []) {
  return candidates.some((candidate) => text.includes(candidate));
}

export function canonicalizeBusinessText(text = '') {
  const source = String(text || '').trim();
  const matches = [];

  for (const group of TERM_GROUPS) {
    const alias = [...group.aliases]
      .sort((a, b) => b.length - a.length)
      .find((candidate) => source.includes(candidate));

    if (alias) {
      matches.push({
        canonical: group.canonical,
        alias,
      });
    }
  }

  return {
    text: source,
    normalizedTerms: [...new Set(matches.map((item) => item.canonical))],
    matches,
  };
}

/**
 * 复合「先查/搜索/对比 ... 再/然后/之后 ... 创建/生成」指令：
 * 交由 LLM 先调只读工具收集真实数据再调 propose_* 提案工具，避免前缀正则提前截胡导致空槽位草稿。
 */
const COMPOUND_QUERY_THEN_CREATE_PATTERN =
  /(?:先|查询|查一下|查查|搜索|检索|看看|列出|统计|对比|缺货|库存|应收)[\s\S]{0,80}?(?:再|然后|之后|随后|接着)[\s\S]{0,20}?(?:创建|新建|新增|添加|生成|开一|开份|开张|建)/;

export function isCompoundQueryThenCreateIntent(text = '') {
  return COMPOUND_QUERY_THEN_CREATE_PATTERN.test(String(text || '').trim());
}

export function detectCreateIntent(text = '') {
  const source = String(text || '').trim();
  if (!source) return null;
  if (CONSULTATIVE_OR_QUESTION_PATTERN.test(source)) return null;
  if (isCompoundQueryThenCreateIntent(source)) return null;
  if (!includesAny(source, CREATE_PREFIXES)) return null;

  let bestMatch = null;
  for (const item of ENTITY_CREATE_MAP) {
    for (const alias of item.aliases) {
      if (!source.includes(alias)) continue;
      if (!bestMatch || alias.length > bestMatch.alias.length) {
        bestMatch = { item, alias };
      }
    }
  }
  if (!bestMatch) return null;

  return {
    entityType: bestMatch.item.entityType,
    actionType: bestMatch.item.actionType,
    text: source,
  };
}
