import { watch } from 'vue';
import {
  createRouter,
  createWebHistory,
  type RouteLocationNormalized,
  type RouteRecordRaw,
} from 'vue-router';
import nprogress from 'nprogress';
import 'nprogress/nprogress.css';
import { useAuth, type SessionInvalidationReason } from '@/composables/useAuth';
import { useAccessControl } from '@/composables/useAccessControl';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { createAdminFeatureRoutes, getAdminFeaturePath } from '@/config/admin-features';
import { APP_NAME } from '@/utils/constants';
import { isChunkLoadError, recoverFromChunkError } from '@/utils/chunk-recovery';
import { prefetchTurnstileConfig } from '@/utils/turnstile';

// 懒加载组件
const Login = () => import('@/views/Login.vue');
const ChangePassword = () => import('@/views/ChangePassword.vue');
const NotFound = () => import('@/views/NotFound.vue');
const AdminLayout = () => import('@/layouts/AdminLayout.vue');
const Gallery = () => import('@/views/Gallery.vue');
const Space = () => import('@/views/Space.vue');
const Sales = () => import('@/views/Sales.vue');

const DASHBOARD_ROUTE_NAME = 'Dashboard';
const FORBIDDEN_ROUTE_NAME = 'Forbidden';
const adminFeatureRoutes = createAdminFeatureRoutes();

// 路由定义
const routes: RouteRecordRaw[] = [
  {
    path: '/',
    redirect: '/login',
  },
  {
    path: '/login',
    name: 'Login',
    component: Login,
    meta: {
      guest: true,
      titleKey: 'router.login',
    },
  },
  {
    path: '/change-password',
    name: 'ChangePassword',
    component: ChangePassword,
    meta: {
      requiresAuth: true,
      allowDuringPasswordChange: true,
      titleKey: 'router.change_password',
    },
  },
  // Public Apps (Token Based)
  {
    path: '/gallery/:token',
    name: 'Gallery',
    component: Gallery,
    meta: { titleKey: 'router.gallery_share' },
  },
  {
    path: '/space/:token',
    name: 'Space',
    component: Space,
    meta: { titleKey: 'router.space_share' },
  },
  {
    path: '/sales',
    component: Sales,
    meta: {
      requiresAuth: true,
      titleKey: 'router.sales_portal',
    },
    children: [
      {
        path: '',
        name: 'SalesCatalog',
        component: () => import('@/views/sales/SalesCatalogView.vue'),
        meta: { titleKey: 'sales.nav.catalog' },
      },
      {
        path: 'search',
        name: 'SalesSearch',
        component: () => import('@/views/sales/SalesSearchView.vue'),
        meta: { titleKey: 'sales.nav.search' },
      },
      {
        path: 'favorites',
        name: 'SalesFavorites',
        component: () => import('@/views/sales/SalesFavoritesView.vue'),
        meta: { titleKey: 'sales.nav.favorites' },
      },
      {
        path: 'products/:id',
        name: 'SalesProductDetail',
        component: () => import('@/views/sales/SalesProductDetailView.vue'),
        meta: { titleKey: 'sales.detail.pageTitle' },
      },
      {
        path: 'orders',
        name: 'SalesList',
        component: () => import('@/views/sales/SalesListView.vue'),
        meta: { titleKey: 'router.order_list' },
      },
      {
        path: 'create',
        name: 'SalesCreate',
        component: () => import('@/views/sales/SalesFormView.vue'),
        meta: { titleKey: 'router.new_order' },
      },
      {
        path: 'orders/:id',
        alias: 'detail/:id',
        name: 'SalesDetail',
        component: () => import('@/views/sales/SalesDetailView.vue'),
        meta: { titleKey: 'router.order_detail' },
      },
      {
        path: 'stats',
        name: 'SalesStats',
        component: () => import('@/views/sales/SalesStatsView.vue'),
        meta: { titleKey: 'router.personal_stats' },
      },
      {
        path: 'spaces',
        name: 'SalesSpaces',
        component: () => import('@/views/sales/SalesSpacesView.vue'),
        meta: { titleKey: 'router.sales_spaces' },
      },
      {
        path: 'spaces/:id',
        name: 'SalesSpaceDetail',
        component: () => import('@/views/sales/SalesSpaceDetailView.vue'),
        meta: { titleKey: 'router.sales_spaces' },
      },
    ],
  },
  {
    path: '/forbidden',
    name: 'Forbidden',
    component: () => import('@/views/Forbidden.vue'),
    meta: {
      requiresAuth: true,
      titleKey: 'router.forbidden',
    },
  },
  {
    path: '/admin',
    component: AdminLayout,
    meta: {
      requiresAuth: true,
    },
    children: [
      {
        path: '',
        redirect: getAdminFeaturePath('dashboard'),
      },
      {
        path: 'salespersons',
        redirect: { path: '/admin/members', query: { role: 'sales' } },
      },
      ...adminFeatureRoutes,
      {
        path: 'forbidden',
        redirect: (to) => ({ name: FORBIDDEN_ROUTE_NAME, query: to.query }),
      },
      {
        path: ':pathMatch(.*)*',
        name: 'AdminNotFound',
        component: () => import('@/views/NotFound.vue'),
        meta: { titleKey: 'common.pageNotFound' },
      },
    ],
  },
  {
    path: '/file/:pathMatch(.*)*',
    name: 'FileNotFound',
    component: () => import('@/views/FileNotFound.vue'),
    meta: { titleKey: 'common.fileNotFound' },
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'RootNotFound',
    component: NotFound,
    meta: { titleKey: 'common.pageNotFound' },
  },
];

