import { watch } from 'vue';
import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router';
import nprogress from 'nprogress';
import 'nprogress/nprogress.css';
import { useAuth } from '@/composables/useAuth';
import { useAccessControl } from '@/composables/useAccessControl';
import { useI18n } from '@/composables/useI18n';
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
        redirect: '/login', // 默认重定向到登录
    },
    {
        path: '/login',
        name: 'Login',
        component: Login,
        meta: {
            guest: true, // 仅访客可见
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
        component: Sales, // Sales.vue acts as Editorial Ivory mobile sales layout
        meta: {
            requiresAuth: true, // 统一经 /login 认证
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
        path: '/admin',
        component: AdminLayout,
        meta: {
            requiresAuth: true, // 需要认证
        },
        children: [
            {
                path: '', // /admin
                redirect: getAdminFeaturePath('dashboard'),
            },
            {
                path: 'salespersons', // 旧路由平滑重定向至成员管理（预筛销售）
                redirect: { path: '/admin/members', query: { role: 'sales' } },
            },
            ...adminFeatureRoutes,
            {
                path: 'forbidden',
                name: 'Forbidden',
                component: () => import('@/views/Forbidden.vue'),
                meta: { titleKey: 'router.forbidden' },
            },
            // Admin catch-all (prevents redirect to login for auth users)
            {
                path: ':pathMatch(.*)*',
                name: 'AdminNotFound',
                component: () => import('@/views/NotFound.vue'),
                meta: { titleKey: 'common.pageNotFound' },
            },
        ],
    },
    // File not found fallback (prevents dashboard redirect for missing files)
    {
        path: '/file/:pathMatch(.*)*',
        name: 'FileNotFound',
        component: () => import('@/views/FileNotFound.vue'),
        meta: { titleKey: 'common.fileNotFound' },
    },
    // Catch-all：已登录用户渲染 404 页，未登录用户跳登录页（统一在 beforeEach 单次校验，避免重复 checkAuth）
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
    return route.name !== DASHBOARD_ROUTE_NAME && route.name !== FORBIDDEN_ROUTE_NAME && route.name !== 'AdminNotFound';
});

async function resolveFirstAllowedAdminRoute(can: (permission: string) => Promise<boolean>): Promise<{ name: string } | null> {
    for (const route of adminFallbackCandidates) {
        const requiredPermission = route.meta?.permission;
        if (typeof requiredPermission !== 'string' || await can(requiredPermission)) {
            return { name: route.name as string };
        }
    }

    return null;
}

const router = createRouter({
    history: createWebHistory(),
    routes,
    scrollBehavior(to, from, savedPosition) {
        // 销售端共享元素转场由 useSalesTransition 在新快照捕获前同步对齐滚动位，
        // 避免 Vue Router 异步补滚覆盖快照后引发页面跳动闪烁
        if (typeof document !== 'undefined') {
            const activeSalesTransition =
                document.documentElement?.getAttribute('data-sales-transition');
            if (activeSalesTransition === 'hero-forward' || activeSalesTransition === 'hero-back') {
                return false;
            }
        }
        if (savedPosition) {
            return savedPosition;
        } else {
            return { top: 0 };
        }
    },
});

// NProgress 配置
nprogress.configure({ showSpinner: false });

// 单调递增导航序号：用于追踪 guest 路由后台 checkAuth 完成时是否仍属于同一次导航，
// 防止初始加载或懒加载 Login.vue 期间 router.currentRoute 仍停留在 START_LOCATION/旧路由导致漏跳
let activeNavigationSeq = 0;

