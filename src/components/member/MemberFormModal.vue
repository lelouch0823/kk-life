<template>
  <Modal
    :model-value="modelValue"
    :title="isEdit ? t('member.edit', '编辑成员') : isDelegatedStoreManager ? t('member.createSales', '新增本店销售') : t('member.create', '新建成员')"
    size="lg"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <form class="space-y-5" @submit.prevent="handleSubmit">
      <div
        v-if="isEdit && isSelf"
        data-testid="member-self-lock-banner"
        class="flex items-start gap-2 rounded-xl border border-(--border-warning) bg-(--color-warning-bg) px-3.5 py-2.5 text-xs text-(--color-warning-text)"
      >
        <AppIcon name="lock-closed" class="mt-0.5 size-4 shrink-0" />
        <span>
          {{
            t(
              'member.selfEditRoleLockedHint',
              '当前正在编辑您本人账号：为防止误操作导致权限锁死，仅可修改基础资料与密码；如需调整角色或停用，请由其他超级管理员操作。'
            )
          }}
        </span>
      </div>

      <div
        v-if="isDelegatedStoreManager"
        class="flex items-start gap-2 rounded-xl border border-(--border-color) bg-(--color-info-bg) px-3.5 py-2.5 text-xs text-(--color-info-text)"
      >
        <AppIcon name="information-circle" class="mt-0.5 size-4 shrink-0" />
        <span>
          {{
            t(
              'member.storeManagerDelegatedHint',
              '您当前为门店店长，仅可为所辖门店创建与维护销售顾问账号。'
            )
          }}
        </span>
      </div>

      <!-- 基础信息 -->
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <AppInput
          v-model="form.name"
          :label="t('member.name', '姓名')"
          :placeholder="t('member.namePlaceholder', '请输入成员真实姓名')"
          required
        />
        <AppInput
          v-model="form.phone"
          :label="t('member.phone', '手机号')"
          :placeholder="t('member.phonePlaceholder', '可用于直接登录（选填）')"
        />
        <AppInput
          v-model="form.username"
          :label="t('member.username', '登录账号')"
          :placeholder="t('member.usernamePlaceholder', '留空则默认使用手机号或姓名')"
        />
        <AppInput
          v-model="form.password"
          :label="t('member.password', '登录密码')"
          type="password"
          :required="!isEdit"
          :placeholder="
            isEdit
              ? t('member.passwordPlaceholderEdit', '留空表示不修改密码')
              : t('member.passwordPlaceholderCreate', '至少 6 位初始密码')
          "
        />
      </div>

      <!-- 角色与门户授权（仅非委派店长显示完整角色矩阵；编辑本人时只读锁定防自降权） -->
      <div v-if="!isDelegatedStoreManager" class="space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <label class="block text-sm font-medium text-(--text-main)">
            {{ t('member.rolesLabel', '角色与门户授权') }}
          </label>
          <span
            v-if="isSelf"
            class="inline-flex items-center gap-1 rounded-full bg-(--bg-muted) px-2 py-0.5 text-[11px] font-medium text-(--text-muted)"
          >
            <AppIcon name="lock-closed" class="size-3" />
            {{ t('member.selfLockedBadge', '本人已锁定') }}
          </span>
        </div>
        <div class="flex flex-wrap gap-2">
          <AppButton
            v-for="roleOption in roleOptions"
            :key="roleOption.value"
            :data-testid="`member-role-option-${roleOption.value}`"
            type="button"
            size="sm"
            :variant="selectedRoles.includes(roleOption.value) ? 'primary' : 'white'"
            :disabled="isSelf"
            class="!min-h-10 !rounded-xl"
            @click="toggleRole(roleOption.value)"
          >
            {{ roleOption.label }}
          </AppButton>
        </div>
      </div>

      <!-- 门店绑定：按 store_manager 与 sales 独立维护门店集合，防止跨店多角色编辑时静默权限扩散 -->
      <div v-if="needsManagedStoreSelection" class="space-y-2.5">
        <label class="block text-sm font-medium text-(--text-main)">
          {{ t('member.managedStoresLabel', '管辖门店（店长作用域）') }}
        </label>
        <div v-if="availableStores.length > 0" class="flex flex-wrap gap-2">
          <AppButton
            v-for="store in availableStores"
            :key="`mgr-${store.id}`"
            type="button"
            size="sm"
            :variant="managedStoreIds.includes(store.id) ? 'primary' : 'white'"
            :disabled="isSelf"
            class="!min-h-10 !rounded-xl"
            @click="toggleManagedStore(store.id)"
          >
            <template #icon-left>
              <AppIcon name="building-storefront" class="size-4" />
            </template>
            {{ store.name }}
          </AppButton>
        </div>
        <div
          v-else
          class="rounded-xl border border-dashed border-(--border-color) px-3.5 py-2.5 text-xs text-(--text-muted)"
        >
          {{ t('member.storeEmpty', '暂无门店记录，请先在「门店管理」中新建门店') }}
        </div>
      </div>

      <div v-if="needsSalesStoreSelection" class="space-y-2.5">
        <label class="block text-sm font-medium text-(--text-main)">
          {{
            needsManagedStoreSelection
              ? t('member.salesStoresLabel', '销售门店（开单作用域）')
              : t('member.storesLabel', '绑定门店范围')
          }}
        </label>
        <div v-if="availableStores.length > 0" class="flex flex-wrap gap-2">
          <AppButton
            v-for="store in availableStores"
            :key="`sales-${store.id}`"
            type="button"
            size="sm"
            :variant="salesStoreIds.includes(store.id) ? 'primary' : 'white'"
            :disabled="isSelf"
            class="!min-h-10 !rounded-xl"
            @click="toggleSalesStore(store.id)"
          >
            <template #icon-left>
              <AppIcon name="building-storefront" class="size-4" />
            </template>
            {{ store.name }}
          </AppButton>
        </div>
        <div
          v-else
          class="rounded-xl border border-dashed border-(--border-color) px-3.5 py-2.5 text-xs text-(--text-muted)"
        >
          {{ t('member.storeEmpty', '暂无门店记录，请先在「门店管理」中新建门店') }}
        </div>
      </div>

      <!-- 实时登录体验预览 -->
      <div
        class="rounded-xl border border-(--border-color) bg-(--bg-muted) px-3.5 py-3 text-xs leading-relaxed"
      >
        <div class="mb-1 flex items-center gap-1.5 font-semibold text-(--text-main)">
          <AppIcon name="sparkles" class="size-4 text-primary" />
          <span>{{ t('member.portalPreviewTitle', '登录体验预览') }}</span>
        </div>
        <p class="text-(--text-secondary)">{{ portalPreviewText }}</p>
      </div>

      <!-- 安全与状态选项 -->
      <div class="flex flex-wrap items-center gap-5 pt-1">
        <label
          v-if="!isSelf"
          class="inline-flex cursor-pointer items-center gap-2 text-sm text-(--text-main)"
        >
          <AppCheckbox v-model="form.mustChangePassword" />
          <span>{{ t('member.mustChangePassword', '首次登录强制修改密码') }}</span>
        </label>

        <label
          v-if="isEdit"
          class="inline-flex items-center gap-2 text-sm text-(--text-main)"
          :class="isSelf ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'"
        >
          <AppCheckbox
            v-model="form.isActive"
            data-testid="member-active-checkbox"
            :disabled="isSelf"
          />
          <span>{{ t('member.statusActive', '启用中') }}</span>
          <span v-if="isSelf" class="text-xs text-(--text-muted)">
            ({{ t('member.selfLockedBadge', '本人已锁定') }})
          </span>
        </label>
      </div>

      <!-- 表单校验原因提示：禁用保存按钮时明确告知缺失项 -->
      <p
        v-if="!canSubmit && submitValidationHint"
        role="status"
        class="flex items-center gap-1.5 text-xs text-(--color-warning-text)"
      >
        <AppIcon name="exclamation-circle" class="size-4 shrink-0" />
        <span>{{ submitValidationHint }}</span>
      </p>

      <div class="flex justify-end gap-2 border-t border-(--border-color) pt-4">
        <AppButton type="button" variant="ghost" @click="$emit('update:modelValue', false)">
          {{ t('common.cancel', '取消') }}
        </AppButton>
        <AppButton
          type="submit"
          variant="primary"
          :loading="submitting"
          :disabled="submitting || !canSubmit"
        >
          {{ t('common.save', '保存') }}
        </AppButton>
      </div>
    </form>
  </Modal>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  member: { type: Object, default: null },
  stores: { type: Array, default: () => [] },
  isSelf: { type: Boolean, default: false },
  isGlobalAdmin: { type: Boolean, default: false },
  isDelegatedStoreManager: { type: Boolean, default: false },
  submitting: { type: Boolean, default: false },
});

