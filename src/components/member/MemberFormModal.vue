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
      <fieldset v-if="!isDelegatedStoreManager" class="space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <legend class="block text-sm font-medium text-(--text-main)">
            {{ t('member.rolesLabel', '角色与门户授权') }}
          </legend>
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
            :disabled="isSelf || (roleOption.value === 'admin' && !isOwner)"
            class="!min-h-10 !rounded-xl"
            @click="toggleRole(roleOption.value)"
          >
            {{ roleOption.label }}
          </AppButton>
        </div>
      </fieldset>

      <!-- 自定义附加权限（在角色模板基础上按需叠加单项权限，仅全局超管/主理人可配置） -->
      <div
        v-if="isGlobalAdmin && !isDelegatedStoreManager"
        class="rounded-xl border border-(--border-color) bg-(--bg-card)"
      >
        <AppButton
          type="button"
          variant="ghost"
          block
          data-testid="toggle-custom-permissions"
          class="!h-auto !justify-between !rounded-xl !px-3.5 !py-2.5 text-left text-sm font-medium text-(--text-main)"
          @click="showCustomPermissions = !showCustomPermissions"
        >
          <span class="flex items-center gap-2">
            <AppIcon name="adjustments-horizontal" class="size-4 text-primary" />
            <span>{{ t('member.customPermissionsTitle', '自定义附加权限（可选）') }}</span>
            <span
              v-if="effectiveCustomPermissions.length > 0"
              data-testid="custom-permissions-count"
              class="inline-flex items-center rounded-full bg-(--color-primary-bg) px-2 py-0.5 text-[11px] font-semibold text-primary"
            >
              +{{ effectiveCustomPermissions.length }}
            </span>
          </span>
          <span class="flex items-center gap-1 text-xs text-(--text-secondary)">
            <span>
              {{
                showCustomPermissions
                  ? t('member.customPermissionsToggleHide', '收起')
                  : t('member.customPermissionsToggleShow', '展开配置')
              }}
            </span>
            <AppIcon
              name="chevron-down"
              class="size-4 transition-transform duration-200"
              :class="{ 'rotate-180': showCustomPermissions }"
            />
          </span>
        </AppButton>

        <div
          v-if="showCustomPermissions"
          data-testid="custom-permissions-panel"
          class="space-y-3 border-t border-(--border-color) px-3.5 py-3"
        >
          <div
            v-if="!hasGlobalRole"
            data-testid="custom-permissions-store-only-hint"
            class="flex items-start gap-2 rounded-lg border border-dashed border-(--border-color) bg-(--bg-muted)/60 px-3 py-2.5 text-xs text-(--text-secondary)"
          >
            <AppIcon name="information-circle" class="mt-0.5 size-4 shrink-0 text-(--text-muted)" />
            <span>
              {{
                t(
                  'member.customPermissionsStoreOnlyHint',
                  '自定义附加权限仅支持叠加在全局角色模板（如买手采购、总部运营、只读观察者等）上；纯门店角色请先勾选对应全局角色模板。'
                )
              }}
            </span>
          </div>

          <template v-else>
            <p class="text-xs leading-relaxed text-(--text-secondary)">
              {{
                t(
                  'member.customPermissionsHint',
                  '可在角色模板基础上按需叠加单项权限；角色模板已包含的权限会自动锁定勾选。'
                )
              }}
            </p>
            <p v-if="!isOwner" class="text-[11px] text-(--text-muted)">
              {{
                t(
                  'member.customPermissionsOwnerOnlyHint',
                  '「完全管理员」与「管理成员」直授权限仅系统主理人可配置。'
                )
              }}
            </p>

            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div
                v-for="group in visiblePermissionGroups"
                :key="group.key"
                class="rounded-xl border border-(--border-color)/80 bg-(--bg-muted)/35 p-3"
              >
                <div class="mb-2 text-xs font-semibold text-(--text-main)">
                  {{ group.label }}
                </div>
                <div class="space-y-1.5">
                  <label
                    v-for="action in group.actions"
                    :key="action"
                    class="flex items-center justify-between gap-2 text-xs"
                    :class="
                      isPermissionDisabled(action)
                        ? 'cursor-not-allowed text-(--text-muted)'
                        : 'cursor-pointer text-(--text-main)'
                    "
                  >
                    <span class="flex min-w-0 items-center gap-2">
                      <AppCheckbox
                        :model-value="isPermissionChecked(action)"
                        :disabled="isPermissionDisabled(action)"
                        :data-testid="`custom-perm-${action}`"
                        @update:model-value="toggleCustomPermission(action, $event)"
                      />
                      <span class="truncate">{{ getPermissionLabel(action) }}</span>
                    </span>
                    <span
                      v-if="isTemplateIncluded(action)"
                      class="shrink-0 rounded-full bg-(--bg-card) px-1.5 py-0.5 text-[10px] font-medium text-(--text-muted)"
                    >
                      {{ t('member.templateIncludedBadge', '模板自带') }}
                    </span>
                  </label>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- 门店绑定：按 store_manager 与 sales 独立维护门店集合，防止跨店多角色编辑时静默权限扩散 -->
      <fieldset v-if="needsManagedStoreSelection" class="space-y-2.5">
        <legend class="block text-sm font-medium text-(--text-main)">
          {{ t('member.managedStoresLabel', '管辖门店（店长作用域）') }}
        </legend>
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
      </fieldset>

      <fieldset v-if="needsSalesStoreSelection" class="space-y-2.5">
        <legend class="block text-sm font-medium text-(--text-main)">
          {{
            needsManagedStoreSelection
              ? t('member.salesStoresLabel', '销售门店（开单作用域）')
              : t('member.storesLabel', '绑定门店范围')
          }}
        </legend>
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
      </fieldset>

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
  isOwner: { type: Boolean, default: false },
  isGlobalAdmin: { type: Boolean, default: false },
  isDelegatedStoreManager: { type: Boolean, default: false },
  permissionCatalog: { type: Object, default: null },
  submitting: { type: Boolean, default: false },
});

