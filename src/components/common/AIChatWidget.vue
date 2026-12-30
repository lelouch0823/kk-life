<template>
  <!-- 添加到组件根部的外层包装，通过 useModalStack 语义分层 zIndex 彻底消除遮挡 ConfirmDialog 的死锁 -->
  <div class="pointer-events-none fixed inset-0 overflow-hidden" :style="{ zIndex: widgetZIndex }">
    <transition
      enter-active-class="transition-[transform,opacity] duration-300 ease-out-expo motion-reduce:transition-none"
      enter-from-class="translate-y-4 transform scale-95 opacity-0 motion-reduce:translate-y-0 motion-reduce:scale-100"
      enter-to-class="translate-y-0 transform scale-100 opacity-100"
      leave-active-class="transition-[transform,opacity] duration-200 ease-out-expo motion-reduce:transition-none"
      leave-from-class="translate-y-0 transform scale-100 opacity-100"
      leave-to-class="translate-y-4 transform scale-95 opacity-0 motion-reduce:translate-y-0 motion-reduce:scale-100"
    >
      <div
        v-if="isOpen"
        ref="widgetEl"
        tabindex="-1"
        role="dialog"
        :aria-modal="isMobile ? 'true' : 'false'"
        :aria-label="t('ai.assistant')"
        :style="
          isMobile
            ? undefined
            : {
                left: `${x}px`,
                top: `${y}px`,
                width: `${width}px`,
                height: `${height}px`,
              }
        "
        :class="[
          'pointer-events-auto flex flex-col overflow-hidden transition-transform focus:outline-none motion-reduce:transition-none',
          isMobile
            ? 'fixed inset-0 h-dvh rounded-none border-0'
            : 'absolute min-h-[300px] max-w-[calc(100vw-2rem)] min-w-[320px]',
        ]"
      >
        <AppCard
          padding="p-0"
          body-class="flex min-h-0 flex-1 flex-col"
          class="flex h-full min-h-0 flex-col border-(--border-color) shadow-2xl backdrop-blur-xl"
        >
          <!-- Header -->
          <div
            ref="dragHandleEl"
            class="bg-primary flex shrink-0 items-center justify-between p-4 text-(--text-inverse) transition-colors"
            :class="
              isMobile
                ? 'pt-[calc(1rem+env(safe-area-inset-top,0px))] pr-[calc(1rem+env(safe-area-inset-right,0px))] pl-[calc(1rem+env(safe-area-inset-left,0px))]'
                : 'cursor-move hover:bg-primary/90'
            "
          >
            <div class="flex items-center gap-3">
              <div class="flex size-8 items-center justify-center rounded-lg bg-(--bg-card)/20">
                <AppIcon name="bolt" class="size-5" />
              </div>
              <div>
                <h3 class="text-sm font-bold">{{ t('ai.assistant') }}</h3>
                <p class="text-xs opacity-70">{{ t('ai.subtitle') }}</p>
              </div>
            </div>
            <ActionBar class="w-auto shrink-0 border-none bg-transparent px-0 py-0 shadow-none">
              <AppButton
                v-if="messages.length > 1"
                :aria-label="t('ai.clear')"
                :title="t('ai.clear')"
                variant="ghost"
                size="sm"
                icon-only
                class="text-(--text-inverse) hover:bg-(--bg-card)/10 hover:text-(--text-inverse)"
                @click="clearHistory"
              >
                <template #icon-left>
                  <AppIcon name="trash" class="size-5" />
                </template>
              </AppButton>
              <AppButton
                :aria-label="t('common.close')"
                :title="t('common.close')"
                variant="ghost"
                size="sm"
                icon-only
                class="text-(--text-inverse) hover:bg-(--bg-card)/10 hover:text-(--text-inverse)"
                @click="close"
              >
                <template #icon-left>
                  <AppIcon name="x-mark" class="size-5" />
                </template>
              </AppButton>
            </ActionBar>
          </div>

          <!-- Messages Area -->
          <div
            ref="messageContainer"
            role="log"
            aria-live="polite"
            aria-relevant="additions text"
            :aria-label="t('ai.assistant')"
            class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4"
            @scroll.passive="handleMessagesScroll"
          >
            <ChatMessage
              v-for="(msg, index) in messages"
              :key="index"
              :message="msg"
              :is-thinking="
                msg.role === 'assistant' &&
                index === messages.length - 1 &&
                (isThinking || isAwaitingAssistant)
              "
              :tool-status="
                msg.role === 'assistant' && index === messages.length - 1 ? toolStatus : ''
              "
              :show-report-button="shouldShowReportButtonForMessage(msg, index)"
              :is-generating-report="isGeneratingReport && generatingReportIndex === index"
              @generate-report="generateReport(index)"
            />
            <AIChatActionPanel
              v-if="actionCard"
              :action="actionCard"
              @select="handleCandidateSelect"
              @confirm="confirmAction"
              @cancel="cancelAction"
            />
          </div>
          <!-- Input Area -->
          <div
            class="shrink-0 border-t border-(--border-color) bg-(--bg-card) px-4 pt-1 pb-4 transition-colors duration-200"
            :class="[
              isImageHovering ? 'border-primary/30 bg-primary/5' : '',
              isMobile
                ? 'pr-[calc(1rem+env(safe-area-inset-right,0px))] pb-[calc(1rem+env(safe-area-inset-bottom,0px))] pl-[calc(1rem+env(safe-area-inset-left,0px))]'
                : '',
            ]"
            @dragover.prevent="isImageHovering = true"
            @dragleave.prevent="isImageHovering = false"
            @drop.prevent="onDrop"
          >
            <AISuggestions class="-mx-4 mb-2" :suggestions="suggestions" @select="handleSuggestion" />

            <!-- Image Attachment Preview -->
            <div v-if="attachedImage" class="relative mb-3 inline-block">
              <div
                class="flex size-16 items-center justify-center overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-muted) shadow-sm"
              >
                <img
                  :src="attachedImage"
                  :alt="t('ai.attachedImage')"
                  loading="lazy"
                  decoding="async"
                  class="max-h-full max-w-full object-cover"
                />
              </div>
              <AppButton
                type="button"
                variant="danger"
                size="xs"
                shape="circle"
                icon-only
                :aria-label="t('ai.removeAttachment', '移除附件')"
                :title="t('ai.removeAttachment', '移除附件')"
                class="absolute -top-2.5 -right-2.5 shadow-sm"
                @click="attachedImage = null"
              >
                <template #icon-left>
                  <AppIcon name="x-mark" class="size-3.5" />
                </template>
              </AppButton>
            </div>

            <form class="relative flex items-end gap-2" @submit.prevent="sendMessage">
              <input
                ref="fileInput"
                type="file"
                class="hidden"
                accept="image/*"
                @change="onFileSelect"
              />
              <AppButton
                :disabled="isStreamingLoading"
                type="button"
                :aria-label="t('ai.uploadImage', '上传图片')"
                :title="t('ai.uploadImage', '上传图片')"
                variant="ghost"
                size="md"
                icon-only
                class="mb-0.5 shrink-0 rounded-xl"
                @click="triggerFileInput"
              >
                <template #icon-left>
                  <AppIcon name="photo" class="size-5" />
                </template>
              </AppButton>
              <div class="relative flex-1">
                <AppInput
                  v-model="userInput"
                  :disabled="isStreamingLoading"
                  :placeholder="t('ai.placeholder')"
                  :aria-label="t('ai.placeholder')"
                  class="[&_input]:rounded-xl [&_input]:border-none [&_input]:bg-(--bg-muted) [&_input]:py-3 [&_input]:pr-12"
                  @paste="onPaste"
                />
                <!-- 生成中：停止按钮（保留已生成的部分内容） -->
                <AppButton
                  v-if="isStreamingLoading || isAIStreaming || isAwaitingAssistant"
                  variant="ghost"
                  size="sm"
                  icon-only
                  class="text-danger absolute top-1.5 right-2 hover:bg-danger/10 hover:text-danger"
                  :aria-label="t('ai.stopGenerating', '停止生成')"
                  :title="t('ai.stopGenerating', '停止生成')"
                  @click="handleStopGeneration"
                >
                  <template #icon-left>
                    <AppIcon name="stop" class="size-5" />
                  </template>
                </AppButton>
                <AppButton
                  v-else
                  :disabled="(!userInput.trim() && !attachedImage) || isStreamingLoading"
                  type="submit"
                  variant="ghost"
                  size="sm"
                  icon-only
                  :aria-label="t('ai.send', '发送')"
                  class="absolute top-1.5 right-2 text-primary hover:bg-primary/10 hover:text-primary"
                >
                  <template #icon-left>
                    <AppIcon name="paper-airplane" class="size-5" />
                  </template>
                </AppButton>
              </div>
            </form>
          </div>

          <!-- Resize Handle (Desktop Only) -->
          <AppButton
            v-if="!isMobile"
            variant="ghost"
            size="xs"
            icon-only
            class="absolute right-0 bottom-0 z-10 size-6 cursor-se-resize items-end justify-end text-(--text-secondary) opacity-50 transition-opacity hover:opacity-100"
            :aria-label="t('ai.resize')"
            :title="t('ai.resize')"
            @mousedown.prevent="startResize"
          >
            <template #icon-left>
              <AppIcon name="bars-3" class="size-3" />
            </template>
          </AppButton>
        </AppCard>
      </div>
    </transition>
    <ConfirmDialog
      v-model="showClearConfirm"
      type="danger"
      :title="t('ai.clear')"
      :message="t('ai.clearConfirm')"
      @confirm="handleClearConfirm"
    />
  </div>
