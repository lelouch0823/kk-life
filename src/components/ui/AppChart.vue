<template>
  <figure
    class="app-chart relative flex w-full flex-col"
    :style="containerStyle"
    :aria-label="ariaLabel || undefined"
    data-testid="app-chart"
  >
    <!-- Loading State -->
    <div
      v-if="loading"
      role="status"
      :aria-label="t('common.loading', '加载中...')"
      class="flex flex-1 flex-col justify-end gap-3 rounded-xl border border-(--border-subtle) bg-(--bg-muted)/60 p-4"
    >
      <div class="flex h-full items-end gap-3">
        <span class="h-2/5 flex-1 rounded-t-md bg-(--border-color)/70" />
        <span class="h-3/5 flex-1 rounded-t-md bg-(--border-color)/70" />
        <span class="h-4/5 flex-1 rounded-t-md bg-(--border-color)/70" />
        <span class="h-1/2 flex-1 rounded-t-md bg-(--border-color)/70" />
        <span class="h-3/4 flex-1 rounded-t-md bg-(--border-color)/70" />
      </div>
    </div>

    <!-- Empty State -->
    <div
      v-else-if="empty"
      data-testid="app-chart-empty"
      class="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-(--border-color) bg-(--bg-muted)/30 px-4 text-center text-(--text-secondary)"
    >
      <slot name="empty">
        <AppIcon name="chart-bar" class="size-8 text-(--text-muted) opacity-60" />
        <p class="text-sm">{{ emptyText || t('common.noData', '暂无数据') }}</p>
      </slot>
    </div>

    <!-- Chart Canvas -->
    <div v-else class="relative min-h-0 w-full flex-1">
      <canvas
        ref="canvasRef"
        role="img"
        :aria-label="ariaLabel || t('stats.businessOverview', '统计图表')"
        :aria-describedby="description ? descriptionId : undefined"
      />
    </div>

    <figcaption v-if="description" :id="descriptionId" class="sr-only">
      {{ description }}
    </figcaption>
  </figure>
</template>

<script setup>
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  useId,
  watch,
} from 'vue';
import { Chart } from '@/utils/chart-setup';
import { useChartTheme } from '@/composables/useChartTheme';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  /** 完整 Chart.js 配置对象，或返回配置对象的工厂函数（推荐函数形态，切主题自动读取最新 Token） */
  config: {
    type: [Object, Function],
    default: null,
  },
  type: {
    type: String,
    default: 'line',
  },
  data: {
    type: Object,
    default: null,
  },
  options: {
    type: Object,
    default: () => ({}),
  },
  plugins: {
    type: Array,
    default: () => [],
  },
  loading: {
    type: Boolean,
    default: false,
  },
  empty: {
    type: Boolean,
    default: false,
  },
  emptyText: {
    type: String,
    default: '',
  },
  height: {
    type: [String, Number],
    default: '280px',
  },
  ariaLabel: {
    type: String,
    default: '',
  },
  description: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['ready', 'error']);

const { t } = useI18n();
const canvasRef = ref(null);
const descriptionId = useId();
let chartInstance = null;

const containerStyle = computed(() => ({
  height: typeof props.height === 'number' ? `${props.height}px` : props.height,
}));

const destroyChart = () => {
  if (chartInstance) {
    try {
      chartInstance.destroy();
    } catch {
      // ignore destroy errors
    }
    chartInstance = null;
  }
  const canvas = canvasRef.value;
  if (canvas) {
    try {
      Chart.getChart(canvas)?.destroy();
    } catch {
      // ignore stale registry errors
    }
  }
};

const resolveChartConfig = () => {
  if (typeof props.config === 'function') {
    return props.config();
  }
  if (props.config && typeof props.config === 'object') {
    return props.config;
  }
  if (!props.data) return null;
  return {
    type: props.type,
    data: props.data,
    options: props.options,
    plugins: props.plugins,
  };
};

const renderChart = async () => {
  if (props.loading || props.empty) {
    destroyChart();
    return;
  }

  await nextTick();
  const canvas = canvasRef.value;
  if (!canvas) return;

  destroyChart();

  const resolvedConfig = resolveChartConfig();
  if (!resolvedConfig) return;

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    chartInstance = new Chart(ctx, resolvedConfig);
    emit('ready', chartInstance);
  } catch (err) {
    console.error('[AppChart] Failed to initialize chart:', err);
    emit('error', err);
  }
};

const themeWatcher = useChartTheme(() => {
  renderChart();
});

watch(
  () => [props.loading, props.empty, props.config, props.type, props.data, props.options, props.plugins],
  () => {
    renderChart();
  },
  { deep: false }
);

onMounted(() => {
  themeWatcher.start();
  renderChart();
});

onActivated(() => {
  themeWatcher.start();
  renderChart();
});

onDeactivated(() => {
  themeWatcher.stop();
});

onBeforeUnmount(() => {
  themeWatcher.stop();
  destroyChart();
});

defineExpose({
  getChartInstance: () => chartInstance,
  rebuild: renderChart,
});
</script>
