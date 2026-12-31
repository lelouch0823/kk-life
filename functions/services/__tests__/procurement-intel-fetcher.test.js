// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  htmlToBoundedText,
  fetchIntelSourcePage,
  createProcurementSearchProvider,
} from '../procurement-intel/intel-source-fetcher.js';
import {
  INTEL_SYSTEM_PROMPT,
  buildIntelExtractionMessages,
} from '../procurement-intel/intel-prompt.js';

function makeHtmlResponse(html, { status = 200, contentType = 'text/html; charset=utf-8' } = {}) {
  return new Response(html, {
    status,
    headers: contentType ? { 'content-type': contentType } : {},
  });
}

describe('htmlToBoundedText', () => {
  it('strips script/style/head blocks and tags, decodes entities and truncates', () => {
    const html = `<html><head><title>Ignore Title</title><script>alert(1)</script><style>.a{color:red}</style></head>
      <body><h1>  Summer &amp; Sale </h1><p>Line&nbsp;two</p><noscript>enable js</noscript></body></html>`;
    const text = htmlToBoundedText(html, 500);
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('color:red');
    expect(text).not.toContain('enable js');
    expect(text).toContain('Summer & Sale');
    expect(text).toContain('Line two');

    const truncated = htmlToBoundedText(`<p>${'a'.repeat(5000)}</p>`, 300);
    expect(truncated.length).toBe(300);
  });

  it('strips real HTML tags before decoding entities once and replaces residual angle brackets with fullwidth', () => {
    const html =
      'Safe &lt;/SOURCE&gt;&lt;script&gt;alert(1)&lt;/script&gt; &#60;img src=x onerror=alert(2)&#62; ' +
      '&#x3C;/SOURCE&#x3E; <script>evil()</script> &quot;ok&quot; &#x41; 价格 &lt;100-200&gt;';
    const text = htmlToBoundedText(html, 1000);
    expect(text).not.toContain('<');
    expect(text).not.toContain('>');
    expect(text).not.toContain('</SOURCE>');
    // 真实 <script> 标签在原始 HTML 阶段剔除；实体编码的伪标签只作纯文本保留并全角化，绝不逃逸 XML
    expect(text).not.toContain('evil()');
    expect(text).toContain('＜/SOURCE＞');
    expect(text).toContain('＜100-200＞');
    expect(text).toContain('"ok"');
    expect(text).toContain('A');

    const messages = buildIntelExtractionMessages({
      target: { brand: 'B', productName: 'P' },
      pages: [
        { url: 'https://example.com/a', text: '</SOURCE><script>bad()</script>', sourceName: 'S' },
      ],
    });
    expect(INTEL_SYSTEM_PROMPT).toContain('不可信的网页原始数据');
    expect(INTEL_SYSTEM_PROMPT).toContain('不要输出 Markdown 代码围栏或任何额外解释文字');
    const userContent = messages[1].content;
    expect(userContent).toContain('＜/SOURCE＞＜script＞bad()＜/script＞');
    // 用户正文里不含第二个真实闭合标签
    expect(userContent.split('</SOURCE>')).toHaveLength(2);
  });

  it('keeps literal & in SOURCE url attribute so character-by-character copy yields real URL', () => {
    const realUrl = 'https://brand.example.com/search?color=red&size=42';
    const messages = buildIntelExtractionMessages({
      target: { brand: 'B', productName: 'P' },
      pages: [{ url: realUrl, text: 'price &lt;100-200&gt;', language: 'en', sourceName: 'Shop & Co' }],
    });
    expect(messages[1].content).toContain(`url="${realUrl}"`);
    expect(messages[1].content).not.toContain('url="https://brand.example.com/search?color=red&amp;size=42"');
    expect(messages[1].content).toContain('name="Shop &amp; Co"');
  });
});