const emit = defineEmits(['update:modelValue', 'submit']);

const { t } = useI18n();

const isEdit = computed(() => Boolean(props.member?.id));

const form = reactive({
  name: '',
  username: '',
  phone: '',
  email: '',
  password: '',
  isActive: true,
  mustChangePassword: true,
});

const selectedRoles = ref(['sales']);
const managedStoreIds = ref([]);
const salesStoreIds = ref([]);

const roleOptions = computed(() => {
  const options = [
    { value: 'sales', label: t('member.roleLabels.sales', '销售顾问') },
    { value: 'store_manager', label: t('member.roleLabels.store_manager', '门店店长') },
    { value: 'manager', label: t('member.roleLabels.manager', '总部运营') },
  ];
  const editingExistingAdmin =
    Boolean(props.member?.roles?.includes('admin')) ||
    props.member?.role === 'admin' ||
    selectedRoles.value.includes('admin');
  if (props.isGlobalAdmin || editingExistingAdmin) {
    options.push({ value: 'admin', label: t('member.roleLabels.admin', '超级管理员') });
  }
  options.push(
    { value: 'viewer', label: t('member.roleLabels.viewer', '只读观察者') },
    { value: 'auditor', label: t('member.roleLabels.auditor', '安全审计员') },
    { value: 'user', label: t('member.roleLabels.user', '普通成员') }
  );
  return options;
});

