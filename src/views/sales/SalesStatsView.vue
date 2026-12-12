<template>
  <div class="mx-auto max-w-2xl space-y-6 pb-4">
    <SalesStats />

    <!-- 安全会话与设备治理面板（双令牌有状态会话） -->
    <section
      class="sales-stagger-item rounded-xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5"
      style="box-shadow: var(--shadow-card); --sales-stagger-idx: 3"
    >
      <!-- 移动端垂直分层避免 390px 标题挤压成竖条；桌面端左右对齐 -->
      <div class="flex flex-col gap-3 border-b border-(--border-subtle) pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div class="min-w-0 flex-1">
          <h2 class="sales-editorial-serif flex items-center gap-2 text-lg leading-snug font-medium text-(--text-main)">
            <AppIcon name="shield-check" class="size-4 shrink-0 text-(--color-success-text)" />
            <span>{{ t('sales.sessions.title', '登录设备与会话安全') }}</span>
          </h2>
          <p class="mt-1 text-xs leading-relaxed text-(--text-secondary)">
            {{ t('sales.sessions.subtitle', '管理当前账号的活跃设备，支持单设备远程下线或全设备立即登出') }}
          </p>
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <AppButton
            variant="ghost"
            size="sm"
            :aria-label="t('sales.sessions.refresh', '刷新设备列表')"
            :disabled="sessionsLoading || busyGlobal"
            class="sales-spring-press min-h-11 min-w-11 !size-11 !rounded-full !p-0 text-(--text-secondary)"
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
            v-if="salesContext?.openAccountSecurity"
            variant="surface"
            size="sm"
            :disabled="busyGlobal"
            class="sales-spring-press !min-h-11 !rounded-lg px-3.5"
            @click="salesContext.openAccountSecurity()"
          >
            {{ t('auth.tabChangePassword', '修改密码') }}
          </AppButton>
          <AppButton
            variant="surface"
            size="sm"
            :loading="loggingOut"
            :loading-text="t('common.submitting', '处理中...')"
            :disabled="busyGlobal && !loggingOut"
            class="sales-spring-press !min-h-11 !rounded-lg px-3.5"
            @click="handleLogoutCurrent"
          >
            {{ t('sales.sessions.logoutCurrent', '退出登录') }}
          </AppButton>
          <AppButton
            variant="danger"
            size="sm"
            :loading="loggingOutAll"
            :loading-text="t('common.submitting', '处理中...')"
            :disabled="busyGlobal && !loggingOutAll"
            class="sales-spring-press !min-h-11 !rounded-lg px-3.5"
            @click="confirmLogoutAllOpen = true"
          >
            {{ t('sales.sessions.logoutAll', '全设备下线') }}
          </AppButton>
        </div>
      </div>

      <div v-if="sessionsLoading && sessions.length === 0" class="space-y-3 py-4" aria-busy="true">
        <div v-for="i in 2" :key="i" class="flex items-center justify-between gap-3 py-2">
          <div class="flex-1 space-y-1.5">
            <div class="sales-skeleton-shimmer h-4 w-36 rounded" />
            <div class="sales-skeleton-shimmer h-3 w-48 rounded" />
          </div>
          <div class="sales-skeleton-shimmer h-10 w-16 rounded-lg" />
        </div>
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

      <TransitionGroup
        v-else
        name="sales-list"
        tag="ul"
        class="relative divide-y divide-(--border-subtle) transition-opacity duration-200"
        :class="sessionsLoading ? 'opacity-60' : 'opacity-100'"
        :aria-busy="sessionsLoading"
      >
        <li
          v-for="session in sessions"
          :key="session.id"
          class="flex items-center justify-between gap-3 py-3"
        >
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="truncate text-sm font-medium text-(--text-main)">
                {{ session.deviceLabel }}
              </span>
              <span
                v-if="session.isCurrent"
                class="rounded-full border border-(--border-success) bg-(--color-success-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-success-text)"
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
            :loading-text="t('common.submitting', '处理中...')"
            :disabled="busyGlobal || (Boolean(revokingId) && revokingId !== session.id)"
            class="sales-spring-press !min-h-11 shrink-0 !rounded-lg px-3"
            @click="requestRevokeSession(session)"
          >
            {{ t('sales.sessions.revoke', '下线') }}
          </AppButton>
        </li>
      </TransitionGroup>
    </section>

    <!-- 当前设备下线二次确认（避免误点导致立即踢出登录） -->
    <ConfirmDialog
      v-model="confirmRevokeSelfOpen"
      theme-class="sales-editorial-theme"
      type="warning"
      :title="t('sales.sessions.confirmRevokeSelfTitle', '下线当前设备？')"
      :message="
        t(
          'sales.sessions.confirmRevokeSelfDesc',
          '下线当前设备将立即退出登录，需要重新验证身份。'
        )
      "
      :confirm-text="t('sales.sessions.revoke', '下线')"
      :loading="Boolean(pendingSelfRevokeId && revokingId === pendingSelfRevokeId)"
      @confirm="handleConfirmRevokeSelf"
    />

    <!-- 全设备下线二次确认（防止移动端误触导致全端退出） -->
    <ConfirmDialog
      v-model="confirmLogoutAllOpen"
      theme-class="sales-editorial-theme"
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
const confirmRevokeSelfOpen = ref(false);
const pendingSelfRevokeId = ref('');
let sessionsRequestId = 0;

const busyGlobal = computed(() => loggingOut.value || loggingOutAll.value);

const pad2 = (n) => String(n).padStart(2, '0');

const formatTime = (ms) => {
  if (!ms) return '-';
  const date = new Date(Number(ms));
  if (Number.isNaN(date.getTime())) return '-';
  const nowYear = new Date().getFullYear();
  const y = date.getFullYear();
  const md = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return y === nowYear ? `${md} ${hm}` : `${y}-${md} ${hm}`;
};

const loadSessions = async () => {
  const reqId = ++sessionsRequestId;
  sessionsLoading.value = true;
  sessionsError.value = '';
  try {
    const res = await salesApi.sessions();
    if (reqId !== sessionsRequestId) return;
    if (res?.ok) {
      sessions.value = Array.isArray(res.data) ? res.data : [];
    } else {
      sessionsError.value = res?.error || t('common.loadFailed');
    }
  } catch (err) {
    if (reqId !== sessionsRequestId) return;
    sessionsError.value = err?.message || t('common.networkError');
  } finally {
    if (reqId === sessionsRequestId) {
      sessionsLoading.value = false;
    }
  }
};

const requestRevokeSession = (session) => {
  if (!session?.id || revokingId.value || busyGlobal.value) return;
  if (session.isCurrent) {
    pendingSelfRevokeId.value = session.id;
    confirmRevokeSelfOpen.value = true;
    return;
  }
  handleRevokeSession(session.id);
};

const handleConfirmRevokeSelf = async () => {
  const sid = pendingSelfRevokeId.value;
  if (!sid) return;
  await handleRevokeSession(sid);
  confirmRevokeSelfOpen.value = false;
  pendingSelfRevokeId.value = '';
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
