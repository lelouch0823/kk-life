<template>
  <Teleport to="body">
    <Transition name="sales-fade">
      <div
        v-if="open"
        class="sales-editorial-theme fixed inset-0 flex items-end justify-center sm:items-stretch sm:justify-end"
        :style="{ zIndex: backdropZIndex }"
        data-sales-ai-overlay="true"
      >
        <!-- 遮罩层 -->
        <div
          aria-hidden="true"
          class="absolute inset-0 bg-(--color-overlay-dim) backdrop-blur-[2px]"
          @click="closeDrawer"
        />

        <!-- 抽屉面板：移动端底部 82dvh 圆角抽屉；桌面端右侧 420px 滑出抽屉 -->
        <section
          ref="panelRef"
          role="dialog"
          aria-modal="true"
          tabindex="-1"
          :aria-label="t('sales.ai.title')"
          data-testid="sales-ai-drawer-panel"
          class="relative flex h-[82dvh] w-full flex-col overflow-hidden rounded-t-3xl border border-(--border-color) bg-(--bg-card) text-(--text-main) shadow-2xl focus:outline-none sm:h-full sm:w-[420px] sm:rounded-none sm:rounded-l-3xl"
        >
          <!-- 顶栏 -->
          <header
            class="flex shrink-0 items-center justify-between gap-3 border-b border-(--border-color) bg-(--sales-frosted-nav) px-4 py-3 backdrop-blur-md"
          >
            <div class="flex min-w-0 items-center gap-2.5">
              <span
                class="flex size-9 shrink-0 items-center justify-center rounded-full bg-(--sales-gold-soft) text-(--sales-gold-deep)"
              >
                <AppIcon name="sparkles" class="size-[18px]" />
              </span>
              <div class="min-w-0">
                <h3 class="sales-editorial-serif truncate text-base font-medium text-(--text-main)">
                  {{ t('sales.ai.title') }}
                </h3>
                <p class="truncate text-[11px] text-(--text-muted)">{{ contextHintLabel }}</p>
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-1">
              <AppButton
                v-if="messages.length > 1"
                variant="ghost"
                size="xs"
                shape="pill"
                class="!h-8 !px-2.5 text-xs text-(--text-secondary) hover:!bg-(--bg-muted)"
                data-testid="sales-ai-clear"
                :text="t('sales.ai.clear')"
                @click="handleClearChat"
              />
              <AppButton
                variant="ghost"
                icon-only
                shape="circle"
                :tooltip-disabled="true"
                size="sm"
                class="!size-9 !p-0 !text-(--text-secondary) hover:!bg-(--bg-muted)"
                :aria-label="t('sales.ai.close')"
                data-testid="sales-ai-close"
                @click="closeDrawer"
              >
                <template #icon-left>
                  <AppIcon name="x-mark" class="size-5" />
                </template>
              </AppButton>
            </div>
          </header>

          <!-- 消息区 -->
          <div
            ref="messageContainer"
            data-sales-ai-body
            data-testid="sales-ai-message-list"
            class="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain bg-(--bg-page) px-4 py-4"
            @scroll="handleMessagesScroll"
          >
            <div
              v-for="(msg, index) in messages"
              :key="`${msg.role}-${index}`"
              class="flex w-full"
              :class="msg.role === 'user' ? 'justify-end' : 'justify-start'"
            >
              <div
                class="max-w-[88%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed shadow-sm"
                :class="
                  msg.role === 'user'
                    ? 'rounded-br-md bg-(--color-primary) text-(--text-inverse)'
                    : 'rounded-bl-md border border-(--border-subtle) bg-(--bg-card) text-(--text-main)'
                "
              >
                <!-- 用户图片缩略图 -->
                <div v-if="getUserImages(msg).length > 0" class="mb-2 flex flex-wrap gap-1.5">
                  <img
                    v-for="(url, imgIdx) in getUserImages(msg)"
                    :key="imgIdx"
                    :src="url"
                    alt=""
                    class="max-h-36 max-w-full rounded-xl border border-(--border-subtle) object-cover"
                  />
                </div>

                <!-- 用户纯文本 -->
                <p v-if="msg.role === 'user'" class="whitespace-pre-wrap break-words">
                  {{ getUserText(msg) }}
                </p>

                <!-- 助手 Markdown 正文（经 DOMPurify 消毒 + 实体标记剥离渲染） -->
                <!-- eslint-disable-next-line vue/no-v-html -->
                <div v-else-if="msg.html" class="sales-ai-markdown break-words" v-html="msg.html" />

                <!-- 助手等待首字时的轻提示 -->
                <div
                  v-else-if="msg.role === 'assistant' && isMessagePending(index)"
                  class="inline-flex items-center gap-2 text-xs text-(--text-muted)"
                >
                  <span class="size-2 animate-pulse rounded-full bg-(--sales-gold)" />
                  <span>{{ t('sales.ai.toolRunning') }}</span>
                </div>

                <!-- 可点击商品 / 订单跳转胶囊 -->
                <div
                  v-if="msg.role === 'assistant' && getMessageEntities(msg).length > 0"
                  class="mt-2.5 flex flex-wrap gap-1.5 border-t border-(--border-subtle) pt-2"
                >
                  <AppButton
                    v-for="entity in getMessageEntities(msg)"
                    :key="`${entity.type}-${entity.id}`"
                    variant="surface"
                    size="xs"
                    shape="pill"
                    :data-entity-type="entity.type"
                    :data-entity-id="entity.id"
                    data-testid="sales-ai-entity-chip"
                    class="!h-8 !max-w-full !px-3 text-xs font-medium !text-(--text-main) hover:!border-(--sales-gold)"
                    @click="handleEntityJump(entity)"
                  >
                    <template #icon-left>
                      <AppIcon
                        :name="entity.type === 'order' ? 'shopping-bag' : 'cube'"
                        class="size-3.5 shrink-0 text-(--sales-gold-deep)"
                      />
                    </template>
                    <span class="truncate">{{ entity.label }}</span>
                  </AppButton>
                </div>
              </div>
            </div>

            <!-- 香槟金工具运行态提示 -->
            <div
              v-if="isStreaming && toolStatus"
              data-testid="sales-ai-tool-status"
              class="inline-flex items-center gap-2 rounded-full border border-(--sales-gold-border) bg-(--sales-gold-soft) px-3 py-1.5 text-xs text-(--sales-gold-deep)"
            >
              <span class="size-2 animate-pulse rounded-full bg-(--sales-gold)" />
              <span>{{ toolStatusLabel }}</span>
            </div>
          </div>

          <!-- 底部输入区（含快捷提问与图片附件预览） -->
          <footer
            class="shrink-0 border-t border-(--border-color) bg-(--bg-card) px-3.5 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-4"
          >
            <!-- 上下文快捷提问芯片 -->
            <div
              v-if="!isStreaming"
              class="sales-editorial-scrollbar-none mb-2.5 flex gap-1.5 overflow-x-auto pb-0.5"
            >
              <AppButton
                v-for="chip in suggestionChips"
                :key="chip"
                variant="surface"
                size="xs"
                shape="pill"
                data-testid="sales-ai-suggestion-chip"
                class="!h-8 shrink-0 !px-3 text-xs font-normal !text-(--text-secondary) hover:!text-(--text-main)"
                :text="chip"
                @click="handleSuggestionClick(chip)"
              />
            </div>

            <!-- 已选图片预览 -->
            <div
              v-if="attachedImage"
              class="mb-2 flex items-center justify-between gap-2 rounded-xl border border-(--border-color) bg-(--bg-muted) p-2"
            >
              <div class="flex min-w-0 items-center gap-2">
                <img
                  :src="attachedImage"
                  alt=""
                  data-testid="sales-ai-attached-preview"
                  class="size-12 shrink-0 rounded-lg object-cover"
                />
                <span class="truncate text-xs text-(--text-secondary)">{{
                  t('sales.ai.imageReady')
                }}</span>
              </div>
              <AppButton
                variant="ghost"
                icon-only
                shape="circle"
                :tooltip-disabled="true"
                size="xs"
                class="!size-8 !p-0"
                :aria-label="t('sales.ai.removeImage')"
                @click="attachedImage = null"
              >
                <template #icon-left>
                  <AppIcon name="x-mark" class="size-4" />
                </template>
              </AppButton>
            </div>

            <div class="flex items-end gap-2">
              <FilePickerTrigger
                ref="filePickerRef"
                accept="image/png,image/jpeg,image/webp,image/gif"
                @select="handleFile"
              />
              <AppButton
                variant="surface"
                icon-only
                shape="circle"
                :tooltip-disabled="true"
                class="!size-11 !shrink-0 !p-0 !text-(--text-secondary)"
                :aria-label="t('sales.ai.uploadImage')"
                data-testid="sales-ai-upload-btn"
                @click="triggerFileInput"
              >
                <template #icon-left>
                  <AppIcon name="camera" class="size-5" />
                </template>
              </AppButton>

              <div class="min-w-0 flex-1" @keydown.enter.exact.prevent="sendMessage()">
                <AppInput
                  v-model="userInput"
                  textarea
                  :rows="1"
                  :maxlength="8000"
                  :placeholder="t('sales.ai.placeholder')"
                  :aria-label="t('sales.ai.placeholder')"
                  input-class="!max-h-28 !min-h-11 !resize-none !rounded-2xl !border-(--border-color) !bg-(--bg-muted) !px-3.5 !py-2.5 !text-base !leading-6 focus:!bg-(--bg-card) sm:!text-sm"
                />
              </div>

              <AppButton
                variant="primary"
                icon-only
                shape="circle"
                :tooltip-disabled="true"
                class="!size-11 !shrink-0 !p-0"
                :disabled="!isBusy && !canSend"
                :aria-label="isBusy ? t('sales.ai.stop') : t('sales.ai.send')"
                data-testid="sales-ai-send-btn"
                @click="handleSendOrStop"
              >
                <template #icon-left>
                  <AppIcon :name="isBusy ? 'x-mark' : 'paper-airplane'" class="size-4" />
                </template>
              </AppButton>
            </div>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAIStream } from '@/composables/useAIStream';