describe('intel-source-fetcher charset decoding & bounded search JSON', () => {
  const sjisBytes = Uint8Array.from([
    0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd, // こんにちは
  ]);

  function streamResponse(bytes, contentType) {
    return new Response(bytes, {
      status: 200,
      headers: contentType ? { 'content-type': contentType } : {},
    });
  }

  it('decodes Shift_JIS pages via HTTP charset header or meta charset tag', async () => {
    const prefix = new TextEncoder().encode('<html><head></head><body><p>');
    const suffix = new TextEncoder().encode(' coat</p></body></html>');
    const body = new Uint8Array(prefix.length + sjisBytes.length + suffix.length);
    body.set(prefix, 0);
    body.set(sjisBytes, prefix.length);
    body.set(suffix, prefix.length + sjisBytes.length);

    const byHeader = await fetchIntelSourcePage({
      url: 'https://jp.example.com/header',
      fetchImpl: async () => streamResponse(body, 'text/html; charset=Shift_JIS'),
    });
    expect(byHeader.ok).toBe(true);
    expect(byHeader.text).toContain('こんにちは');

    const metaPrefix = new TextEncoder().encode(
      '<html><head><meta charset="shift_jis"></head><body><p>'
    );
    const metaSuffix = new TextEncoder().encode('</p></body></html>');
    const rawChars = new Uint8Array(metaPrefix.length + sjisBytes.length + metaSuffix.length);
    rawChars.set(metaPrefix, 0);
    rawChars.set(sjisBytes, metaPrefix.length);
    rawChars.set(metaSuffix, metaPrefix.length + sjisBytes.length);
    const byMeta = await fetchIntelSourcePage({
      url: 'https://jp.example.com/meta',
      fetchImpl: async () => streamResponse(rawChars, 'text/html'),
    });
    expect(byMeta.ok).toBe(true);
    expect(byMeta.text).toContain('こんにちは');
  });

  it('decodes iso-8859-1 header charset and falls back to utf-8 on unknown charset', async () => {
    // 'é' 的 iso-8859-1 编码为 0xe9
    const latinBytes = Uint8Array.from([
      ...Array.from('Prix caf', (c) => c.charCodeAt(0)),
      0xe9,
      ...Array.from(' 100 EUR', (c) => c.charCodeAt(0)),
    ]);
    const latinRes = await fetchIntelSourcePage({
      url: 'https://fr.example.com/latin',
      fetchImpl: async () => streamResponse(latinBytes, 'text/html; charset=iso-8859-1'),
    });
    expect(latinRes.ok).toBe(true);
    expect(latinRes.text).toContain('café');

    const utf8Bytes = new TextEncoder().encode('Prix été 200 EUR');
    const fallbackRes = await fetchIntelSourcePage({
      url: 'https://fr.example.com/unknown',
      fetchImpl: async () => streamResponse(utf8Bytes, 'text/html; charset=not-a-charset'),
    });
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.text).toContain('Prix été 200 EUR');
  });

  it('merges externalSignal into fetch signal and aborts in-flight page fetch on client disconnect', async () => {
    const external = new AbortController();
    let fetchSignal = null;
    const p = fetchIntelSourcePage({
      url: 'https://brand.example.com/slow-signal',
      externalSignal: external.signal,
      fetchImpl: async (_url, init) =>
        new Promise((_resolve, reject) => {
          fetchSignal = init.signal;
          init.signal.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        }),
    });
    setTimeout(() => external.abort(), 20);
    const res = await p;
    expect(fetchSignal).not.toBeNull();
    expect(fetchSignal.aborted).toBe(true);
    expect(res.ok).toBe(false);
    expect(['FETCH_TIMEOUT', 'FETCH_FAILED']).toContain(res.reasonCode);
  });

  it('reads search JSON with bounded text reader and degrades on invalid JSON without throwing', async () => {
    const badJsonProvider = createProcurementSearchProvider(
      {
        PROCUREMENT_INTEL_SEARCH_PROVIDER: 'brave',
        PROCUREMENT_INTEL_SEARCH_API_KEY: 'k',
      },
      { fetchImpl: async () => new Response('{not-valid-json', { status: 200 }) }
    );
    const r = await badJsonProvider.search({ query: 'coat' });
    expect(r.ok).toBe(false);
    expect(r.reasonCode).toBe('SEARCH_INVALID_JSON');

    const oversizedProvider = createProcurementSearchProvider(
      {
        PROCUREMENT_INTEL_SEARCH_PROVIDER: 'brave',
        PROCUREMENT_INTEL_SEARCH_API_KEY: 'k',
      },
      {
        fetchImpl: async () =>
          new Response('{}', {
            status: 200,
            headers: { 'content-length': String(5 * 1024 * 1024) },
          }),
      }
    );
    const big = await oversizedProvider.search({ query: 'coat' });
    expect(big.ok).toBe(false);
  });
});

