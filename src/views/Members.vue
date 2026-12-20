<template>
  <ManagementListShell
    :title="t('member.title', '成员管理')"
    :description="t('member.subtitle', '统一管理总部运营、门店店长、一线销售与审计人员')"
  >
    <template #actions>
      <div class="flex flex-wrap items-center gap-2">
        <AppButton variant="white" size="sm" class="!min-h-10" @click="copyUnifiedLoginUrl">
          <template #icon-left>
            <AppIcon name="link" class="size-4" />
          </template>
          {{ t('member.copyLoginUrl', '复制登录入口') }}
        </AppButton>
        <AppButton
          v-if="canWriteMembers"
          variant="primary"
          size="sm"
          class="!min-h-10 shadow-sm"
          @click="openCreateModal"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-4" />
          </template>
          {{ isDelegatedStoreManager ? t('member.createSales', '新增本店销售') : t('member.create', '新建成员') }}
        </AppButton>
      </div>
    </template>

    <template #filters>
      <div class="flex w-full flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <!-- 角色快捷分段筛选 -->
        <div class="flex items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible sm:pb-0">
          <AppButton
            v-for="tab in roleFilterTabs"
            :key="tab.value"
            size="sm"
            :variant="roleFilter === tab.value ? 'primary' : 'white'"
            class="!min-h-9 !rounded-full !px-3.5 text-xs"
            @click="selectRoleFilter(tab.value)"
          >
            {{ tab.label }}
          </AppButton>
        </div>

        <!-- 门店下拉与搜索 -->
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div v-if="storeSelectOptions.length > 2" class="w-full sm:w-44">
            <Select
              v-model="storeFilter"
              :options="storeSelectOptions"
              size="sm"
              @update:model-value="handleFilterChange"
            />
          </div>
          <SearchInput
            v-model="searchQuery"
            :placeholder="t('member.searchPlaceholder', '搜索姓名、账号、手机号或门店')"
            class="w-full sm:w-64"
            @search="handleFilterChange"
          />
        </div>
      </div>
    </template>

    <template #content>
      <div v-if="errorCode === ErrorCode.FORBIDDEN" class="p-2 sm:p-4">
        <PermissionDeniedState
          :title="t('member.permissionDenied', '无权查看成员列表')"
          :description="error || t('member.permissionDeniedDesc', '您当前的角色没有查看成员管理的权限')"
          required-permission="users:read"
          @retry="reloadMembers()"
        />
      </div>

      <template v-else>
        <div
          v-if="error"
          class="flex items-center justify-between gap-2 border-b border-(--border-danger) bg-(--color-danger-bg) px-4 py-2.5 text-xs text-(--color-danger-text)"
        >
          <span>{{ error }}</span>
          <AppButton variant="ghost" size="sm" @click="reloadMembers()">
            {{ t('common.retry', '重试') }}
          </AppButton>
        </div>

        <!-- 桌面端表格视图 (lg+) -->
        <div class="hidden lg:block">
          <AppTable
            :columns="tableColumns"
            :data="members"
            :loading="loading"
            :aria-label="t('member.title', '成员管理')"
            virtual
            virtual-height="640px"
            :estimate-size="64"
            no-border
            :empty-text="t('member.empty', '暂无匹配的成员记录')"
          >
            <template #cell-member="{ row }">
              <div class="flex items-center gap-3">
                <div
                  class="flex size-9 shrink-0 items-center justify-center rounded-full bg-(--color-primary-bg) text-sm font-semibold text-primary"
                >
                  {{ getInitial(row.name) }}
                </div>
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="truncate font-medium text-(--text-main)">{{ row.name }}</span>
                    <span
                      v-if="row.isOwner"
                      data-testid="member-owner-badge"
                      class="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--color-warning-bg) px-2 py-0.5 text-[11px] font-semibold text-(--color-warning-text)"
                    >
                      <AppIcon name="shield-check" class="size-3 shrink-0" />
                      {{ t('member.ownerBadge', '主理人') }}
                    </span>
                    <span
                      v-if="row.mustChangePassword"
                      class="inline-flex rounded-full bg-(--color-warning-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-warning-text)"
                    >
                      {{ t('member.mustChangePasswordBadge', '待改密') }}
                    </span>
                  </div>
                  <div class="mt-0.5 text-xs text-(--text-muted)">
                    <span>@{{ row.username }}</span>
                    <span v-if="row.phone" class="ml-2">{{ row.phone }}</span>
                  </div>
                </div>
              </div>
            </template>

            <template #cell-roles="{ row }">
              <div class="flex flex-wrap items-center gap-1.5">
                <span
                  v-for="role in row.roles"
                  :key="role"
                  class="inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap"
                  :class="getRoleBadgeClass(role)"
                >
                  {{ getRoleLabel(role) }}
                </span>
                <span
                  v-for="storeName in getMemberStoreNames(row)"
                  :key="storeName"
                  class="inline-flex shrink-0 items-center gap-1 rounded-full border border-(--border-color) bg-(--bg-muted) px-2 py-0.5 text-xs whitespace-nowrap text-(--text-secondary)"
                >
                  <AppIcon name="building-storefront" class="size-3 shrink-0" />
                  {{ storeName }}
                </span>
                <span
                  v-if="Array.isArray(row.permissions) && row.permissions.length > 0"
                  data-testid="member-custom-perms-badge"
                  class="inline-flex shrink-0 items-center rounded-full border border-primary/25 bg-(--color-primary-bg) px-2 py-0.5 text-[11px] font-medium whitespace-nowrap text-primary"
                >
                  {{
                    t('member.customPermissionsBadge', '+{count} 附加权限', {
                      count: row.permissions.length,
                    })
                  }}
                </span>
              </div>
            </template>

            <template #cell-activity="{ row }">
              <div class="flex flex-wrap items-center gap-1.5 text-xs">
                <AppButton
                  v-if="row.capabilities?.hasSalesRole || row.orderCount > 0"
                  variant="ghost"
                  size="sm"
                  class="!h-7 !px-2 text-xs text-primary"
                  @click="goToMemberOrders(row)"
                >
                  {{ t('member.ordersCount', '{count} 单', { count: row.orderCount || 0 }) }}
                </AppButton>
                <AppButton
                  v-if="canWriteTargetMember(row) || isSelfMember(row)"
                  variant="ghost"
                  size="sm"
                  class="!h-7 !px-2 text-xs text-(--text-secondary)"
                  @click="openSessionsModal(row)"
                >
                  <template #icon-left>
                    <AppIcon name="device-phone-mobile" class="size-3.5 shrink-0" />
                  </template>
                  {{ t('member.devicesCount', '{count} 台在线', { count: row.activeSessionCount || 0 }) }}
                </AppButton>
                <span
                  v-else
                  class="inline-flex h-7 shrink-0 items-center gap-1 px-2 text-xs whitespace-nowrap text-(--text-muted)"
                >
                  <AppIcon name="device-phone-mobile" class="size-3.5 shrink-0" />
                  {{ t('member.devicesCount', '{count} 台在线', { count: row.activeSessionCount || 0 }) }}
                </span>
              </div>
            </template>

            <template #cell-status="{ row }">
              <span
                class="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap"
                :class="
                  row.isActive
                    ? 'bg-(--color-success-bg) text-(--color-success-text)'
                    : 'bg-(--bg-muted) text-(--text-muted)'
                "
              >
                <span
                  class="size-1.5 shrink-0 rounded-full"
                  :class="row.isActive ? 'bg-(--color-success-text)' : 'bg-(--text-muted)'"
                />
                {{ row.isActive ? t('member.statusActive', '启用中') : t('member.statusDisabled', '已停用') }}
              </span>
            </template>

            <template #cell-actions="{ row }">
              <div class="flex items-center justify-end gap-1">
                <AppButton
                  v-if="canWriteTargetMember(row)"
                  variant="ghost"
                  size="sm"
                  @click="openEditModal(row)"
                >
                  {{ t('member.actionEdit', '编辑') }}
                </AppButton>
                <AppButton
                  v-if="canWriteTargetMember(row) || isSelfMember(row)"
                  variant="ghost"
                  size="sm"
                  @click="openSessionsModal(row)"
                >
                  {{ t('member.actionDevices', '设备') }}
                </AppButton>
                <AppButton
                  v-if="canWriteTargetMember(row) && !isSelfMember(row)"
                  variant="ghost"
                  size="sm"
                  :aria-label="t('member.actionMore', '更多')"
                  @click="openActionSheet(row)"
                >
                  <template #icon-left>
                    <AppIcon name="ellipsis-vertical" class="size-4" />
                  </template>
                </AppButton>
              </div>
            </template>
          </AppTable>
        </div>

        <!-- 移动端单层平面列表 (<lg)：彻底告别卡片套卡片，采用通栏 divide-y + 44px 带文字高辨识操作栏 -->
        <div class="lg:hidden">
          <div
            v-if="loading && members.length === 0"
            class="flex items-center justify-center py-12 text-sm text-(--text-muted)"
          >
            <AppIcon name="spinner" class="mr-2 size-4 animate-spin" />
            {{ t('common.loading', '加载中...') }}
          </div>

          <div
            v-else-if="members.length === 0"
            class="py-12 text-center text-sm text-(--text-muted)"
          >
            {{ t('member.empty', '暂无匹配的成员记录') }}
          </div>

          <div v-else class="divide-y divide-(--border-color)">
            <div v-for="member in members" :key="member.id" class="px-4 py-4">
              <div class="flex items-start gap-3">
                <div
                  class="flex size-10 shrink-0 items-center justify-center rounded-full bg-(--color-primary-bg) text-sm font-bold text-primary"
                >
                  {{ getInitial(member.name) }}
                </div>
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="truncate text-base font-semibold text-(--text-main)">
                      {{ member.name }}
                    </span>
                    <span
                      v-if="member.isOwner"
                      class="inline-flex items-center gap-1 rounded-full bg-(--color-warning-bg) px-2 py-0.5 text-[11px] font-semibold text-(--color-warning-text)"
                    >
                      <AppIcon name="shield-check" class="size-3" />
                      {{ t('member.ownerBadge', '主理人') }}
                    </span>
                    <span
                      class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                      :class="
                        member.isActive
                          ? 'bg-(--color-success-bg) text-(--color-success-text)'
                          : 'bg-(--bg-muted) text-(--text-muted)'
                      "
                    >
                      {{
                        member.isActive
                          ? t('member.statusActive', '启用中')
                          : t('member.statusDisabled', '已停用')
                      }}
                    </span>
                    <span
                      v-if="member.mustChangePassword"
                      class="inline-flex rounded-full bg-(--color-warning-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-warning-text)"
                    >
                      {{ t('member.mustChangePasswordBadge', '待改密') }}
                    </span>
                  </div>

                  <!-- 角色与门店徽章 -->
                  <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span
                      v-for="role in member.roles"
                      :key="role"
                      class="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium"
                      :class="getRoleBadgeClass(role)"
                    >
                      {{ getRoleLabel(role) }}
                    </span>
                    <span
                      v-for="storeName in getMemberStoreNames(member)"
                      :key="storeName"
                      class="inline-flex items-center gap-1 rounded-full border border-(--border-color) bg-(--bg-muted) px-2 py-0.5 text-[11px] text-(--text-secondary)"
                    >
                      <AppIcon name="building-storefront" class="size-3" />
                      {{ storeName }}
                    </span>
                    <span
                      v-if="Array.isArray(member.permissions) && member.permissions.length > 0"
                      class="inline-flex items-center rounded-full border border-primary/25 bg-(--color-primary-bg) px-2 py-0.5 text-[11px] font-medium text-primary"
                    >
                      {{
                        t('member.customPermissionsBadge', '+{count} 附加权限', {
                          count: member.permissions.length,
                        })
                      }}
                    </span>
                  </div>

                  <!-- 账号、手机号与活跃统计 -->
                  <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-(--text-muted)">
                    <span>@{{ member.username }}</span>
                    <span v-if="member.phone">{{ member.phone }}</span>
                    <span v-if="member.capabilities?.hasSalesRole || member.orderCount > 0">
                      {{ t('member.ordersCount', '{count} 单', { count: member.orderCount || 0 }) }}
                    </span>
                    <span>
                      {{ t('member.devicesCount', '{count} 台在线', { count: member.activeSessionCount || 0 }) }}
                    </span>
                  </div>
                </div>
              </div>

              <!-- 44px 高辨识移动端底部操作行 -->
              <div class="mt-3 flex gap-2">
                <AppButton
                  v-if="canWriteTargetMember(member)"
                  variant="white"
                  size="sm"
                  class="min-w-0 flex-1 !min-h-11 !rounded-xl text-xs font-medium"
                  @click="openEditModal(member)"
                >
                  <template #icon-left>
                    <AppIcon name="pencil" class="size-4" />
                  </template>
                  {{ t('member.actionEdit', '编辑') }}
                </AppButton>

                <AppButton
                  v-if="member.capabilities?.hasSalesRole || member.orderCount > 0"
                  variant="white"
                  size="sm"
                  class="min-w-0 flex-1 !min-h-11 !rounded-xl text-xs font-medium"
                  @click="goToMemberOrders(member)"
                >
                  <template #icon-left>
                    <AppIcon name="clipboard-document-list" class="size-4" />
                  </template>
                  {{ t('member.actionOrders', '订单') }}
                </AppButton>
                <AppButton
                  v-else-if="canWriteTargetMember(member) || isSelfMember(member)"
                  variant="white"
                  size="sm"
                  class="min-w-0 flex-1 !min-h-11 !rounded-xl text-xs font-medium"
                  @click="openSessionsModal(member)"
                >
                  <template #icon-left>
                    <AppIcon name="lock-closed" class="size-4" />
                  </template>
                  {{ t('member.actionDevices', '设备') }}
                </AppButton>

                <AppButton
                  v-if="canWriteTargetMember(member) || isSelfMember(member)"
                  variant="white"
                  size="sm"
                  class="min-w-0 flex-1 !min-h-11 !rounded-xl text-xs font-medium"
                  @click="openActionSheet(member)"
                >
                  <template #icon-left>
                    <AppIcon name="ellipsis-vertical" class="size-4" />
                  </template>
                  {{ t('member.actionMore', '更多') }}
                </AppButton>
              </div>
            </div>
          </div>
        </div>

        <!-- 分页 -->
        <div
          v-if="pagination.totalPages > 1"
          class="border-t border-(--border-color)/70 px-4 py-4"
        >
          <Pagination
            v-model:current-page="currentPage"
            :total-pages="pagination.totalPages"
            @change="handlePageChange"
          />
        </div>
      </template>

      <!-- 新建 / 编辑成员弹窗 -->
      <MemberFormModal
        v-model="showFormModal"
        :member="editingMember"
        :stores="modalStores"
        :is-self="isSelfMember(editingMember)"
        :is-owner="isOwner"
        :is-global-admin="isGlobalAdmin"
        :is-delegated-store-manager="isDelegatedStoreManager"
        :permission-catalog="permissionCatalog"
        :submitting="submitting"
        @submit="handleFormSubmit"
      />

      <!-- 活跃设备管理弹窗 -->
      <MemberSessionsModal
        v-model="showSessionsModal"
        :member="sessionsMember"
        :sessions="memberSessions"
        :loading="loadingSessions"
        :can-manage="canManageSessionsTarget"
        :allow-force-logout="!isSelfMember(sessionsMember)"
        :revoking-id="revokingSessionId"
        :forcing-all="forcingLogoutAll"
        @revoke="handleRevokeSession"
        @force-logout="requestForceLogout(sessionsMember)"
      />

      <!-- 更多操作底部抽屉式弹窗 -->
      <Modal
        v-model="showActionSheet"
        :title="actionSheetMember ? `${actionSheetMember.name} · ${t('member.moreActionsTitle', '更多操作')}` : t('member.moreActionsTitle', '更多操作')"
        size="sm"
      >
        <div v-if="actionSheetMember" class="space-y-2">
          <AppButton
            v-if="canWriteTargetMember(actionSheetMember) || isSelfMember(actionSheetMember)"
            variant="white"
            block
            class="!min-h-11 !justify-start"
            @click="openSessionsFromSheet"
          >
            <template #icon-left>
              <AppIcon name="device-phone-mobile" class="size-4" />
            </template>
            {{ t('member.sessionsTitle', '在线设备管理') }}
          </AppButton>

          <AppButton
            v-if="actionSheetMember.capabilities?.hasSalesRole || actionSheetMember.orderCount > 0"
            variant="white"
            block
            class="!min-h-11 !justify-start"
            @click="goToOrdersFromSheet"
          >
            <template #icon-left>
              <AppIcon name="clipboard-document-list" class="size-4" />
            </template>
            {{ t('member.actionOrders', '订单') }}
          </AppButton>

          <AppButton
            v-if="canTransferOwnershipTo(actionSheetMember)"
            data-testid="action-transfer-ownership"
            variant="white"
            block
            class="!min-h-11 !justify-start text-(--color-warning-text)"
            @click="openTransferOwnershipFromSheet"
          >
            <template #icon-left>
              <AppIcon name="shield-check" class="size-4" />
            </template>
            {{ t('member.actionTransferOwnership', '移交系统主理人') }}
          </AppButton>

          <AppButton
            v-if="canWriteTargetMember(actionSheetMember) && !isSelfMember(actionSheetMember)"
            variant="white"
            block
            class="!min-h-11 !justify-start text-(--color-warning-text)"
            @click="forceLogoutFromSheet"
          >
            <template #icon-left>
              <AppIcon name="arrow-right-on-rectangle" class="size-4" />
            </template>
            {{ t('member.actionForceLogout', '强制全部下线') }}
          </AppButton>

          <AppButton
            v-if="canWriteTargetMember(actionSheetMember) && !isSelfMember(actionSheetMember)"
            variant="white"
            block
            class="!min-h-11 !justify-start"
            @click="toggleActiveFromSheet"
          >
            <template #icon-left>
              <AppIcon :name="actionSheetMember.isActive ? 'no-symbol' : 'check-circle'" class="size-4" />
            </template>
            {{
              actionSheetMember.isActive
                ? t('member.actionDisable', '停用账户')
                : t('member.actionEnable', '启用账户')
            }}
          </AppButton>

          <AppButton
            v-if="canWriteTargetMember(actionSheetMember) && !isSelfMember(actionSheetMember)"
            variant="danger"
            block
            class="!min-h-11 !justify-start"
            @click="deleteFromSheet"
          >
            <template #icon-left>
              <AppIcon name="trash" class="size-4" />
            </template>
            {{ t('member.actionDelete', '删除账户') }}
          </AppButton>
        </div>
      </Modal>

      <!-- 二次确认弹窗 -->
      <ConfirmDialog
        v-model="confirmState.show"
        :title="confirmState.title"
        :message="confirmState.message"
        :type="confirmState.type"
        :loading="confirmState.loading"
        @confirm="executeConfirmAction"
      />

      <!-- 移交系统主理人弹窗（需输入当前主理人密码复验） -->
      <Modal
        v-model="showTransferModal"
        :title="t('member.transferOwnershipTitle', '移交系统主理人身份')"
        size="sm"
        :closable="!transferring"
        :close-on-backdrop="!transferring"
      >
        <form
          v-if="transferTarget"
          data-testid="transfer-ownership-modal"
          class="space-y-4"
          @submit.prevent="handleTransferOwnershipSubmit"
        >
          <div
            class="flex items-start gap-2.5 rounded-xl border border-(--border-warning) bg-(--color-warning-bg) px-3.5 py-3 text-xs leading-relaxed text-(--color-warning-text)"
          >
            <AppIcon name="exclamation-triangle" class="mt-0.5 size-4 shrink-0" />
            <span>
              {{
                t(
                  'member.transferOwnershipWarning',
                  '移交后，「{name}」将成为唯一系统主理人，您本人将立即降级为普通超级管理员，不再拥有管理其他超级管理员或执行备份恢复/删除的权限。',
                  { name: transferTarget.name }
                )
              }}
            </span>
          </div>

          <AppInput
            v-model="transferPassword"
            data-testid="transfer-ownership-password"
            type="password"
            required
            :label="t('member.transferOwnershipPasswordLabel', '当前主理人密码')"
            :placeholder="
              t(
                'member.transferOwnershipPasswordPlaceholder',
                '请输入您当前的登录密码以确认移交'
              )
            "
          />

          <div class="flex justify-end gap-2 border-t border-(--border-color) pt-3">
            <AppButton
              type="button"
              variant="ghost"
              :disabled="transferring"
              @click="showTransferModal = false"
            >
              {{ t('common.cancel', '取消') }}
            </AppButton>
            <AppButton
              type="submit"
              variant="danger"
              data-testid="transfer-ownership-submit"
              :loading="transferring"
              :disabled="transferring || !transferPassword.trim()"
            >
              {{ t('member.transferOwnershipConfirm', '确认移交主理人') }}
            </AppButton>
          </div>
        </form>
      </Modal>
    </template>
  </ManagementListShell>