import { useAIChatSession } from '@/composables/useAIChatSession';
import { useImageCompression } from '@/composables/useImageCompression';
import { useModalStack } from '@/composables/useModalStack';
import { useFocusTrap } from '@/composables/useFocusTrap';
import { renderMarkdown } from '@/utils/ai-markdown';
import { API } from '@/utils/constants';
import { extractSalesEntityTokens, stripSalesEntityTokens } from '@/utils/sales-ai-entities';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import FilePickerTrigger from '@/components/ui/FilePickerTrigger.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

defineOptions({ name: 'SalesAIChatDrawer' });

const props = defineProps({
  open: { type: Boolean, default: false },
});
const emit = defineEmits(['update:open', 'close']);

const STORAGE_KEY = 'sales-ai-chat-messages-v1';
const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();

// 通过 useAIChatSession 内置的 registerSessionStore（storageKeys: [storageKey]）在登出时自动清理会话
const {
  messages,
  appendUserMessage,
  beginAssistantDraft,
  applyStreamState,
  finalizeAssistantDraft,
  discardEmptyAssistantDraft,
  removeImagesFromLatestUserMessage,
  resetMessages,
} = useAIChatSession({
  storageKey: STORAGE_KEY,
  welcomeContent: t('sales.ai.welcome'),
  renderAssistantHtml: (content) => renderMarkdown(stripSalesEntityTokens(content)),
});

