# 修复销售预订单详情图片缺失与状态步骤条溢出

## Goal

修复管理端查看销售端提交的预订单时的两个展示缺陷：

1. 订单列表有缩略图，但订单详情顶部图片区显示 `No images`。
2. 订单详情右侧状态流程条（Pending → … → Fulfillment Complete）在窄栏中标签互相重叠/裁切。

## Root Cause

1. 销售预订单（单品预填 / 预订袋）通常不带用户上传附件，`fileIds` 为空。后端建单时会把绑定商品/变体的主图回填到 `orders.main_image_id` 与 `order_lines.snapshot_image`，因此列表能显示缩略图；但 `order_files` 只按显式 `fileIds` 写入，导致详情接口返回的 `files` 为空，`OrderFileGrid` 渲染 `No images`。
2. `OrderStatusHeader.vue` 的步骤条使用 `flex justify-between` + 标签 `whitespace-nowrap`，6 个英文标签在右栏（约 300px）内总宽超出容器，标签被裁切并相互覆盖。

## Requirements

- 建单时若未上传附件，将回填的绑定商品/变体主图写入 `order_files`，使订单详情 `files` 与列表主图一致。
- 新增迁移回填历史上 `order_files` 为空但已有 `main_image_id` / 行 `snapshot_image` 的订单。
- 状态步骤条改为等宽列布局，标签在窄栏内允许换行且不重叠、不裁切。

## Acceptance Criteria

- [x] 销售预订单（无上传附件）详情图片区展示绑定商品主图，与列表缩略图一致。
- [x] 历史同类订单经迁移后详情可展示图片。
- [x] 状态步骤条 6 个步骤在窄栏内标签完整换行、无重叠溢出。
- [x] 相关单元测试、迁移前缀/守卫门禁、lint、typecheck、build 通过。

## Verification

- `pnpm test:unit:run`（目标测试文件）
- `pnpm db:migrations:check-prefix`
- `pnpm qa:check-db-guardrails`
- `pnpm lint`
- `pnpm typecheck:frontend`
- `pnpm build`
