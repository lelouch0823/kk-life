/**
 * L2 回归验证：/chat 非流式路径 executeToolCalls 对 propose_* 输出回传精简 tool 结果，
 * 不向模型泄露 __aiActionProposal 内部控制标记与冗余 payload 信封（与 stream-engine 对齐）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeAIToolMock } = vi.hoisted(() => ({
  executeAIToolMock: vi.fn(),
}));

vi.mock('../../utils/ai-tool-executor.js', () => ({
  executeAITool: executeAIToolMock,
}));

import { executeToolCalls } from '../ai-tool-orchestrator.js';

describe('L2: executeToolCalls 精简提案 tool 回执', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('proposal 输出仅回传 kind/sessionId/missingSlots/summary/message，剥离内部字段', async () => {
    executeAIToolMock.mockResolvedValueOnce({
      __aiActionProposal: true,
      kind: 'slot_request',
      payload: {
        sessionId: 'sess-prop-1',
        entityType: 'order_transition',
        missingSlots: ['targetStatus'],
        prompt: '请补充目标状态',
      },
      message: '已生成补充信息卡片（尚未落库）。',
    });

    const messages = [{ role: 'user', content: '把订单流转一下' }];
    await executeToolCalls(
      messages,
      [
        {
          id: 'tc-1',
          function: {
            name: 'propose_transition_order_status',
            arguments: JSON.stringify({ orderId: 'ord-1' }),
          },
        },
      ],
      {}
    );

    const toolMsg = messages[messages.length - 1];
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.tool_call_id).toBe('tc-1');
    const parsed = JSON.parse(toolMsg.content);
    expect(parsed).toEqual({
      kind: 'slot_request',
      sessionId: 'sess-prop-1',
      missingSlots: ['targetStatus'],
      message: '已生成补充信息卡片（尚未落库）。',
    });
    expect(toolMsg.content).not.toContain('__aiActionProposal');
  });

  it('普通只读工具输出原样 JSON 透传不受影响', async () => {
    executeAIToolMock.mockResolvedValueOnce({ items: [{ id: 'p-1' }], total: 1 });
    const messages = [{ role: 'user', content: '查商品' }];
    await executeToolCalls(
      messages,
      [{ id: 'tc-2', function: { name: 'searchProducts', arguments: '{}' } }],
      {}
    );
    expect(JSON.parse(messages[messages.length - 1].content)).toEqual({
      items: [{ id: 'p-1' }],
      total: 1,
    });
  });
});
