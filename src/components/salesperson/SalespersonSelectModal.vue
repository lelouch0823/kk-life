<template>
  <Modal
    :model-value="show"
    size="md"
    :title="t('spaceManager.selectSalespersons')"
    body-class="!p-0"
    @update:model-value="$emit('update:show', $event)"
    @close="$emit('close')"
  >
    <div class="flex h-[60dvh] flex-col md:h-[500px]">
      <!-- 搜索栏 -->
      <div class="border-b border-(--border-color) px-4 py-3">
        <AppInput
          v-model="searchQuery"
          size="md"
          :placeholder="t('salesperson.searchPlaceholder', '搜索销售员')"
        >
          <template #prepend>
            <AppIcon name="magnifying-glass" class="size-4" />
          </template>
        </AppInput>
      </div>

      <!-- 列表内容区 -->
      <div class="flex-1 overflow-y-auto p-2">
        <!-- 加载中 -->
        <div v-if="loading" class="flex h-32 items-center justify-center">
          <AppIcon name="spinner" class="text-primary size-6 animate-spin" />
        </div>

        <!-- 加载失败状态（不与空列表混淆） -->
        <div
          v-else-if="loadError"
          role="alert"
          class="flex h-36 flex-col items-center justify-center gap-2 px-4 py-6 text-center"
        >
          <AppIcon name="exclamation-triangle" class="size-7 text-(--color-danger-text)" />
          <span class="text-sm text-(--color-danger-text)">{{ loadError }}</span>
          <AppButton
            variant="secondary"
            size="sm"
            :text="t('common.retry', '重试')"
            @click="loadSalespersons"
          />
        </div>

        <!-- 空状态 -->
        <div
          v-else-if="filteredSalespersons.length === 0"
          class="flex h-32 flex-col items-center justify-center py-8 text-(--text-muted)"
        >
          <AppIcon name="users" class="mb-2 size-8 opacity-50" />
          <span class="text-sm">{{ t('salesperson.noAvailable') }}</span>
        </div>

        <!-- 数据列表 -->
        <div v-else :role="multiple ? 'group' : 'radiogroup'" class="space-y-2">
          <AppCard
            v-for="sp in filteredSalespersons"
            :key="sp.id"
            clickable
            padding="p-3"
            :selected="localSelectedIds.includes(sp.id)"
            :role="multiple ? 'checkbox' : 'radio'"
            :aria-checked="localSelectedIds.includes(sp.id)"
            tabindex="0"
            class="group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            @click="toggleSelection(sp.id)"
            @keydown.enter.prevent="toggleSelection(sp.id)"
            @keydown.space.prevent="toggleSelection(sp.id)"
          >
            <div class="flex items-center gap-3 text-left">
              <span
                class="flex flex-shrink-0 items-center justify-center border transition-all duration-200"
                :class="[
                  multiple ? 'size-5 rounded' : 'size-5 rounded-full',
                  localSelectedIds.includes(sp.id)
                    ? 'border-primary bg-primary text-(--text-inverse) shadow-sm'
                    : 'group-hover:border-primary border-(--border-strong) bg-(--bg-card)',
                ]"
              >
                <template v-if="localSelectedIds.includes(sp.id)">
                  <AppIcon v-if="multiple" name="check" class="size-3.5" />
                  <span v-else class="size-2 rounded-full bg-(--text-inverse)"></span>
                </template>
              </span>

              <div
                class="flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-medium shadow-sm"
                :class="
                  localSelectedIds.includes(sp.id)
                    ? 'from-primary to-primary/70 shadow-primary/30 bg-gradient-to-br text-(--text-inverse)'
                    : 'border border-(--border-color) bg-(--bg-muted) text-(--text-secondary)'
                "
              >
                {{ getInitial(sp?.name) }}
              </div>

              <div class="flex-1 overflow-hidden">
                <div
                  class="truncate text-sm font-medium transition-colors"
                  :class="localSelectedIds.includes(sp.id) ? 'text-primary' : 'text-(--text-main)'"
                >
                  {{ sp?.name || '-' }}
                </div>
                <div v-if="sp?.store" class="truncate text-xs text-(--text-secondary)">
                  {{ sp.store }}
                </div>
              </div>
            </div>
          </AppCard>
        </div>
      </div>
    </div>

    <!-- 底部操作栏 -->
    <template #footer>
      <ActionBar class="w-full border-none bg-transparent px-0 py-0 shadow-none">
        <div class="text-sm text-(--text-secondary)">
          {{ t('common.selected') }}:
          <span class="text-primary font-semibold">{{ localSelectedIds.length }}</span>
        </div>
        <div class="flex gap-3">
          <AppButton
            variant="secondary"
            :text="t('common.cancel')"
            @click="handleCancel"
          />
          <AppButton
            variant="primary"
            :text="t('common.confirm')"
            @click="handleConfirm"
          />
        </div>
      </ActionBar>
    </template>
  </Modal>
