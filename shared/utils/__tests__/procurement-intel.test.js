import { describe, expect, it } from 'vitest';
import {
  normalizeProvenanceUrl,
  buildAllowedSourceUrlSet,
  buildProcurementIntelCacheKey,
  validateIntelProvenance,
} from '../procurement-intel.js';

describe('normalizeProvenanceUrl', () => {
  it('normalizes case, default port, trailing slash and hash while rejecting unsafe schemes/userinfo', () => {
    expect(normalizeProvenanceUrl('HTTPS://Example.COM:443/sale?a=1#top')).toBe(
      'https://example.com/sale?a=1'
    );
    expect(normalizeProvenanceUrl('https://example.com')).toBe(
      normalizeProvenanceUrl('https://example.com/')
    );
    expect(normalizeProvenanceUrl('http://example.com:80')).toBe('http://example.com/');
    expect(normalizeProvenanceUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeProvenanceUrl('ftp://example.com/file')).toBeNull();
    expect(normalizeProvenanceUrl('https://user:pw@example.com/')).toBeNull();
    expect(normalizeProvenanceUrl('https://example.com/bad path')).toBeNull();
    expect(normalizeProvenanceUrl('')).toBeNull();
  });
});

describe('validateIntelProvenance anti-hallucination hard check', () => {
  const fetchedUrls = ['https://brand-fr.example.com/new', 'https://brand-jp.example.co.jp/item/1'];
  const sourceNameByUrl = {
    'https://brand-fr.example.com/new': '品牌法国官网',
    'https://brand-jp.example.co.jp/item/1': '品牌日本官网',
  };
  const sourceLanguageByUrl = {
    'https://brand-fr.example.com/new': 'fr',
    'https://brand-jp.example.co.jp/item/1': 'ja',
  };

  it('keeps only conclusions whose sourceUrl belongs to real fetched URLs, and overrides sourceName/language from code', () => {
    const llmRaw = [
      {
        title: '春季新品主推',
        summary: '法国官网上架春季主推外套',
        signalType: 'new_arrival',
        priceText: '€890',
        discountText: null,
        originalQuote: 'Nouvelle collection printemps',
        sourceUrl: 'https://brand-fr.example.com/new',
        sourceName: 'LLM编造的来源名',
        language: 'zh',
      },
      {
        title: '日本站限时折扣',
        summary: '日本官网部分尺码享 20% 折扣',
        signalType: 'promotion',
        discountText: '20% OFF',
        // LLM 末尾多加了锚点 hash 仍应归一命中真实抓取 URL，且 sourceUrl 回写真实 URL
        sourceUrl: 'https://brand-jp.example.co.jp/item/1#sale',
        language: 'ja',
      },
      // 以下全部为必须被拦截的幻觉/无溯源项：
      {
        title: '同域未抓取子页面',
        summary: '编造路径',
        sourceUrl: 'https://brand-fr.example.com/not-fetched',
      },
      {
        title: '相似伪装域名',
        summary: '伪造域名',
        sourceUrl: 'https://brand-fr.example.com.evil.com/new',
      },
      {
        title: '未抓取子域',
        summary: '伪造子域',
        sourceUrl: 'https://sub.brand-fr.example.com/new',
      },
      { title: '恶意脚本协议', summary: 'xss', sourceUrl: 'javascript:alert(1)' },
      { title: '内网地址伪装', summary: 'ssrf', sourceUrl: 'http://127.0.0.1/admin' },
      { title: '缺少链接', summary: '没有 sourceUrl' },
      { title: '', summary: '缺标题', sourceUrl: 'https://brand-fr.example.com/new' },
      { title: '有标题缺摘要', summary: '', sourceUrl: 'https://brand-fr.example.com/new' },
    ];

    const res = validateIntelProvenance(llmRaw, fetchedUrls, {
      sourceNameByUrl,
      sourceLanguageByUrl,
      fallbackLanguage: 'en',
    });

    expect(res.invalidPayload).toBe(false);
    expect(res.items).toHaveLength(2);
    expect(res.droppedCount).toBe(8);
    expect(res.droppedReasons.UNVERIFIED_SOURCE_URL).toBe(4);
    expect(res.droppedReasons.INVALID_SOURCE_URL).toBe(1); // javascript: 协议规范化直接判非法
    expect(res.droppedReasons.MISSING_SOURCE_URL).toBe(1);
    expect(res.droppedReasons.MISSING_TITLE).toBe(1);
    expect(res.droppedReasons.MISSING_SUMMARY).toBe(1);
    expect(res.droppedReasons.INVALID_ITEM_SHAPE || 0).toBe(0);

    // sourceName 与 language 强制来自代码映射，LLM 自述被忽略
    expect(res.items[0].sourceName).toBe('品牌法国官网');
    expect(res.items[0].language).toBe('fr');
    expect(res.items[0].sourceUrl).toBe('https://brand-fr.example.com/new');
    expect(res.items[1].sourceUrl).toBe('https://brand-jp.example.co.jp/item/1');
    expect(res.items[1].sourceName).toBe('品牌日本官网');
    expect(res.items[1].language).toBe('ja');
  });

  it('maps unknown signalType to other and handles non-array payload safely', () => {
    const res = validateIntelProvenance(
      [
        {
          title: '正常标题',
          summary: '正常摘要',
          signalType: 'fake_signal',
          sourceUrl: fetchedUrls[0],
        },
      ],
      buildAllowedSourceUrlSet(fetchedUrls),
      { sourceNameByUrl, sourceLanguageByUrl }
    );
    expect(res.items[0].signalType).toBe('other');

    const bad = validateIntelProvenance('not json array', fetchedUrls, {});
    expect(bad.invalidPayload).toBe(true);
    expect(bad.items).toEqual([]);
    expect(bad.droppedCount).toBe(1);
    expect(bad.droppedReasons.INVALID_LLM_PAYLOAD).toBe(1);
  });

  it('falls back to single &amp; entity decode only after direct miss and only when whitelist matches', () => {
    const allowed = ['https://brand.example.com/item?a=1&b=2'];
    const res = validateIntelProvenance(
      [
        {
          title: '含实体转义链接',
          summary: '模型复制了 XML 属性中的 &amp;',
          sourceUrl: 'https://brand.example.com/item?a=1&amp;b=2',
        },
      ],
      allowed,
      { sourceNameByUrl: { 'https://brand.example.com/item?a=1&b=2': '品牌站' }, sourceLanguageByUrl: { 'https://brand.example.com/item?a=1&b=2': 'fr' } }
    );
    expect(res.items).toHaveLength(1);
    expect(res.droppedCount).toBe(0);
    expect(res.items[0].sourceUrl).toBe('https://brand.example.com/item?a=1&b=2');
    expect(res.items[0].sourceName).toBe('品牌站');
    expect(res.items[0].language).toBe('fr');

    // 伪造域名、非白名单查询参数在实体回退后仍必须丢弃
    const bad = validateIntelProvenance(
      [
        { title: '伪域名', summary: 'x', sourceUrl: 'https://evil.example.com/item?a=1&amp;b=2' },
        { title: '伪参数', summary: 'x', sourceUrl: 'https://brand.example.com/item?a=1&amp;b=999' },
      ],
      allowed
    );
    expect(bad.items).toHaveLength(0);
    expect(bad.droppedCount).toBe(2);
    expect(bad.droppedReasons.UNVERIFIED_SOURCE_URL).toBe(2);
  });

  it('builds deterministic KV cache keys and URL sets', () => {
    const set = buildAllowedSourceUrlSet(['https://A.com/x#y', 'javascript:1', 'invalid']);
    expect(set.size).toBe(1);
    expect(set.has('https://a.com/x')).toBe(true);

    expect(
      buildProcurementIntelCacheKey({ productId: 'p1', variantId: 'v1', sourceHash: 'abc' })
    ).toBe('procure:advice:intel:v1:p1:v1:abc');
  });

  it('verifies originalQuote against pageTextByUrl with whitespace folding and Map-safe lookup', () => {
    const normKey = normalizeProvenanceUrl('HTTPS://Brand-Fr.Example.com/new#top');
    const pageTextByUrl = new Map([[normKey, 'Nouvelle\n   collection  printemps   chez nous']]);
    const raw = [
      {
        title: '匹配引用',
        summary: '匹配',
        sourceUrl: fetchedUrls[0],
        originalQuote: 'Nouvelle collection printemps',
      },
      {
        title: '编造引用',
        summary: '引用不在正文',
        sourceUrl: fetchedUrls[0],
        originalQuote: 'quote that never existed on the fetched page',
      },
    ];
    const res = validateIntelProvenance(raw, fetchedUrls, {
      sourceNameByUrl,
      pageTextByUrl,
    });
    expect(res.items).toHaveLength(2);
    expect(res.items[0].originalQuote).toBe('Nouvelle collection printemps');
    expect(res.items[1].originalQuote).toBeNull();
    expect(res.quoteDroppedCount).toBe(1);
    expect(res.droppedCount).toBe(0);

    // 不传 pageTextByUrl（如 KV 缓存复核）保持原行为，保留引用
    const cachedCheck = validateIntelProvenance(res.items, fetchedUrls, { sourceNameByUrl });
    expect(cachedCheck.items[0].originalQuote).toBe('Nouvelle collection printemps');
    expect(cachedCheck.items[1].originalQuote).toBeNull();

    // 普通对象键 + __proto__ 原型键安全处理
    const objMap = Object.create(null);
    objMap[normKey] = 'Nouvelle collection printemps';
    objMap.__proto__ = 'poison';
    const objRes = validateIntelProvenance([raw[0]], fetchedUrls, { pageTextByUrl: objMap });
    expect(objRes.items[0].originalQuote).toBe('Nouvelle collection printemps');
  });
});