// 路由守卫
router.beforeEach(async (to, from, next) => {
    const navSeq = ++activeNavigationSeq;
    const isSalesViewTransition =
        typeof document !== 'undefined' &&
        document.documentElement?.hasAttribute('data-sales-transition');
    if (!isSalesViewTransition) {
        nprogress.start();
    }

    // 设置页面标题
    const { t } = useI18n();
    if (to.meta.titleKey) {
        document.title = `${t(to.meta.titleKey as string)} | ${APP_NAME}`;
    }

    const requiresAuth = to.matched.some(record => record.meta.requiresAuth);
    const isGuestRoute = to.matched.some(record => record.meta.guest);
    const isRootNotFound = to.name === 'RootNotFound';

    // 仅在需要认证判断的路由（requiresAuth / guest / RootNotFound）上检查登录态，
    // 消除 /gallery/:token、/space/:token 等公开分享页每次导航阻塞请求 401
    if (!requiresAuth && !isGuestRoute && !isRootNotFound) {
        return next();
    }

    const { checkAuth, isAuthenticated, currentUser, canAccessAdmin, canAccessSales, defaultHome, mustChangePassword } = useAuth();
    const { can, clearPermissions } = useAccessControl();

    const resolveAuthenticatedHome = () => {
        if (mustChangePassword?.value) return '/change-password';
        if (defaultHome?.value && defaultHome.value !== '/login') return defaultHome.value;
        return getAdminFeaturePath('dashboard');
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

    // 仅访客页面（/login）：不阻塞渲染等待 /api/v1/auth/me，提前并发预取 Turnstile 配置，
    // 让登录表单与人机验证在首屏立即可用；若后台确认已登录再按角色静默分流到对应工作台
    if (isGuestRoute) {
        if (isAuthenticated.value) {
            return next(resolveGuestAuthenticatedTarget());
        }
        prefetchTurnstileConfig({ scope: 'login' });
        next();
        const alreadyVerifiedUnauthenticated =
            from.name === 'RootNotFound' ||
            (Boolean(to.query?.redirect) && to.query?.from !== 'edge');
        if (!alreadyVerifiedUnauthenticated) {
            void checkAuth()
                .then((authed) => {
                    // 仅当本次导航仍是最新活跃导航（含 Login.vue 异步加载尚未提交的窗口）时才分流；
                    // 若期间已发起新的路由跳转，则绝不覆盖用户的新目标。
                    if (authed && activeNavigationSeq === navSeq) {
                        void router.replace(resolveGuestAuthenticatedTarget());
                    }
                })
                .catch(() => {
                    // 未登录属于常规分支，静默留在登录页
                });
        }
        return;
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
            next({
                path: '/login',
                query: { redirect: to.fullPath },
            });
        } else {
            // 强制改密拦截：除 /change-password 外全部跳转至改密页
            const allowDuringPasswordChange = to.matched.some(
                (record) => record.meta.allowDuringPasswordChange
            );
            if (mustChangePassword?.value && !allowDuringPasswordChange) {
                return next({ name: 'ChangePassword' });
            }

            // 门户隔离：访问 /admin* 但账号无管理后台入口（如纯 sales）温和跳回 /sales；
            // 访问 /sales* 但账号无销售端入口时温和跳回管理后台首页。
            // 豁免 Forbidden 与 AdminNotFound，避免无双门户入口的已认证账号在 /admin/forbidden 上无限重定向。
            const isAdminRoute = to.path === '/admin' || to.path.startsWith('/admin/');
            if (
                isAdminRoute &&
                to.name !== FORBIDDEN_ROUTE_NAME &&
                to.name !== 'AdminNotFound' &&
                currentUser?.value &&
                canAccessAdmin &&
                !canAccessAdmin.value
            ) {
                return next(canAccessSales?.value ? '/sales' : { name: FORBIDDEN_ROUTE_NAME });
            }
            const isSalesRoute = to.path === '/sales' || to.path.startsWith('/sales/');
            if (isSalesRoute && currentUser?.value && canAccessSales && !canAccessSales.value) {
                return next(
                    canAccessAdmin?.value
                        ? getAdminFeaturePath('dashboard')
                        : { name: FORBIDDEN_ROUTE_NAME }
                );
            }

            const requiredPermission = to.meta.permission as string | undefined;
            if (requiredPermission) {
                const allowed = await can(requiredPermission);
                if (!allowed) {
                    if (to.name === DASHBOARD_ROUTE_NAME) {
                        const fallbackRoute = await resolveFirstAllowedAdminRoute(can);
                        if (fallbackRoute) return next(fallbackRoute);
                    }
                    return next({ name: FORBIDDEN_ROUTE_NAME, query: { permission: requiredPermission } });
                }
            }
            next();
        }
    }
    // 2. 根级 404：已登录展示 404，未登录跳登录页
    else if (isRootNotFound) {
        if (isAuth) {
            next();
        } else {
            next('/login');
        }
    }
    // 3. 其他页面
    else {
        next();
    }
});

router.afterEach(() => {
    nprogress.done();
});

router.onError((error, to) => {
    // 路由懒加载失败时必须收口进度条，避免顶部进度条假死；
    // 若为发版导致的旧 chunk 失效，自动重载到最新入口。
    nprogress.done();
    if (isChunkLoadError(error)) {
        recoverFromChunkError(to?.fullPath);
    }
});

// 运行中若后端返回 403 PASSWORD_CHANGE_REQUIRED 触发 mustChangePassword 变 true，立即自动导流至改密页
const { mustChangePassword: globalMustChangePassword } = useAuth();
if (globalMustChangePassword) {
    watch(globalMustChangePassword, (required) => {
        if (required && router.currentRoute.value.name !== 'ChangePassword') {
            void router.replace({ name: 'ChangePassword' });
        }
    });
}

export default router;