</template>

<script setup>
import { ref, nextTick, watch, computed, onUnmounted } from 'vue';
import { useRoute } from 'vue-router';
import { useDraggable, useStorage, useWindowSize } from '@vueuse/core';
import { useResponsive } from '@/composables/useResponsive';
import { API as API_URLS } from '@/utils/constants';
import ChatMessage from '@/components/common/ai/ChatMessage.vue';
import AISuggestions from '@/components/common/ai/AISuggestions.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCard from '@/components/ui/AppCard.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import ActionBar from '@/design-system/composed/ActionBar.vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useAI } from '@/composables/useAI';
import { useAIChatSession } from '@/composables/useAIChatSession';
import { useAIStream } from '@/composables/useAIStream';
import { useImageCompression } from '@/composables/useImageCompression';
import { useToast } from '@/composables/useToast';
import { useModalStack } from '@/composables/useModalStack';
import { useFocusTrap } from '@/composables/useFocusTrap';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { HTTP_TIMEOUT } from '@/utils/http-core';
import { isAbortError } from '@/utils/app-error';
import { openInNewTab } from '@/utils/browser';
import { sanitizeReportHtml } from '@/utils/report-html';
import { inferCurrentView, inferAIEntityContext } from '@/components/common/ai/context-inference';
import AIChatActionPanel from '@/components/common/ai/AIChatActionPanel.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';

