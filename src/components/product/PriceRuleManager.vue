<template>
  <div class="space-y-4">
    <div v-if="loading" class="flex items-center justify-center py-8">
      <AppIcon name="spinner" class="text-primary size-8 animate-spin" />
    </div>

    <!-- 加载失败态：空列表会被用户误解为"无规则"，随后的新增保存会
         ON CONFLICT 覆盖既有价格（资金字段）。必须阻断编辑并给重试 -->
    <div
      v-else-if="loadFailed"
      class="flex items-center justify-between rounded-lg border border-danger/30 bg-(--color-danger-bg) p-3"
    >
      <span class="text-sm text-(--color-danger-text)">
        {{ t('product.price_rules.loadFailed', '价格规则加载失败，编辑可能覆盖现有规则，请重试') }}
      </span>
      <AppButton variant="outline" size="sm" :text="t('common.retry')" @click="loadPriceRules" />
    </div>

    <!-- 保存操作栏与规则编辑区：归属主 v-else 链，彻底避免 hasDirtyRules 变真时卸载整个编辑区 -->
    <template v-else>
      <div v-if="hasDirtyRules" class="flex justify-end">
        <AppButton
          variant="primary"
          size="sm"
          :loading="saving"
          :disabled="saving"
          data-testid="price-rule-save"
          @click="handleSave"
        >
          {{ t('product.price_rules.save', '保存价格变更') }}
        </AppButton>
      </div>

      <div v-if="variants.length === 0" class="py-4 text-center text-sm text-(--text-muted)">
        {{ t('product.price_rules.no_variants', '请先添加商品变体') }}
      </div>

      <div v-else class="space-y-4">
        <div
          v-for="variant in variants"
          :key="variant.id"
          class="rounded-lg border border-(--border-color) bg-(--bg-card) p-4"
        >
          <!-- 变体标题 -->
          <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm font-medium text-(--text-main)">
                {{ formatVariantName(variant.options_values) }}
              </span>
              <span class="rounded bg-(--bg-muted) px-2 py-0.5 text-xs text-(--text-muted)">
                {{ variant.sku }}
              </span>
              <span class="text-xs text-(--text-muted)">
                {{ t('product.price_rules.base_price', '基础价') }}: {{ currencySymbol
                }}{{ formatPrice(variant.price) }}
              </span>
            </div>
            <AppButton
              variant="ghost"
              size="sm"
              class="!h-7 !px-2 text-xs"
              data-testid="price-rule-add"
              @click="addPriceRule(variant.id)"
            >
              <template #icon-left>
                <AppIcon name="plus" class="size-3.5" />
              </template>
              {{ t('product.price_rules.add', '添加价格') }}
            </AppButton>
          </div>

          <!-- 价格规则列表 -->
          <div v-if="getVariantRules(variant.id).length > 0" class="space-y-2">
            <div
              v-for="rule in getVariantRules(variant.id)"
              :key="rule.id || `${rule.variant_id}-${rule.price_type}`"
              class="flex flex-wrap items-center gap-3 rounded-md bg-(--bg-muted) p-3"
            >
              <!-- 价格类型 -->
              <span
                class="inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-medium"
                :class="getPriceTypeBadgeClass(rule.price_type)"
              >
                {{ getPriceTypeLabel(rule.price_type) }}
              </span>

              <!-- 价格输入 -->
              <div class="min-w-[120px] flex-1">
                <AppInput
                  :model-value="rule.price ?? ''"
                  type="number"
                  numeric
                  min="0"
                  step="0.01"
                  placeholder="0.00"
                  size="sm"
                  :aria-label="`${getPriceTypeLabel(rule.price_type)} ${t('product.price_rules.price', '价格')}`"
                  @update:model-value="(value) => updateRulePrice(rule, value)"
                >
                  <template #prepend>
                    <span class="text-xs text-(--text-muted)">{{ currencySymbol }}</span>
                  </template>
                </AppInput>
              </div>

              <!-- 生效日期 -->
              <div class="flex flex-wrap items-center gap-2">
                <AppInput
                  :model-value="formatDateForInput(rule.valid_from)"
                  type="date"
                  size="sm"
                  class="w-36"
                  :aria-label="`${getPriceTypeLabel(rule.price_type)} ${t('product.price_rules.valid_from', '开始日期')}`"
                  :placeholder="t('product.price_rules.valid_from', '开始日期')"
                  @update:model-value="(value) => updateRuleValidFrom(rule, value)"
                />
                <span class="text-xs text-(--text-muted)">~</span>
                <AppInput
                  :model-value="formatDateForInput(rule.valid_to)"
                  type="date"
                  size="sm"
                  class="w-36"
                  :aria-label="`${getPriceTypeLabel(rule.price_type)} ${t('product.price_rules.valid_to', '结束日期')}`"
                  :placeholder="t('product.price_rules.valid_to', '结束日期')"
                  @update:model-value="(value) => updateRuleValidTo(rule, value)"
                />
              </div>

              <!-- 删除按钮 -->
              <AppButton
                variant="ghost"
                size="xs"
                icon-only
                data-testid="price-rule-delete"
                class="text-(--color-danger-text) hover:!bg-(--color-danger-bg) hover:!text-(--color-danger-text)"
                :title="t('common.delete', '删除')"
                :aria-label="`${t('common.delete', '删除')} ${getPriceTypeLabel(rule.price_type)}`"
                :disabled="deletingRuleId === rule.id"
                @click="deleteRule(rule)"
              >
                <AppIcon name="trash" class="size-3.5" />
              </AppButton>
            </div>
          </div>

          <!-- 空状态 -->
          <div v-else class="py-2 text-center text-xs text-(--text-muted)">
            {{ t('product.price_rules.no_rules', '暂无价格规则，使用基础价格') }}
          </div>
        </div>
      </div>
    </template>

    <!-- 删除已持久化价格规则二次确认（定价高危防误触） -->
    <ConfirmDialog
      v-model="confirmData.show"
      type="danger"
      :title="confirmData.title"
      :message="confirmData.message"
      :confirm-text="confirmData.confirmText || t('common.delete', '删除')"
      :loading="confirmData.loading"
      @confirm="handleConfirm"
    />
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { extractErrorMessage } from '@/utils/api-helpers';
import { formatVariantName } from '@/utils/product';
import { formatAmount } from '@/utils/formatters';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import { formatReadableLabel } from '@/utils/event-display';