</template>

<script setup>
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useMembers } from '@/composables/useMembers';
import { useStores } from '@/composables/useStores';
import { useAuth } from '@/composables/useAuth';
import { useAccessControl } from '@/composables/useAccessControl';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useKeepAliveRefresh } from '@/composables/useAsyncView';
import { isAbortError } from '@/utils/app-error';
import { extractErrorMessage } from '@/utils/api-helpers';
import { ErrorCode } from '@/utils/error-codes';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import AppTable from '@/components/ui/AppTable.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import Select from '@/components/ui/Select.vue';
import Pagination from '@/components/ui/Pagination.vue';
import Modal from '@/components/ui/Modal.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import MemberFormModal from '@/components/member/MemberFormModal.vue';
import MemberSessionsModal from '@/components/member/MemberSessionsModal.vue';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();
const { currentUser, isOwner, checkAuth } = useAuth();
const { hasPermission, loadPermissions } = useAccessControl();
const {
  members,
  loading,
  error,
  errorCode,
  pagination,
  loadMembers,
  createMember,
  updateMember,
  deleteMember,
  listMemberSessions,
  revokeMemberSession,
  forceLogoutMember,
  transferOwnership,
  loadPermissionCatalog,
  copyUnifiedLoginUrl,
} = useMembers();
const { stores, loadStores } = useStores();

