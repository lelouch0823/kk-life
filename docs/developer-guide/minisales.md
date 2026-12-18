# 销售端微信小程序（`minisales`）开发指南

> 目录：`minisales/`
> 定位：与 Web 销售端（`/sales/*`）1:1 对齐的 B1OCK Index 销售顾问微信小程序（Editorial Ivory / Obsidian 双色体系）。

## 1. 技术选型与微信官方规范落地

- **渲染与组件框架**：WebView + `glass-easel`（`glassEaselWebview: true`）+ `lazyCodeLoading: "requiredComponents"`。规避 Skyline + 第三方组件库在复杂弹层与 CSS 变量下的兼容性问题，确保与 Web 端 100% 视觉一致性。
- **自研 Editorial 原语**：移除 `tdesign-miniprogram`，所有基础控件收敛在 `components/ui/`，严格遵守 [minisales-token-contract.md](../design-system/minisales-token-contract.md) 与 [status-tone-contract.md](../design-system/status-tone-contract.md)。
- **深浅色自动适配**：`app.json` 开启 `darkmode: true` 并配置 `theme.json`，页面与隔离组件通过 `app.scss` 的 CSS Custom Properties 与 `@media (prefers-color-scheme: dark)` 自动切换浅色象牙 / 深色黑曜。
- **隐私合规闭环**：`app.json` 开启 `__usePrivacyCheck__: true`，全局挂载 `utils/privacy.ts` 与 `<privacy-modal>`（监听 `wx.onNeedPrivacyAuthorization` + `<button open-type="agreePrivacyAuthorization">`），所有相册/相机与剪贴板调用前均经过 `ensurePrivacyAuthorized()`。

## 2. 认证、双令牌刷新与媒体票据

1. **无 `:token` 统一身份架构**：所有请求使用 `Authorization: Bearer <accessToken>` + `X-Client-Surface: miniprogram`。
2. **双令牌静默续期**：
   - 账号密码登录 `POST /api/v1/auth/login` 与微信一键登录 `POST /api/v1/auth/wechat-login` 均在 `clientSurface: 'miniprogram'` 下返回 `{ accessToken, refreshToken }`。
   - HTTP 层遇到 `401` 时通过 Single-Flight 互斥锁调用 `POST /api/v1/auth/refresh`（含 `409 CONCURRENT_REFRESH` 抖动重试），续期后复用原 `Idempotency-Key` 重放原请求一次。
   - 遇到 `mustChangePassword` 或 `403 PASSWORD_CHANGE_REQUIRED` 强锁至 `/pages/change-password/index`，改密成功自动接收后端新签的无 `mcp` 标记 `accessToken`。
3. **受保护图片鉴权（`sales_file_access`）**：
   - 登录成功后调用 `GET /api/sales/auth/media-token` 获取 10 分钟短期签名票据，`resolveMediaUrl()` 自动为 `/file/*` 附加 `?access=<token>`，供原生 `<image src>` 直接渲染；服务端 `FileDeliveryService` 仍严格校验会话活跃态与 6 条销售对象级范围 SQL。
4. **`wx.request` 方法兼容**：订单标已读与修改均使用后端兼容端点 `POST /api/sales/orders/:id/read` 与 `PUT /api/sales/orders/:id`，全仓零 `PATCH`。

## 3. 主包与分包页面地图

| 分包 | 页面路径 | 对齐 Web 路由 | 核心能力 |
|---|---|---|---|
| 主包 | `pages/catalog/index` | `/sales` | Tab 1：选品图鉴、筛选抽屉、快捷库存/分类、2 列 1:1 不裁切商品卡、预订袋/通知入口 |
| 主包 | `pages/favorites/index` | `/sales/favorites` | Tab 2：收藏夹搜索、双列/列表切换、乐观取消收藏与回滚 |
| 主包 | `pages/orders/index` | `/sales/orders` | Tab 3：3 列业绩概览条、6 状态筛选、订单卡片与未读反馈红点 |
| 主包 | `pages/spaces/index` | `/sales/spaces` | Tab 4：授权共享空间列表与模板筛选 |
| 主包 | `pages/login/index` | `/login` | 统一账号登录、微信一键登录与未绑定自动引导绑定 |
| 主包 | `pages/change-password/index` | `/change-password` | 首次登录/密码重置强制改密 |
| `catalogPkg` | `subpackages/catalog/pages/search/index` | `/sales/search` | 实时联想、发现页、以图搜图主体框选与 Canvas 2D 白底压缩 |
| `catalogPkg` | `subpackages/catalog/pages/product-detail/index` | `/sales/products/:id` | 变体图画廊、上游查货码复制/历史折叠、多维规格矩阵、本店/兄弟门店库存 |
| `ordersPkg` | `subpackages/orders/pages/create/index` | `/sales/create` | 多门店切换、预订袋合并建单、单品锁定/手工建单、参考图上传与幂等防重 |
| `ordersPkg` | `subpackages/orders/pages/detail/index` | `/sales/orders/:id` | 步进条、7 项履约计数、修正对比弹窗、再建一单、作废、留言与物流 |
| `ordersPkg` | `subpackages/orders/pages/stats/index` | `/sales/stats` | 2 列 KPI、7/14/30 天柱图、微信绑定、活跃设备管理与全设备下线 |
| `spacesPkg` | `subpackages/spaces/pages/detail/index` | `/sales/spaces/:id` | `product` / `collection` / `document` / `gallery` / `portfolio` 模板与原生文档预览 |

## 4. 验证与门禁

```bash
pnpm check:minisales
pnpm qa:check-minisales-ui-contract
pnpm exec vitest run scripts/qa/__tests__/minisales-design-system-contract.test.js functions/services/__tests__/miniprogram-compat.test.js
```