const { t } = useI18n();
const { addToast } = useToast();
const { authFetch, authFetchJson } = useAuth();
const { publishDomainRefresh } = useAppRefreshBus();
const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();

const props = defineProps({
  productId: {
    type: String,
    required: true,
  },
  variants: {
    type: Array,
    default: () => [],
  },
  currencySymbol: {
    type: String,
    default: '¥',
  },
});

const emit = defineEmits(['update']);

const loading = ref(false);
const loadFailed = ref(false);
const saving = ref(false);
const deletingRuleId = ref(null);
const priceRules = ref({}); // { variantId: [rules] }
let loadRequestId = 0;

// 解析本地 YYYY-MM-DD 日期字符串为本地午夜时间戳，避免 new Date('YYYY-MM-DD') 走 UTC 产生跨时区漂移
const parseLocalDateInput = (value) => {
  if (!value) return null;
  const parts = String(value).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const [year, month, day] = parts;
  return new Date(year, month - 1, day).getTime();
};

// 是否存在未持久化的变更（新增行或被编辑过的规则）
const hasDirtyRules = computed(() =>
  Object.values(priceRules.value).some((rules) =>
    rules.some((rule) => rule._dirty || rule.isNew)
  )
);

const handleSave = async () => {
  if (loadFailed.value) return;
  if (saving.value) return;
  saving.value = true;
  try {
    await saveChanges();
  } finally {
    saving.value = false;
  }
};

// 加载价格规则（带请求序号守卫，防切换商品竞态覆盖）
const loadPriceRules = async () => {
  if (!props.productId) return;
  const currentReqId = ++loadRequestId;
  const targetProductId = props.productId;
  loading.value = true;
  loadFailed.value = false;
  try {
    const result = await authFetchJson(`/api/manage/products/${targetProductId}/prices`);
    if (currentReqId !== loadRequestId || props.productId !== targetProductId) return;
    priceRules.value = result.data || {};
  } catch {
    if (currentReqId !== loadRequestId || props.productId !== targetProductId) return;
    // 失败必须可见：静默空列表会让用户在"新增"时以
    // ON CONFLICT DO UPDATE 覆盖看不见的既有价格规则
    loadFailed.value = true;
  } finally {
    if (currentReqId === loadRequestId) {
      loading.value = false;
    }
  }
};

// 获取变体的价格规则
const getVariantRules = (variantId) => {
  return priceRules.value[variantId] || [];
};

// 添加价格规则
const addPriceRule = (variantId) => {
  const existingRules = priceRules.value[variantId] || [];
  const usedTypes = existingRules.map((r) => r.price_type);
  const availableTypes = ['retail', 'wholesale', 'vip'].filter((t) => !usedTypes.includes(t));

  if (availableTypes.length === 0) {
    addToast({
      type: 'warning',
      message: t('product.price_rules.all_types_used', '已添加所有价格类型'),
    });
    return;
  }

  const newRule = {
    id: `new_${Date.now()}`,
    variant_id: variantId,
    price_type: availableTypes[0],
    price: 0,
    valid_from: null,
    valid_to: null,
    isNew: true,
  };

  if (!priceRules.value[variantId]) {
    priceRules.value[variantId] = [];
  }
  priceRules.value[variantId].push(newRule);
};

// 更新规则价格
const updateRulePrice = (rule, value) => {
  const price = value === '' || value == null ? 0 : Number(value);
  if (Number.isFinite(price) && price >= 0) {
    rule.price = price;
    rule._dirty = true;
  }
};

// 更新规则生效开始日期（本地时区，与 formatDateForInput 对称）
const updateRuleValidFrom = (rule, value) => {
  rule.valid_from = parseLocalDateInput(value);
  rule._dirty = true;
};

