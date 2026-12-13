<template>
  <Modal
    :model-value="modelValue"
    :title="isEditing ? t('product.categoryTree.edit') : t('product.categoryTree.add')"
    :closable="!parentSubmitting"
    :close-on-backdrop="!parentSubmitting"
    @update:model-value="$emit('update:modelValue', $event)"
    @close="$emit('update:modelValue', false)"
  >
    <div class="space-y-4">
      <!-- 分类名称 -->
      <div>
        <label class="mb-1 block text-sm font-medium text-(--text-main)">
          {{ t('product.form.name') }}
        </label>
        <AppInput
          v-model="form.name"
          :placeholder="t('product.categoryTree.name_placeholder')"
          :error="nameError"
          autofocus
        />
      </div>

      <!-- 父分类选择 -->
      <div>
        <label class="mb-1 block text-sm font-medium text-(--text-main)">
          {{ t('product.categoryTree.parent') }}
        </label>
        <Select
          v-model="form.parent_id"
          :options="[{ value: null, label: t('product.categoryTree.root') }, ...selectableParentOptions]"
          size="sm"
        />
      </div>

      <!-- 排序 -->
      <div>
        <label class="mb-1 block text-sm font-medium text-(--text-main)">
          {{ t('product.categoryTree.sort_order') }}
        </label>
        <AppInput
          v-model="form.sort_order"
          type="number"
          numeric
          min="0"
          :error="sortOrderError"
        />
      </div>
    </div>

    <template #footer>
      <div class="flex justify-end gap-2">
        <AppButton
          variant="white"
          :text="t('product.action.cancel')"
          :disabled="parentSubmitting"
          @click="$emit('update:modelValue', false)"
        />
        <AppButton
          variant="primary"
          :text="isEditing ? t('product.action.save') : t('product.categoryTree.add')"
          :loading="parentSubmitting"
          :disabled="parentSubmitting"
          @click="handleSubmit"
        />
      </div>
    </template>
  </Modal>
</template>

<script setup>
import { ref, reactive, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppButton from '@/components/ui/AppButton.vue';
import Select from '@/components/ui/Select.vue';

const { t } = useI18n();

const props = defineProps({
  modelValue: { type: Boolean, required: true },
  category: { type: Object, default: null },
  defaultParentId: { type: String, default: null },
  parentOptions: { type: Array, required: true },
  // 由父级驱动的提交状态：emit 是同步的，组件内自建的 loading
  // 只会亮一帧就复位，无法拦截双击重复提交
  parentSubmitting: { type: Boolean, default: false },
});

const emit = defineEmits(['update:modelValue', 'submit']);

const isEditing = computed(() => !!props.category);
const nameError = ref('');
const sortOrderError = ref('');

// 编辑态排除自身及其子孙节点，防止构造循环父级（同时兼容 level 缩进序与 parentId/parent_id 关系）
const selectableParentOptions = computed(() => {
  const selfId = props.category?.id;
  if (!selfId) return props.parentOptions;
  const list = Array.isArray(props.parentOptions) ? props.parentOptions : [];
  const excludedIds = new Set([selfId]);
  const selfIndex = list.findIndex((opt) => opt?.value === selfId);
  if (selfIndex >= 0 && typeof list[selfIndex]?.level === 'number') {
    const selfLevel = list[selfIndex].level;
    for (let i = selfIndex + 1; i < list.length; i += 1) {
      if (typeof list[i]?.level === 'number' && list[i].level > selfLevel) {
        excludedIds.add(list[i].value);
      } else {
        break;
      }
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const opt of list) {
      const parentRef = opt?.parentId ?? opt?.parent_id ?? null;
      if (parentRef && excludedIds.has(parentRef) && !excludedIds.has(opt.value)) {
        excludedIds.add(opt.value);
        changed = true;
      }
    }
  }
  return list.filter((opt) => !excludedIds.has(opt?.value));
});

const form = reactive({
  name: '',
  parent_id: null,
  sort_order: 0,
});

const syncFormFromProps = () => {
  nameError.value = '';
  sortOrderError.value = '';
  if (props.category) {
    form.name = props.category.name || '';
    form.parent_id = props.category.parent_id ?? null;
    form.sort_order = Number.isFinite(Number(props.category.sort_order))
      ? Number(props.category.sort_order)
      : 0;
  } else {
    form.name = '';
    form.parent_id = props.defaultParentId ?? null;
    form.sort_order = 0;
  }
};

// 输入后清除校验错误
watch(
  () => form.name,
  () => {
    if (nameError.value && form.name.trim()) nameError.value = '';
  }
);

watch(
  () => form.sort_order,
  () => {
    if (sortOrderError.value) sortOrderError.value = '';
  }
);

// 打开弹窗、切换编辑目标或默认父分类时彻底重置草稿
watch(
  [() => props.modelValue, () => props.category, () => props.defaultParentId],
  ([open]) => {
    if (open) {
      syncFormFromProps();
    }
  },
  { immediate: true }
);

const handleSubmit = () => {
  if (props.parentSubmitting) return;
  if (!form.name.trim()) {
    // 提交失败要有可见反馈，不能静默返回
    nameError.value = t('common.required', { path: t('product.form.name') });
    return;
  }

  const rawSort = form.sort_order;
  const parsedSort = rawSort === '' || rawSort == null ? 0 : Number(rawSort);
  if (!Number.isFinite(parsedSort) || !Number.isInteger(parsedSort) || parsedSort < 0) {
    sortOrderError.value = t(
      'product.categoryTree.invalid_sort_order',
      '排序值须为大于等于 0 的整数'
    );
    return;
  }

  nameError.value = '';
  sortOrderError.value = '';
  emit('submit', {
    id: props.category?.id,
    name: form.name.trim(),
    parent_id: form.parent_id ?? null,
    sort_order: parsedSort,
  });
};
</script>
