/**
 * H2 回归验证：visualSearchProducts 外部图片拉取安全防线
 * - 非 2xx / Content-Length 超限 / Content-Type 非 image/* 一律早退并 cancel 响应体
 * - 无 Content-Length 的 chunked 流边读边累计，超限立即 reader.cancel() 且绝不拉完后续分块
 * - 正常图片流按字节精确拼装并送入 visualSearchService.searchByImage
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeAITool } from '../../../utils/ai-tool-executor.js';
import { resolveVisualSearchConfig } from '../../../services/visual-search/config.js';

const USER = {
  id: 'u-sm',
  role: 'store_manager',
  assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store-A' }],
};

const ENV = {
  VISUAL_SEARCH_ENABLED: 'true',
  VISUAL_SEARCH_MAX_IMAGE_BYTES: '4096',
};

describe('H2: visualSearchProducts 出站流资源与内存安全', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('HTTP 非 2xx 早退时取消响应体', async () => {
    const cancelSpy = vi.fn();
    const body = new ReadableStream({ cancel: cancelSpy });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 502 })));
    const searchByImage = vi.fn();

    const res = await executeAITool(
      'visualSearchProducts',
      { imageUrl: 'https://cdn.example.com/missing.png' },
      { visualSearchService: { searchByImage }, env: ENV, authzUser: USER }
    );

    expect(res.error).toBe(true);
    expect(res.message).toContain('HTTP 502');
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(searchByImage).not.toHaveBeenCalled();
  });

  it('Content-Length 超限时取消响应体且不读取内容', async () => {
    const cancelSpy = vi.fn();
    const maxBytes = resolveVisualSearchConfig(ENV).maxImageBytes;
    const body = new ReadableStream({
      pull() {
        // 由底层 ReadableStream 内部队列预拉行为决定，业务侧绝不应消费内容
      },
      cancel: cancelSpy,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': String(maxBytes + 1000),
          },
        })
      )
    );
    const searchByImage = vi.fn();

    const res = await executeAITool(
      'visualSearchProducts',
      { imageUrl: 'https://cdn.example.com/huge.png' },
      { visualSearchService: { searchByImage }, env: ENV, authzUser: USER }
    );

    expect(res.error).toBe(true);
    expect(res.message).toContain('图片体积超过上限');
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(searchByImage).not.toHaveBeenCalled();
  });

  it('Content-Type 非 image/* 时拒绝并取消响应体', async () => {
    const cancelSpy = vi.fn();
    const body = new ReadableStream({ cancel: cancelSpy });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      )
    );
    const searchByImage = vi.fn();

    const res = await executeAITool(
      'visualSearchProducts',
      { imageUrl: 'https://cdn.example.com/page.html' },
      { visualSearchService: { searchByImage }, env: ENV, authzUser: USER }
    );

    expect(res.error).toBe(true);
    expect(res.message).toContain('不是有效图片');
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(searchByImage).not.toHaveBeenCalled();
  });

  it('无 Content-Length 的 chunked 流超限时立即中止，绝不将后续大量分块拉入内存', async () => {
    const maxBytes = resolveVisualSearchConfig(ENV).maxImageBytes;
    const totalChunks = 500;
    const chunkSize = Math.ceil(maxBytes / 4) + 64; // 约第 5 块即超限
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        if (pulls >= totalChunks) {
          controller.close();
          return;
        }
        pulls += 1;
        controller.enqueue(new Uint8Array(chunkSize).fill(1));
      },
      cancel() {
        cancelled = true;
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        })
      )
    );
    const searchByImage = vi.fn();

    const res = await executeAITool(
      'visualSearchProducts',
      { imageUrl: 'https://cdn.example.com/chunked-stream' },
      { visualSearchService: { searchByImage }, env: ENV, authzUser: USER }
    );

    expect(res.error).toBe(true);
    expect(res.message).toContain('图片体积超过上限');
    expect(cancelled).toBe(true);
    // 最多拉取约 maxBytes/chunkSize + 1 块即停止，绝不拉完全部 500 块
    expect(pulls).toBeLessThan(20);
    expect(searchByImage).not.toHaveBeenCalled();
  });

  it('合法图片流按实际字节拼装并调用视觉检索', async () => {
    const part1 = new Uint8Array([1, 2, 3, 4]);
    const part2 = new Uint8Array([5, 6, 7]);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(part1);
        controller.enqueue(part2);
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        })
      )
    );
    const searchByImage = vi.fn().mockResolvedValue({
      matches: [
        { productRow: { id: 'p-1', name: '测试杯', images: '["/file/1"]' }, visualMatch: 0.91 },
      ],
      snapshotMeta: { snapshotId: 'snap-1' },
    });

    const res = await executeAITool(
      'visualSearchProducts',
      { imageUrl: 'https://cdn.example.com/ok.png', limit: 3 },
      { visualSearchService: { searchByImage }, env: ENV, authzUser: USER }
    );

    expect(res.error).toBeUndefined();
    expect(searchByImage).toHaveBeenCalledTimes(1);
    const passedBytes = searchByImage.mock.calls[0][0].imageBytes;
    expect(Array.from(passedBytes)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(res.items[0].id).toBe('p-1');
  });
});