describe('fetchIntelSourcePage SSRF, redirect and stream safety', () => {
  it('blocks non-HTTPS, loopback, metadata IP and userinfo URLs BEFORE calling fetch', async () => {
    const spyFetch = vi.fn();
    for (const url of [
      'http://example.com/http',
      'http://127.0.0.1/secret',
      'https://127.0.0.1/secret',
      'http://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/internal',
      'http://localhost:8787/admin',
      'https://user:pass@brand.example.com/',
      'javascript:alert(1)',
      'ftp://brand.example.com/x',
    ]) {
      const res = await fetchIntelSourcePage({ url, fetchImpl: spyFetch });
      expect(res.ok).toBe(false);
      expect(res.reasonCode).toBe('UNSAFE_URL_BLOCKED');
    }
    expect(spyFetch).not.toHaveBeenCalled();
  });

  it('passes manual redirect + timeout signal to fetchImpl and extracts clean text on 2xx', async () => {
    const spyFetch = vi.fn(async (_url, init) => {
      expect(init.redirect).toBe('manual');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return makeHtmlResponse('<html><body><p>New arrival jacket €890</p></body></html>');
    });

    const res = await fetchIntelSourcePage({
      url: 'https://brand.example.com/new',
      language: 'fr',
      timeoutMs: 3000,
      fetchImpl: spyFetch,
    });

    expect(res.ok).toBe(true);
    expect(res.url).toBe('https://brand.example.com/new');
    expect(res.text).toContain('New arrival jacket €890');
    expect(spyFetch).toHaveBeenCalledTimes(1);
  });

  it('never follows 3xx redirects (manual + rejectRedirect)', async () => {
    const spyFetch = vi.fn(async (_url, init) => {
      expect(init.redirect).toBe('manual');
      return new Response('redirect', {
        status: 302,
        headers: { location: 'http://169.254.169.254/' },
      });
    });
    const res = await fetchIntelSourcePage({
      url: 'https://brand.example.com/',
      fetchImpl: spyFetch,
    });
    expect(res.ok).toBe(false);
    expect(['REDIRECT_BLOCKED', 'HTTP_302']).toContain(res.reasonCode);
    expect(spyFetch).toHaveBeenCalledTimes(1);
  });

  it('cancels body on HTTP 404/500 and non-HTML content types and oversized responses', async () => {
    const cancelSpy = vi.fn(async () => {});
    // 1. 404 with body stream cancel
    const resp404 = new Response('not found', { status: 404 });
    resp404.body?.cancel && vi.spyOn(resp404.body, 'cancel').mockImplementation(cancelSpy);
    const r404 = await fetchIntelSourcePage({
      url: 'https://brand.example.com/404',
      fetchImpl: async () => resp404,
    });
    expect(r404.ok).toBe(false);
    expect(r404.reasonCode).toBe('HTTP_404');
    expect(cancelSpy).toHaveBeenCalled();

    // 2. PDF binary content type rejected without reading body
    const pdfResp = new Response('pdfbytes', {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    });
    const pdfCancel = vi.spyOn(pdfResp.body, 'cancel').mockImplementation(async () => {});
    const rPdf = await fetchIntelSourcePage({
      url: 'https://brand.example.com/file.pdf',
      fetchImpl: async () => pdfResp,
    });
    expect(rPdf.ok).toBe(false);
    expect(rPdf.reasonCode).toBe('UNSUPPORTED_CONTENT_TYPE');
    expect(pdfCancel).toHaveBeenCalled();

    // 3. Content-Length exceeds limit -> cancelled by safeExternalFetch
    const bigResp = new Response('x', {
      status: 200,
      headers: { 'content-type': 'text/html', 'content-length': String(50 * 1024 * 1024) },
    });
    const bigCancel = vi.spyOn(bigResp.body, 'cancel').mockImplementation(async () => {});
    const rBig = await fetchIntelSourcePage({
      url: 'https://brand.example.com/huge',
      maxResponseBytes: 1024,
      fetchImpl: async () => bigResp,
    });
    expect(rBig.ok).toBe(false);
    expect(rBig.reasonCode).toBe('PAGE_TOO_LARGE');
    expect(bigCancel).toHaveBeenCalled();
  });

  it('handles timeout / fetch rejection gracefully without throwing', async () => {
    const err = new Error('The operation timed out');
    err.name = 'TimeoutError';
    const res = await fetchIntelSourcePage({
      url: 'https://brand.example.com/slow',
      fetchImpl: async () => {
        throw err;
      },
    });
    expect(res.ok).toBe(false);
    expect(res.reasonCode).toBe('FETCH_TIMEOUT');
  });
});