const { isOpen, close, context, setContext } = useAI();
const { currentUser } = useAuth();
const { t } = useI18n();
// 严格 fail-closed：未水合 capabilities 或不具备总部权限与成本可见权限时禁止生成经营分析报告
const canGenerateReport = computed(() => {
  const cap = currentUser.value?.capabilities;
  if (!cap) return false;
  return Boolean((cap.isGlobalAdmin || cap.isGlobalManager) && cap.canViewCost);
});
const { addToast } = useToast();
const { generateModalId, registerLayer, unregister, getZIndex, isTopLayer } = useModalStack();
const widgetLayerId = generateModalId();
const { requestAuth } = useRequestAdapters();
const route = useRoute();
const { width: windowWidth, height: windowHeight } = useWindowSize();
// 移动判定统一走 useResponsive（与 Tailwind md 断点一致）：
// 此前自建 <= 768 与全站 < 768 判定相反而行为割裂
const { isMobile } = useResponsive();

const widgetBand = computed(() => (isMobile.value ? 'drawer' : 'floating'));
const widgetZIndex = computed(() => getZIndex(widgetLayerId, widgetBand.value));
const isMobileFullscreen = computed(() => Boolean(isOpen.value && isMobile.value));

watch(
  [isOpen, isMobile],
  ([open, mobile]) => {
    if (open) {
      registerLayer({
        id: widgetLayerId,
        band: mobile ? 'drawer' : 'floating',
        lockScroll: mobile,
        onEscape: () => close(),
      });
    } else {
      unregister(widgetLayerId);
    }
  },
  { immediate: true }
);

// 窗口尺寸与位置状态 (持久化)
// 默认右上角对齐 (避开顶栏):
const MIN_WIDTH = 320;
const MIN_HEIGHT = 300;
const EDGE_PADDING = 16;
const initialWidth = 420;
const initialHeight = 600;
// 右边距24px
const defaultX = Math.max(0, windowWidth.value - initialWidth - 24);
// 距离顶部 80px
const defaultY = 80;

const width = useStorage('ai-chat-width', initialWidth);
const height = useStorage('ai-chat-height', initialHeight);
const storedX = useStorage('ai-chat-x', defaultX);
const storedY = useStorage('ai-chat-y', defaultY);

const widgetEl = ref(null);
const dragHandleEl = ref(null);

// 移动端全屏模态接入共享焦点陷阱与焦点归还（ConfirmDialog 弹出时 isTopLayer 自动让位）
useFocusTrap({
  active: isMobileFullscreen,
  getContainer: () => widgetEl.value,
  autoFocus: 'first',
  isTopGuard: () => isTopLayer(widgetLayerId),
});

const { x, y } = useDraggable(widgetEl, {
  initialValue: {
    x: Math.max(0, Number(storedX.value) || 0),
    y: Math.max(0, Number(storedY.value) || 0),
  },
  handle: dragHandleEl,
  preventDefault: false,
});

