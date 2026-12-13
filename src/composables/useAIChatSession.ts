import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue';
import { renderMarkdown, fixIncompleteMarkdown } from '@/utils/ai-markdown';
import { throttle } from '@/utils/performance';
import { registerSessionStore } from '@/utils/session-cleanup';
import { storageGet, storageRemove, storageSet } from '@/utils/storage';

const DEFAULT_AI_CHAT_STORAGE_KEY = 'ai-chat-messages-v2';

registerSessionStore({
  storageKeys: [DEFAULT_AI_CHAT_STORAGE_KEY],
});

interface ContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

interface ChatMessage {
  role: 'assistant' | 'user';
  content: string | ContentPart[];
  html: string;
}

interface StoredChatMessage {
  role: 'assistant' | 'user';
  content: string | ContentPart[];
}

interface AIChatSessionOptions {
  storageKey?: string;
  welcomeContent?: string;
  renderAssistantHtml?: (content: string) => string;
  fixFinalAssistantContent?: (content: string) => string;
}

function createWelcomeMessage(
  content: string,
  renderAssistantHtml: (content: string) => string
): ChatMessage {
  return {
    role: 'assistant',
    content,
    html: renderAssistantHtml(content),
  };
}

export function normalizeUserContentParts(content: unknown): ContentPart[] | null {
  if (!Array.isArray(content)) return null;
  const parts = (content as unknown[]).filter((part): part is ContentPart => {
    const p = part as ContentPart;
    if (p?.type === 'text' && typeof p.text === 'string') return true;
    if (p?.type === 'image_url' && typeof p.image_url?.url === 'string') return true;
    return false;
  });
  return parts.length > 0 ? parts : null;
}

export function normalizeStoredMessages(
  raw: unknown,
  {
    welcomeContent,
    renderAssistantHtml,
  }: { welcomeContent: string; renderAssistantHtml: (content: string) => string }
): ChatMessage[] {
  if (!Array.isArray(raw)) return [createWelcomeMessage(welcomeContent, renderAssistantHtml)];

  const normalized = (raw as unknown[])
    .map((msg): ChatMessage | null => {
      const m = msg as ChatMessage;
      if (m?.role === 'assistant' && typeof m.content === 'string') {
        // 绝不直接信任 localStorage 中持久化的原始 HTML，恢复时始终按 Markdown 重新渲染并经 DOMPurify 消毒
        return {
          role: 'assistant',
          content: m.content,
          html: renderAssistantHtml(m.content),
        };
      }
      if (m?.role === 'user') {
        const userParts = normalizeUserContentParts(m.content);
        if (!userParts) return null;
        return {
          role: 'user',
          content: userParts,
          html: '',
        };
      }
      return null;
    })
    .filter((msg): msg is ChatMessage => Boolean(msg));

  return normalized.length > 0
    ? normalized
    : [createWelcomeMessage(welcomeContent, renderAssistantHtml)];
}

/**
 * 序列化用于 localStorage 离散落盘的精简载荷：
 * - 剔除冗余 html 字段（恢复时始终经 DOMPurify 重渲染，既降体积又绝不信任落盘 HTML）；
 * - 剔除巨型 data:image/ base64 图片避免触发 QuotaExceededError 与主线程序列化卡顿。
 */
function toPersistableMessages(list: ChatMessage[]): StoredChatMessage[] {
  const out: StoredChatMessage[] = [];
  for (const msg of list) {
    if (msg.role === 'assistant' && typeof msg.content === 'string') {
      if (!msg.content) continue;
      out.push({ role: 'assistant', content: msg.content });
    } else if (msg.role === 'user') {
      const parts = normalizeUserContentParts(msg.content);
      if (!parts) continue;
      const lightweightParts = parts.filter(
        (part) => !(part.type === 'image_url' && part.image_url?.url?.startsWith('data:'))
      );
      if (lightweightParts.length > 0) {
        out.push({ role: 'user', content: lightweightParts });
      }
    }
  }
  return out;
}

