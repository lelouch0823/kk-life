<template>
  <Modal v-model="visible" :title="t('order.dashboard.statusDistribution')" size="md">
    <div class="p-6">
      <AppChart
        :config="buildChartConfig"
        :empty="!hasData"
        :empty-text="t('common.noData')"
        :aria-label="t('order.dashboard.statusDistribution')"
        height="256px"
      />

      <div v-if="hasData" class="mt-6 flex flex-wrap justify-center gap-4">
        <div v-for="entry in legendItems" :key="entry.key" class="flex items-center gap-2">
          <span
            class="size-3 rounded-full"
            :style="{ backgroundColor: entry.color }"
          ></span>
          <span class="text-sm text-(--text-secondary)">
            {{ entry.label }}: {{ entry.value }}
          </span>
        </div>
      </div>
    </div>
  </Modal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { useVModel } from '@vueuse/core';
import { hasEntries } from '@/utils/object-utils';
import { useI18n } from '@/composables/useI18n';
import { useChartTheme } from '@/composables/useChartTheme';
import { resolveDashboardStatusColor, getDashboardChartPalette } from '@/utils/dashboard-charts';
import Modal from '@/components/ui/Modal.vue';
import AppChart from '@/components/ui/AppChart.vue';
import { formatOrderStatusLabel } from '@/utils/display-labels';

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false,
  },
  distribution: {
    type: Object as () => Record<string, number>,
    default: () => ({}),
  },
});

const emit = defineEmits(['update:modelValue']);
const { t } = useI18n();

const visible = useVModel(props, 'modelValue', emit);
const themeRevision = ref(0);

const themeWatcher = useChartTheme(() => {
  themeRevision.value += 1;
});

// 仅在弹窗打开期间订阅主题变更，关闭或所在 Keep-Alive 视图失活后立即退订释放 MutationObserver
watch(
  visible,
  (isOpen) => {
    if (isOpen) {
      themeWatcher.start();
    } else {
      themeWatcher.stop();
    }
  },
  { immediate: true }
);

onDeactivated(() => {
  themeWatcher.stop();
});

onBeforeUnmount(() => {
  themeWatcher.stop();
});

const hasData = computed(() => {
  return hasEntries(props.distribution);
});

const legendItems = computed(() => {
  // 依赖 themeRevision，深/浅色切换后图例圆点颜色与饼图同步刷新
  void themeRevision.value;
  const palette = getDashboardChartPalette();
  return Object.entries(props.distribution || {}).map(([key, value]) => ({
    key,
    label: formatOrderStatusLabel(t, key),
    value,
    color: resolveDashboardStatusColor(key, palette),
  }));
});

const buildChartConfig = computed(() => {
  void themeRevision.value;
  const entries = Object.entries(props.distribution || {});
  return () => {
    const palette = getDashboardChartPalette();
    const labels = entries.map(([key]) => formatOrderStatusLabel(t, key));
    const data = entries.map(([, value]) => Number(value) || 0);
    const backgroundColor = entries.map(([key]) => resolveDashboardStatusColor(key, palette));

    return {
      type: 'pie',
      data: {
        labels,
        datasets: [
          {
            backgroundColor,
            data,
            borderWidth: 0,
            hoverOffset: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'bottom',
            display: false,
          },
          tooltip: {
            backgroundColor: palette.bgElevated,
            titleColor: palette.textMain,
            bodyColor: palette.textSecondary,
            borderColor: palette.border,
            borderWidth: 1,
          },
        },
      },
    };
  };
});
</script>