const adminChildRoutes = routes.find((route) => route.path === '/admin')?.children || [];

const adminFallbackCandidates = adminChildRoutes.filter((route) => {
  if (!route?.name || route.redirect) return false;
  return (
    route.name !== DASHBOARD_ROUTE_NAME &&
    route.name !== FORBIDDEN_ROUTE_NAME &&
    route.name !== 'AdminNotFound'
  );
});

async function resolveFirstAllowedAdminRoute(
  can: (permission: string) => Promise<boolean>
): Promise<{ name: string } | null> {
  for (const route of adminFallbackCandidates) {
    const requiredPermission = route.meta?.permission;
    if (typeof requiredPermission !== 'string' || (await can(requiredPermission))) {
      return { name: route.name as string };
    }
  }

  return null;
}

const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior(_to, _from, savedPosition) {
    if (typeof document !== 'undefined') {
      const activeSalesTransition =
        document.documentElement?.getAttribute('data-sales-transition');
      if (activeSalesTransition === 'hero-forward' || activeSalesTransition === 'hero-back') {
        return false;
      }
    }
    if (savedPosition) {
      return savedPosition;
    }
    return { top: 0 };
  },
});

nprogress.configure({ showSpinner: false });

function syncDocumentTitle(targetRoute: RouteLocationNormalized | undefined): void {
  if (typeof document === 'undefined' || !targetRoute?.meta?.titleKey) return;
  const { t } = useI18n();
  document.title = `${t(targetRoute.meta.titleKey as string)} | ${APP_NAME}`;
}

// 单调递增导航序号：用于追踪 guest 路由后台 checkAuth 完成时是否仍属于同一次导航
let activeNavigationSeq = 0;
// 同会话刚因未认证由守卫重定向至 /login 的一次性标记（消费即清，确保书签直访 /login?redirect=... 仍会检测已登录态）
let skipNextGuestBackgroundAuthCheck = false;

