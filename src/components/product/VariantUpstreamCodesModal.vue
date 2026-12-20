<template>
  <Modal
    :model-value="modelValue"
    size="4xl"
    :title="t('product.upstreamCodes.modalTitle', '维护关联系统款号与供应商款号')"
    @update:model-value="handleClose"
  >
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--border-color) bg-(--bg-muted)/50 px-4 py-3">
        <p class="text-xs leading-relaxed text-(--text-secondary)">
          {{
            t(
              'product.upstreamCodes.modalSubtitle',
              '同一商品因更换供应商或跨批次产生的多组款号可在此统一归并，销售端将隐藏供应商名称与采购价'
            )
          }}
        </p>
        <AppButton
          variant="primary"
          size="sm"
          data-testid="add-upstream-code-group"
          @click="addGroup"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-4" />
          </template>
          {{ t('product.upstreamCodes.addGroup', '新增一组款号') }}
        </AppButton>
      </div>

      <p
        v-if="validationError"
        role="alert"
        class="rounded-lg border border-(--border-danger) bg-danger/10 px-3 py-2 text-xs text-danger"
      >
        {{ validationError }}
      </p>

      <div
        v-if="draftList.length === 0"
        class="rounded-xl border border-dashed border-(--border-color) py-10 text-center text-xs text-(--text-muted)"
      >
        {{ t('product.upstreamCodes.emptyHint', '当前规格暂未绑定多组上游款号，点击上方按钮可新增') }}
      </div>

      <div v-else class="max-h-[60dvh] space-y-3 overflow-y-auto pr-1">
        <div
          v-for="(item, idx) in draftList"
          :key="item._localKey"
          :data-testid="`upstream-edit-group-${idx}`"
          class="space-y-3 rounded-xl border border-(--border-color) bg-(--bg-card) p-4"
        >
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-(--border-subtle) pb-2.5">
            <div class="flex items-center gap-2">
              <span class="rounded-md bg-(--bg-muted) px-2 py-0.5 font-mono text-xs font-semibold text-(--text-main)">
                #{{ idx + 1 }}
              </span>
              <StatusBadge
                v-if="item.is_primary"
                variant="success"
                :label="t('product.upstreamCodes.isPrimary', '默认首显')"
              />
              <AppButton
                v-else
                variant="ghost"
                size="sm"
                class="!h-7 !px-2 !text-xs"
                @click="setPrimary(idx)"
              >
                {{ t('product.upstreamCodes.setPrimary', '设为首显') }}
              </AppButton>
            </div>

            <AppButton
              variant="ghost"
              size="sm"
              :data-testid="`remove-upstream-group-${idx}`"
              class="!h-7 !px-2 !text-xs text-danger hover:!bg-danger/10"
              @click="removeGroup(idx)"
            >
              <template #icon-left>
                <AppIcon name="trash" class="size-3.5" />
              </template>
              {{ t('product.upstreamCodes.removeGroup', '移除该组') }}
            </AppButton>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-(--text-secondary)">
                {{ t('product.upstreamCodes.systemCode', '系统款号') }} *
              </label>
              <AppInput
                :model-value="item.system_code"
                :data-testid="`upstream-system-code-${idx}`"
                :placeholder="t('product.upstreamCodes.systemCodePlaceholder', '例如 OQ6NU2620（必填）')"
                size="sm"
                @update:model-value="(val) => (item.system_code = String(val || ''))"
              />
            </div>

            <div class="space-y-1">
              <label class="block text-xs font-medium text-(--text-secondary)">
                {{ t('product.upstreamCodes.supplierCode', '供应商款号') }}
              </label>
              <AppInput
                :model-value="item.supplier_code"
                :data-testid="`upstream-supplier-code-${idx}`"
                :placeholder="t('product.upstreamCodes.supplierCodePlaceholder', '例如 TSCALX2-DL')"
                size="sm"
                @update:model-value="(val) => (item.supplier_code = String(val || ''))"
              />
            </div>

            <div class="space-y-1">
              <label class="block text-xs font-medium text-(--text-secondary)">
                {{ t('product.upstreamCodes.supplierName', '供应商名称（仅后台可见）') }}
              </label>
              <AppInput
                :model-value="item.supplier_name"
                :placeholder="t('product.upstreamCodes.supplierNamePlaceholder', '销售端不会展示此字段')"
                size="sm"
                @update:model-value="(val) => (item.supplier_name = String(val || ''))"
              />
            </div>

            <div class="space-y-1">
              <label class="block text-xs font-medium text-(--text-secondary)">
                {{ t('product.upstreamCodes.year', '批次年份') }}
              </label>
              <AppInput
                :model-value="item.year"
                :placeholder="t('product.upstreamCodes.yearPlaceholder', '例如 2026')"
                size="sm"
                @update:model-value="(val) => (item.year = String(val || ''))"
              />
            </div>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-(--text-secondary)">
                {{ t('product.upstreamCodes.currency', '采购币种') }}
              </label>
              <Select
                v-model="item.currency"
                :options="currencyOptions"
                size="sm"
              />
            </div>

            <div class="space-y-1">
              <label class="block text-xs font-medium text-(--text-secondary)">
                {{ t('product.upstreamCodes.purchasePrice', '采购价（仅后台可见）') }}
              </label>
              <AppInput
                :model-value="item.purchase_price"
                type="number"
                numeric
                min="0"
                step="0.01"
                placeholder="0.00"
                size="sm"
                @update:model-value="(val) => (item.purchase_price = val)"
              />
            </div>

            <div class="space-y-1">
              <label class="block text-xs font-medium text-(--text-secondary)">
                {{ t('product.upstreamCodes.standardPrice', '标准标价') }}
              </label>
              <AppInput
                :model-value="item.standard_price"
                type="number"
                numeric
                min="0"
                step="0.01"
                placeholder="0.00"
                size="sm"
                @update:model-value="(val) => (item.standard_price = val)"
              />
            </div>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="flex items-center justify-end gap-2">
        <AppButton variant="ghost" size="sm" @click="handleClose(false)">
          {{ t('common.cancel', '取消') }}
        </AppButton>
        <AppButton
          variant="primary"
          size="sm"
          data-testid="save-upstream-codes"
          @click="handleApply"
        >
          {{ t('product.upstreamCodes.saveApply', '确认应用') }}
        </AppButton>
      </div>
    </template>
  </Modal>
