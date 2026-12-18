# B1OCK Index 销售端微信小程序（`minisales`）

基于微信小程序基础库 3.x 官方规范重写的内部销售顾问工作台，与 Web 销售端（`/sales/*`）1:1 对齐功能、接口契约与 Editorial Ivory / Obsidian 视觉系统。

## 技术栈与规范

- **渲染与组件框架**：WebView + `glass-easel` + `lazyCodeLoading: "requiredComponents"`
- **开发语言与样式**：TypeScript（严格模式）+ SCSS + 原生 `darkmode: true`（`theme.json` + CSS Custom Properties）
- **自研 Editorial 设计系统**：零重型第三方组件库依赖，统一图标原语 `<editorial-icon>`（双端兼容 `-webkit-mask-image` + SVG Data URI + `currentColor`）、共享浮层壳 `<sheet-overlay>`、状态胶囊 `<status-badge>`、15 种时尚色卡 `<color-swatch>`、数量步进器 `<quantity-stepper>` 与隐私授权弹窗 `<privacy-modal>`
- **微信 3.x 现代 API**：`wx.getWindowInfo` / `wx.getAppBaseInfo` / `wx.getAccountInfoSync` / `wx.chooseMedia` / `wx.onNeedPrivacyAuthorization` / `wx.requirePrivacyAuthorize`（零废弃 API、零 `PATCH` 请求）
- **包管理与测试**：唯一使用 `pnpm` + Vitest 单测

## 目录与分包结构

```text
miniprogram/
├── app.{ts,json,scss} & theme.json   全局入口、4 Tab、3 分包预加载与亮/暗主题
├── custom-tab-bar/                   自定义 4 Tab 底栏（选品 / 收藏 / 预订单 / 空间 + 实时徽章）
├── config/api.ts                     环境域名解析与无 :token 统一接口真源
├── styles/{variables,mixins}.scss    Editorial Ivory / Obsidian 语义令牌单一真源
├── services/
│   ├── http/client.ts                Bearer + Single-Flight 401 刷新 + 幂等键 + ZodError 解析
│   ├── auth/index.ts                 统一登录、微信一键登录/绑定、强制改密、设备会话清理
│   ├── media/index.ts                10m 短效 sales_file_access 媒体票据与文档原生预览
│   └── sales/*.ts                    商品/搜索/识图、收藏、订单/上传、空间、通知、档案/统计
├── stores/                           按 salespersonId 隔离（session / preorder-bag / favorites / notifications / search-history）
├── components/
│   ├── ui/                           editorial-icon / status-badge / color-swatch / quantity-stepper / sheet-overlay / state-panel / privacy-modal
│   └── sales/                        nav-header / product-card / preorder-bag-drawer / notification-drawer / filter-drawer
├── pages/                            主包：catalog / favorites / orders / spaces / login / change-password
└── subpackages/
    ├── catalog/pages/                search（联想/发现/以图搜图框选压缩）、product-detail
    ├── orders/pages/                 create（多门店/预订袋合单/单品/手工）、detail、stats
    └── spaces/pages/                 detail（gallery / portfolio / product / collection / document 4 模板）
```

## 快速开始与验证

```bash
# 安装依赖（仅使用 pnpm）
pnpm --dir minisales install

# 运行单测与类型检查
pnpm check:minisales

# 运行设计系统与小程序合规静态门禁
pnpm qa:check-minisales-ui-contract
```

使用微信开发者工具导入 `minisales/` 目录即可预览。

## 微信公众平台提审前检查清单

1. **合法域名配置**（「开发管理」-「开发设置」-「服务器域名」）：
   - `request` / `uploadFile` / `downloadFile` 合法域名均需配置生产域名 `https://index.kaylaart.com`（体验版如需可加 `https://preview.kk-life-32r.pages.dev`）。
2. **《用户隐私保护指引》声明**（「设置」-「服务内容声明」-「用户隐私保护指引」）：
   - 勾选 **选中的照片或视频信息**（对应 `wx.chooseMedia`，用于以图搜图与预订单参考图上传）；
   - 勾选 **剪贴板**（对应 `wx.setClipboardData`，用于复制查货款号、订单号与运单号）。
3. **后端密钥配置**：确认生产环境已配置 `WECHAT_APPID` 与 `WECHAT_SECRET`（`csrfOriginGuardMiddleware` 依赖 `WECHAT_APPID` 校验小程序 `servicewechat.com` Referer）。
