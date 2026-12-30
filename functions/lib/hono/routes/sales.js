import { Hono } from 'hono';
import { salesAuthMiddleware, salesOriginGuardMiddleware } from '../middleware/sales-auth.js';
import { aiRateLimitMiddleware } from '../middleware/ai-rate-limit.js';

import authRoutes from './sales/auth.js';
import aiRoutes from './sales/ai.js';
import ordersRoutes from './sales/orders.js';
import filesRoutes from './sales/files.js';
import notificationsRoutes from './sales/notifications.js';
import spacesRoutes from './sales/spaces.js';
import profileRoutes from './sales/profile.js';
import productsRoutes from './sales/products.js';
import favoritesRoutes from './sales/favorites.js';

const app = new Hono();

// ============================================
// Public Auth Routes（无 URL Token）
// POST /auth/login, /auth/refresh, /auth/logout, /login, /wechat-login
// ============================================
app.route('/', authRoutes);

// ============================================
// Protected Sales Routes（显式按子前缀或单路由挂载有状态双令牌鉴权 + CSRF 守卫）
// ============================================
const protectedOrders = new Hono();
protectedOrders.use('*', salesOriginGuardMiddleware, salesAuthMiddleware);
protectedOrders.route('/', ordersRoutes);
app.route('/orders', protectedOrders);

const protectedNotifications = new Hono();
protectedNotifications.use('*', salesOriginGuardMiddleware, salesAuthMiddleware);
protectedNotifications.route('/', notificationsRoutes);
app.route('/notifications', protectedNotifications);

const protectedSpaces = new Hono();
protectedSpaces.use('*', salesOriginGuardMiddleware, salesAuthMiddleware);
protectedSpaces.route('/', spacesRoutes);
app.route('/spaces', protectedSpaces);

const protectedProducts = new Hono();
protectedProducts.use('*', salesOriginGuardMiddleware, salesAuthMiddleware);
protectedProducts.route('/', productsRoutes);
app.route('/products', protectedProducts);

const protectedFavorites = new Hono();
protectedFavorites.use('*', salesOriginGuardMiddleware, salesAuthMiddleware);
protectedFavorites.route('/', favoritesRoutes);
app.route('/favorites', protectedFavorites);

// 销售端专属只读 AI：严格 Origin 守卫 → 销售态双令牌鉴权 → AI 配额限流
const protectedAi = new Hono();
protectedAi.use('*', salesOriginGuardMiddleware, salesAuthMiddleware, aiRateLimitMiddleware);
protectedAi.route('/', aiRoutes);
app.route('/ai', protectedAi);

// 精确路径守卫：对 filesRoutes 与 profileRoutes 挂载有状态鉴权与 CSRF 守卫，
// 同时避免拦截 /auth/login、/auth/refresh、/auth/logout、/login、/wechat-login
app.use('/upload', salesOriginGuardMiddleware, salesAuthMiddleware);
app.use('/auth', salesAuthMiddleware);
app.use('/auth/me', salesAuthMiddleware);
app.use('/auth/media-token', salesAuthMiddleware);
app.use('/auth/sessions', salesOriginGuardMiddleware, salesAuthMiddleware);
app.use('/auth/sessions/*', salesOriginGuardMiddleware, salesAuthMiddleware);
app.use('/auth/logout-all', salesOriginGuardMiddleware, salesAuthMiddleware);
app.use('/bind-wechat', salesOriginGuardMiddleware, salesAuthMiddleware);
app.use('/stats', salesAuthMiddleware);

app.route('/', filesRoutes);
app.route('/', profileRoutes);

export default app;