// Vue Router 4 纯返回值式全局前置守卫
router.beforeEach(async (to, from) => {
  const navSeq = ++activeNavigationSeq;
  const isSalesViewTransition =
    typeof document !== 'undefined' &&
    document.documentElement?.hasAttribute('data-sales-transition');
  if (!isSalesViewTransition) {
    nprogress.start();
  }

  // 与认证/权限校验并行预载目标门户词典，不引入额外瀑布流且保障 0 键名闪烁（0 FOUC）
  const localeReadyPromise = useI18n()?.ensureRouteLocaleReady?.(to.path);

  const requiresAuth = to.matched.some((record) => record.meta.requiresAuth);
  const isGuestRoute = to.matched.some((record) => record.meta.guest);
  const isRootNotFound = to.name === 'RootNotFound';

  // 公开分享页完全跳过认证检查
  if (!requiresAuth && !isGuestRoute && !isRootNotFound) {
    if (localeReadyPromise) await localeReadyPromise;
    return true;
  }

  const {
    checkAuth,
    isAuthenticated,
    currentUser,
    canAccessAdmin,
    canAccessSales,
    defaultHome,
    mustChangePassword,
  } = useAuth();
  const { can, clearPermissions, permissionStatus } = useAccessControl();

  const resolveAuthenticatedHome = () => {
    if (mustChangePassword?.value) return '/change-password';
    if (defaultHome?.value && defaultHome.value !== '/login') return defaultHome.value;
    if (canAccessAdmin?.value) return getAdminFeaturePath('dashboard');
    if (canAccessSales?.value) return '/sales';
    return '/forbidden';
  };

  const resolveGuestAuthenticatedTarget = () => {
    const rawRedirect =
      typeof to.query?.redirect === 'string' &&
      to.query.redirect.startsWith('/') &&
      !to.query.redirect.startsWith('//')
        ? to.query.redirect
        : '';
    if (mustChangePassword?.value) return '/change-password';
    if (
      rawRedirect &&
      ((rawRedirect.startsWith('/admin') && canAccessAdmin?.value) ||
        (rawRedirect.startsWith('/sales') && canAccessSales?.value))
    ) {
      return rawRedirect;
    }
    return resolveAuthenticatedHome();
  };

  // 访客页（/login）：不阻塞渲染，提前预取 Turnstile；
  // 仅当本次确实刚由本守卫验证未登录重定向而来才跳过后台 checkAuth，
  // 直接书签打开 /login?redirect=/admin/orders 且已有合法 Cookie 时同样自动分流至目标页！
  if (isGuestRoute) {
    if (isAuthenticated.value) {
      skipNextGuestBackgroundAuthCheck = false;
      return resolveGuestAuthenticatedTarget();
    }
    prefetchTurnstileConfig({ scope: 'login' });

    const alreadyVerifiedUnauthenticated =
      skipNextGuestBackgroundAuthCheck || from.name === 'RootNotFound';
    skipNextGuestBackgroundAuthCheck = false;

    if (!alreadyVerifiedUnauthenticated) {
      void checkAuth()
        .then((authed) => {
          if (authed && activeNavigationSeq === navSeq) {
            void router.replace(resolveGuestAuthenticatedTarget());
          }
        })
        .catch(() => {
          // 未登录属于常规分支，静默留在登录页
        });
    }
    if (localeReadyPromise) await localeReadyPromise;
    return true;
  }

  let isAuth = isAuthenticated.value;
  if (!isAuth) {
    try {
      isAuth = await checkAuth();
    } catch {
      isAuth = false;
    }
  }

  // 1. 需要认证的页面
  if (requiresAuth) {
    if (!isAuth) {
      clearPermissions();
      skipNextGuestBackgroundAuthCheck = true;
      return {
        path: '/login',
        query: { redirect: to.fullPath },
      };
    }

    // 强制改密拦截
    const allowDuringPasswordChange = to.matched.some(
      (record) => record.meta.allowDuringPasswordChange
    );
    if (mustChangePassword?.value && !allowDuringPasswordChange) {
      return { name: 'ChangePassword' };
    }

    // 门户隔离
    const isAdminRoute = to.path === '/admin' || to.path.startsWith('/admin/');
    if (
      isAdminRoute &&
      to.name !== FORBIDDEN_ROUTE_NAME &&
      to.name !== 'AdminNotFound' &&
      currentUser?.value &&
      canAccessAdmin &&
      !canAccessAdmin.value
    ) {
      return canAccessSales?.value ? '/sales' : { name: FORBIDDEN_ROUTE_NAME };
    }
    const isSalesRoute = to.path === '/sales' || to.path.startsWith('/sales/');
    if (isSalesRoute && currentUser?.value && canAccessSales && !canAccessSales.value) {
      return canAccessAdmin?.value
        ? getAdminFeaturePath('dashboard')
        : { name: FORBIDDEN_ROUTE_NAME };
    }

    const requiredPermission = to.meta.permission as string | undefined;
    if (requiredPermission) {
      const allowed = await can(requiredPermission);
      if (!allowed) {
        // 网络/5xx 瞬态拉取权限失败时不误踢至 Forbidden，放行至页面/侧边栏展示可重试错误态
        if (permissionStatus?.value === 'error') {
          if (localeReadyPromise) await localeReadyPromise;
          return true;
        }
        if (to.name === DASHBOARD_ROUTE_NAME) {
          const fallbackRoute = await resolveFirstAllowedAdminRoute(can);
          if (fallbackRoute) return fallbackRoute;
        }
        return { name: FORBIDDEN_ROUTE_NAME, query: { permission: requiredPermission } };
      }
    }
    if (localeReadyPromise) await localeReadyPromise;
    return true;
  }

  // 2. 根级 404：已登录展示 404，未登录跳登录页
  if (isRootNotFound) {
    if (isAuth) {
      if (localeReadyPromise) await localeReadyPromise;
      return true;
    }
    skipNextGuestBackgroundAuthCheck = true;
    return '/login';
  }

  if (localeReadyPromise) await localeReadyPromise;
  return true;
});