</template>

<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { CURRENCY_OPTIONS, getCurrencyLabel } from '@/constants/currency';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import Select from '@/components/ui/Select.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false,
  },
  codes: {
    type: Array,
    default: () => [],
  },
});

const emit = defineEmits(['update:modelValue', 'apply']);
const { t } = useI18n();

const MAX_UPSTREAM_CODE_GROUPS = 50;

const currencyOptions = computed(() =>
  CURRENCY_OPTIONS.map((c) => ({
    label: `${c.code} (${getCurrencyLabel(c.code)})`,
    value: c.code,
  }))
);

const draftList = ref([]);
const validationError = ref('');
let localSeed = 0;

const toDraftItem = (raw = {}, index = 0) => ({
  _localKey: raw.id || `draft-uc-${++localSeed}-${index}`,
  id: raw.id || undefined,
  system_code: String(raw.system_code || ''),
  supplier_code: String(raw.supplier_code || ''),
  supplier_name: String(raw.supplier_name || ''),
  year: raw.year != null ? String(raw.year) : '',
  currency: String(raw.currency || 'CNY').toUpperCase(),
  purchase_price: raw.purchase_price !== null && raw.purchase_price !== undefined ? raw.purchase_price : '',
  standard_price: raw.standard_price !== null && raw.standard_price !== undefined ? raw.standard_price : '',
  is_primary: Boolean(raw.is_primary === true || Number(raw.is_primary) === 1),
  status: raw.status === 'archived' ? 'archived' : 'active',
  remark: raw.remark ? String(raw.remark) : '',
});