// 统一钳制窗口坐标与尺寸至可视区内，严格保证 x >= 0、y >= 0 且不溢出右下边界
const clampWindowBounds = (vw = windowWidth.value, vh = windowHeight.value) => {
  if (vw <= 0 || vh <= 0) return;
  const maxW = Math.max(MIN_WIDTH, vw - EDGE_PADDING * 2);
  const maxH = Math.max(MIN_HEIGHT, vh - EDGE_PADDING * 2);
  const nextW = Math.min(Math.max(MIN_WIDTH, Number(width.value) || initialWidth), maxW);
  const nextH = Math.min(Math.max(MIN_HEIGHT, Number(height.value) || initialHeight), maxH);
  if (nextW !== width.value) width.value = nextW;
  if (nextH !== height.value) height.value = nextH;

  const maxX = Math.max(0, vw - nextW);
  const maxY = Math.max(0, vh - nextH);
  const nextX = Math.min(Math.max(0, Number(x.value) || 0), maxX);
  const nextY = Math.min(Math.max(0, Number(y.value) || 0), maxY);
  if (nextX !== x.value) x.value = nextX;
  if (nextY !== y.value) y.value = nextY;
};

watch([x, y], ([newX, newY]) => {
  const maxX = Math.max(0, windowWidth.value - width.value);
  const maxY = Math.max(0, windowHeight.value - height.value);
  const clampedX = Math.min(Math.max(0, Number(newX) || 0), maxX);
  const clampedY = Math.min(Math.max(0, Number(newY) || 0), maxY);
  if (clampedX !== x.value) x.value = clampedX;
  if (clampedY !== y.value) y.value = clampedY;
  storedX.value = clampedX;
  storedY.value = clampedY;
});

// 手动实现缩放大小逻辑
let isResizing = false;
let startX = 0;
let startY = 0;
let startWidth = 0;
let startHeight = 0;

const startResize = (e) => {
  isResizing = true;
  startX = e.clientX;
  startY = e.clientY;
  startWidth = width.value;
  startHeight = height.value;

  document.addEventListener('mousemove', onResize);
  document.addEventListener('mouseup', stopResize);
  // 防止拖动时选中文本
  document.body.style.userSelect = 'none';
};

const onResize = (e) => {
  if (!isResizing) return;
  requestAnimationFrame(() => {
    const safeX = Math.max(0, Number(x.value) || 0);
    const safeY = Math.max(0, Number(y.value) || 0);
    if (safeX !== x.value) x.value = safeX;
    if (safeY !== y.value) y.value = safeY;
    // 最小限制并防溢出
    const newW = Math.max(MIN_WIDTH, startWidth + (e.clientX - startX));
    const newH = Math.max(MIN_HEIGHT, startHeight + (e.clientY - startY));
    const maxW = Math.max(MIN_WIDTH, windowWidth.value - safeX - EDGE_PADDING);
    const maxH = Math.max(MIN_HEIGHT, windowHeight.value - safeY - EDGE_PADDING);
    width.value = Math.min(newW, maxW);
    height.value = Math.min(newH, maxH);
  });
};

const stopResize = () => {
  isResizing = false;
  document.removeEventListener('mousemove', onResize);
  document.removeEventListener('mouseup', stopResize);
  document.body.style.userSelect = '';
};

// 追踪待释放的报告 Blob URL 与定时器，组件卸载时立即清理避免内存/定时器泄漏
const pendingReportRevocations = new Map();
let reportAbortController = null;
let sendSeq = 0;
let awaitingDelayTimer = null;