const permissionCatalog = ref(null);
const canWriteMembers = computed(() => hasPermission('users:write'));
const isGlobalAdmin = computed(() => Boolean(currentUser.value?.capabilities?.isGlobalAdmin));
const STORE_SCOPED_ROLES = new Set(['store_manager', 'sales']);
const hasDirectGlobalUsersWrite = computed(() => {
  const user = currentUser.value;
  if (!user) return false;
  const directPerms = Array.isArray(user.permissions) ? user.permissions : [];
  if (!directPerms.includes('users:write')) return false;
  const assignments = Array.isArray(user.assignments) ? user.assignments : [];
  return assignments.some((a) => a.scope_type === 'global' && !STORE_SCOPED_ROLES.has(a.role));
});

const isDelegatedStoreManager = computed(() => {
  const cap = currentUser.value?.capabilities;
  return Boolean(
    cap?.isStoreManager &&
      !cap?.isGlobalAdmin &&
      !hasDirectGlobalUsersWrite.value
  );
});

const modalStores = computed(() =>
  isDelegatedStoreManager.value ? currentUser.value?.managedStores || [] : stores.value
);

const isSelfMember = (member) => Boolean(member?.id && currentUser.value?.id === member.id);

const isTargetAdminAccount = (member) => {
  if (!member) return false;
  const targetAssignments = Array.isArray(member.assignments) ? member.assignments : [];
  const targetPerms = Array.isArray(member.permissions) ? member.permissions : [];
  return (
    Boolean(member.isOwner) ||
    member.role === 'admin' ||
    targetAssignments.some((a) => a.role === 'admin') ||
    targetPerms.includes('admin:full')
  );
};