router.afterEach((to) => {
  nprogress.done();
  syncDocumentTitle(to);
});

router.onError((error, to) => {
  nprogress.done();
  if (isChunkLoadError(error)) {
    recoverFromChunkError(to?.fullPath);
  }
});

// 语言切换及持久化语言包后台懒加载水合完成后，实时同步浏览器标签标题
const i18nApi = useI18n();
if (i18nApi?.locale) {
  watch(i18nApi.locale, () => {
    syncDocumentTitle(router.currentRoute.value);
  });
}
if (i18nApi?.isLoadingLocale) {
  watch(i18nApi.isLoadingLocale, (loading) => {
    if (!loading) {
      syncDocumentTitle(router.currentRoute.value);
    }
  });
}

// 运行中若后端返回 403 PASSWORD_CHANGE_REQUIRED 触发 mustChangePassword 变 true，立即自动导流至改密页
const authApi = useAuth();
if (authApi?.mustChangePassword) {
  watch(authApi.mustChangePassword, (required) => {
    if (required && router.currentRoute.value.name !== 'ChangePassword') {
      void router.replace({ name: 'ChangePassword' });
    }
  });
}

// 运行中若 401 刷新失败或跨标签登出/切号触发会话失活，自动导流至 /login 并仅提示一次
let isRedirectingForInvalidation = false;
authApi?.onSessionInvalidated?.((reason: SessionInvalidationReason) => {
  const current = router.currentRoute.value;
  const requiresAuth = current?.matched?.some((record) => record.meta?.requiresAuth);
  if (!requiresAuth || current.name === 'Login' || isRedirectingForInvalidation) {
    return;
  }

  isRedirectingForInvalidation = true;
  skipNextGuestBackgroundAuthCheck = true;
  try {
    const { t } = useI18n();
    const { addToast } = useToast();
    const message =
      reason === 'cross-tab-switch'
        ? t('auth.sessionSwitched', '账号已在其他标签页切换，请重新登录')
        : t('auth.sessionExpired', '登录已过期，请重新登录');
    addToast({ message, type: 'warning' });
  } catch {
    // 测试环境中 toast 不可用时静默跳过
  }

  void router
    .replace({
      path: '/login',
      query: { redirect: current.fullPath },
    })
    .finally(() => {
      isRedirectingForInvalidation = false;
    });
});

export default router;