describe('normalizeProvenanceUrl WHATWG 对齐与幂等', () => {
  it('normalizes non-ASCII paths, dot segments, leading-zero ports and matches WHATWG-equivalent forms', () => {
    const pairs = [
      ['https://example.com/コート', 'https://example.com/%E3%82%B3%E3%83%BC%E3%83%88'],
      ['https://example.com/a/../b', 'https://example.com/b'],
      ['https://Example.COM:0443/x', 'https://example.com/x'],
      ['http://example.com:080/a/./b', 'http://example.com/a/b'],
      ['https://trusted.com\\@evil.com/x', 'https://trusted.com/@evil.com/x'],
      ['https://example.com?q=%e3%82%b3', 'https://example.com/?q=%E3%82%B3'],
    ];
    for (const [raw, whatwgSerialized] of pairs) {
      const normRaw = normalizeProvenanceUrl(raw);
      expect(normRaw).toBe(normalizeProvenanceUrl(whatwgSerialized));
      expect(normalizeProvenanceUrl(normRaw)).toBe(normRaw);
    }
  });

  it('still rejects userinfo, invalid ports, whitespace hosts and non-http(s) schemes', () => {
    for (const bad of [
      'https://user:pw@example.com/x',
      'https://user@example.com:0443/x',
      'https://example.com:99999/x',
      'https://example.com:abc/x',
      'javascript:alert(1)',
      'https://exa mple.com/x',
    ]) {
      expect(normalizeProvenanceUrl(bad)).toBeNull();
    }
  });
});