const canWriteTargetMember = (member) => {
  if (!canWriteMembers.value || !member) return false;
  // 方案 1：系统主理人账户受最高级别保护，任何其他账号（含普通超管）均不可修改/操控
  if (member.isOwner && !isSelfMember(member)) return false;

  const cap = currentUser.value?.capabilities;
  if (cap?.isGlobalAdmin) {
    if (isOwner.value) return true;
    if (isSelfMember(member)) return true;
    // 普通超级管理员不可修改、踢下线或删除其他超级管理员
    return !isTargetAdminAccount(member);
  }
  if (isTargetAdminAccount(member)) {
    return false;
  }
  if (hasDirectGlobalUsersWrite.value) return true;
  if (isDelegatedStoreManager.value) {
    if (isSelfMember(member)) return false;
    const targetAssignments = Array.isArray(member.assignments) ? member.assignments : [];
    const managedIds = new Set(
      (currentUser.value?.managedStores || []).map((s) => s?.id).filter(Boolean)
    );
    return (
      targetAssignments.length > 0 &&
      targetAssignments.every(
        (a) => a.role === 'sales' && a.scope_type === 'store' && managedIds.has(a.scope_id)
      )
    );
  }
  return false;
};

const canTransferOwnershipTo = (member) => {
  if (!isOwner.value || !member || isSelfMember(member) || !member.isActive) return false;
  const targetAssignments = Array.isArray(member.assignments) ? member.assignments : [];
  return targetAssignments.some((a) => a.role === 'admin' && a.scope_type === 'global');
};