</template>

<script setup>
import { ref, computed, onScopeDispose, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { API } from '@/utils/constants';
import { isAbortError } from '@/utils/app-error';
import { extractErrorMessage } from '@/utils/api-helpers';
import Modal from '@/components/ui/Modal.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCard from '@/components/ui/AppCard.vue';
import ActionBar from '@/design-system/composed/ActionBar.vue';

const props = defineProps({
  show: {
    type: Boolean,
    default: false,
  },
  initialSelectedIds: {
    type: Array,
    default: () => [],
  },
  multiple: {
    type: Boolean,
    default: true,
  },
  maxSelection: {
    type: Number,
    default: 0, // 0 = 无限制
  },
});

const emit = defineEmits(['update:show', 'close', 'confirm']);

const { t } = useI18n();
const { authFetch } = useAuth();

const loading = ref(false);
const loadError = ref('');
const salespersons = ref([]);
const searchQuery = ref('');

// 内部维护的选中态
const localSelectedIds = ref([]);

let loadSeq = 0;
let loadController = null;

const abortLoad = () => {
  loadSeq += 1;
  if (loadController) {
    loadController.abort();
    loadController = null;
  }
};

onScopeDispose(() => {
  abortLoad();
});

const getInitial = (name) => {
  const text = String(name || 'S').trim();
  return text ? text.charAt(0).toUpperCase() : 'S';
};

// 当弹窗打开时，初始化本地选中状态并加载数据；上次失败或为空时重新拉取
watch(
  () => props.show,
  (val) => {
    if (val) {
      localSelectedIds.value = [...props.initialSelectedIds];
      searchQuery.value = '';
      if (salespersons.value.length === 0 || loadError.value) {
        void loadSalespersons();
      }
    } else {
      abortLoad();
    }
  }
);

const loadSalespersons = async () => {
  const seq = ++loadSeq;
  if (loadController) {
    loadController.abort();
  }
  const controller = new AbortController();
  loadController = controller;

  loading.value = true;
  loadError.value = '';
  try {
    const response = await authFetch(`${API.SALESPERSONS}?limit=100`, {
      signal: controller.signal,
    });
    const result = await response.json();
    if (seq !== loadSeq) return;
    if (result?.success && Array.isArray(result.data)) {
      salespersons.value = result.data;
    } else {
      loadError.value = result?.error || result?.message || t('salesperson.loadFailed');
    }
  } catch (err) {
    if (seq !== loadSeq || isAbortError(err)) return;
    console.error('Load salespersons failed:', err);
    loadError.value = extractErrorMessage(err, t('salesperson.loadFailed'));
  } finally {
    if (loadController === controller) {
      loadController = null;
    }
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
};

const filteredSalespersons = computed(() => {
  if (!searchQuery.value.trim()) return salespersons.value;
  const q = searchQuery.value.trim().toLowerCase();
  return salespersons.value.filter((sp) => {
    const name = String(sp?.name || '').toLowerCase();
    const store = String(sp?.store || '').toLowerCase();
    return name.includes(q) || store.includes(q);
  });
});

const toggleSelection = (id) => {
  if (!props.multiple) {
    // 单选模式：直接替换，如果点击已选，允许取消（取决于业务需求，目前保持可取消状态以便灵活，或强制不取消）
    if (localSelectedIds.value[0] === id) {
      localSelectedIds.value = [];
    } else {
      localSelectedIds.value = [id];
    }
    return;
  }

  // 多选模式
  const index = localSelectedIds.value.indexOf(id);
  if (index > -1) {
    localSelectedIds.value.splice(index, 1);
  } else {
    if (props.maxSelection > 0 && localSelectedIds.value.length >= props.maxSelection) {
      // TODO: 若需要提示用户超过最大可选数量，可以在此处追加 Toast
      return;
    }
    localSelectedIds.value.push(id);
  }
};

const handleCancel = () => {
  emit('update:show', false);
  emit('close');
};

const handleConfirm = () => {
  const selectedObjects = salespersons.value.filter((sp) => localSelectedIds.value.includes(sp.id));
  emit('confirm', [...localSelectedIds.value], selectedObjects);
  emit('update:show', false);
};
</script>