const emit = defineEmits(['update:modelValue', 'submit']);

const { t } = useI18n();

const OWNER_ONLY_DIRECT_PERMS = new Set(['admin:full', 'users:write']);
const STORE_SCOPED_ROLES = new Set(['store_manager', 'sales']);

const FALLBACK_ROLE_PERMISSIONS = {
  admin: ['admin:full'],
  manager: [
    'portal:admin',
    'files:read',
    'files:write',
    'files:delete',
    'notifications:read',
    'notifications:write',
    'folders:read',
    'folders:write',
    'folders:delete',
    'spaces:read',
    'spaces:manage',
    'products:read',
    'products:manage',
    'orders:read',
    'orders:manage',
    'users:read',
    'stores:read',
    'webhooks:read',
    'stats:read',
  ],
  buyer: [
    'portal:admin',
    'files:read',
    'files:write',
    'folders:read',
    'notifications:read',
    'notifications:write',
    'spaces:read',
    'products:read',
    'products:manage',
    'stores:read',
  ],
  store_manager: [
    'portal:admin',
    'files:read',
    'notifications:read',
    'notifications:write',
    'spaces:read',
    'products:read',
    'orders:read',
    'orders:manage',
    'users:read',
    'users:write',
    'stores:read',
    'stats:read',
  ],
  sales: ['portal:sales'],
  viewer: [
    'portal:admin',
    'files:read',
    'notifications:read',
    'spaces:read',
    'products:read',
    'users:read',
    'stores:read',
    'stats:read',
  ],
  auditor: ['portal:admin', 'audit:read', 'audit:export'],
  user: ['portal:admin', 'files:read', 'notifications:read', 'spaces:read'],
};