const roleFilter = ref('all');
const storeFilter = ref('all');
const searchQuery = ref('');
const currentPage = ref(1);

const roleFilterTabs = computed(() => [
  { value: 'all', label: t('member.allRoles', '全部成员') },
  { value: 'sales', label: t('member.roleSales', '销售顾问') },
  { value: 'buyer', label: t('member.roleBuyer', '买手采购') },
  { value: 'ops', label: t('member.roleOps', '运营与店长') },
  { value: 'audit', label: t('member.roleAudit', '审计与观察') },
]);

const storeSelectOptions = computed(() => [
  { value: 'all', label: t('member.allStores', '全部门店') },
  ...(stores.value || []).map((s) => ({ value: s.id, label: s.name })),
]);

const tableColumns = computed(() => [
  { key: 'member', label: t('member.colMember', '成员'), minWidth: '164px' },
  { key: 'roles', label: t('member.colRolesAndStores', '角色与门店'), minWidth: '136px' },
  { key: 'activity', label: t('member.colActivity', '订单 / 设备'), minWidth: '112px' },
  { key: 'status', label: t('member.colStatus', '状态'), kind: 'status', minWidth: '88px' },
  { key: 'actions', label: t('member.colActions', '操作'), align: 'right', nowrap: true, minWidth: '136px' },
]);

