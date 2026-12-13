import { beforeEach, describe, expect, it } from 'vitest';
import { useAIChatSession } from '../useAIChatSession.js';
import { runSessionCleanup } from '@/utils/session-cleanup';

describe('useAIChatSession', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('creates a pending assistant message, applies stream updates, and finalizes once', () => {
    const session = useAIChatSession({
      storageKey: 'ai-chat-session-test',
      createWelcomeMessage: () => ({
        role: 'assistant',
        content: 'welcome',
        html: '<p>welcome</p>',
      }),
      renderAssistantHtml: (content) => `<p>${content}</p>`,
      fixFinalAssistantContent: (content) => content.trim(),
    });

    session.appendUserMessage([{ type: 'text', text: '帮我创建订单' }]);
    session.beginAssistantDraft();
    session.applyStreamState({ displayedContent: '正在整理', fullContent: '正在整理' });
    session.finalizeAssistantDraft('已整理完成');

    expect(session.messages.value.at(-1)).toEqual(
      expect.objectContaining({
        role: 'assistant',
        content: '已整理完成',
        html: '<p>已整理完成</p>',
      })
    );
  });

  it('drops an empty assistant draft after a failed stream', () => {
    const session = useAIChatSession({
      storageKey: 'ai-chat-session-test-empty',
      createWelcomeMessage: () => ({
        role: 'assistant',
        content: 'welcome',
        html: '<p>welcome</p>',
      }),
      renderAssistantHtml: (content) => `<p>${content}</p>`,
    });

    session.appendUserMessage([{ type: 'text', text: '测试' }]);
    session.beginAssistantDraft();
    session.discardEmptyAssistantDraft();

    expect(session.messages.value).toHaveLength(2);
    expect(session.messages.value.at(-1)).toEqual(expect.objectContaining({ role: 'user' }));
  });

  it('re-renders stored assistant html instead of trusting cached html and resets on session cleanup', () => {
    const storageKey = 'ai-chat-session-security-test';
    localStorage.setItem(
      storageKey,
      JSON.stringify([
        {
          role: 'assistant',
          content: '安全正文',
          html: '<img src=x onerror=alert(1)>',
        },
      ])
    );

    const session = useAIChatSession({
      storageKey,
      welcomeContent: '欢迎使用',
      renderAssistantHtml: (content) => `<p>${content}</p>`,
    });

    expect(session.messages.value).toHaveLength(1);
    expect(session.messages.value[0].html).toBe('<p>安全正文</p>');

    runSessionCleanup();
    expect(session.messages.value).toHaveLength(1);
    expect(session.messages.value[0].content).toBe('欢迎使用');
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('persists only clean message payloads (stripping cached html and data: base64 images)', () => {
    const storageKey = 'ai-chat-session-sanitize-persist';
    const session = useAIChatSession({
      storageKey,
      welcomeContent: '欢迎使用',
      renderAssistantHtml: (content) => `<p>${content}</p>`,
    });

    session.appendUserMessage([
      { type: 'text', text: '看看这张图' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,HUGE_BASE64_DATA' } },
    ]);
    session.beginAssistantDraft();
    session.finalizeAssistantDraft('收到');

    const raw = localStorage.getItem(storageKey);
    expect(raw).toBeTruthy();
    expect(raw).not.toContain('HUGE_BASE64_DATA');
    expect(raw).not.toContain('<p>收到</p>');
    expect(raw).toContain('看看这张图');
    expect(raw).toContain('收到');
  });
});