const localizedActionLabels = computed(() => ({
  'products:read': t('member.permLabels.products_read', '查看商品'),
  'products:manage': t('member.permLabels.products_manage', '管理商品'),
  'orders:read': t('member.permLabels.orders_read', '查看订单明细'),
  'orders:manage': t('member.permLabels.orders_manage', '管理订单'),
  'files:read': t('member.permLabels.files_read', '读取文件'),
  'files:write': t('member.permLabels.files_write', '创建/编辑文件'),
  'files:delete': t('member.permLabels.files_delete', '删除文件'),
  'folders:read': t('member.permLabels.folders_read', '读取文件夹'),
  'folders:write': t('member.permLabels.folders_write', '创建/编辑文件夹'),
  'folders:delete': t('member.permLabels.folders_delete', '删除文件夹'),
  'spaces:read': t('member.permLabels.spaces_read', '读取空间'),
  'spaces:manage': t('member.permLabels.spaces_manage', '管理空间'),
  'stats:read': t('member.permLabels.stats_read', '查看统计'),
  'notifications:read': t('member.permLabels.notifications_read', '读取通知'),
  'notifications:write': t('member.permLabels.notifications_write', '管理通知'),
  'stores:read': t('member.permLabels.stores_read', '查看门店'),
  'stores:manage': t('member.permLabels.stores_manage', '管理门店'),
  'users:read': t('member.permLabels.users_read', '查看成员'),
  'users:write': t('member.permLabels.users_write', '管理成员'),
  'webhooks:read': t('member.permLabels.webhooks_read', '查看 Webhooks'),
  'webhooks:write': t('member.permLabels.webhooks_write', '管理 Webhooks'),
  'audit:read': t('member.permLabels.audit_read', '读取操作审计'),
  'audit:export': t('member.permLabels.audit_export', '导出操作审计'),
  'admin:full': t('member.permLabels.admin_full', '完全管理员权限'),
}));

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
const customPermissions = ref([]);
const showCustomPermissions = ref(false);
const hadInitialCustomPermissions = ref(false);

const roleOptions = computed(() => {
  const options = [
    { value: 'sales', label: t('member.roleLabels.sales', '销售顾问') },
    { value: 'buyer', label: t('member.roleLabels.buyer', '品牌买手 / 采购') },
    { value: 'store_manager', label: t('member.roleLabels.store_manager', '门店店长') },
    { value: 'manager', label: t('member.roleLabels.manager', '总部运营') },
  ];
  const editingExistingAdmin =
    Boolean(props.member?.roles?.includes('admin')) ||
    props.member?.role === 'admin' ||
    selectedRoles.value.includes('admin');
  if (props.isOwner || editingExistingAdmin) {
    options.push({ value: 'admin', label: t('member.roleLabels.admin', '超级管理员') });
  }
  options.push(
    { value: 'viewer', label: t('member.roleLabels.viewer', '只读观察者') },
    { value: 'auditor', label: t('member.roleLabels.auditor', '安全审计员') },
    { value: 'user', label: t('member.roleLabels.user', '普通成员') }
  );
  return options;
});

// 仅汇总全局角色模板自带的全局权限；门店级角色（store_manager / sales）的权限受门店作用域约束，
// 不得并入全局模板集，避免“买手(全局) + 店长(A店)”叠加全局直授 orders:read 等权限在编辑时被静默过滤清空。
const templatePermissionSet = computed(() => {
  const roles = props.isDelegatedStoreManager ? ['sales'] : selectedRoles.value;
  const catalogRoles = props.permissionCatalog?.roles || null;
  const merged = new Set();
  for (const role of roles) {
    if (STORE_SCOPED_ROLES.has(role)) continue;
    const perms =
      (catalogRoles && Array.isArray(catalogRoles[role]?.permissions)
        ? catalogRoles[role].permissions
        : FALLBACK_ROLE_PERMISSIONS[role]) || [];
    for (const perm of perms) {
      merged.add(perm);
    }
  }
  return merged;
});

const hasGlobalRole = computed(() => {
  const roles = props.isDelegatedStoreManager ? ['sales'] : selectedRoles.value;
  return roles.some((role) => !STORE_SCOPED_ROLES.has(role));
});