const getInitial = (name) => {
  const text = String(name || 'U').trim();
  return text ? text.charAt(0).toUpperCase() : 'U';
};

const getRoleLabel = (role) => {
  const map = {
    admin: t('member.roleLabels.admin', '超级管理员'),
    manager: t('member.roleLabels.manager', '总部运营'),
    buyer: t('member.roleLabels.buyer', '品牌买手 / 采购'),
    store_manager: t('member.roleLabels.store_manager', '门店店长'),
    sales: t('member.roleLabels.sales', '销售顾问'),
    viewer: t('member.roleLabels.viewer', '只读观察者'),
    auditor: t('member.roleLabels.auditor', '安全审计员'),
    user: t('member.roleLabels.user', '普通成员'),
  };
  return map[role] || role;
};

const getRoleBadgeClass = (role) => {
  switch (role) {
    case 'admin':
      return 'bg-(--color-danger-bg) text-(--color-danger-text)';
    case 'buyer':
      return 'bg-(--color-warning-bg) text-(--color-warning-text)';
    case 'manager':
    case 'store_manager':
      return 'bg-(--color-primary-bg) text-primary';
    case 'sales':
      return 'bg-(--color-success-bg) text-(--color-success-text)';
    case 'auditor':
    case 'viewer':
      return 'bg-(--color-info-bg) text-(--color-info-text)';
    default:
      return 'bg-(--bg-muted) text-(--text-secondary)';
  }
};