const availableStores = computed(() => (props.stores || []).filter((s) => s && s.isActive !== false));

const needsManagedStoreSelection = computed(
  () => !props.isDelegatedStoreManager && selectedRoles.value.includes('store_manager')
);
const needsSalesStoreSelection = computed(
  () => props.isDelegatedStoreManager || selectedRoles.value.includes('sales')
);

const portalPreviewText = computed(() => {
  const roles = props.isDelegatedStoreManager ? ['sales'] : selectedRoles.value;
  if (roles.length === 0) return t('member.portalPreviewNone', '请至少选择一个角色');
  const hasAdminPortal = roles.some((r) => r !== 'sales');
  const hasSalesPortal = roles.includes('sales') || roles.includes('admin');
  if (hasAdminPortal && hasSalesPortal) {
    return t(
      'member.portalPreviewDual',
      '双端可切：登录后默认进入管理后台，可在侧边栏一键切换至销售工作台'
    );
  }
  if (hasAdminPortal) {
    return t('member.portalPreviewAdmin', '仅管理后台：登录后进入管理后台，按角色作用域隔离门店数据');
  }
  return t(
    'member.portalPreviewSales',
    '仅销售工作台：登录后直达移动端选品与开单工作台，零管理后台入口'
  );
});

const submitValidationHint = computed(() => {
  if (!form.name.trim()) {
    return t('member.validationNameRequired', '请填写成员姓名');
  }
  if (form.username.trim() && form.username.trim().length < 2) {
    return t('member.validationUsernameMin', '登录账号至少需要 2 个字符');
  }
  if (!isEdit.value && (form.password.length < 6 || form.password.length > 100)) {
    return t('member.validationPasswordRange', '登录密码长度需为 6~100 位');
  }
  if (isEdit.value && form.password && (form.password.length < 6 || form.password.length > 100)) {
    return t('member.validationPasswordRange', '登录密码长度需为 6~100 位');
  }
  if (props.isSelf) {
    return '';
  }
  const roles = props.isDelegatedStoreManager ? ['sales'] : selectedRoles.value;
  if (roles.length === 0) {
    return t('member.validationRoleRequired', '请至少选择一个角色');
  }
  if (props.isDelegatedStoreManager && salesStoreIds.value.length === 0) {
    return t('member.validationSalesStoreRequired', '请至少选择 1 家销售门店');
  }
  if (
    !props.isDelegatedStoreManager &&
    roles.includes('store_manager') &&
    managedStoreIds.value.length === 0
  ) {
    return t('member.validationManagedStoreRequired', '门店店长至少需要绑定 1 家管辖门店');
  }
  return '';
});

const canSubmit = computed(() => submitValidationHint.value === '');

const toggleRole = (role) => {
  if (props.isSelf) return;
  if (selectedRoles.value.includes(role)) {
    selectedRoles.value = selectedRoles.value.filter((r) => r !== role);
  } else {
    selectedRoles.value = [...selectedRoles.value, role];
  }
};

