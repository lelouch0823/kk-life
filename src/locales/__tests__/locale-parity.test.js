import { describe, expect, it } from 'vitest';

import zhCN from '../zh-CN/index';
import enUS from '../en/index';

/**
 * 双语 key 结构对齐守卫：
 * zh-CN 与 en 的叶子 key 集合必须完全一致。此前完全靠人肉对齐，
 * 新增 key 漏写一侧会静默回退（en 缺 key 时显示中文），这里固化防线
 */
function flattenKeys(tree, prefix = '') {
  const keys = [];
  for (const [key, value] of Object.entries(tree || {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object') {
      keys.push(...flattenKeys(value, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

describe('locale key parity', () => {
  it('zh-CN 与 en 的叶子 key 集合完全一致', () => {
    const zh = flattenKeys(zhCN);
    const en = flattenKeys(enUS);
    const zhSet = new Set(zh);
    const enSet = new Set(en);

    const onlyInZh = zh.filter((key) => !enSet.has(key));
    const onlyInEn = en.filter((key) => !zhSet.has(key));

    expect(onlyInZh, '只在 zh-CN 存在的 key').toEqual([]);
    expect(onlyInEn, '只在 en 存在的 key').toEqual([]);
    expect(zh.length).toBe(en.length);
  });

  it('新增的审计/事件展示/币种模块双侧对齐', () => {
    for (const group of ['audit', 'eventDisplay', 'currency']) {
      const zh = flattenKeys(zhCN[group] ?? {}, group);
      const en = flattenKeys(enUS[group] ?? {}, group);
      expect(new Set(zh)).toEqual(new Set(en));
    }
  });
});