const getMemberStoreNames = (member) => {
  const names = new Set();
  for (const a of member?.assignments || []) {
    if (a.scope_type === 'store' && a.storeName) {
      names.add(a.storeName);
    }
  }
  if (names.size === 0 && member?.store) {
    names.add(member.store);
  }
  return [...names];
};

const reloadMembers = async () => {
  await loadMembers({
    page: currentPage.value,
    limit: 50,
    search: searchQuery.value,
    role: roleFilter.value,
    storeId: storeFilter.value,
  });
};

const applyRouteQuery = () => {
  const qRole = typeof route.query.role === 'string' ? route.query.role : '';
  if (['all', 'sales', 'buyer', 'ops', 'audit'].includes(qRole)) {
    roleFilter.value = qRole;
  }
};

const selectRoleFilter = (val) => {
  roleFilter.value = val;
  currentPage.value = 1;
  void reloadMembers();
};

const handleFilterChange = () => {
  currentPage.value = 1;
  void reloadMembers();
};

const handlePageChange = (page) => {
  currentPage.value = page;
  void reloadMembers();
};

// 新建/编辑弹窗
const showFormModal = ref(false);
const editingMember = ref(null);
const submitting = ref(false);

const ensurePermissionCatalogLoaded = async () => {
  if (!isGlobalAdmin.value || permissionCatalog.value) return;
  const catalog = await loadPermissionCatalog();
  if (catalog) {
    permissionCatalog.value = catalog;
  }
};

const openCreateModal = () => {
  editingMember.value = null;
  showFormModal.value = true;
  void ensurePermissionCatalogLoaded();
};

const openEditModal = (member) => {
  editingMember.value = member;
  showFormModal.value = true;
  void ensurePermissionCatalogLoaded();
};

const handleFormSubmit = async (payload) => {
  submitting.value = true;
  try {
    const saved = editingMember.value?.id
      ? await updateMember(editingMember.value.id, payload)
      : await createMember(payload);
    if (saved) {
      showFormModal.value = false;
      await reloadMembers();
    }
  } finally {
    submitting.value = false;
  }
};

// 设备管理弹窗
const showSessionsModal = ref(false);
const sessionsMember = ref(null);
const memberSessions = ref([]);
const loadingSessions = ref(false);
const revokingSessionId = ref('');
const forcingLogoutAll = ref(false);
let sessionsRequestSeq = 0;
let sessionsController = null;

// 与后端 MemberService 对齐：有管理权或具备 users:write 且查看本人设备时允许单设备下线
const canManageSessionsTarget = computed(
  () =>
    canWriteTargetMember(sessionsMember.value) ||
    (isSelfMember(sessionsMember.value) && canWriteMembers.value)
);

const abortSessionsRequest = () => {
  sessionsRequestSeq += 1;
  if (sessionsController) {
    sessionsController.abort();
    sessionsController = null;
  }
};

onScopeDispose(() => {
  abortSessionsRequest();
});

const openSessionsModal = async (member) => {
  if (!canWriteTargetMember(member) && !isSelfMember(member)) {
    return;
  }
  const reqSeq = ++sessionsRequestSeq;
  if (sessionsController) {
    sessionsController.abort();
  }
  const controller = new AbortController();
  sessionsController = controller;

  sessionsMember.value = member;
  memberSessions.value = [];
  showSessionsModal.value = true;
  loadingSessions.value = true;
  try {
    const list = await listMemberSessions(member.id, { signal: controller.signal });
    if (reqSeq !== sessionsRequestSeq) return;
    memberSessions.value = list;
  } catch (err) {
    if (reqSeq !== sessionsRequestSeq || isAbortError(err)) return;
    memberSessions.value = [];
    const msg = extractErrorMessage(err, t('common.loadFailed', '加载失败'));
    addToast({ message: msg, type: 'error' });
  } finally {
    if (sessionsController === controller) {
      sessionsController = null;
    }
    if (reqSeq === sessionsRequestSeq) {
      loadingSessions.value = false;
    }
  }
};

const handleRevokeSession = async (sid) => {
  if (!sessionsMember.value) return;
  revokingSessionId.value = sid;
  try {
    const ok = await revokeMemberSession(sessionsMember.value.id, sid);
    if (ok) {
      memberSessions.value = memberSessions.value.filter((s) => s.id !== sid);
      await reloadMembers();
    }
  } finally {
    revokingSessionId.value = '';
  }
};

// 更多操作 Action Sheet
const showActionSheet = ref(false);
const actionSheetMember = ref(null);

const openActionSheet = (member) => {
  actionSheetMember.value = member;
  showActionSheet.value = true;
};

const goToMemberOrders = (member) => {
  router.push({ path: '/admin/orders', query: { salesperson: member.id } });
};

const openSessionsFromSheet = () => {
  const target = actionSheetMember.value;
  showActionSheet.value = false;
  if (target) void openSessionsModal(target);
};