const {
  stream: startAIStream,
  cancel: cancelAIStream,
  fullContent,
  displayedContent: streamContent,
  isLoading: isStreamLoading,
  isStreaming: isAIStreaming,
  toolStatus,
} = useAIStream({ endpoint: API.SALES_AI_STREAM });

const isStreaming = computed(() => isStreamLoading.value || isAIStreaming.value);
const isBusy = computed(() => isStreaming.value || isAwaitingAssistant.value);

const userInput = ref('');
const attachedImage = ref(null);
const filePickerRef = ref(null);
const messageContainer = ref(null);
const panelRef = ref(null);
const isAwaitingAssistant = ref(false);
const shouldAutoFollow = ref(true);
let sendSeq = 0;
let awaitingDelayTimer = null;

const { compressImageToDataUrl } = useImageCompression({
  maxSizeMB: 1.2,
  maxWidthOrHeight: 1600,
  initialQuality: 0.85,
  fileType: 'image/jpeg',
  applyWatermark: false,
});

// 接入全局 Modal 栈（Z-Index 分层、Body 滚动锁定、栈顶 Esc 检测）与焦点陷阱
const { generateModalId, register, unregister, getZIndex, isTopLayer } = useModalStack();
const modalId = ref(generateModalId());
let isRegistered = false;
const backdropZIndex = computed(() => Number(getZIndex(modalId.value)) || 1000);

useFocusTrap({
  active: computed(() => Boolean(props.open)),
  getContainer: () => panelRef.value || null,
  autoFocus: () => 'container',
  initialFocusScopeSelector: '[data-sales-ai-body]',
  isTopGuard: () => isTopLayer(modalId.value),
  onEscape: (e) => {
    e?.preventDefault?.();
    closeDrawer();
  },
});

