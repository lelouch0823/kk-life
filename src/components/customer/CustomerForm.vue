<template>
  <form class="flex flex-col gap-4" @submit.prevent="handleSubmit">
    <!-- 基本信息 -->
    <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <!-- 客户名称 -->
      <div class="col-span-2 sm:col-span-1">
        <AppInput
          v-model="form.name"
          :label="t('customer.form.name')"
          :placeholder="t('customer.form.namePlaceholder')"
          required
        />
      </div>

      <!-- 电话 -->
      <div class="col-span-2 sm:col-span-1">
        <AppInput v-model="form.phone" type="tel" :label="t('customer.form.phone')" />
      </div>

      <!-- 公司 -->
      <div class="col-span-2 sm:col-span-1">
        <AppInput v-model="form.company" :label="t('customer.form.company')" />
      </div>

      <!-- 邮箱 -->
      <div class="col-span-2 sm:col-span-1">
        <AppInput v-model="form.email" type="email" :label="t('customer.form.email')" />
      </div>

      <!-- 标签 -->
      <div class="col-span-2">
        <label :for="tagInputId" class="mb-1 block text-sm font-medium text-(--text-secondary)">
          {{ t('customer.form.tags') }}
        </label>
        <div
          class="focus-within:border-primary focus-within:ring-primary/20 focus-within:ring-1 mb-2 flex flex-wrap gap-2 rounded-lg border border-(--border-color) bg-(--bg-muted) p-2 transition-colors"
        >
          <StatusBadge
            v-for="(tag, index) in form.tags"
            :key="index"
            variant="primary"
            class="rounded-full! px-2.5! py-0.5!"
          >
            {{ tag }}
            <AppButton
              type="button"
              variant="ghost"
              size="sm"
              :aria-label="t('customer.manage.removeTag', '移除标签')"
              class="text-(--color-primary-text) ml-1 !h-auto !min-w-0 !rounded-full !p-0 hover:!text-primary-hover"
              @click="removeTag(index)"
            >
              <template #icon-left>
                <AppIcon name="x-mark" class="size-3" />
              </template>
            </AppButton>
          </StatusBadge>
          <AppInput
            :id="tagInputId"
            v-model="tagInput"
            type="text"
            :placeholder="t('customer.form.tagInputPlaceholder')"
            size="sm"
            class="min-w-[180px] flex-1"
            @keydown.enter.prevent="addTag"
            @keydown.backspace="handleBackspace"
          />
        </div>
      </div>

      <!-- 地址 -->
      <div class="col-span-2">
        <AppInput v-model="form.address" :label="t('customer.form.address')" />
      </div>

      <!-- 备注 -->
      <div class="col-span-2">
        <AppInput v-model="form.remark" :label="t('customer.form.remark')" textarea :rows="3" />
      </div>
    </div>

    <!-- 底部按钮 -->
    <div class="mt-4 flex justify-end gap-3 border-t border-(--border-color) pt-4">
      <AppButton
        type="button"
        variant="secondary"
        :disabled="submitting"
        :text="t('common.cancel')"
        @click="$emit('cancel')"
      />
      <AppButton
        type="submit"
        variant="primary"
        :text="t('common.save')"
        :loading="submitting"
        :disabled="submitting"
      />
    </div>
  </form>
</template>

<script setup>
import { ref, reactive, watch, useId } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppInput from '@/components/ui/AppInput.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';

const props = defineProps({
  initialData: {
    type: Object,
    default: null,
  },
  submitting: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['submit', 'cancel']);
const { t } = useI18n();
const tagInputId = `customer-tags-${useId()}`;

const form = reactive({
  name: '',
  phone: '',
  company: '',
  email: '',
  address: '',
  tags: [],
  remark: '',
});

const tagInput = ref('');

// 初始化数据：切换实体时先清空再回填，null/undefined 归一为空串，防字段残留
watch(
  () => props.initialData,
  (data) => {
    tagInput.value = '';
    Object.keys(form).forEach((key) => {
      form[key] = key === 'tags' ? [] : '';
    });
    if (data) {
      Object.keys(form).forEach((key) => {
        if (key === 'tags') {
          form.tags = Array.isArray(data.tags) ? [...data.tags] : [];
        } else if (data[key] !== undefined && data[key] !== null) {
          form[key] = String(data[key]);
        }
      });
    }
  },
  { immediate: true }
);

const addTag = () => {
  const tag = tagInput.value.trim();
  if (tag && !form.tags.includes(tag)) {
    form.tags.push(tag);
  }
  tagInput.value = '';
};

const removeTag = (index) => {
  form.tags.splice(index, 1);
};

const handleBackspace = () => {
  if (!tagInput.value && form.tags.length > 0) {
    form.tags.pop();
  }
};

const handleSubmit = () => {
  if (props.submitting) return;
  const trimmedName = String(form.name || '').trim();
  if (!trimmedName) return;
  // 确保输入框中的标签也被添加
  addTag();
  emit('submit', {
    ...form,
    name: trimmedName,
    phone: String(form.phone || '').trim(),
    company: String(form.company || '').trim(),
    email: String(form.email || '').trim(),
    address: String(form.address || '').trim(),
    remark: String(form.remark || '').trim(),
    tags: [...form.tags],
  });
};
</script>