const toggleManagedStore = (storeId) => {
  if (props.isSelf) return;
  if (managedStoreIds.value.includes(storeId)) {
    managedStoreIds.value = managedStoreIds.value.filter((id) => id !== storeId);
  } else {
    managedStoreIds.value = [...managedStoreIds.value, storeId];
  }
};

const toggleSalesStore = (storeId) => {
  if (props.isSelf) return;
  if (salesStoreIds.value.includes(storeId)) {
    salesStoreIds.value = salesStoreIds.value.filter((id) => id !== storeId);
  } else {
    salesStoreIds.value = [...salesStoreIds.value, storeId];
  }
};

watch(
  () => [props.modelValue, props.member],
  ([open]) => {
    if (!open) return;
    if (props.member) {
      form.name = props.member.name || '';
      form.username = props.member.username || '';
      form.phone = props.member.phone || '';
      form.email = props.member.email || '';
      form.password = '';
      form.isActive = props.member.isActive !== false;
      form.mustChangePassword = Boolean(props.member.mustChangePassword);
      const assignments = Array.isArray(props.member.assignments) ? props.member.assignments : [];
      selectedRoles.value =
        assignments.length > 0
          ? [...new Set(assignments.map((a) => a.role))]
          : [props.member.role || 'sales'];
      managedStoreIds.value = [
        ...new Set(
          assignments
            .filter((a) => a.role === 'store_manager' && a.scope_type === 'store' && a.scope_id)
            .map((a) => a.scope_id)
        ),
      ];
      const existingSalesStores = [
        ...new Set(
          assignments
            .filter((a) => a.role === 'sales' && a.scope_type === 'store' && a.scope_id)
            .map((a) => a.scope_id)
        ),
      ];
      if (
        existingSalesStores.length === 0 &&
        selectedRoles.value.includes('sales') &&
        props.member.primaryStoreId &&
        managedStoreIds.value.length === 0
      ) {
        existingSalesStores.push(props.member.primaryStoreId);
      }
      salesStoreIds.value = existingSalesStores;
    } else {
      form.name = '';
      form.username = '';
      form.phone = '';
      form.email = '';
      form.password = '';
      form.isActive = true;
      form.mustChangePassword = true;
      selectedRoles.value = ['sales'];
      managedStoreIds.value = [];
      salesStoreIds.value =
        availableStores.value.length === 1 ? [availableStores.value[0].id] : [];
    }
  },
  { immediate: true }
);

const buildAssignmentsPayload = () => {
  const roles = props.isDelegatedStoreManager ? ['sales'] : selectedRoles.value;
  const list = [];
  for (const role of roles) {
    if (role === 'store_manager') {
      for (const storeId of managedStoreIds.value) {
        list.push({ role: 'store_manager', scopeType: 'store', scopeId: storeId });
      }
    } else if (role === 'sales') {
      if (salesStoreIds.value.length > 0) {
        for (const storeId of salesStoreIds.value) {
          list.push({ role: 'sales', scopeType: 'store', scopeId: storeId });
        }
      } else {
        list.push({ role: 'sales', scopeType: 'global', scopeId: '*' });
      }
    } else {
      list.push({ role, scopeType: 'global', scopeId: '*' });
    }
  }
  return list;
};

const handleSubmit = () => {
  if (!canSubmit.value || props.submitting) return;
  const payload = {
    name: form.name.trim(),
    username: form.username.trim() || undefined,
    phone: form.phone.trim() || null,
    email: form.email.trim() || null,
  };
  if (form.password) {
    payload.password = form.password;
  }
  // 编辑本人时严禁提交角色、门店授权、启用状态与首登改密字段，仅允许更新基础资料与密码
  if (!props.isSelf) {
    const assignments = buildAssignmentsPayload();
    const activeManagedIds = needsManagedStoreSelection.value ? managedStoreIds.value : [];
    const activeSalesIds = needsSalesStoreSelection.value ? salesStoreIds.value : [];
    const primaryStoreId =
      (props.member?.primaryStoreId &&
      (activeManagedIds.includes(props.member.primaryStoreId) ||
        activeSalesIds.includes(props.member.primaryStoreId))
        ? props.member.primaryStoreId
        : activeManagedIds[0] || activeSalesIds[0]) || null;
    payload.primaryStoreId = primaryStoreId;
    payload.assignments = assignments;
    payload.mustChangePassword = form.mustChangePassword;
    if (isEdit.value) {
      payload.isActive = form.isActive;
    }
  }
  emit('submit', payload);
};
</script>
