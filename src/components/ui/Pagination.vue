<template>
  <nav
    v-if="totalPages > 1"
    class="flex justify-center"
    :class="containerClass"
    :aria-label="t('common.pagination', '分页')"
  >
    <div class="flex flex-wrap items-center justify-center gap-1">
      <!-- 上一页 -->
      <Tooltip v-if="showPrevNext" :content="t('common.prevPage', '上一页')">
        <button
          type="button"
          :disabled="currentPage === 1"
          class="inline-flex min-h-9 min-w-9 items-center justify-center rounded-md px-2.5 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none disabled:cursor-not-allowed disabled:opacity-40"
          :class="
            currentPage === 1
              ? 'text-(--text-muted)'
              : 'text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)'
          "
          :aria-label="t('common.prevPage', '上一页')"
          @click="goToPage(currentPage - 1)"
        >
          <AppIcon name="chevron-left" class="size-4" />
        </button>
      </Tooltip>

      <!-- 页码（省略号会出现两次，用索引作 key 避免重复键） -->
      <template v-for="(page, index) in visiblePages" :key="`${page}-${index}`">
        <span
          v-if="page === '...'"
          aria-hidden="true"
          class="inline-flex min-h-9 min-w-8 items-center justify-center px-2 text-sm text-(--text-muted)"
        >
          ...
        </span>
        <button
          v-else
          type="button"
          class="inline-flex min-h-9 min-w-9 items-center justify-center rounded-md px-3 text-sm tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none"
          :class="
            page === currentPage
              ? 'bg-primary font-bold text-(--text-inverse) shadow-xs'
              : 'text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)'
          "
          :aria-current="page === currentPage ? 'page' : undefined"
          @click="goToPage(page)"
        >
          {{ page }}
        </button>
      </template>

      <!-- 下一页 -->
      <Tooltip v-if="showPrevNext" :content="t('common.nextPage', '下一页')">
        <button
          type="button"
          :disabled="currentPage === totalPages"
          class="inline-flex min-h-9 min-w-9 items-center justify-center rounded-md px-2.5 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none disabled:cursor-not-allowed disabled:opacity-40"
          :class="
            currentPage === totalPages
              ? 'text-(--text-muted)'
              : 'text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)'
          "
          :aria-label="t('common.nextPage', '下一页')"
          @click="goToPage(currentPage + 1)"
        >
          <AppIcon name="chevron-right" class="size-4" />
        </button>
      </Tooltip>
    </div>
  </nav>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';
import Tooltip from '@/components/ui/Tooltip.vue';

const { t } = useI18n();

const props = defineProps({
  currentPage: {
    type: Number,
    required: true,
  },
  totalPages: {
    type: Number,
    required: true,
  },
  maxVisible: {
    type: Number,
    default: 5,
  },
  showPrevNext: {
    type: Boolean,
    default: true,
  },
  containerClass: { type: String, default: '' },
});

const emit = defineEmits(['update:currentPage', 'change']);

const visiblePages = computed(() => {
  const total = props.totalPages;
  const current = props.currentPage;
  // 至少需要容纳 首页 + 窗口 + 末页 的结构，过小的 maxVisible 会被提升
  const max = Math.max(props.maxVisible, 5);

  if (total <= max) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }

  // 中间窗口可展示的页码数（扣除常驻的首尾两页）
  const middleCount = max - 2;
  let start;
  let end;

  if (current < max - 1) {
    // 靠近起始端：1..(max-1) … total，保证第 1 页与当前页可见
    start = 2;
    end = max - 1;
  } else if (current > total - (max - 2)) {
    // 靠近末端：1 … (total-max+2)..total
    start = total - max + 2;
    end = total - 1;
  } else {
    // 中段：以当前页为中心的窗口
    start = current - Math.floor((middleCount - 1) / 2);
    end = start + middleCount - 1;
  }

  start = Math.max(2, start);
  end = Math.min(total - 1, end);

  const pages = [1];
  if (start > 2) pages.push('...');
  for (let i = start; i <= end; i++) pages.push(i);
  if (end < total - 1) pages.push('...');
  pages.push(total);

  return pages;
});

const goToPage = (page) => {
  if (page < 1 || page > props.totalPages || page === props.currentPage) return;
  emit('update:currentPage', page);
  emit('change', page);
};
</script>