watch(
  () => props.open,
  (visible) => {
    if (visible) {
      if (!isRegistered) {
        register(modalId.value);
        isRegistered = true;
      }
      nextTick(scrollToBottom);
    } else if (isRegistered) {
      isRegistered = false;
      unregister(modalId.value);
      if (isBusy.value) {
        sendSeq += 1;
        cancelAIStream?.();
        isAwaitingAssistant.value = false;
      }
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  if (isRegistered) {
    isRegistered = false;
    unregister(modalId.value);
  }
  if (awaitingDelayTimer) clearTimeout(awaitingDelayTimer);
});

const closeDrawer = () => {
  emit('update:open', false);
  emit('close');
};

// 路由上下文解析：商品详情 / 订单详情 / 首页与搜索页
const currentEntityContext = computed(() => {
  const path = route.path || '';
  const rawId = String(route.params?.id || '').trim();
  const segmentId = (() => {
    const parts = path.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : '';
  })();

  const isOrderDetail =
    route.name === 'SalesDetail' || /^\/sales\/(?:orders|detail)\/[^/]+/.test(path);
  if (isOrderDetail) {
    return { path, selectedType: 'order', selectedId: rawId || segmentId, kind: 'order' };
  }
  const isProductDetail =
    route.name === 'SalesProductDetail' || /^\/sales\/products\/[^/]+/.test(path);
  if (isProductDetail) {
    return { path, selectedType: 'product', selectedId: rawId || segmentId, kind: 'product' };
  }
  return { path, selectedType: '', selectedId: '', kind: 'home' };
});

const contextHintLabel = computed(() => {
  const ctx = currentEntityContext.value;
  if (ctx.kind === 'product') return t('sales.ai.contextProduct');
  if (ctx.kind === 'order') return t('sales.ai.contextOrder');
  return t('sales.ai.contextGeneral');
});

const suggestionChips = computed(() => {
  const kind = currentEntityContext.value.kind;
  if (kind === 'product') {
    return [t('sales.ai.suggestions.productSizes'), t('sales.ai.suggestions.productNearbyStock')];
  }
  if (kind === 'order') {
    return [t('sales.ai.suggestions.orderLogistics'), t('sales.ai.suggestions.orderTimeline')];
  }
  return [
    t('sales.ai.suggestions.findBlackCashmere'),
    t('sales.ai.suggestions.myArrivedOrders'),
    t('sales.ai.suggestions.myMonthOrders'),
  ];
});

const TOOL_LABEL_KEYS = {
  salesSearchProducts: 'sales.ai.toolSearchingProducts',
  salesGetProductDetail: 'sales.ai.toolCheckingStock',
  salesVisualSearchProducts: 'sales.ai.toolVisualSearching',
  salesSearchMyOrders: 'sales.ai.toolSearchingOrders',
  salesGetMyOrderDetail: 'sales.ai.toolCheckingOrderDetail',
  salesGetMyOrderStats: 'sales.ai.toolCalculatingStats',
};

const toolStatusLabel = computed(() => {
  const key = TOOL_LABEL_KEYS[toolStatus.value];
  return key ? t(key) : t('sales.ai.toolRunning');
});

const canSend = computed(
  () =>
    (Boolean(String(userInput.value || '').trim()) || Boolean(attachedImage.value)) && !isBusy.value
);

const isMessagePending = (index) =>
  isBusy.value &&
  index === messages.value.length - 1 &&
  messages.value[index]?.role === 'assistant';

const getUserText = (msg) => {
  const c = msg?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  return '';
};

const getUserImages = (msg) => {
  const c = msg?.content;
  if (!Array.isArray(c)) return [];
  return c
    .filter((part) => part?.type === 'image_url' && typeof part.image_url?.url === 'string')
    .map((part) => part.image_url.url);
};

const getMessageEntities = (msg) =>
  typeof msg?.content === 'string' ? extractSalesEntityTokens(msg.content) : [];

const handleEntityJump = (entity) => {
  if (!entity?.to) return;
  closeDrawer();
  router.push(entity.to);
};

const handleMessagesScroll = () => {
  const el = messageContainer.value;
  if (!el) return;
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
  shouldAutoFollow.value = distance < 64;
};

async function scrollToBottom() {
  await nextTick();
  const el = messageContainer.value;
  if (el && shouldAutoFollow.value) {
    el.scrollTop = el.scrollHeight;
  }
}

watch([fullContent, streamContent, toolStatus], ([full, displayed]) => {
  if (isStreaming.value || isAwaitingAssistant.value || full || displayed) {
    applyStreamState({ fullContent: full, displayedContent: displayed });
    void scrollToBottom();
  }
});

const handleFile = async (file) => {
  if (!file) return;
  if (!file.type.startsWith('image/') && !file.name?.match(/\.(jpg|jpeg|png|webp|gif)$/i)) {
    addToast({ message: t('sales.ai.onlyImages'), type: 'error' });
    return;
  }
  try {
    const result = await compressImageToDataUrl(file);
    attachedImage.value = result.dataUrl;
  } catch {
    addToast({ message: t('sales.ai.imageError'), type: 'error' });
  }
};

const triggerFileInput = () => {
  void filePickerRef.value?.open?.();
};

const handleSuggestionClick = (text) => {
  if (isBusy.value) return;
  void sendMessage(text);
};

const handleSendOrStop = () => {
  if (isBusy.value) {
    sendSeq += 1;
    cancelAIStream?.();
    isAwaitingAssistant.value = false;
    if (awaitingDelayTimer) {
      clearTimeout(awaitingDelayTimer);
      awaitingDelayTimer = null;
    }
    // 停止后落定已收到的助手正文；若仍为空草稿则由 finalizeAssistantDraft 自动移除
    finalizeAssistantDraft(fullContent.value || '');
    return;
  }
  void sendMessage();
};

const sendMessage = async (overrideText) => {
  if (isBusy.value) return;
  const query = String(overrideText !== undefined ? overrideText : userInput.value).trim();
  const image = attachedImage.value;
  if (!query && !image) return;

  const userParts = [];
  if (query) userParts.push({ type: 'text', text: query });
  else if (image) userParts.push({ type: 'text', text: t('sales.ai.analyzeImagePrompt') });
  if (image) userParts.push({ type: 'image_url', image_url: { url: image } });

  const currentSeq = ++sendSeq;
  if (awaitingDelayTimer) {
    clearTimeout(awaitingDelayTimer);
    awaitingDelayTimer = null;
  }

  appendUserMessage(userParts);
  if (overrideText === undefined) userInput.value = '';
  attachedImage.value = null;
  shouldAutoFollow.value = true;
  isAwaitingAssistant.value = true;
  await scrollToBottom();
  beginAssistantDraft();

  const historyToSend = messages.value
    .slice(-8, -1)
    .map(({ role, content }) => ({ role, content }));

  try {
    await startAIStream({
      messages: historyToSend,
      context: {
        path: currentEntityContext.value.path,
        selectedId: currentEntityContext.value.selectedId || null,
        selectedType: currentEntityContext.value.selectedType || null,
      },
    });
    if (currentSeq !== sendSeq) return;

    const lastMsg = messages.value[messages.value.length - 1];
    if (lastMsg?.role === 'assistant') {
      finalizeAssistantDraft(fullContent.value || '');
    }
  } catch (err) {
    if (currentSeq !== sendSeq) return;
    discardEmptyAssistantDraft();
    if (err?.isImageError) {
      removeImagesFromLatestUserMessage();
    }
  } finally {
    if (currentSeq === sendSeq) {
      isAwaitingAssistant.value = false;
      await scrollToBottom();
    }
  }
};

const handleClearChat = () => {
  if (isBusy.value) return;
  resetMessages();
};
</script>

<style scoped>
.sales-ai-markdown :deep(p) {
  margin: 0 0 0.5rem;
}
.sales-ai-markdown :deep(p:last-child) {
  margin-bottom: 0;
}
.sales-ai-markdown :deep(ul),
.sales-ai-markdown :deep(ol) {
  margin: 0.25rem 0 0.5rem;
  padding-left: 1.2rem;
}
.sales-ai-markdown :deep(li) {
  margin-bottom: 0.2rem;
}
.sales-ai-markdown :deep(strong) {
  font-weight: 600;
  color: var(--text-main);
}
.sales-ai-markdown :deep(code) {
  font-family: var(--sales-font-mono, monospace);
  font-size: 0.85em;
  background: var(--bg-muted);
  border-radius: 0.3rem;
  padding: 0.05rem 0.3rem;
}

.sales-fade-enter-active,
.sales-fade-leave-active {
  transition: opacity 0.22s ease;
}
.sales-fade-enter-from,
.sales-fade-leave-to {
  opacity: 0;
}
</style>