watch(
  () => props.modelValue,
  (isOpen) => {
    if (!isOpen) return;
    validationError.value = '';
    const incoming = Array.isArray(props.codes) ? props.codes : [];
    const mapped = incoming.map((item, idx) => toDraftItem(item, idx));
    if (mapped.length > 0 && !mapped.some((m) => m.is_primary)) {
      mapped[0].is_primary = true;
    }
    draftList.value = mapped;
  },
  { immediate: true }
);

const addGroup = () => {
  validationError.value = '';
  if (draftList.value.length >= MAX_UPSTREAM_CODE_GROUPS) {
    validationError.value = t(
      'product.upstreamCodes.validationMaxGroups',
      '单个规格最多维护 {max} 组上游款号',
      { max: MAX_UPSTREAM_CODE_GROUPS }
    );
    return;
  }
  draftList.value.push(
    toDraftItem(
      {
        currency: 'CNY',
        is_primary: draftList.value.length === 0,
      },
      draftList.value.length
    )
  );
};

const removeGroup = (idx) => {
  validationError.value = '';
  const wasPrimary = draftList.value[idx]?.is_primary;
  draftList.value.splice(idx, 1);
  if (wasPrimary && draftList.value.length > 0 && !draftList.value.some((m) => m.is_primary)) {
    draftList.value[0].is_primary = true;
  }
};

const setPrimary = (targetIdx) => {
  draftList.value.forEach((item, idx) => {
    item.is_primary = idx === targetIdx;
  });
};

const parseOptionalNumber = (val) => {
  if (val === '' || val === null || val === undefined) return { valid: true, value: null };
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return { valid: false, value: null };
  return { valid: true, value: num };
};

const handleClose = (val) => {
  emit('update:modelValue', Boolean(val));
};

const handleApply = () => {
  validationError.value = '';
  if (draftList.value.length > MAX_UPSTREAM_CODE_GROUPS) {
    validationError.value = t(
      'product.upstreamCodes.validationMaxGroups',
      '单个规格最多维护 {max} 组上游款号',
      { max: MAX_UPSTREAM_CODE_GROUPS }
    );
    return;
  }
  const seen = new Set();
  const normalized = [];

  for (let i = 0; i < draftList.value.length; i += 1) {
    const item = draftList.value[i];
    const sys = String(item.system_code || '').trim();
    if (!sys) {
      validationError.value = t(
        'product.upstreamCodes.validationMissingSystemCode',
        '请填写每组记录的系统款号'
      );
      return;
    }
    const upper = sys.toUpperCase();
    if (seen.has(upper)) {
      validationError.value = t('product.upstreamCodes.validationDuplicateSystemCode', {
        code: sys,
      });
      return;
    }
    seen.add(upper);

    const parsedPurchasePrice = parseOptionalNumber(item.purchase_price);
    const parsedStandardPrice = parseOptionalNumber(item.standard_price);
    if (!parsedPurchasePrice.valid || !parsedStandardPrice.valid) {
      validationError.value = t(
        'product.upstreamCodes.validationInvalidPrice',
        '采购价与标准标价须为大于等于 0 的数字'
      );
      return;
    }

    const out = {
      system_code: sys,
      supplier_code: String(item.supplier_code || '').trim() || null,
      supplier_name: String(item.supplier_name || '').trim() || null,
      year: String(item.year || '').trim() || null,
      currency: String(item.currency || 'CNY').trim().toUpperCase(),
      purchase_price: parsedPurchasePrice.value,
      standard_price: parsedStandardPrice.value,
      is_primary: Boolean(item.is_primary),
      sort_order: i,
      status: item.status === 'archived' ? 'archived' : 'active',
      remark: String(item.remark || '').trim() || null,
    };
    if (item.id) out.id = item.id;
    normalized.push(out);
  }

  if (normalized.length > 0 && !normalized.some((item) => item.is_primary)) {
    normalized[0].is_primary = true;
  }

  emit('apply', normalized);
  emit('update:modelValue', false);
};
</script>
