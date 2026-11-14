<template>
  <Modal
    :model-value="modelValue"
    :title="isEditing ? t('product.categoryTree.edit') : t('product.categoryTree.add')"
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
          :options="[{ value: null, label: t('product.categoryTree.root') }, ...parentOptions]"
          size="sm"
        />
      </div>

      <!-- 排序 -->
      <div>
        <label class="mb-1 block text-sm font-medium text-(--text-main)">
          {{ t('product.categoryTree.sort_order') }}
        </label>
        <AppInput v-model.number="form.sort_order" type="number" min="0" />
      </div>
    </div>

    <template #footer>
      <div class="flex justify-end gap-2">
        <AppButton
          variant="white"
          :text="t('product.action.cancel')"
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
  parentOptions: { type: Array, required: true },
  // 由父级驱动的提交状态：emit 是同步的，组件内自建的 loading
  // 只会亮一帧就复位，无法拦截双击重复提交
  parentSubmitting: { type: Boolean, default: false },
});

const emit = defineEmits(['update:modelValue', 'submit']);

const isEditing = computed(() => !!props.category);
const nameError = ref('');

const form = reactive({
  name: '',
  parent_id: null,
  sort_order: 0,
});

// 输入后清除校验错误
watch(
  () => form.name,
  () => {
    if (nameError.value && form.name.trim()) nameError.value = '';
  }
);

// 当 category 变化时，填充表单
watch(
  () => props.category,
  (cat) => {
    if (cat) {
      form.name = cat.name;
      form.parent_id = cat.parent_id;
      form.sort_order = cat.sort_order;
    } else {
      form.name = '';
      form.parent_id = null;
      form.sort_order = 0;
    }
  },
  { immediate: true }
);

const handleSubmit = () => {
  if (!form.name.trim()) {
    // 提交失败要有可见反馈，不能静默返回
    nameError.value = t('common.required', { path: t('product.form.name') });
    return;
  }
  nameError.value = '';
  emit('submit', {
    id: props.category?.id,
    name: form.name.trim(),
    parent_id: form.parent_id,
    sort_order: form.sort_order,
  });
};
</script>