export function useAIChatSession(options: AIChatSessionOptions = {}) {
  const storageKey = options.storageKey || DEFAULT_AI_CHAT_STORAGE_KEY;
  const welcomeContent = options.welcomeContent || 'Hello';
  const renderAssistantHtml = options.renderAssistantHtml || renderMarkdown;
  const fixFinalAssistantContent = options.fixFinalAssistantContent || fixIncompleteMarkdown;

  const initialRaw = storageGet<unknown>(storageKey, null);
  const messages: Ref<ChatMessage[]> = ref(
    normalizeStoredMessages(initialRaw, { welcomeContent, renderAssistantHtml })
  );

  let pendingAssistantIndex = -1;

  const renderDraftHtml = throttle((content: string, targetMessage: ChatMessage | null) => {
    if (targetMessage) {
      targetMessage.html = renderAssistantHtml(content);
    }
  }, 100);

  /** 仅在离散状态边界落盘（彻底消除流式期间 60fps 深度 watch 同步写盘风暴） */
  const persistMessages = (): void => {
    storageSet(storageKey, toPersistableMessages(messages.value));
  };

  const resetMessages = ({ persist = true }: { persist?: boolean } = {}): void => {
    renderDraftHtml.cancel();
    messages.value = [createWelcomeMessage(welcomeContent, renderAssistantHtml)];
    pendingAssistantIndex = -1;
    if (persist) {
      persistMessages();
    }
  };

  // 通过两阶段 SessionStorageRegistry 注册：Phase 1 取消节流定时器并重置内存，Phase 2 清除存储键（零回写）
  const unregisterSessionStore = registerSessionStore({
    clearMemoryAndTimers: () => {
      resetMessages({ persist: false });
    },
    storageKeys: [storageKey],
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      renderDraftHtml.cancel();
      unregisterSessionStore();
    });
  }

  const appendUserMessage = (content: unknown): ChatMessage | null => {
    const normalizedContent = normalizeUserContentParts(content);
    if (!normalizedContent) return null;

    const message: ChatMessage = {
      role: 'user',
      content: normalizedContent,
      html: '',
    };
    messages.value.push(message);
    persistMessages();
    return message;
  };

  const getPendingAssistantDraft = (): ChatMessage | null => {
    if (pendingAssistantIndex >= 0) {
      return messages.value[pendingAssistantIndex] || null;
    }

    const lastMessage = messages.value.at(-1);
    return lastMessage?.role === 'assistant' ? lastMessage : null;
  };

  const beginAssistantDraft = (): ChatMessage => {
    const draft: ChatMessage = {
      role: 'assistant',
      content: '',
      html: '',
    };
    messages.value.push(draft);
    pendingAssistantIndex = messages.value.length - 1;
    return draft;
  };

  const applyStreamState = ({
    displayedContent = '',
    fullContent = '',
  }: { displayedContent?: string; fullContent?: string } = {}): ChatMessage | null => {
    const draft = getPendingAssistantDraft();
    if (!draft) return null;

    draft.content = displayedContent;
    if (fullContent) {
      renderDraftHtml(fullContent, draft);
    }
    return draft;
  };

  const finalizeAssistantDraft = (content = ''): ChatMessage | null => {
    renderDraftHtml.cancel();
    const draft = getPendingAssistantDraft();
    if (!draft) return null;

    const normalizedContent = typeof content === 'string' ? fixFinalAssistantContent(content) : '';
    draft.content = normalizedContent;
    draft.html = normalizedContent ? renderAssistantHtml(normalizedContent) : '';

    if (!draft.content && !draft.html) {
      discardEmptyAssistantDraft();
      return null;
    }

    pendingAssistantIndex = -1;
    persistMessages();
    return draft;
  };

  const discardEmptyAssistantDraft = (): void => {
    renderDraftHtml.cancel();
    const draft = getPendingAssistantDraft();
    if (!draft) return;

    if (!draft.content && !draft.html) {
      const index =
        pendingAssistantIndex >= 0 ? pendingAssistantIndex : messages.value.lastIndexOf(draft);
      if (index >= 0) {
        messages.value.splice(index, 1);
      }
    }
    pendingAssistantIndex = -1;
    persistMessages();
  };

  const removeImagesFromLatestUserMessage = (): void => {
    let lastUserMessage: ChatMessage | undefined;
    for (let i = messages.value.length - 1; i >= 0; i -= 1) {
      if (messages.value[i]?.role === 'user') {
        lastUserMessage = messages.value[i];
        break;
      }
    }
    const userParts = normalizeUserContentParts(lastUserMessage?.content);
    if (!lastUserMessage || !userParts) return;
    lastUserMessage.content = userParts.filter((part) => part.type !== 'image_url');
    persistMessages();
  };

  const clearPersistedHistory = (): void => {
    resetMessages({ persist: false });
    storageRemove(storageKey);
  };

  return {
    messages,
    appendUserMessage,
    beginAssistantDraft,
    applyStreamState,
    finalizeAssistantDraft,
    discardEmptyAssistantDraft,
    resetMessages,
    clearPersistedHistory,
    removeImagesFromLatestUserMessage,
  };
}
