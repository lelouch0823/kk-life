import { describe, expect, it } from 'vitest';
import {
  createInitialAIChatSessionState,
  finalizeAIChatSessionState,
  reduceAIChatSessionEvent,
} from '../chatSessionState.js';

describe('reduceAIChatSessionEvent', () => {
  it('tracks stream phase, text buffers, and tool status without mutating action state', () => {
    const state = createInitialAIChatSessionState();
    const loading = reduceAIChatSessionEvent({ type: 'request_started' }, state);
    const delta = reduceAIChatSessionEvent(
      { type: 'text_delta', data: { content: '你好' } },
      loading
    );
    const tool = reduceAIChatSessionEvent(
      { type: 'tool_call', data: { name: 'searchProducts' } },
      delta
    );

    expect(tool.streamPhase).toBe('tool_running');
    expect(tool.toolStatus).toBe('searchProducts');
    expect(tool.fullContent).toBe('你好');
    expect(tool.displayedContent).toBe('你好');
    expect(tool.actionState.status).toBe('idle');
    expect(tool.actionState.card).toBeNull();
  });

  it('keeps action lifecycle separate from assistant text lifecycle', () => {
    const state = createInitialAIChatSessionState();
    const next = reduceAIChatSessionEvent(
      { type: 'slot_request', data: { sessionId: 'act-1', missingSlots: ['name'] } },
      state
    );

    expect(next.actionState.status).toBe('collecting_slots');
    expect(next.actionState.card).toEqual(
      expect.objectContaining({ type: 'slot_request', sessionId: 'act-1' })
    );
    expect(next.fullContent).toBe('');
    expect(next.displayedContent).toBe('');
    expect(next.streamPhase).toBe('idle');
  });

  it.each([
    ['action_cancelled', 'cancelled', '已取消当前创建操作。'],
    ['action_denied', 'denied', '当前账号没有执行该 AI 写操作的权限。'],
    ['action_conflict', 'conflict', '该操作正在提交中，请勿重复确认。'],
  ])(
    'handles terminal event %s by clearing card and appending assistant message',
    (type, status, message) => {
      const withCard = reduceAIChatSessionEvent(
        { type: 'action_preview', data: { sessionId: 'act-9', summary: { name: 'x' } } },
        createInitialAIChatSessionState()
      );
      const next = reduceAIChatSessionEvent(
        { type, data: { sessionId: 'act-9', message, successMessage: message } },
        withCard
      );

      expect(next.actionState.card).toBeNull();
      expect(next.actionState.status).toBe(status);
      expect(next.toolStatus).toBe('');
      expect(next.fullContent).toBe(message);
      expect(next.displayedContent).toBe(message);
      expect(finalizeAIChatSessionState(next).finalAssistantContent).toBe(message);
    }
  );

  it('falls back to successMessage for terminal action events and defaults for empty payloads', () => {
    const denied = reduceAIChatSessionEvent(
      { type: 'action_denied', data: { successMessage: '无权限执行该操作' } },
      createInitialAIChatSessionState()
    );
    expect(denied.fullContent).toBe('无权限执行该操作');
    expect(denied.actionState.card).toBeNull();

    const fallbackConflict = reduceAIChatSessionEvent(
      { type: 'action_conflict', data: {} },
      createInitialAIChatSessionState()
    );
    expect(fallbackConflict.fullContent).toBe('');
    expect(fallbackConflict.streamPhase).toBe('completed');
    expect(fallbackConflict.actionState.status).toBe('conflict');
  });

  it('finalizes the assistant draft with preserved content and completion status', () => {
    const state = {
      ...createInitialAIChatSessionState(),
      fullContent: '## 标题',
      displayedContent: '## 标题',
      streamPhase: 'streaming',
    };

    expect(finalizeAIChatSessionState(state)).toEqual(
      expect.objectContaining({
        finalAssistantContent: '## 标题',
        streamPhase: 'completed',
      })
    );
  });
});
