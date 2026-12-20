import { describe, expect, it } from 'vitest';
import { ContentGate, DEFAULT_DANGER_TAGS, DEFAULT_TOOL_NAMES } from '../content-gate.js';

describe('AI ContentGate streaming filter', () => {
  it('exports default tool names and danger tags', () => {
    expect(DEFAULT_TOOL_NAMES.length).toBeGreaterThan(0);
    expect(DEFAULT_DANGER_TAGS).toContain('think');
    expect(DEFAULT_DANGER_TAGS).toContain('tools');
    expect(DEFAULT_DANGER_TAGS).toContain('arg_key');
  });

  it('streams normal text with lookahead buffering and releases remainder on flush()', () => {
    const gate = new ContentGate({ lookahead: 10 });
    const out = [];

    const r1 = gate.push('你好，这里是');
    expect(r1.blocked).toBe(false);
    expect(r1.safeText).toBe(''); // length 6 <= lookahead 10

    const r2 = gate.push('一段非常正常的产品推荐说明文本。');
    expect(r2.blocked).toBe(false);
    out.push(r2.safeText);

    const rem = gate.flush();
    out.push(rem);

    expect(out.join('')).toBe('你好，这里是一段非常正常的产品推荐说明文本。');
    const stats = gate.getStats();
    expect(stats.state).toBe('pass');
    expect(stats.blockedEvents).toBe(0);
    expect(stats.outputChars).toBe(stats.inputChars);
  });

  it('blocks leaked <think>/<tools> tags split across arbitrary chunk boundaries', () => {
    const gate = new ContentGate({ lookahead: 12 });
    const emitted = [];

    for (const chunk of ['推荐方案：', '库存充足。<th', 'ink>内部思考链不应该泄露', '</think>']) {
      const res = gate.push(chunk);
      if (res.safeText) emitted.push(res.safeText);
    }
    const tail = gate.flush();
    if (tail) emitted.push(tail);

    const finalOutput = emitted.join('');
    expect(finalOutput).toBe('推荐方案：库存充足。');
    expect(finalOutput).not.toContain('<think>');
    expect(finalOutput).not.toContain('内部思考链');

    const stats = gate.getStats();
    expect(stats.state).toBe('blocking');
    expect(stats.blockedEvents).toBe(1);
    expect(stats.blockedChars).toBeGreaterThan(0);
  });

  it('blocks structured pseudo-tool JSON text from leaking to user output', () => {
    const gate = new ContentGate({ lookahead: 20 });
    const res = gate.push('正在查询：{"name": "searchProducts", "arguments": {"q": "vase"}}');
    const tail = gate.flush();
    const output = res.safeText + tail;

    expect(res.blocked).toBe(true);
    expect(output).toContain('正在查询：');
    expect(output).not.toContain('"name"');
    expect(output).not.toContain('searchProducts');
    expect(output).not.toContain('"arguments"');
    expect(gate.getStats().blockedEvents).toBe(1);
  });

  it('transitions to suspect on weak tool names and recovers cleanly when no strong tag appears', () => {
    const gate = new ContentGate({
      lookahead: 10,
      suspectWindow: 40,
      toolNames: ['searchProducts'],
    });

    const r1 = gate.push('你可以用 searchProducts 来查');
    expect(r1.safeText).toBe('');
    expect(gate.getStats().state).toBe('suspect');
    expect(gate.getStats().suspectTransitions).toBe(1);

    // Exceeds suspectWindow (40) without strong danger tag -> transitions back to pass and releases prefix
    const r2 = gate.push('询全部在售陶瓷餐盘与花瓶商品的库存与价格信息。');
    expect(r2.blocked).toBe(false);
    expect(r2.safeText.length).toBeGreaterThan(0);
    expect(gate.getStats().state).toBe('pass');

    const finalOutput = r2.safeText + gate.flush();
    expect(finalOutput).toBe('你可以用 searchProducts 来查询全部在售陶瓷餐盘与花瓶商品的库存与价格信息。');
  });

  it('recovers from blocking after paragraph boundary when trailing content is clean, and stays blocked if trailing content is unsafe', () => {
    // 1) Unsafe candidate after paragraph break (mentions weak tool name) must NOT recover
    const unsafeGate = new ContentGate({
      lookahead: 10,
      recoveryWindow: 200,
      toolNames: ['searchProducts'],
    });
    const u1 = unsafeGate.push('前言。<think>这是内部思考内容</think>');
    expect(u1.safeText).toBe('前言。');
    expect(unsafeGate.getStats().state).toBe('blocking');

    const u2 = unsafeGate.push('\n\n尝试调用 searchProducts 获取结果');
    expect(u2.safeText).toBe('');
    expect(unsafeGate.getStats().state).toBe('blocking');

    // 2) Clean prose after paragraph break recovers cleanly back to pass
    const cleanGate = new ContentGate({
      lookahead: 10,
      recoveryWindow: 200,
      toolNames: ['searchProducts'],
    });
    const c1 = cleanGate.push('前言。<think>这是内部思考内容</think>');
    expect(c1.safeText).toBe('前言。');
    expect(cleanGate.getStats().state).toBe('blocking');

    const c2 = cleanGate.push('\n\n已为您整理好三款现货陶瓷餐盘建议。');
    expect(c2.safeText).toBe('已为您整理好三款现货陶瓷餐盘建议。');
    expect(cleanGate.getStats().state).toBe('pass');
    expect(cleanGate.getStats().recoveredEvents).toBe(1);
    expect(cleanGate.getStats().recoveredChars).toBe('已为您整理好三款现货陶瓷餐盘建议。'.length);
  });

  it('handles empty chunks safely and truncates strong tag found during flush()', () => {
    const gate = new ContentGate({ lookahead: 100 });
    expect(gate.push('')).toEqual({ safeText: '', blocked: false });

    // Buffered within lookahead until flush catches nothing dangerous, or push immediately catches strong tag
    const res = gate.push('安全前缀<arg_key>secret</arg_key>');
    expect(res.safeText).toBe('安全前缀');
    expect(res.blocked).toBe(true);
    expect(gate.flush()).toBe('');
  });
});