const effectiveCustomPermissions = computed(() => {
  if (!hasGlobalRole.value) return [];
  const tpl = templatePermissionSet.value;
  const hasAll = tpl.has('admin:full');
  const existingInitial = new Set(Array.isArray(props.member?.permissions) ? props.member.permissions : []);
  return customPermissions.value.filter((perm) => {
    if (hasAll || tpl.has(perm)) return false;
    if (!props.isOwner && OWNER_ONLY_DIRECT_PERMS.has(perm) && !existingInitial.has(perm)) {
      return false;
    }
    return true;
  });
});

const visiblePermissionGroups = computed(() => {
  const existingInitial = new Set(Array.isArray(props.member?.permissions) ? props.member.permissions : []);
  const rawGroups = [
    {
      key: 'products',
      label: t('member.permGroupProducts', '商品与采购'),
      actions: ['products:read', 'products:manage'],
    },
    {
      key: 'orders',
      label: t('member.permGroupOrders', '订单与履约'),
      actions: ['orders:read', 'orders:manage'],
    },
    {
      key: 'files',
      label: t('member.permGroupFiles', '文件与共享空间'),
      actions: [
        'files:read',
        'files:write',
        'files:delete',
        'folders:read',
        'folders:write',
        'folders:delete',
        'spaces:read',
        'spaces:manage',
      ],
    },
    {
      key: 'stats',
      label: t('member.permGroupStats', '统计与通知'),
      actions: ['stats:read', 'notifications:read', 'notifications:write'],
    },
    {
      key: 'org',
      label: t('member.permGroupOrg', '门店与成员'),
      actions: ['stores:read', 'stores:manage', 'users:read', 'users:write'],
    },
    {
      key: 'system',
      label: t('member.permGroupSystem', '审计与系统'),
      actions: ['audit:read', 'audit:export', 'webhooks:read', 'webhooks:write', 'admin:full'],
    },
  ];
  return rawGroups
    .map((group) => ({
      ...group,
      actions: group.actions.filter(
        (action) =>
          props.isOwner || !OWNER_ONLY_DIRECT_PERMS.has(action) || existingInitial.has(action)
      ),
    }))
    .filter((group) => group.actions.length > 0);
});

const getPermissionLabel = (action) =>
  localizedActionLabels.value[action] || props.permissionCatalog?.permissions?.[action] || action;

const isTemplateIncluded = (action) =>
  templatePermissionSet.value.has('admin:full') || templatePermissionSet.value.has(action);

const isPermissionChecked = (action) =>
  isTemplateIncluded(action) || customPermissions.value.includes(action);

const isPermissionDisabled = (action) =>
  props.isSelf ||
  isTemplateIncluded(action) ||
  (!props.isOwner && OWNER_ONLY_DIRECT_PERMS.has(action));

const toggleCustomPermission = (action, checked) => {
  if (isPermissionDisabled(action)) return;
  if (checked) {
    if (!customPermissions.value.includes(action)) {
      customPermissions.value = [...customPermissions.value, action];
    }
  } else {
    customPermissions.value = customPermissions.value.filter((perm) => perm !== action);
  }
};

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
  if (role === 'admin' && !props.isOwner) return;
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
      const existingDirectPerms = Array.isArray(props.member.permissions)
        ? [...new Set(props.member.permissions.filter((p) => typeof p === 'string' && p))]
        : [];
      customPermissions.value = existingDirectPerms;
      hadInitialCustomPermissions.value = existingDirectPerms.length > 0;
      showCustomPermissions.value = existingDirectPerms.length > 0;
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
      customPermissions.value = [];
      hadInitialCustomPermissions.value = false;
      showCustomPermissions.value = false;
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
    if (props.isGlobalAdmin && !props.isDelegatedStoreManager) {
      const nextDirectPerms = hasGlobalRole.value ? effectiveCustomPermissions.value : [];
      if (nextDirectPerms.length > 0 || hadInitialCustomPermissions.value) {
        payload.permissions = nextDirectPerms;
      }
    }
    if (isEdit.value) {
      payload.isActive = form.isActive;
    }
  }
  emit('submit', payload);
};
</script>
