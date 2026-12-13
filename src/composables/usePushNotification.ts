/**
 * 桌面通知封装（共享权限状态 + Single-Flight 授权锁 + 显式用户手势授权）
 * @module composables/usePushNotification
 */
import { computed, ref, type Ref } from 'vue';
import { useI18n } from './useI18n';

interface NotificationOptionsExtended {
  body?: string;
  icon?: string;
  tag?: string;
  onClick?: (e: MouseEvent) => void;
}

interface OrderInfo {
  id: string | number;
  orderNo: string;
}

function getNotificationApi(): typeof Notification | undefined {
  return typeof Notification !== 'undefined' ? Notification : undefined;
}

function readNotificationPermission(): NotificationPermission {
  const api = getNotificationApi();
  if (!api) return 'denied';
  return api.permission;
}

// 模块级共享权限态与 Single-Flight 授权锁，确保多处组件实时同步且杜绝并发双击重复弹窗
const sharedPermission: Ref<NotificationPermission> = ref(readNotificationPermission());
let trackedNotificationApi: typeof Notification | undefined = getNotificationApi();
let pendingPermissionRequest: Promise<boolean> | null = null;

function syncPermissionFromHost(): NotificationPermission {
  const currentApi = getNotificationApi();
  if (!currentApi) {
    trackedNotificationApi = undefined;
    pendingPermissionRequest = null;
    sharedPermission.value = 'denied';
    return 'denied';
  }

  // 若运行环境替换了 Notification 构造器（如测试隔离），直接重置为新实例权限
  if (currentApi !== trackedNotificationApi) {
    trackedNotificationApi = currentApi;
    pendingPermissionRequest = null;
    sharedPermission.value = currentApi.permission;
    return sharedPermission.value;
  }

  // 仅当宿主权限已明确变更（非 default）时同步，避免宿主延迟更新静态 permission 将已获批态倒退回 default
  const hostPermission = currentApi.permission;
  if (hostPermission !== 'default') {
    sharedPermission.value = hostPermission;
  }
  return sharedPermission.value;
}

/**
 * 桌面通知 composable
 */
export function usePushNotification() {
  const { t } = useI18n();

  const isSupported = computed<boolean>(() => typeof Notification !== 'undefined');

  // 初始化时同步一次，兼容运行态或测试动态变更 Notification
  syncPermissionFromHost();

  const canRequestPermission = computed<boolean>(
    () => isSupported.value && sharedPermission.value === 'default'
  );

  /**
   * 请求通知权限（必须由显式用户点击手势触发，内置 Single-Flight 并发锁）
   */
  const requestPermission = async (): Promise<boolean> => {
    if (!isSupported.value) {
      console.warn('Notifications not supported');
      return false;
    }

    const currentPermission = syncPermissionFromHost();
    if (currentPermission === 'granted') {
      return true;
    }

    if (currentPermission === 'denied') {
      return false;
    }

    if (pendingPermissionRequest) {
      return pendingPermissionRequest;
    }

    const activeApi = getNotificationApi();
    if (!activeApi) {
      return false;
    }

    const requestPromise = (async () => {
      try {
        const result = await activeApi.requestPermission();
        if (getNotificationApi() === activeApi) {
          sharedPermission.value = result;
        }
        return result === 'granted';
      } catch (e) {
        console.warn('Notification permission request failed:', e);
        return false;
      } finally {
        if (pendingPermissionRequest === requestPromise) {
          pendingPermissionRequest = null;
        }
      }
    })();

    pendingPermissionRequest = requestPromise;
    return requestPromise;
  };

  /**
   * 显示桌面通知
   */
  const showNotification = (
    title: string,
    options: NotificationOptionsExtended = {}
  ): Notification | null => {
    if (!isSupported.value || syncPermissionFromHost() !== 'granted') {
      if (isSupported.value) {
        console.warn('Notification permission not granted');
      }
      return null;
    }

    const { onClick, ...notificationOptions } = options;

    try {
      const notification = new Notification(title, {
        icon: '/favicon.ico',
        ...notificationOptions,
      });

      if (onClick) {
        notification.onclick = (e) => {
          e.preventDefault();
          window.focus();
          onClick(e as MouseEvent);
          notification.close();
        };
      }

      return notification;
    } catch (e) {
      console.warn('Failed to show notification:', e);
      return null;
    }
  };

  /**
   * 显示新订单反馈通知
   */
  const showOrderFeedbackNotification = (
    order: OrderInfo,
    onClick?: (e: MouseEvent) => void
  ): void => {
    showNotification(t('notification.newFeedback'), {
      body: `${t('order.orderNo')}: ${order.orderNo}`,
      tag: `order-feedback-${order.id}`,
      onClick,
    });
  };

  return {
    permission: sharedPermission,
    isSupported,
    canRequestPermission,
    requestPermission,
    showNotification,
    showOrderFeedbackNotification,
  };
}