// 更新规则生效结束日期（本地时区，与 formatDateForInput 对称）
const updateRuleValidTo = (rule, value) => {
  rule.valid_to = parseLocalDateInput(value);
  rule._dirty = true;
};

const executeDeleteRule = async (rule) => {
  if (deletingRuleId.value) return;
  deletingRuleId.value = rule.id;
  try {
    await authFetch(`/api/manage/products/${props.productId}/prices/${rule.id}`, {
      method: 'DELETE',
    });
    const rules = priceRules.value[rule.variant_id] || [];
    const index = rules.indexOf(rule);
    if (index > -1) {
      rules.splice(index, 1);
    }
    addToast({
      type: 'success',
      message: t('product.price_rules.delete_success', '价格规则已删除'),
    });
    publishDomainRefresh('products');
    emit('update');
  } catch (err) {
    addToast({
      type: 'error',
      message: extractErrorMessage(err, t('product.price_rules.delete_failed', '删除失败')),
    });
  } finally {
    deletingRuleId.value = null;
  }
};

// 删除规则（未持久化新行直接移除，已持久化规则强制二次确认防误删）
const deleteRule = (rule) => {
  if (deletingRuleId.value) return;
  if (rule.isNew) {
    const rules = priceRules.value[rule.variant_id] || [];
    const index = rules.indexOf(rule);
    if (index > -1) {
      rules.splice(index, 1);
    }
    return;
  }

  const label = getPriceTypeLabel(rule.price_type);
  const priceText = `${props.currencySymbol}${formatPrice(rule.price)}`;
  askConfirm({
    title: t('common.delete', '删除'),
    message: `${t('common.confirmDelete', '确定删除')}「${label}」（${priceText}）？`,
    type: 'danger',
    confirmText: t('common.delete', '删除'),
    onConfirm: () => executeDeleteRule(rule),
  });
};

const MAX_RULES_PER_BATCH = 100;

// 保存所有变更
const saveChanges = async () => {
  const rulesToSave = [];

  for (const variantId of Object.keys(priceRules.value)) {
    for (const rule of priceRules.value[variantId]) {
      if (rule._dirty || rule.isNew) {
        const numericPrice = Number(rule.price);
        if (!Number.isFinite(numericPrice) || numericPrice < 0) {
          addToast({
            type: 'warning',
            message: t('product.price_rules.invalid_price', '价格必须为非负数字'),
          });
          return false;
        }
        if (
          rule.valid_from != null &&
          rule.valid_to != null &&
          Number(rule.valid_to) < Number(rule.valid_from)
        ) {
          addToast({
            type: 'warning',
            message: t('product.price_rules.invalid_date_range', '结束日期不能早于开始日期'),
          });
          return false;
        }
        rulesToSave.push({
          variantId: rule.variant_id,
          priceType: rule.price_type,
          price: numericPrice,
          validFrom: rule.valid_from,
          validTo: rule.valid_to,
        });
      }
    }
  }

  if (rulesToSave.length === 0) return true;

  try {
    for (let i = 0; i < rulesToSave.length; i += MAX_RULES_PER_BATCH) {
      const chunk = rulesToSave.slice(i, i + MAX_RULES_PER_BATCH);
      await authFetch(`/api/manage/products/${props.productId}/prices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules: chunk }),
      });
    }

    // 更新本地数据
    await loadPriceRules();
    addToast({
      type: 'success',
      message: t('product.price_rules.save_success', '价格规则已保存'),
    });
    publishDomainRefresh('products');
    emit('update');
    return true;
  } catch (err) {
    addToast({
      type: 'error',
      message: extractErrorMessage(err, t('product.price_rules.save_failed', '保存失败')),
    });
    return false;
  }
};

// 格式化价格
const formatPrice = (price) => {
  return formatAmount(price || 0);
};

// 格式化日期为 input[type=date] 格式。
// 必须按本地时区取年月日：toISOString() 走 UTC，东八区下会把
// 当天生效的规则显示成前一天，再次保存造成日期漂移。
const formatDateForInput = (timestamp) => {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

// 获取价格类型标签
const getPriceTypeLabel = (type) => {
  const labels = {
    retail: t('product.price_rules.type_retail', '零售价'),
    wholesale: t('product.price_rules.type_wholesale', '批发价'),
    vip: t('product.price_rules.type_vip', 'VIP 价'),
  };
  return labels[type] || formatReadableLabel(type);
};

// 获取价格类型徽章样式
const getPriceTypeBadgeClass = (type) => {
  const classes = {
    retail: 'bg-(--color-info-bg) text-(--color-info-text)',
    wholesale: 'bg-(--color-success-bg) text-(--color-success-text)',
    vip: 'bg-(--color-primary-bg) text-primary',
  };
  return classes[type] || 'bg-(--bg-muted) text-(--text-secondary)';
};

// 监听 productId 变化重新加载
watch(
  () => props.productId,
  () => {
    if (props.productId) {
      loadPriceRules();
    }
  },
  { immediate: true }
);

// 暴露 save 方法供父组件调用
defineExpose({ saveChanges });
</script>