const clearPendingReportRevocations = () => {
  for (const [url, timerId] of pendingReportRevocations.entries()) {
    clearTimeout(timerId);
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
  pendingReportRevocations.clear();
};

const abortReportRequest = () => {
  if (reportAbortController) {
    reportAbortController.abort();
    reportAbortController = null;
  }
};

// 安全清理：卸载时释放拖拽监听、浮层注册、报告请求、等待定时器与报告 Blob URL
onUnmounted(() => {
  sendSeq += 1;
  if (awaitingDelayTimer) {
    clearTimeout(awaitingDelayTimer);
    awaitingDelayTimer = null;
  }
  abortReportRequest();
  stopResize();
  unregister(widgetLayerId);
  clearPendingReportRevocations();
});

// 监听窗口打开以及大小变化限制溢出（含左上 x >= 0 / y >= 0 与右下边界）
watch(
  [windowWidth, windowHeight, isOpen],
  ([vw, vh, open]) => {
    if (open) {
      clampWindowBounds(vw, vh);
    }
  },
  { immediate: true }
);

// 从路由计算当前视图和标题（统一读取路由真实元字段 titleKey，次级兼容旧 title）
const currentView = computed(() => inferCurrentView(route.path));
const viewTitle = computed(() => {
  if (route.meta?.titleKey) {
    return t(route.meta.titleKey);
  }
  return route.meta?.title || document.title;
});
const currentEntityContext = computed(() =>
  inferAIEntityContext({
    view: currentView.value,
    params: route.params,
    query: route.query,
  })
);

const userInput = ref('');
const messageContainer = ref(null);

const attachedImage = ref(null);
const isImageHovering = ref(false);
const fileInput = ref(null);
const { compressImageToDataUrl } = useImageCompression({
  maxSizeMB: 1.2,
  maxWidthOrHeight: 1600,
  initialQuality: 0.9,
  fileType: 'image/jpeg',
  applyWatermark: false,
});

const handleFile = async (file) => {
  if (
    !file ||
    (!file.type.startsWith('image/') && !file.name?.match(/\.(jpg|jpeg|png|webp|gif)$/i))
  ) {
    addToast({ message: t('ai.onlyImages', '仅支持图片格式文件'), type: 'error' });
    return;
  }
  try {
    const result = await compressImageToDataUrl(file);
    attachedImage.value = result.dataUrl;
  } catch (err) {
    console.error('Image compression failed:', err);
    addToast({ message: t('ai.imageError', '处理图片失败'), type: 'error' });
  }
};

const triggerFileInput = () => fileInput.value?.click();
const onFileSelect = (e) => {
  const file = e.target.files?.[0];
  if (file) handleFile(file);
  if (e.target) e.target.value = '';
};
const onPaste = (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  for (let i = 0; i < items.length; i++) {
    if (items[i].type.startsWith('image/')) {
      const file = items[i].getAsFile();
      if (file) {
        handleFile(file);
        e.preventDefault();
        break;
      }
    }
  }
};
const onDrop = (e) => {
  isImageHovering.value = false;
  const file = e.dataTransfer?.files?.[0];
  if (file) handleFile(file);
};

// 自动感知上下文
watch(
  [currentView, currentEntityContext],
  ([view, entity]) => {
    setContext({
      path: '/' + view,
      pageTitle: viewTitle.value,
      selectedId: entity.selectedId,
      selectedType: entity.selectedType,
    });
  },
  { immediate: true }
);

// 主动建议逻辑（结合当前页面视图与 useAI context 选中实体类型给出针对性快捷问题）
const suggestions = computed(() => {
  const view = currentView.value;
  const selectedType = context.value?.selectedType || '';
  const hasSelectedEntity = Boolean(context.value?.selectedId);
  const sug = (key) => t(`ai.suggestions.${key}`);

  if (view === 'dashboard') {
    return [sug('dailyReport'), sug('monthlySalesRanking'), sug('systemStatus')];
  }
  if (view === 'orders' || view === 'order-detail') {
    return [sug('pendingOrders'), sug('todayNewOrders'), sug('weeklySalesTrend')];
  }
  if (view === 'customers') {
    if (hasSelectedEntity && selectedType === 'customer') {
      return [
        t('ai.suggestions.customerProfile', '分析当前客户的消费画像与 RFM 分层'),
        t('ai.suggestions.customerOrders', '查看这个客户最近的订单记录'),
        sug('weeklyNewCustomers'),
      ];
    }
    return [sug('weeklyNewCustomers'), sug('customerCount')];
  }
  if (view === 'inventory-dashboard') {
    return [
      t('ai.suggestions.inventoryLowStock', '当前有哪些低库存商品需要补货？'),
      t('ai.suggestions.inventoryZeroStock', '列出当前零库存的商品清单'),
      t('ai.suggestions.inventoryTopMoving', '近 30 天出库最多的商品排行'),
    ];
  }
  if (view === 'stocktakes' || selectedType === 'stocktake') {
    if (hasSelectedEntity && selectedType === 'stocktake') {
      return [
        t('ai.suggestions.stocktakeSelectedDetail', '帮我分析当前这个盘点单的盈亏差异'),
        t('ai.suggestions.stocktakeOngoing', '现在有哪些盘点单还在进行中？'),
      ];
    }
    return [
      t('ai.suggestions.stocktakeOngoing', '现在有哪些盘点单还在进行中？'),
      t('ai.suggestions.stocktakeDiff', '最近盘点单有哪些账实差异？'),
    ];
  }
  if (view === 'receivables') {
    return [
      t('ai.suggestions.receivablesTotal', '当前应收账款总额是多少？'),
      t('ai.suggestions.receivablesAging', '应收账款逾期账龄分布情况如何？'),
      t('ai.suggestions.receivablesTopDebtors', '欠款最多的前 10 位客户是谁？'),
    ];
  }
  if (selectedType === 'store_transfer') {
    return [
      t('ai.suggestions.storeTransferPending', '有哪些待处理的门店调拨单？'),
      t('ai.suggestions.storeTransferSelected', '帮我查一下相关门店的调拨进度'),
    ];
  }
  if (view === 'stores' || selectedType === 'store') {
    return [
      t('ai.suggestions.storeInventorySummary', '本店现货库存有哪些？'),
      t('ai.suggestions.storeTransferPending', '有哪些待处理的门店调拨单？'),
      t('ai.suggestions.storeList', '帮我列一下所有启用中的门店'),
    ];
  }
  if (view === 'audit-logs') {
    return [
      t('ai.suggestions.auditRecentDenied', '最近有哪些被拒绝的操作？'),
      t('ai.suggestions.auditAiActions', '今天 AI 助手执行了哪些写操作？'),
      t('ai.suggestions.auditFailedHigh', '最近有哪些失败或高风险审计事件？'),
    ];
  }
  if (view === 'purchase-orders') {
    return [
      t('ai.suggestions.purchaseSuggestions', '现在有哪些智能采购建议？'),
      t('ai.suggestions.purchaseStats', '采购单当前状态分布统计'),
    ];
  }
  if (view === 'products' || selectedType === 'product' || selectedType === 'variant') {
    return [
      t('ai.suggestions.productPriceRules', '这个商品有哪些零售/批发/VIP 售价规则？'),
      t('ai.suggestions.categoryTree', '帮我整理一下商品分类树'),
    ];
  }
  if (view === 'spaces' || view === 'space-detail') {
    return [sug('spaceUsage'), sug('recentActiveSpaces'), sug('downloadTop10')];
  }
  if (view === 'files') {
    return [sug('storageUsage'), sug('largeFileAnalysis'), sug('fileTypeDistribution')];
  }
  if (view === 'sales' || view === 'salespersons') {
    return [sug('myDailyPerformance'), sug('monthlyCommission')];
  }
  return [sug('dailyReport'), sug('pendingOrders'), sug('systemStatus')];
});

const handleSuggestion = (text) => {
  userInput.value = text;
  sendMessage();
};

const {
  messages,
  appendUserMessage,
  beginAssistantDraft,
  applyStreamState,
  finalizeAssistantDraft,
  discardEmptyAssistantDraft,
  resetMessages,
  removeImagesFromLatestUserMessage,
} = useAIChatSession({
  welcomeContent: t('ai.welcome'),
});

const {
  stream: startAIStream,
  cancel: cancelAIStream,
  fullContent,
  displayedContent: streamContent,
  isThinking,
  isLoading: isStreamingLoading,
  isStreaming: isAIStreaming,
  toolStatus,
  actionCard,
} = useAIStream();

// 停止生成：递增单调序号使旧请求的 finally 失效，中断流式请求并立即收口等待态
const handleStopGeneration = () => {
  if (!isStreamingLoading.value && !isAIStreaming.value && !isAwaitingAssistant.value) return;
  sendSeq += 1;
  if (awaitingDelayTimer) {
    clearTimeout(awaitingDelayTimer);
    awaitingDelayTimer = null;
  }
  cancelAIStream?.();
  isAwaitingAssistant.value = false;
};

const isGeneratingReport = ref(false);
const generatingReportIndex = ref(-1);
const isAwaitingAssistant = ref(false);
const awaitingSince = ref(0);
const shouldAutoFollow = ref(true);

const handleMessagesScroll = () => {
  const el = messageContainer.value;
  if (!el) return;
  const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  // 用户主动上翻超过 48px 停止抢夺滚动条；回到距底 24px 内自动恢复跟随
  if (distanceToBottom > 48) {
    shouldAutoFollow.value = false;
  } else if (distanceToBottom <= 24) {
    shouldAutoFollow.value = true;
  }
};

// 判断特定消息是否应显示报告按钮
const shouldShowReportButtonForMessage = (msg, index) => {
  if (!canGenerateReport.value) return false;
  // 正在流式传输时不显示
  if (isAIStreaming.value || isStreamingLoading.value) return false;
  // 必须是 assistant 消息
  if (msg.role !== 'assistant') return false;
  // 必须是最后一条 assistant 消息（避免重复显示）
  const lastAssistantIndex = messages.value
    .map((m, i) => (m.role === 'assistant' ? i : -1))
    .filter((i) => i >= 0)
    .pop();
  if (index !== lastAssistantIndex) return false;
  // 必须包含报告标记
  return msg.content?.includes('[REPORT_AVAILABLE]');
};

const scrollToBottom = async () => {
  await nextTick();
  if (messageContainer.value) {
    messageContainer.value.scrollTop = messageContainer.value.scrollHeight;
  }
};

const followBottomIfNeeded = () => {
  if (!shouldAutoFollow.value || !messageContainer.value) return;
  requestAnimationFrame(() => {
    if (!shouldAutoFollow.value || !messageContainer.value) return;
    messageContainer.value.scrollTop = messageContainer.value.scrollHeight;
  });
};

// 单一内容同步 + 尊重用户上翻意图的自动跟随 watcher
watch([fullContent, streamContent, toolStatus], ([full, displayed]) => {
  if (isAIStreaming.value || isAwaitingAssistant.value || full || displayed) {
    applyStreamState({ fullContent: full, displayedContent: displayed });
    followBottomIfNeeded();
  }
});

watch(
  isOpen,
  async (val) => {
    if (val) {
      shouldAutoFollow.value = true;
      await scrollToBottom();
    }
  },
  { immediate: true }
);

const showClearConfirm = ref(false);
const clearHistory = () => {
  showClearConfirm.value = true;
};
const handleClearConfirm = () => {
  resetMessages();
  showClearConfirm.value = false;
};

const pendingActionSessionId = ref(null);

const confirmAction = async () => {
  if (isStreamingLoading.value || isAIStreaming.value) return;
  pendingActionSessionId.value = actionCard.value?.sessionId || null;
  userInput.value = t('common.confirm');
  await sendMessage();
};

const cancelAction = async () => {
  if (isStreamingLoading.value || isAIStreaming.value) return;
  pendingActionSessionId.value = actionCard.value?.sessionId || null;
  userInput.value = t('common.cancel', '取消');
  await sendMessage();
};

const handleCandidateSelect = async ({ candidate } = {}) => {
  const value = String(candidate?.value || '').trim();
  if (!value || isStreamingLoading.value || isAIStreaming.value) return;
  pendingActionSessionId.value = actionCard.value?.sessionId || null;
  userInput.value = value;
  await sendMessage();
};

const sendMessage = async () => {
  if (
    (!userInput.value.trim() && !attachedImage.value) ||
    isStreamingLoading.value ||
    isAIStreaming.value
  )
    return;

  const userQuery = userInput.value.trim();
  const explicitActionSessionId = pendingActionSessionId.value;
  pendingActionSessionId.value = null;
  const currentImage = attachedImage.value;
  const userParts = [];
  if (userQuery) {
    userParts.push({ type: 'text', text: userQuery });
  } else if (currentImage) {
    userParts.push({ type: 'text', text: t('ai.analyzeImage', '请分析这张图片') });
  }
  if (currentImage) {
    userParts.push({ type: 'image_url', image_url: { url: currentImage } });
  }

  const currentSeq = ++sendSeq;
  if (awaitingDelayTimer) {
    clearTimeout(awaitingDelayTimer);
    awaitingDelayTimer = null;
  }

  appendUserMessage(userParts);
  userInput.value = '';
  attachedImage.value = null;
  // loading state managed by useAIStream
  toolStatus.value = '';
  const startedAt = Date.now();
  isAwaitingAssistant.value = true;
  awaitingSince.value = startedAt;
  shouldAutoFollow.value = true;
  await scrollToBottom();

  // Add placeholder for assistant response
  beginAssistantDraft();

  const historyToSend = messages.value
    .slice(-8, -1)
    .map(({ role, content }) => ({ role, content }));

  try {
    await startAIStream({
      messages: historyToSend,
      context: explicitActionSessionId
        ? { ...context.value, actionSessionId: explicitActionSessionId }
        : context.value,
    });

    if (currentSeq !== sendSeq) return;

    const lastMsg = messages.value[messages.value.length - 1];
    if (lastMsg && lastMsg.role === 'assistant') {
      // Final render with complete fullContent for proper markdown parsing
      let finalAssistantContent = fullContent.value;
      if (
        typeof finalAssistantContent === 'string' &&
        finalAssistantContent.includes('[IMAGE_UNSUPPORTED]')
      ) {
        addToast({
          message: t('ai.modelImageNotSupported', '当前模型不支持识别图片，请移除图片或切换模型。'),
          type: 'error',
        });
        finalAssistantContent = finalAssistantContent.replace('[IMAGE_UNSUPPORTED]', '').trim();
      }
      finalizeAssistantDraft(finalAssistantContent);
    }
  } catch (_err) {
    if (currentSeq !== sendSeq) return;
    // Error is handled in useAIStream (toast)
    discardEmptyAssistantDraft();
    if (_err?.isImageError) {
      removeImagesFromLatestUserMessage();
    }
  } finally {
    if (currentSeq === sendSeq) {
      const elapsed = Date.now() - startedAt;
      const minVisibleMs = 280;
      if (elapsed < minVisibleMs) {
        await new Promise((resolve) => {
          awaitingDelayTimer = setTimeout(() => {
            awaitingDelayTimer = null;
            resolve();
          }, minVisibleMs - elapsed);
        });
      }
      if (currentSeq === sendSeq) {
        isAwaitingAssistant.value = false;
        await scrollToBottom();
      }
    }
  }
};

/**
 * 生成并打开完整 HTML 报告（显式配置 LONG_OPERATION 长超时 + 卸载 AbortController 守卫）
 */
const generateReport = async (messageIndex = messages.value.length - 1) => {
  if (!canGenerateReport.value || isGeneratingReport.value) return;
  isGeneratingReport.value = true;
  generatingReportIndex.value = messageIndex;
  abortReportRequest();
  const controller = new AbortController();
  reportAbortController = controller;

  try {
    const response = await requestAuth(API_URLS.AI.REPORT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: context.value }),
      timeout: HTTP_TIMEOUT.LONG_OPERATION,
      signal: controller.signal,
    });

    if (controller.signal.aborted) return;

    const data = await response.json();
    if (controller.signal.aborted) return;
    const html = data.data?.html || data.html;

    if (!html) {
      throw new Error('No HTML content received');
    }

    // 先消毒再创建 Blob URL：blob: 继承应用 origin，未消毒 HTML 等同以应用身份执行注入脚本
    const safeHtml = sanitizeReportHtml(html);
    const blob = new Blob([safeHtml], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const openedWindow = openInNewTab(url);

    if (!openedWindow) {
      URL.revokeObjectURL(url);
      addToast({
        message: t('ai.reportPopupBlocked', '报告窗口被浏览器拦截，请允许弹出窗口后重试'),
        type: 'warning',
      });
      return;
    }

    // 延迟释放 URL 并登记到清理表，组件卸载时同步清理定时器与资源
    const timerId = setTimeout(() => {
      pendingReportRevocations.delete(url);
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }, 60000);
    pendingReportRevocations.set(url, timerId);

    addToast({ message: t('ai.reportGenerated'), type: 'success' });
  } catch (err) {
    if (controller.signal.aborted || isAbortError(err)) {
      return;
    }
    console.error('[AI Report] Error:', err);
    addToast({ message: t('ai.reportError'), type: 'error' });
  } finally {
    if (reportAbortController === controller) {
      reportAbortController = null;
      isGeneratingReport.value = false;
      generatingReportIndex.value = -1;
    }
  }
};
</script>