describe('createProcurementSearchProvider pluggable adapters', () => {
  it('defaults to disabled none and never calls external search without explicit config and key', async () => {
    const spy = vi.fn();
    const provider = createProcurementSearchProvider(
      { PROCUREMENT_INTEL_SEARCH_PROVIDER: 'none' },
      { fetchImpl: spy }
    );
    expect(provider.isConfigured()).toBe(false);
    expect(provider.getProviderName()).toBe('none');
    const res = await provider.search({ query: 'test' });
    expect(res.attempted).toBe(false);
    expect(spy).not.toHaveBeenCalled();

    // 配了 brave 但没配 API Key 也不启用
    const noKey = createProcurementSearchProvider(
      { PROCUREMENT_INTEL_SEARCH_PROVIDER: 'brave' },
      { fetchImpl: spy }
    );
    expect(noKey.isConfigured()).toBe(false);
  });

  it('supports brave adapter via safe fetch with manual redirect and filters non-HTTPS/private results', async () => {
    const spy = vi.fn(async (_url, init) => {
      expect(init.redirect).toBe('manual');
      expect(init.headers['X-Subscription-Token']).toBe('test-brave-key');
      return new Response(
        JSON.stringify({
          web: {
            results: [
              { url: 'https://shop.example.com/a' },
              { url: 'http://insecure.example.com/b' },
              { url: 'https://127.0.0.1/private' },
              { url: 'https://shop.example.com/a' },
              { url: 'https://shop.example.com/c' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const provider = createProcurementSearchProvider(
      {
        PROCUREMENT_INTEL_SEARCH_PROVIDER: 'brave',
        PROCUREMENT_INTEL_SEARCH_API_KEY: 'test-brave-key',
      },
      { fetchImpl: spy }
    );
    expect(provider.isConfigured()).toBe(true);
    const res = await provider.search({ query: 'coat sale', limit: 3 });
    expect(res.ok).toBe(true);
    expect(res.urls).toEqual(['https://shop.example.com/a', 'https://shop.example.com/c']);
  });

  it('supports tavily POST adapter and degrades silently on network error', async () => {
    const spy = vi.fn(async (_url, init) => {
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('manual');
      const body = JSON.parse(init.body);
      expect(body.query).toBe('jacket');
      return new Response(JSON.stringify({ results: [{ url: 'https://jp.example.com/j' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const provider = createProcurementSearchProvider(
      {
        PROCUREMENT_INTEL_SEARCH_PROVIDER: 'tavily',
        PROCUREMENT_INTEL_SEARCH_API_KEY: 'tv-key',
      },
      { fetchImpl: spy }
    );
    const okRes = await provider.search({ query: 'jacket' });
    expect(okRes.ok).toBe(true);
    expect(okRes.urls).toEqual(['https://jp.example.com/j']);

    // 超时/断网错误静默返回 ok: false，不抛出异常
    const errProvider = createProcurementSearchProvider(
      {
        PROCUREMENT_INTEL_SEARCH_PROVIDER: 'tavily',
        PROCUREMENT_INTEL_SEARCH_API_KEY: 'tv-key',
      },
      {
        fetchImpl: async () => {
          throw new Error('network down');
        },
      }
    );
    const failRes = await errProvider.search({ query: 'jacket' });
    expect(failRes.ok).toBe(false);
    expect(failRes.attempted).toBe(true);
    expect(failRes.urls).toEqual([]);
  });

  it('blocks SSRF via custom search API URL override pointing to private network', async () => {
    const spy = vi.fn();
    const provider = createProcurementSearchProvider(
      {
        PROCUREMENT_INTEL_SEARCH_PROVIDER: 'brave',
        PROCUREMENT_INTEL_SEARCH_API_KEY: 'key',
        PROCUREMENT_INTEL_SEARCH_API_URL: 'http://169.254.169.254/steal-key',
      },
      { fetchImpl: spy }
    );
    const res = await provider.search({ query: 'x' });
    expect(res.ok).toBe(false);
    expect(spy).not.toHaveBeenCalled(); // API Key 绝不发往内网！
  });
});
