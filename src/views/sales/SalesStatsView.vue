<template>
  <div class="mx-auto max-w-2xl space-y-6 pb-4">
    <SalesStats />

    <!-- 安全会话与设备治理面板（双令牌有状态会话） -->
    <section
      class="rounded-xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5"
      style="box-shadow: var(--shadow-card)"
    >
      <div class="flex flex-wrap items-start justify-between gap-3 border-b border-(--border-subtle) pb-3.5">
        <div class="min-w-0 flex-1">
          <h2 class="flex items-center gap-2 text-base font-semibold text-(--text-main)">
            <AppIcon name="shield-check" class="size-4 shrink-0 text-(--color-success-text)" />
            <span>{{ t('sales.sessions.title', '登录设备与会话安全') }}</span>
          </h2>
          <p class="mt-0.5 text-xs text-(--text-secondary)">
            {{ t('sales.sessions.subtitle', '管理当前账号的活跃设备，支持单设备远程下线或全设备立即登出') }}
          </p>
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <AppButton
            variant="ghost"
            size="sm"
            :aria-label="t('sales.sessions.refresh', '刷新设备列表')"
            :disabled="sessionsLoading || busyGlobal"
            class="sales-spring-press !size-9 !rounded-lg !p-0"
            @click="loadSessions"
          >
            <template #icon-left>
              <AppIcon
                name="arrow-path"
                class="size-4"
                :class="{ 'animate-spin': sessionsLoading }"
              />
            </template>
          </AppButton>
          <AppButton
            variant="outline"
            size="sm"
            :loading="loggingOut"
            :disabled="busyGlobal && !loggingOut"
            class="sales-spring-press"
            @click="handleLogoutCurrent"
          >
            {{ t('sales.sessions.logoutCurrent', '退出登录') }}
          </AppButton>
          <AppButton
            variant="danger"
            size="sm"
            :loading="loggingOutAll"
            :disabled="busyGlobal && !loggingOutAll"
            class="sales-spring-press"
            @click="confirmLogoutAllOpen = true"
          >
            {{ t('sales.sessions.logoutAll', '全设备下线') }}
          </AppButton>
        </div>
      </div>

      <div v-if="sessionsLoading && sessions.length === 0" class="flex items-center justify-center py-8 text-sm text-(--text-muted)">
        <AppIcon name="spinner" class="mr-2 size-4 animate-spin" />
        {{ t('common.loading') }}
      </div>

      <div v-else-if="sessionsError" class="py-6">
        <AsyncStatePanel
          state="error"
          :description="sessionsError"
          @retry="loadSessions"
        />
      </div>

      <div v-else-if="sessions.length === 0" class="py-6 text-center text-xs text-(--text-muted)">
        {{ t('sales.sessions.empty', '暂无活跃设备记录') }}
      </div>

      <ul
        v-else
        class="divide-y divide-(--border-subtle) transition-opacity duration-200"
        :class="sessionsLoading ? 'opacity-60' : 'opacity-100'"
        :aria-busy="sessionsLoading"
      >
        <li
          v-for="session in sessions"
          :key="session.id"
          class="flex items-center justify-between gap-3 py-3"
        >
          <div class="min-w-0 space-y-0.5">
            <div class="flex items-center gap-2">
              <span class="truncate text-sm font-medium text-(--text-main)">
                {{ session.deviceLabel }}
              </span>
              <span
                v-if="session.isCurrent"
                class="rounded-full bg-(--color-success-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-success-text)"
              >
                {{ t('sales.sessions.currentDevice', '当前设备') }}
              </span>
            </div>
            <p class="sales-editorial-mono text-xs text-(--text-muted)">
              {{ session.ipAddress || '-' }} · {{ formatTime(session.lastUsedAt) }}
            </p>
          </div>

          <AppButton
            variant="ghost"
            size="sm"
            :loading="revokingId === session.id"
            :disabled="busyGlobal || (Boolean(revokingId) && revokingId !== session.id)"
            class="sales-spring-press"
            @click="handleRevokeSession(session.id)"
          >
            {{ t('sales.sessions.revoke', '下线') }}
          </AppButton>
        </li>
      </ul>
    </section>

    <!-- 全设备下线二次确认（防止移动端误触导致全端退出） -->
    <ConfirmDialog
      v-model="confirmLogoutAllOpen"
      type="danger"
      :title="t('sales.sessions.confirmLogoutAllTitle', '确认下线全部设备？')"
      :message="
        t(
          'sales.sessions.confirmLogoutAllMessage',
          '此操作将立即撤销当前账号在所有手机、平板与浏览器上的登录会话，您需要重新输入密码登录。'
        )
      "
      :loading="loggingOutAll"
      @confirm="handleLogoutAll"
    />
  </div>
</template>

<script setup>
import { ref, computed, inject, onMounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useSalesOrderApi } from '@/composables/sales/useSalesOrderApi';
import { useOrders } from '@/composables/useOrders';
import { useToast } from '@/composables/useToast';
import SalesStats from '@/components/order/SalesStats.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const { t } = useI18n();
const { addToast } = useToast();
const salesApi = useSalesOrderApi();
const { revokeSalesSession } = useOrders();
const salesContext = inject('salesContext', {});

const sessions = ref([]);
const sessionsLoading = ref(true);
const sessionsError = ref('');
const revokingId = ref('');
const loggingOut = ref(false);
const loggingOutAll = ref(false);
const confirmLogoutAllOpen = ref(false);

const busyGlobal = computed(() => loggingOut.value || loggingOutAll.value);

const formatTime = (ms) => {
  if (!ms) return '-';
  try {
    return new Date(Number(ms)).toLocaleString();
  } catch {
    return '-';
  }
};

const loadSessions = async () => {
  sessionsLoading.value = true;
  sessionsError.value = '';
  try {
    const res = await salesApi.sessions();
    if (res?.ok) {
      sessions.value = Array.isArray(res.data) ? res.data : [];
    } else {
      sessionsError.value = res?.error || t('common.loadFailed');
    }
  } catch (err) {
    sessionsError.value = err?.message || t('common.networkError');
  } finally {
    sessionsLoading.value = false;
  }
};

const handleRevokeSession = async (sid) => {
  if (revokingId.value || busyGlobal.value) return;
  revokingId.value = sid;
  try {
    const result = await revokeSalesSession(sid);
    if (result.ok) {
      addToast({ message: t('sales.sessions.revoked', '已下线该设备'), type: 'success' });
      if (result.revokedSelf && salesContext?.handleSessionRevoked) {
        salesContext.handleSessionRevoked();
        return;
      }
      await loadSessions();
    }
  } finally {
    revokingId.value = '';
  }
};

const handleLogoutCurrent = async () => {
  if (busyGlobal.value || !salesContext?.logout) return;
  loggingOut.value = true;
  try {
    await salesContext.logout();
  } finally {
    loggingOut.value = false;
  }
};

const handleLogoutAll = async () => {
  if (loggingOutAll.value || !salesContext?.logoutAll) return;
  loggingOutAll.value = true;
  try {
    await salesContext.logoutAll();
    confirmLogoutAllOpen.value = false;
  } finally {
    loggingOutAll.value = false;
  }
};

onMounted(loadSessions);
</script>