<style>
@reference "tailwindcss";

.markdown-body {
  @apply text-sm leading-relaxed text-(--text-main) break-words;
}
.markdown-body > *:first-child {
  margin-top: 0;
}
.markdown-body > *:last-child {
  margin-bottom: 0;
}
.markdown-body h1,
.markdown-body h2,
.markdown-body h3,
.markdown-body h4,
.markdown-body h5,
.markdown-body h6 {
  @apply text-(--text-main) font-semibold leading-snug mt-6 mb-3;
}
.markdown-body h1 {
  @apply text-[1.25em];
}
.markdown-body h2 {
  @apply text-[1.15em];
}
.markdown-body h3 {
  @apply text-[1.05em];
}
.markdown-body p {
  @apply mt-0 mb-3;
}
.markdown-body a {
  @apply text-(--color-info) no-underline border-b border-transparent transition-[border-color] duration-200;
}
.markdown-body a:hover {
  @apply border-b-(--color-info);
}
.markdown-body ul,
.markdown-body ol {
  @apply pl-6 mt-0 mb-3;
}
.markdown-body ul {
  list-style-type: disc;
}
.markdown-body ol {
  list-style-type: decimal;
}
.markdown-body li {
  @apply mb-1;
}
.markdown-body li > p {
  @apply mb-1;
}
.markdown-body blockquote {
  @apply my-0 mb-3 py-2 px-4 text-(--text-secondary) border-l-[3px] border-l-(--color-primary) bg-(--color-primary)/5 rounded-r-(--radius-sm);
}
.markdown-body blockquote p:last-child {
  margin-bottom: 0;
}
.markdown-body code {
  @apply text-(--text-main) bg-(--bg-muted) py-[0.2em] px-[0.4em] rounded-(--radius-sm) font-mono text-[0.85em];
}
.markdown-body pre {
  @apply bg-(--bg-muted) p-4 rounded-(--radius-lg) overflow-x-auto mt-0 mb-3 border border-(--border-color) shadow-[inset_0_1px_2px_var(--shadow-sm)];
}
.markdown-body pre code {
  @apply text-(--text-main) bg-transparent p-0 text-[0.85em] rounded-none whitespace-pre break-normal;
}
.markdown-body table {
  @apply w-full max-w-full border-collapse mt-0 mb-3 block overflow-x-auto whitespace-nowrap;
}
.markdown-body th,
.markdown-body td {
  @apply py-2 px-3 border border-(--border-color) text-[0.85em];
}
.markdown-body th {
  @apply font-semibold bg-(--bg-muted) text-(--text-secondary) text-left;
}
.markdown-body tr:nth-child(2n) {
  background-color: color-mix(in srgb, var(--bg-muted) 30%, transparent);
}
</style>