const goToOrdersFromSheet = () => {
  const target = actionSheetMember.value;
  showActionSheet.value = false;
  if (target) goToMemberOrders(target);
};

// 二次确认
const confirmState = reactive({
  show: false,
  title: '',
  message: '',
  type: 'danger',
  loading: false,
  action: null,
});

const requestForceLogout = (member) => {
  if (!member) return;
  confirmState.title = t('member.forceLogoutConfirmTitle', '强制全部设备下线');
  confirmState.message = t(
    'member.forceLogoutConfirmMessage',
    '将立即吊销「{name}」在所有设备上的登录会话，对方需重新登录。',
    { name: member.name }
  );
  confirmState.type = 'warning';
  confirmState.action = async () => {
    forcingLogoutAll.value = true;
    try {
      const ok = await forceLogoutMember(member.id);
      if (ok) {
        memberSessions.value = [];
        showSessionsModal.value = false;
        await reloadMembers();
      }
    } finally {
      forcingLogoutAll.value = false;
    }
  };
  confirmState.show = true;
};

// 移交系统主理人弹窗
const showTransferModal = ref(false);
const transferTarget = ref(null);
const transferPassword = ref('');
const transferring = ref(false);

watch(showTransferModal, (open) => {
  if (!open) {
    transferPassword.value = '';
    if (!transferring.value) {
      transferTarget.value = null;
    }
  }
});

const openTransferOwnershipFromSheet = () => {
  const target = actionSheetMember.value;
  showActionSheet.value = false;
  if (!canTransferOwnershipTo(target)) return;
  transferTarget.value = target;
  transferPassword.value = '';
  showTransferModal.value = true;
};

const handleTransferOwnershipSubmit = async () => {
  if (!transferTarget.value?.id || !transferPassword.value.trim() || transferring.value) return;
  transferring.value = true;
  try {
    const ok = await transferOwnership(transferTarget.value.id, transferPassword.value);
    if (ok) {
      showTransferModal.value = false;
      transferTarget.value = null;
      transferPassword.value = '';
      await checkAuth();
      await Promise.all([loadPermissions({ force: true }), reloadMembers()]);
    }
  } finally {
    transferring.value = false;
  }
};

const forceLogoutFromSheet = () => {
  const target = actionSheetMember.value;
  showActionSheet.value = false;
  requestForceLogout(target);
};

const toggleActiveFromSheet = () => {
  const target = actionSheetMember.value;
  showActionSheet.value = false;
  if (!target) return;
  const nextActive = !target.isActive;
  confirmState.title = nextActive
    ? t('member.enableConfirmTitle', '确认启用账户')
    : t('member.disableConfirmTitle', '确认停用账户');
  confirmState.message = nextActive
    ? t('member.enableConfirmMessage', '确定重新启用「{name}」的登录权限吗？', {
        name: target.name,
      })
    : t(
        'member.disableConfirmMessage',
        '停用后「{name}」将无法登录，已在线设备将失效，确定继续吗？',
        { name: target.name }
      );
  confirmState.type = nextActive ? 'primary' : 'warning';
  confirmState.action = async () => {
    const saved = await updateMember(target.id, { isActive: nextActive });
    if (saved) await reloadMembers();
  };
  confirmState.show = true;
};

const deleteFromSheet = () => {
  const target = actionSheetMember.value;
  showActionSheet.value = false;
  if (!target) return;
  confirmState.title = t('member.deleteConfirmTitle', '确认删除成员');
  confirmState.message = t(
    'member.deleteConfirmMessage',
    '确定要删除成员「{name}」吗？有关联历史订单的成员请改为停用。',
    { name: target.name }
  );
  confirmState.type = 'danger';
  confirmState.action = async () => {
    const ok = await deleteMember(target.id);
    if (ok) await reloadMembers();
  };
  confirmState.show = true;
};

const executeConfirmAction = async () => {
  if (typeof confirmState.action !== 'function') return;
  confirmState.loading = true;
  try {
    await confirmState.action();
    confirmState.show = false;
  } finally {
    confirmState.loading = false;
  }
};

watch(
  () => route.query.role,
  () => {
    if (route.path === '/admin/members') {
      applyRouteQuery();
      void reloadMembers();
    }
  }
);

useKeepAliveRefresh({
  topics: ['members', 'stores'],
  alwaysRefreshOnActivate: true,
  onInitialLoad: async () => {
    applyRouteQuery();
    await Promise.all([
      loadStores({ limit: 100 }),
      reloadMembers(),
      ensurePermissionCatalogLoaded(),
    ]);
  },
  onRefresh: async () => {
    await Promise.all([loadStores({ limit: 100 }), reloadMembers()]);
  },
  onDeactivate: () => {
    abortSessionsRequest();
  },
});
</script>
