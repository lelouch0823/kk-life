<template>
  <div class="mx-auto w-full max-w-2xl space-y-5 pb-6 lg:max-w-3xl" :data-sales-order-mode="salesOrderEntry">
    <!-- Sticky Top Navigation Header -->
    <SalesStickyHeader
      :stuck="isScrolled"
      :loading="hydratingFromQuery || bagRefreshingStock"
      align="center"
      bordered
    >
      <template #left>
        <AppButton
          variant="ghost"
          size="md"
          icon-only
          shape="pill"
          :aria-label="t('common.back')"
          class="sales-spring-press size-11 min-h-11 min-w-11 text-(--text-main)"
          @click="handleCancel"
        >
          <template #icon-left>
            <AppIcon name="chevron-left" class="size-5" />
          </template>
        </AppButton>
      </template>

      <div class="min-w-0">
        <h1 class="sales-editorial-serif truncate text-lg leading-tight font-medium text-(--text-main)">
          {{ t('sales.preorder.title', '创建销售预订单') }}
        </h1>
        <p class="sales-editorial-mono mt-0.5 truncate text-[11px] text-(--text-muted)">
          {{ headerSubtitleText }}
        </p>
      </div>

      <template #right>
        <AppButton
          v-if="isBagMode"
          variant="ghost"
          size="sm"
          :disabled="bagItemCount === 0 || bagRefreshingStock"
          class="sales-spring-press min-h-11 px-2.5 text-xs font-medium text-(--text-secondary)"
          @click="handleRefreshBagStocks"
        >
          {{ t('sales.bag.refreshStockShort', '刷新现货') }}
        </AppButton>
        <AppButton
          v-else
          variant="ghost"
          size="sm"
          :disabled="!canResetForm"
          class="sales-spring-press min-h-11 px-2.5 text-xs font-medium text-(--text-secondary)"
          @click="handleResetAll"
        >
          {{ t('sales.filter.reset', '重置') }}
        </AppButton>
      </template>
    </SalesStickyHeader>

    <!-- 跨店销售：多门店归属切换栏 -->
    <div
      v-if="salesStoreOptions.length > 1"
      data-testid="sales-order-store-switcher"
      class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-(--border-color) bg-(--bg-card) px-3.5 py-2.5"
    >
      <div class="flex items-center gap-2 text-xs font-medium text-(--text-main)">
        <AppIcon
          name="building-storefront"
          class="size-4 shrink-0 text-(--sales-gold-deep)"
        />
        <span>{{ t('sales.preorder.orderStoreLabel', '下单归属门店') }}</span>
      </div>
      <div class="w-full sm:w-56">
        <Select
          :model-value="activeSalesStoreId || ''"
          :options="salesStoreOptions"
          size="sm"
          @update:model-value="handleStoreChange"
        />
      </div>
    </div>

    <!-- =================== 模式 A：预订袋多商品统一创建预订单 =================== -->
    <div v-if="isBagMode" key="bag-mode" class="space-y-4">
      <div v-if="bagItemCount === 0" class="py-10">
        <AsyncStatePanel
          state="empty"
          :title="t('sales.bag.emptyTitle', '预订袋还没有商品')"
          :description="t('sales.bag.emptyHint', '有现货和无现货的在售规格都可以加入预订袋，一次合并创建预订单')"
        >
          <template #actions>
            <div class="mt-3 flex flex-wrap items-center justify-center gap-2.5">
              <AppButton
                variant="primary"
                size="md"
                class="sales-spring-press min-h-11 px-4"
                @click="navigateSalesWithMotion(router, '/sales', 'backward')"
              >
                {{ t('sales.bag.goBrowse', '去选品目录看看') }}
              </AppButton>
              <AppButton
                variant="surface"
                size="md"
                class="sales-spring-press min-h-11 px-4"
                @click="router.replace('/sales/create')"
              >
                {{ t('sales.preorder.switchToSingle', '改用单品 / 自由填报') }}
              </AppButton>
            </div>
          </template>
        </AsyncStatePanel>
      </div>

      <form
        v-else
        class="space-y-5"
        data-testid="bag-preorder-form"
        @submit.prevent="handleSubmitBag"
      >
        <!-- 数量语义清晰说明横幅 -->
        <div
          class="flex items-start gap-2.5 rounded-xl border border-(--border-color) bg-(--bg-card) px-3.5 py-3 text-xs leading-relaxed text-(--text-secondary)"
        >
          <AppIcon
            name="information-circle"
            class="mt-0.5 size-4 shrink-0 text-(--sales-gold-deep)"
          />
          <p>
            {{
              t(
                'sales.bag.quantityRuleNotice',
                '下方填写的数量均为「本次需额外预订数量」（不含仓库现有现货），当前现货数已同步标出供参考。'
              )
            }}
          </p>
        </div>

        <!-- 误删撤销条 -->
        <Transition name="sales-fade">
          <div
            v-if="bagUndoSnapshot"
            class="flex items-center justify-between gap-2 rounded-xl border border-(--border-color) bg-(--bg-card) px-3.5 py-2 text-xs shadow-card"
            role="status"
            aria-live="polite"
          >
            <span class="truncate text-(--text-main)">
              {{ t('sales.bag.removedUndoToast', { name: bagUndoSnapshot.item.productName }) }}
            </span>
            <AppButton
              variant="ghost"
              size="sm"
              class="sales-spring-press min-h-11 px-3 text-xs font-semibold text-(--sales-gold-deep)"
              @click="handleUndoRemoveBagItem"
            >
              {{ t('sales.bag.undo', '撤销') }}
            </AppButton>
          </div>
        </Transition>

        <!-- 失效规格警告 + 一键清理 -->
        <div
          v-if="bagHasUnavailable"
          class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--border-danger) bg-(--color-danger-bg) px-3.5 py-2.5 text-xs text-(--color-danger-text)"
          role="alert"
        >
          <div class="flex min-w-0 flex-1 items-start gap-2">
            <AppIcon name="exclamation-triangle" class="mt-0.5 size-4 shrink-0" />
            <span>{{
              t('sales.bag.unavailableWarning', '部分规格已下架或变更，提交预订单时将自动跳过，请先移除或重选。')
            }}</span>
          </div>
          <AppButton
            variant="surface"
            size="sm"
            data-testid="bag-form-remove-unavailable-btn"
            class="sales-spring-press min-h-9 shrink-0 border-(--border-danger) px-2.5 text-xs font-medium text-(--color-danger-text)"
            @click="handleRemoveUnavailableBagItems"
          >
            {{ t('sales.bag.removeUnavailable', '移除失效规格') }}
          </AppButton>
        </div>

        <!-- 分步区块 01：多款商品清单 -->
        <section class="space-y-3">
          <div class="flex items-center justify-between gap-2 px-0.5">
            <div class="flex min-w-0 items-center gap-2">
              <span
                class="sales-editorial-mono inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-(--sales-gold-soft) text-[11px] font-semibold text-(--sales-gold-deep)"
              >
                01
              </span>
              <h2 class="truncate text-xs font-semibold tracking-wide text-(--text-main)">
                {{ t('sales.preorder.stepItems', '待预订商品清单') }}
                <span class="sales-editorial-mono ml-1 font-normal text-(--text-secondary)">
                  ({{ bagSubmittableItems.length }} / {{ bagSubmittableTotalQty }})
                </span>
              </h2>
            </div>
            <AppButton
              variant="ghost"
              size="sm"
              class="sales-spring-press min-h-11 px-2.5 text-xs font-medium text-(--sales-gold-deep)"
              @click="navigateSalesWithMotion(router, '/sales', 'backward')"
            >
              + {{ t('sales.preorder.addMoreItems', '继续挑款') }}
            </AppButton>
          </div>

          <TransitionGroup name="sales-bag-list" tag="div" class="relative space-y-3">
            <article
              v-for="item in bagItems"
              :key="item.key"
              class="rounded-xl border bg-(--bg-card) p-3.5 shadow-card transition-colors sm:p-4"
              :class="
                item.unavailable
                  ? 'border-(--border-danger) opacity-75'
                  : 'border-(--border-color)'
              "
            >
              <div class="flex gap-3">
                <div
                  class="aspect-square size-16 shrink-0 overflow-hidden rounded-md border border-(--border-subtle) bg-(--sales-photo-bg) p-1"
                >
                  <img
                    v-if="item.imageUrl"
                    :src="item.imageUrl"
                    :alt="item.productName"
                    loading="lazy"
                    decoding="async"
                    class="size-full object-contain"
                  />
                  <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
                    <AppIcon name="photo" class="size-5 opacity-45" />
                  </div>
                </div>

                <div class="min-w-0 flex-1 space-y-1.5">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0 flex-1">
                      <p
                        v-if="item.brand"
                        class="truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
                      >
                        {{ item.brand }}
                      </p>
                      <h3 class="line-clamp-1 text-sm font-semibold text-(--text-main)">
                        {{ item.productName }}
                      </h3>
                    </div>

                    <AppButton
                      variant="ghost"
                      size="md"
                      icon-only
                      shape="pill"
                      :aria-label="t('common.delete')"
                      class="sales-spring-press -mt-1.5 -mr-1.5 size-11 min-h-11 min-w-11 text-(--text-muted) hover:text-(--color-danger-text)"
                      @click="handleRemoveBagItem(item.key)"
                    >
                      <template #icon-left>
                        <AppIcon name="trash" class="size-4" />
                      </template>
                    </AppButton>
                  </div>

                  <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-(--text-secondary)">
                    <span
                      v-if="item.specLabel"
                      class="rounded bg-(--bg-muted) px-1.5 py-0.5 font-medium text-(--text-main)"
                    >
                      {{ item.specLabel }}
                    </span>
                    <span v-if="item.sku" class="sales-editorial-mono text-(--text-muted)">
                      {{ item.sku }}
                    </span>
                    <span
                      v-if="formatBagItemPrice(item)"
                      class="sales-editorial-mono font-medium text-(--sales-gold-deep)"
                    >
                      {{ formatBagItemPrice(item) }}
                    </span>
                  </div>

                  <!-- 只读当前现货参考 -->
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span
                      v-if="item.unavailable"
                      class="inline-flex items-center rounded-full border border-(--border-danger) bg-(--color-danger-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-danger-text)"
                    >
                      {{ t('sales.bag.variantUnavailable', '该规格已下架') }}
                    </span>
                    <template v-else>
                      <span
                        class="sales-editorial-mono inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                        :class="
                          item.availableStock > 0
                            ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
                            : 'border-(--border-warning) bg-(--color-warning-bg) text-(--color-warning-text)'
                        "
                      >
                        <span
                          class="size-1.5 rounded-full"
                          :class="
                            item.availableStock > 0
                              ? 'bg-(--color-success)'
                              : 'bg-(--color-warning)'
                          "
                        />
                        {{
                          item.availableStock > 0
                            ? t('sales.preorder.currentStockCount', { count: item.availableStock })
                            : t('sales.preorder.currentStockZero', '当前无现货（0 件）')
                        }}
                      </span>
                      <span
                        v-if="item.replenishmentQuantity > 0"
                        class="sales-editorial-mono inline-flex items-center rounded-full border border-(--border-color) bg-(--bg-muted) px-2 py-0.5 text-[11px] text-(--text-secondary)"
                      >
                        {{ t('sales.detail.replenishing', { count: item.replenishmentQuantity }) }}
                      </span>
                    </template>
                  </div>
                </div>
              </div>

              <!-- 本次需额外预订数量调节 -->
              <div
                class="mt-3 flex items-center justify-between gap-3 border-t border-(--border-subtle) pt-3"
              >
                <div class="min-w-0">
                  <p class="text-xs font-medium text-(--text-main)">
                    {{ t('sales.preorder.extraPreorderQtyLabel', '本次需额外预订') }}
                  </p>
                  <p class="mt-0.5 text-[11px] text-(--text-muted)">
                    {{
                      item.availableStock > 0
                        ? t('sales.preorder.extraQtyShortHintWithStock', {
                            stock: item.availableStock,
                          })
                        : t('sales.preorder.extraQtyShortHintZeroStock', '无现货，全额进入预订需求')
                    }}
                  </p>
                </div>

                <SalesQuantityStepper
                  :model-value="item.preorderQty"
                  :min="1"
                  :max="99999"
                  :disabled="Boolean(item.unavailable)"
                  :aria-label="t('sales.preorder.extraPreorderQtyLabel', '本次需额外预订')"
                  :decrease-label="t('common.decrease', '减少')"
                  :increase-label="t('common.increase', '增加')"
                  @update:model-value="(val) => updateBagItemQty(item.key, val)"
                />
              </div>

              <!-- 单款可选备注 -->
              <div class="mt-2 border-t border-(--border-subtle)/60 pt-2">
                <div v-if="!isRemarkOpen(item)" class="flex justify-start">
                  <AppButton
                    variant="ghost"
                    size="sm"
                    class="sales-spring-press -ml-2 min-h-11 px-2 text-xs text-(--text-secondary)"
                    @click="toggleRemarkOpen(item.key)"
                  >
                    <template #icon-left>
                      <AppIcon name="pencil" class="size-3.5" />
                    </template>
                    {{ t('sales.preorder.addLineRemark', '添加单款备注') }}
                  </AppButton>
                </div>
                <div v-else class="space-y-1.5 pt-1">
                  <div class="flex items-center justify-between">
                    <span class="text-[11px] font-medium text-(--text-secondary)">
                      {{ t('sales.preorder.editLineRemark', '单款备注') }}
                    </span>
                    <AppButton
                      v-if="!item.remark"
                      variant="ghost"
                      size="sm"
                      class="min-h-11 min-w-11 rounded-md px-2 text-[11px] text-(--text-muted)"
                      @click="toggleRemarkOpen(item.key)"
                    >
                      {{ t('sales.filter.collapse', '收起') }}
                    </AppButton>
                  </div>
                  <AppInput
                    :model-value="item.remark"
                    :placeholder="
                      t(
                        'sales.preorder.lineRemarkPlaceholder',
                        '单款备注（可选，如客户特殊要求或包装说明）'
                      )
                    "
                    size="lg"
                    @update:model-value="(val) => updateBagItemRemark(item.key, String(val ?? ''))"
                  />
                </div>
              </div>
            </article>
          </TransitionGroup>
        </section>

        <!-- 分步区块 02：整单公共信息 -->
        <section class="space-y-4 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5">
          <div class="flex items-center gap-2">
            <span
              class="sales-editorial-mono inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-(--sales-gold-soft) text-[11px] font-semibold text-(--sales-gold-deep)"
            >
              02
            </span>
            <h2 class="text-xs font-semibold tracking-wide text-(--text-main)">
              {{ t('sales.preorder.stepShared', '整单预订信息') }}
            </h2>
          </div>

          <AppInput
            v-model="bagOrderDeadline"
            :label="t('order.form.expectedArrival')"
            type="date"
            :min="minDateString"
            size="lg"
          />

          <AppInput
            v-model="bagOrderRemark"
            :label="t('order.form.remark')"
            textarea
            rows="3"
            :placeholder="t('order.form.remarkPlaceholder')"
            size="lg"
          />

          <ImageUploader
            ref="bagUploaderRef"
            v-model="bagUploadedFiles"
            :label="t('sales.preorder.optionalRefImages', '补充参考图（可选）')"
            :hint="
              t(
                'sales.preorder.optionalRefImagesHint',
                '提交后系统将自动关联各商品主图，如有客户实拍或特殊要求可在此补充上传'
              )
            "
            :upload-endpoint="API.SALES_UPLOAD"
            check-hash-endpoint=""
            :deferred="true"
          />
        </section>

        <!-- 阶段一智能预审（Bag 模式软预警，不阻断下单） -->
        <PreorderRulePrecheckSummary
          :result="precheckDisplayResult"
          :loading="precheckLoading"
          compact
          adoptable
          data-testid="bag-preorder-precheck"
          @adopt="handleAdoptPrecheckSuggestion"
        />

        <!-- 提交失败错误提示 -->
        <div
          v-if="submitError"
          ref="bagSubmitErrorRef"
          tabindex="-1"
          class="sales-shake rounded-xl border border-(--border-danger) bg-(--color-danger-bg) px-3.5 py-2.5 text-sm text-(--color-danger-text) focus:outline-none"
          role="alert"
          data-testid="submit-error"
        >
          {{ submitError }}
        </div>

        <!-- 固定吸底提交栏（软键盘弹起时自动隐藏让位输入区） -->
        <div
          data-keyboard-hide="true"
          class="sales-fixed-bottom-bar px-3 pt-2.5 min-[360px]:px-4 sm:px-6"
        >
          <div class="mx-auto w-full max-w-2xl space-y-2 lg:max-w-3xl">
            <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]" aria-live="polite">
              <span v-if="bagSubmitting" class="inline-flex items-center gap-1.5 text-(--text-secondary)">
                <AppIcon name="spinner" class="size-3.5 animate-spin" />
                {{ bagProgressLabel }}
              </span>
              <span v-else-if="bagRefreshingStock" class="inline-flex items-center gap-1.5 text-(--text-secondary)">
                <AppIcon name="spinner" class="size-3.5 animate-spin" />
                {{ t('sales.detail.syncingStock', '同步实时库存中...') }}
              </span>
              <RollingNumber
                v-else
                :value="
                  t('sales.bag.footerBreakdown', {
                    count: bagSubmittableItems.length,
                    total: bagSubmittableTotalQty,
                  })
                "
                class="sales-editorial-mono truncate text-(--text-secondary)"
              />
              <span
                v-if="bagSubtotalsText"
                data-testid="bag-form-subtotal"
                class="sales-editorial-mono shrink-0 font-semibold text-(--sales-gold-deep)"
              >
                {{ t('sales.bag.estimatedSubtotal', '参考标价合计') }} {{ bagSubtotalsText }}
              </span>
              <RollingNumber
                v-else
                :value="
                  t('sales.preorder.bagExtraTotalTag', {
                    total: bagSubmittableTotalQty,
                  })
                "
                class="sales-editorial-mono shrink-0 font-medium text-(--sales-gold-deep)"
              />
            </div>

            <div class="flex gap-2 sm:gap-2.5">
              <AppButton
                type="button"
                variant="surface"
                size="md"
                :disabled="bagSubmitting"
                class="sales-spring-press h-auto min-h-12 px-3 py-2 text-xs min-[380px]:px-3.5 min-[380px]:text-sm"
                @click="navigateSalesWithMotion(router, '/sales', 'backward')"
              >
                {{ t('sales.preorder.addMoreItems', '继续挑款') }}
              </AppButton>

              <AppButton
                type="submit"
                variant="primary"
                size="md"
                :disabled="bagSubmitting || bagRefreshingStock || bagSubmittableItems.length === 0"
                :loading="bagSubmitting"
                :loading-text="bagProgressLabel"
                class="sales-spring-press h-auto min-h-12 min-w-0 flex-1 px-2.5 py-2 text-xs min-[380px]:px-3 min-[380px]:text-sm"
                data-testid="submit-bag-preorder"
              >
                <span class="truncate">
                  {{
                    t('sales.preorder.submitBagBtn', {
                      count: bagSubmittableItems.length,
                      total: bagSubmittableTotalQty,
                    })
                  }}
                </span>
              </AppButton>
            </div>
          </div>
        </div>
      </form>
    </div>

    <!-- =================== 模式 B：单品 / 自由填报创建预订单 =================== -->
    <div v-else key="single-mode" class="space-y-4">
      <div
        v-if="bagItemCount > 0"
        class="flex items-center justify-between gap-2 rounded-xl border border-(--border-color) bg-(--bg-card) px-3.5 py-2 text-xs"
      >
        <span class="text-(--text-secondary)">
          {{ t('sales.preorder.bagAvailableBanner', { count: bagItemCount, total: bagTotalQty }) }}
        </span>
        <AppButton
          variant="ghost"
          size="sm"
          class="sales-spring-press min-h-11 px-2.5 text-xs font-medium text-(--sales-gold-deep)"
          @click="router.replace({ name: 'SalesCreate', query: { source: 'bag' } })"
        >
          {{ t('sales.preorder.switchToBag', '改为预订袋合单') }} ›
        </AppButton>
      </div>

      <!-- Editorial Locked Bound Product Snapshot Card -->
      <section
        v-if="boundProduct && !showBindingEditor"
        class="overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-muted)"
        data-testid="locked-product-snapshot"
      >
        <div class="flex flex-wrap items-center justify-between gap-1 border-b border-(--border-color) px-4 py-1.5 text-xs">
          <span class="inline-flex items-center gap-1.5 font-medium text-(--text-secondary)">
            <AppIcon name="lock-closed" class="size-3.5" />
            {{ t('sales.preorder.lockedSnapshot', '已锁定商品规格快照') }}
          </span>
          <div class="flex flex-wrap items-center gap-1">
            <AppButton
              variant="ghost"
              size="sm"
              class="sales-spring-press min-h-11 px-2 text-xs font-medium text-(--text-secondary)"
              @click="moveSingleBoundToBag"
            >
              + {{ t('sales.preorder.putIntoBagContinue', '放进预订袋继续挑') }}
            </AppButton>
            <AppButton
              variant="ghost"
              size="sm"
              class="sales-spring-press min-h-11 px-2 text-xs font-medium text-(--sales-gold-deep)"
              @click="showBindingEditor = true"
            >
              {{ t('sales.preorder.changeSpec', '更换规格') }} ›
            </AppButton>
          </div>
        </div>

        <div class="flex gap-3.5 p-4">
          <div
            class="aspect-square size-20 shrink-0 overflow-hidden rounded-md border border-(--border-color) bg-(--sales-photo-bg) p-1.5"
          >
            <img
              v-if="boundProduct.mainImage"
              :src="boundProduct.mainImage"
              :alt="boundProduct.name"
              loading="lazy"
              decoding="async"
              class="size-full object-contain"
            />
            <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
              <AppIcon name="photo" class="size-6 opacity-45" />
            </div>
          </div>

          <div class="min-w-0 flex-1 space-y-2">
            <div>
              <p v-if="boundProduct.brand" class="text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase">
                {{ boundProduct.brand }}
              </p>
              <h2 class="truncate text-sm font-semibold text-(--text-main)">
                {{ boundProduct.name }}
              </h2>
            </div>

            <div v-if="boundProductVariant && Object.keys(boundProductVariant).length > 0" class="flex flex-wrap gap-1.5">
              <span
                v-for="(val, key) in boundProductVariant"
                :key="key"
                class="rounded border border-(--border-color) bg-(--bg-card) px-2 py-0.5 text-[11px] text-(--text-secondary)"
              >
                {{ val }}
              </span>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <span class="sales-editorial-mono text-xs text-(--text-secondary)">
                {{ boundProduct.sku }}
              </span>
              <span
                v-if="boundAvailableQty !== null"
                class="sales-editorial-mono inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
                :class="
                  boundAvailableQty > 0
                    ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
                    : 'border-(--border-warning) bg-(--color-warning-bg) text-(--color-warning-text)'
                "
              >
                <span
                  class="size-1.5 rounded-full"
                  :class="boundAvailableQty > 0 ? 'bg-(--color-success)' : 'bg-(--color-warning)'"
                />
                {{
                  boundAvailableQty > 0
                    ? t('sales.preorder.currentStockCount', { count: boundAvailableQty })
                    : t('sales.preorder.currentStockZero', '当前无现货（0 件）')
                }}
              </span>
            </div>
          </div>
        </div>
      </section>

      <!-- Full Product Binding Selector -->
      <ProductBindingSection
        v-else
        :key="productBindingKey"
        mode="sales"
        :bound-product="boundProduct"
        :variant-select-policy="'allow_out_of_stock'"
        @select="handleProductSelect"
        @unbind="unbindProduct"
        @product-fetch-error="handleProductFetchError"
        @product-fetch-success="clearProductFetchError"
      />

      <!-- Product Fetch Error Inline Retry -->
      <div
        v-if="productFetchError"
        class="rounded-xl border border-(--border-danger) bg-(--color-danger-bg) p-3.5"
        data-testid="product-fetch-error"
        role="alert"
      >
        <p class="text-sm text-(--color-danger-text)">{{ productFetchError }}</p>
        <AppButton
          type="button"
          variant="primary"
          size="sm"
          class="sales-spring-press mt-2 min-h-11 px-4"
          data-testid="product-fetch-retry"
          @click="retryProductFetch"
        >
          {{ t('common.retry') }}
        </AppButton>
      </div>

      <!-- Order Form -->
      <OrderForm
        ref="orderFormRef"
        :prefill="formData"
        :submit-progress="submitProgress"
        :disabled-fields="disabledFields"
        :bound-product-variant="boundProductVariant"
        :compact-bound-snapshot="Boolean(boundProduct && !showBindingEditor)"
        :submit-error="submitError"
        :submit-handler="handleSubmit"
        :hide-header="true"
        :fixed-actions="true"
        :quantity-label="singleQuantityLabel"
        :quantity-hint="singleQuantityHint"
        :quantity-stock-context="singleStockContext"
        @quantity-change="handleSingleQuantityChange"
        @field-change="handleOrderFormFieldChange"
        @submit="handleSubmit"
        @cancel="handleCancel"
      />

      <!-- 阶段一智能预审（单品模式软预警） -->
      <PreorderRulePrecheckSummary
        :result="precheckDisplayResult"
        :loading="precheckLoading"
        compact
        adoptable
        data-testid="single-preorder-precheck"
        @adopt="handleAdoptPrecheckSuggestion"
      />
    </div>

    <!-- Idempotency & Inventory Reservation Trust Footer -->
    <div class="flex items-center justify-center gap-1.5 text-center text-[11px] text-(--text-muted)">
      <AppIcon name="shield-check" class="size-3.5 text-(--color-success-text)" />
      <span>{{ t('sales.preorder.idempotencyHint', '提交后自动登记预订需求并支持幂等防重提') }}</span>
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, inject, onMounted, onUnmounted, computed, watch, nextTick } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useOrders } from '@/composables/useOrders';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useScopedStorage } from '@/composables/useScopedStorage';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';
import AppInput from '@/components/ui/AppInput.vue';
import Select from '@/components/ui/Select.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import ImageUploader from '@/components/common/ImageUploader.vue';
import OrderForm from '@/components/order/OrderForm.vue';
import PreorderRulePrecheckSummary from '@/components/order/PreorderRulePrecheckSummary.vue';
import {
  usePreorderPrecheck,
  signatureOfPrecheckPayload,
  computePrecheckDisplayResult,
} from '@/composables/sales/usePreorderPrecheck';
import ProductBindingSection from '@/components/order/ProductBindingSection.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';
import SalesQuantityStepper from '@/design-system/composed/sales/SalesQuantityStepper.vue';
import { ORDER_BOUND_SNAPSHOT_FIELDS } from '@/utils/order-binding-fields.js';
import { parseJsonObject } from '@/utils/json.js';
import { formatEditorialPrice, resolveSalesImageUrl } from '@/utils/sales-editorial';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import { getTodayISOString } from '@/utils/common';
import { API } from '@/utils/constants';

const BAG_DRAFT_STORAGE_KEY = 'kk_sales_bag_order_draft_v1';

const router = useRouter();
const route = useRoute();
const { t, locale } = useI18n();
const { addToast } = useToast();
// 独立挂载测试降级通道（真实壳层内优先走 salesContext.createOrder -> 状态机）
const { createSalesOrder: fallbackCreateSalesOrder } = useOrders();
const salesProductsApi = useSalesProducts();
const { loadSalesProduct } = salesProductsApi;
const bagDetailFetcher = salesProductsApi.loadSalesProductWithStatus || loadSalesProduct;
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 8 });
const {
  items: bagItems,
  refreshingStock: bagRefreshingStock,
  lastRefreshFailedCount: bagRefreshFailedCount,
  itemCount: bagItemCount,
  totalPreorderQty: bagTotalQty,
  hasUnavailableItems: bagHasUnavailable,
  subtotalsByCurrency,
  addItem: addBagItem,
  updateQty: updateBagItemQty,
  updateRemark: updateBagItemRemark,
  removeItem: removeBagItem,
  removeUnavailableItems: removeUnavailableBagItems,
  restoreItem: restoreBagItem,
  clearBag,
  refreshLiveStocks: refreshBagLiveStocks,
  toOrderLinesPayload,
} = useSalesPreorderBag();

const salesContext = inject('salesContext', {});
const {
  salesperson = ref(null),
  prefillData = ref(null),
  setPrefillData = () => {},
  loadOrders = async () => {},
  createOrder: contextCreateOrder = null,
  resetCreateIdempotencyKey = null,
  salesOrderMode = ref('legacy'),
  salesStores = ref([]),
  activeSalesStoreId = ref(null),
  setActiveSalesStoreId = () => {},
} = salesContext;

// 账号隔离草稿存储（自动随登出/401 清空，消除同设备多账号草稿串单）
const scopedBagDraft = useScopedStorage(
  BAG_DRAFT_STORAGE_KEY,
  () => ({ deadline: '', remark: '' }),
  {
    scopeId: () => salesperson.value?.id,
    legacyKey: BAG_DRAFT_STORAGE_KEY,
  }
);

// 本视图内兜底幂等指纹追踪器（用于未注入 contextCreateOrder 的独立挂载场景）
const fallbackIdemTracker = createIdempotencyKeyTracker();

const resetActiveIdempotencyKey = () => {
  resetCreateIdempotencyKey?.();
  fallbackIdemTracker.reset();
};

const salesStoreOptions = computed(() =>
  (salesStores.value || []).map((st) => ({
    value: st.id,
    label: st.code ? `${st.name} (${st.code})` : st.name,
  }))
);
const handleStoreChange = (val) => {
  setActiveSalesStoreId(val);
};

const salesOrderEntry = computed(() => salesOrderMode.value || 'legacy');
const isBagMode = computed(() => String(route.query?.source || '').trim() === 'bag');
const minDateString = computed(() => getTodayISOString());

const submitProgress = ref({ step: '', current: 0, total: 0 });
const bagOrderDeadline = ref('');
const bagOrderRemark = ref('');
const bagUploadedFiles = ref([]);
const bagUploaderRef = ref(null);
const bagSubmitErrorRef = ref(null);
const bagSubmitting = ref(false);
const singleSubmitting = ref(false);
const orderFormRef = ref(null);
const singleCurrentQuantity = ref(1);
const singleCurrentDeadline = ref('');
const expandedRemarkKeys = reactive({});
const bagUndoSnapshot = ref(null);
let bagUndoTimer = null;

const COLOR_LABELS = ['color', 'colour', '颜色', '顏色'];
const MATERIAL_LABELS = ['material', '材质', '材質'];

const boundProduct = ref(null);
const selectedProductId = ref(null);
const boundProductVariant = ref(null);
const boundAvailableQty = ref(null);
const boundReplenishmentQty = ref(0);
const showBindingEditor = ref(true);
const formData = ref({});
const productFetchError = ref('');
const submitError = ref('');
const hydratingFromQuery = ref(false);
const productBindingKey = ref(0);
let hydrateRequestId = 0;

const bagSubmittableItems = computed(() => bagItems.value.filter((item) => !item.unavailable));
const bagSubmittableTotalQty = computed(() =>
  bagSubmittableItems.value.reduce((sum, item) => sum + Math.max(1, Number(item.preorderQty || 1)), 0)
);

const bagSubtotalsText = computed(() => {
  const entries = subtotalsByCurrency?.value || [];
  if (entries.length === 0) return '';
  return entries
    .map(
      (entry) =>
        formatEditorialPrice(entry.amount, entry.currency, locale?.value || 'zh-CN')?.fullText || ''
    )
    .filter(Boolean)
    .join(' + ');
});

const formatBagItemPrice = (item) => {
  if (!item?.unitPrice || Number(item.unitPrice) <= 0) return '';
  return (
    formatEditorialPrice(item.unitPrice, item.currency || 'CNY', locale?.value || 'zh-CN')
      ?.fullText || ''
  );
};

const bagProgressLabel = computed(() => {
  const { step, current, total } = submitProgress.value || {};
  if (step === 'uploading') return t('order.form.stepUploading', { current, total });
  if (step === 'linking') return t('order.form.stepLinking', '关联商品与图片...');
  if (step === 'creating') return t('order.form.stepCreating', '正在创建预订单...');
  return t('common.submitting', '提交中...');
});

const headerSubtitleText = computed(() => {
  if (isBagMode.value) {
    return t('sales.preorder.bagModeSubtitle', {
      count: bagSubmittableItems.value.length,
      total: bagSubmittableTotalQty.value,
    });
  }
  if (boundProduct.value) {
    return `${t('sales.preorder.lockedShort', '已锁规格')} · ${boundProduct.value.sku || boundProduct.value.name}`;
  }
  return t('sales.preorder.freeEntryHint', '可绑定商品或自由填报');
});

const singleQuantityLabel = computed(() =>
  boundProduct.value ? t('sales.preorder.extraPreorderQtyLabel', '本次需额外预订数量') : ''
);

const singleStockContext = computed(() => {
  if (!boundProduct.value || boundAvailableQty.value === null) return null;
  return {
    available: boundAvailableQty.value,
    replenishment: boundReplenishmentQty.value,
  };
});

const singleQuantityHint = computed(() => {
  if (!boundProduct.value || boundAvailableQty.value === null) return '';
  if (boundAvailableQty.value > 0) {
    return t('sales.preorder.singleFormHintWithStock', { stock: boundAvailableQty.value });
  }
  return t(
    'sales.preorder.singleFormHintZeroStock',
    '当前无现货（0 件），您填写的数字将全额作为本次预订需求登记。'
  );
});

const disabledFields = computed(() => (boundProduct.value ? ORDER_BOUND_SNAPSHOT_FIELDS : []));
const canResetForm = computed(() =>
  Boolean(boundProduct.value || Object.keys(formData.value || {}).length > 0 || submitError.value)
);

const isRemarkOpen = (item) => Boolean(item?.remark || expandedRemarkKeys[item?.key]);
const toggleRemarkOpen = (key) => {
  if (!key) return;
  expandedRemarkKeys[key] = !expandedRemarkKeys[key];
};

// Bag 整单草稿按账号作用域持久化
const persistBagOrderDraft = () => {
  if (!bagOrderDeadline.value && !bagOrderRemark.value.trim()) {
    scopedBagDraft.remove();
    return;
  }
  scopedBagDraft.write({
    deadline: bagOrderDeadline.value,
    remark: bagOrderRemark.value,
  });
};

const restoreBagOrderDraft = () => {
  const saved = scopedBagDraft.read();
  if (saved && typeof saved === 'object') {
    if (saved.deadline && !bagOrderDeadline.value) bagOrderDeadline.value = String(saved.deadline);
    if (saved.remark && !bagOrderRemark.value) bagOrderRemark.value = String(saved.remark);
  }
};

const clearBagOrderDraft = () => {
  scopedBagDraft.remove();
};

watch([bagOrderDeadline, bagOrderRemark], persistBagOrderDraft);

const focusBagErrorBanner = async () => {
  await nextTick();
  if (bagSubmitErrorRef.value && typeof bagSubmitErrorRef.value.scrollIntoView === 'function') {
    const reduceMotion =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    bagSubmitErrorRef.value.scrollIntoView({
      behavior: reduceMotion ? 'auto' : 'smooth',
      block: 'center',
    });
    bagSubmitErrorRef.value.focus?.({ preventScroll: true });
  }
};

const clearBagUndo = () => {
  if (bagUndoTimer) {
    clearTimeout(bagUndoTimer);
    bagUndoTimer = null;
  }
  bagUndoSnapshot.value = null;
};

const handleRemoveUnavailableBagItems = () => {
  clearBagUndo();
  const count = removeUnavailableBagItems();
  if (count > 0) {
    addToast({
      message: t('sales.bag.removedUnavailableToast', { count }),
      type: 'info',
    });
  }
};

const handleRemoveBagItem = (key) => {
  const removed = removeBagItem(key);
  if (!removed) return;
  clearBagUndo();
  bagUndoSnapshot.value = removed;
  bagUndoTimer = setTimeout(() => {
    bagUndoSnapshot.value = null;
    bagUndoTimer = null;
  }, 5000);
};

const handleUndoRemoveBagItem = () => {
  if (!bagUndoSnapshot.value) return;
  const { item, index } = bagUndoSnapshot.value;
  clearBagUndo();
  restoreBagItem(item, index);
};

const handleSingleQuantityChange = (qty) => {
  const parsed = Number(qty);
  if (Number.isFinite(parsed) && parsed >= 1) {
    singleCurrentQuantity.value = Math.trunc(parsed);
  }
};

// 阶段一智能预审：软预警、防抖 500ms、不阻断下单
const {
  result: precheckResult,
  resultSignature: precheckResultSignature,
  loading: precheckLoading,
  schedulePrecheck,
  clearPrecheck,
} = usePreorderPrecheck();

const handleOrderFormFieldChange = ({ field, value } = {}) => {
  if (field === 'deadline') {
    singleCurrentDeadline.value = value || '';
  }
};

const resolveLocalPrecheckLineName = (lineKey) => {
  if (isBagMode.value) {
    const found = bagSubmittableItems.value.find((item) => item.key === lineKey);
    const name = found?.productName || found?.name || '';
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  }
  if (lineKey === 'single') {
    const name = boundProduct.value?.name || formData.value?.name || '';
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  }
  return null;
};

const precheckDisplayResult = computed(() => {
  const currentPayload = buildPrecheckPayload();
  return computePrecheckDisplayResult(
    precheckResult.value,
    precheckResultSignature.value,
    currentPayload ? signatureOfPrecheckPayload(currentPayload) : '',
    resolveLocalPrecheckLineName
  );
});

const buildPrecheckPayload = () => {
  if (isBagMode.value) {
    if (bagSubmittableItems.value.length === 0) return null;
    return {
      storeId: activeSalesStoreId.value || null,
      deadline: bagOrderDeadline.value || '',
      lines: bagSubmittableItems.value.map((item) => ({
        key: item.key,
        productId: item.productId || null,
        variantId: item.variantId || null,
        quantity: Number(item.preorderQty || 1),
        deadline: bagOrderDeadline.value || '',
      })),
    };
  }
  if (!boundProduct.value?.variantId) return null;
  return {
    storeId: activeSalesStoreId.value || null,
    deadline: singleCurrentDeadline.value || '',
    lines: [
      {
        key: 'single',
        productId: selectedProductId.value || null,
        variantId: boundProduct.value.variantId,
        quantity: Number(singleCurrentQuantity.value || formData.value?.quantity || 1),
        deadline: singleCurrentDeadline.value || '',
      },
    ],
  };
};

const scheduleCurrentPrecheck = () => {
  const snapshot = buildPrecheckPayload();
  if (!snapshot) {
    clearPrecheck();
    return;
  }
  schedulePrecheck(() => buildPrecheckPayload(), 500);
};

// 商品/规格/门店等目标身份签名：身份变化立即清空旧预检结果，避免跨品误展示/误采纳
const precheckIdentitySignature = computed(() =>
  JSON.stringify({
    isBagMode: isBagMode.value,
    storeId: activeSalesStoreId.value || null,
    selectedProductId: isBagMode.value ? null : selectedProductId.value || null,
    variantId: isBagMode.value ? null : boundProduct.value?.variantId || null,
    bagTargetKeys: isBagMode.value
      ? bagSubmittableItems.value.map((item) => `${item.key}:${item.productId}:${item.variantId}`)
      : [],
  })
);

watch(
  [
    precheckIdentitySignature,
    () =>
      bagSubmittableItems.value.map((item) => `${item.key}:${item.preorderQty}`).join('|'),
    bagOrderDeadline,
    singleCurrentQuantity,
    singleCurrentDeadline,
  ],
  ([identitySig], prevValues) => {
    const prevIdentitySig = Array.isArray(prevValues) ? prevValues[0] : undefined;
    if (identitySig !== prevIdentitySig) {
      clearPrecheck();
    }
    scheduleCurrentPrecheck();
  },
  { immediate: true }
);

const handleAdoptPrecheckSuggestion = ({ lineKey, suggestedQuantity } = {}) => {
  const qty = Math.trunc(Number(suggestedQuantity));
  if (!Number.isFinite(qty) || qty < 1) return;
  if (isBagMode.value) {
    updateBagItemQty(lineKey, qty);
    return;
  }
  singleCurrentQuantity.value = qty;
  // 局部更新 OrderForm 内部数量，切勿替换 formData（prefill）引用，避免触发 fillForm 重置备注/交期/附件
  orderFormRef.value?.setQuantity?.(qty);
};

const applyInitialPrefill = (data) => {
  if (!boundProduct.value) {
    formData.value = data ? { ...data } : {};
    singleCurrentDeadline.value = data?.deadline || '';
    const qty = Number(data?.quantity);
    singleCurrentQuantity.value = Number.isFinite(qty) && qty >= 1 ? Math.trunc(qty) : 1;
  }
};

watch(
  prefillData,
  (data) => {
    applyInitialPrefill(data);
  },
  { immediate: true }
);

const handleProductSelect = (product) => {
  const variant = product.selectedVariant;
  if (!variant) return;

  const resolvedMainImage = resolveSalesImageUrl(
    product.mainImage || variant.primaryImage || product.primaryImage || product.images?.[0] || ''
  );

  boundProduct.value = {
    id: product.id,
    name: product.name,
    sku: variant.sku,
    brand: product.brand,
    series: product.series,
    variantId: variant.id,
    mainImage: resolvedMainImage || null,
    unitPrice:
      variant.price !== undefined && variant.price !== null
        ? Number(variant.price)
        : product.price !== undefined && product.price !== null
          ? Number(product.price)
          : null,
    currency: product.currency || 'CNY',
  };
  selectedProductId.value = product.id;
  boundAvailableQty.value =
    variant.available_quantity !== undefined && variant.available_quantity !== null
      ? Number(variant.available_quantity)
      : variant.stock_quantity !== undefined && variant.stock_quantity !== null
        ? Number(variant.stock_quantity)
        : null;
  boundReplenishmentQty.value = Math.max(0, Number(variant.replenishment_quantity || 0));

  let options = variant.options_values || {};
  options = parseJsonObject(options, {});

  const dimensionMap = product.dimension_map || {};
  const mappedOptions = {};
  let extractedColor = '';
  let extractedMaterial = '';
  const otherSpecs = [];

  for (const [key, val] of Object.entries(options || {})) {
    if (!val) continue;
    const readableKey = dimensionMap[key] || key;
    mappedOptions[readableKey] = val;

    const lowerKey = String(readableKey).toLowerCase();
    if (COLOR_LABELS.includes(lowerKey)) {
      extractedColor = String(val);
    } else if (MATERIAL_LABELS.includes(lowerKey)) {
      extractedMaterial = String(val);
    } else {
      otherSpecs.push(`${readableKey}: ${val}`);
    }
  }

  const nextData = {
    ...(formData.value || {}),
    name: product.name || '',
    brand: product.brand || '',
    series: product.series || '',
    sku: variant.sku || '',
    color: extractedColor || '',
    material: extractedMaterial || '',
    size: otherSpecs.join('，') || '',
  };

  if (boundProduct.value.mainImage) {
    nextData.files = [
      {
        url: boundProduct.value.mainImage,
        isLocal: false,
      },
    ];
  }

  formData.value = nextData;
  boundProductVariant.value = mappedOptions;
  resetActiveIdempotencyKey();
  clearProductFetchError();
};

const unbindProduct = () => {
  boundProduct.value = null;
  selectedProductId.value = null;
  boundProductVariant.value = null;
  boundAvailableQty.value = null;
  boundReplenishmentQty.value = 0;
  showBindingEditor.value = true;
  resetActiveIdempotencyKey();
  clearProductFetchError();
};

const moveSingleBoundToBag = () => {
  if (!boundProduct.value?.id || !boundProduct.value?.variantId) return;
  const specLabel = boundProductVariant.value
    ? Object.values(boundProductVariant.value).filter(Boolean).join(' / ')
    : '';
  const liveQty =
    orderFormRef.value?.getCurrentQuantity?.() ??
    singleCurrentQuantity.value ??
    formData.value?.quantity ??
    1;
  const qty = Math.max(1, Math.trunc(Number(liveQty || 1)));
  const stock = boundAvailableQty.value ?? 0;
  const res = addBagItem({
    productId: boundProduct.value.id,
    variantId: boundProduct.value.variantId,
    productName: boundProduct.value.name,
    brand: boundProduct.value.brand || '',
    series: boundProduct.value.series || '',
    sku: boundProduct.value.sku || '',
    specLabel,
    color: formData.value?.color || '',
    size: formData.value?.size || '',
    material: formData.value?.material || '',
    imageUrl: boundProduct.value.mainImage || null,
    unitPrice: boundProduct.value.unitPrice ?? null,
    currency: boundProduct.value.currency || 'CNY',
    availableStock: stock,
    replenishmentQuantity: boundReplenishmentQty.value,
    preorderQty: qty,
  });
  if (!res.ok) {
    addToast({ message: t('sales.bag.fullLimit', '预订袋最多可添加 50 项商品'), type: 'warning' });
    return;
  }
  addToast({
    message: t('sales.preorder.movedToBagToast', '已放入预订袋，可继续挑选其他商品一起下单'),
    type: 'success',
  });
  navigateSalesWithMotion(router, '/sales', 'backward');
};

const handleRefreshBagStocks = async () => {
  const ok = await refreshBagLiveStocks(bagDetailFetcher, {
    storeId: activeSalesStoreId.value || null,
  });
  if (!ok) return;
  if (bagRefreshFailedCount.value > 0) {
    addToast({
      message: t('sales.bag.refreshPartialFailToast', '部分商品现货刷新失败，请稍后重试'),
      type: 'warning',
    });
  } else {
    addToast({
      message: t('sales.bag.refreshedToast', '实时现货已同步'),
      type: 'success',
    });
  }
};

const handleResetAll = () => {
  unbindProduct();
  formData.value = {};
  singleCurrentQuantity.value = 1;
  singleCurrentDeadline.value = '';
  submitError.value = '';
  productBindingKey.value += 1;
  addToast({ message: t('sales.preorder.resetDone', '已重置预订单表单'), type: 'info' });
};

const handleProductFetchError = (message) => {
  productFetchError.value = message || t('common.loadFailed');
};

const clearProductFetchError = () => {
  productFetchError.value = '';
};

const retryProductFetch = () => {
  productFetchError.value = '';
  productBindingKey.value += 1;
};

/**
 * 统一提交执行器：
 * - 生产态通过 Sales.vue 注入的 salesContext.createOrder（经由状态机 + 载荷指纹幂等追踪器 + 4xx 轮换）
 * - 独立单测未注入 contextCreateOrder 时回退 fallbackCreateSalesOrder（同样走指纹幂等追踪器，杜绝 409 锁死）
 */
const executeOrderCreate = async (payload, onProgress) => {
  if (typeof contextCreateOrder === 'function') {
    onProgress?.('creating', 0, 0);
    return contextCreateOrder(payload);
  }
  const idemKey = fallbackIdemTracker.resolve(payload);
  const result = await fallbackCreateSalesOrder(payload, onProgress, idemKey);
  const isSuccess = result === true || result?.ok === true;
  const status = Number(result?.status || 0);
  if (isSuccess || (status >= 400 && status < 500)) {
    fallbackIdemTracker.reset();
  }
  return result;
};

const hydrateProductFromRouteQuery = async () => {
  const reqId = ++hydrateRequestId;
  if (isBagMode.value) {
    hydratingFromQuery.value = false;
    restoreBagOrderDraft();
    if (bagItems.value.length > 0) {
      void refreshBagLiveStocks(bagDetailFetcher, {
        storeId: activeSalesStoreId.value || null,
      });
    }
    return;
  }
  const qProductId = String(route.query?.productId || '').trim();
  const qVariantId = String(route.query?.variantId || '').trim();
  const qQty = Math.max(1, Math.trunc(Number(route.query?.qty || 1)));
  if (!qProductId) {
    hydratingFromQuery.value = false;
    return;
  }

  hydratingFromQuery.value = true;
  let fullProduct = null;
  try {
    fullProduct = await loadSalesProduct(qProductId, {
      includeOutOfStock: true,
      ...(activeSalesStoreId.value ? { storeId: activeSalesStoreId.value } : {}),
    });
  } finally {
    if (reqId === hydrateRequestId) {
      hydratingFromQuery.value = false;
    }
  }
  if (reqId !== hydrateRequestId) return;

  if (!fullProduct) {
    handleProductFetchError(t('common.loadFailed'));
    return;
  }

  const activeVariants = Array.isArray(fullProduct.variants) ? fullProduct.variants : [];

  // 若 URL 明确指定了 variantId 但该规格已停用/不在在售列表中，严禁静默回退绑定其它尺码/颜色
  if (qVariantId) {
    const exactVariant = activeVariants.find((v) => v.id === qVariantId) || null;
    if (!exactVariant) {
      showBindingEditor.value = true;
      singleCurrentQuantity.value = qQty;
      if (qQty > 1) {
        formData.value = {
          ...(formData.value || {}),
          quantity: qQty,
        };
      }
      const warnMsg = t(
        'sales.preorder.requestedVariantUnavailable',
        '原所选规格已下架或停用，请重新选择可用在售规格'
      );
      handleProductFetchError(warnMsg);
      addToast({ message: warnMsg, type: 'warning' });
      return;
    }

    handleProductSelect({
      ...fullProduct,
      selectedVariant: exactVariant,
    });
    singleCurrentQuantity.value = qQty;
    if (qQty > 1) {
      formData.value = {
        ...formData.value,
        quantity: qQty,
      };
    }
    showBindingEditor.value = false;
    return;
  }

  const targetVariant = activeVariants[0] || null;
  if (!targetVariant) {
    handleProductFetchError(t('order.binding.variantRequired'));
    return;
  }

  handleProductSelect({
    ...fullProduct,
    selectedVariant: targetVariant,
  });
  singleCurrentQuantity.value = qQty;
  if (qQty > 1) {
    formData.value = {
      ...formData.value,
      quantity: qQty,
    };
  }
  showBindingEditor.value = false;
};

const handleSubmitBag = async () => {
  if (bagSubmitting.value || bagRefreshingStock.value) return;
  submitError.value = '';
  const validLines = toOrderLinesPayload(bagOrderDeadline.value);
  if (validLines.length === 0) {
    submitError.value = t('sales.bag.noSubmittableItems', '预订袋中暂无可提交的在售规格');
    await focusBagErrorBanner();
    return;
  }

  bagSubmitting.value = true;
  try {
    let uploadedFileIds = [];
    if (bagUploaderRef.value && bagUploadedFiles.value.length > 0) {
      submitProgress.value = {
        step: 'uploading',
        current: 0,
        total: bagUploadedFiles.value.length,
      };
      const ok = await bagUploaderRef.value.uploadPendingFiles();
      if (!ok) {
        submitError.value = t(
          'sales.preorder.uploadFailedError',
          '参考图上传失败，请检查网络后重试'
        );
        await focusBagErrorBanner();
        return;
      }
      await nextTick();
      uploadedFileIds = bagUploadedFiles.value.map((f) => f?.id || f?.fileId).filter(Boolean);
    }

    const firstLine = validLines[0];
    const payload = {
      name: firstLine.name,
      brand: firstLine.brand,
      series: firstLine.series,
      sku: firstLine.sku,
      deadline: bagOrderDeadline.value || '',
      remark: bagOrderRemark.value.trim(),
      fileIds: uploadedFileIds,
      lines: validLines,
      ...(activeSalesStoreId.value ? { storeId: activeSalesStoreId.value } : {}),
    };

    const result = await executeOrderCreate(payload, (step, current, total) => {
      submitProgress.value = { step, current, total };
    });

    submitProgress.value = { step: '', current: 0, total: 0 };
    const isSuccess = result === true || result?.ok === true;
    if (isSuccess) {
      clearBagUndo();
      clearBag();
      clearBagOrderDraft();
      bagOrderDeadline.value = '';
      bagOrderRemark.value = '';
      bagUploadedFiles.value = [];
      resetActiveIdempotencyKey();
      if (loadOrders) await loadOrders();
      const createdId = result?.data?.id;
      navigateSalesWithMotion(
        router,
        createdId ? `/sales/orders/${createdId}` : '/sales/orders',
        'forward'
      );
      return;
    }

    submitError.value = result?.error || t('common.loadFailed');
    await focusBagErrorBanner();
  } finally {
    bagSubmitting.value = false;
    submitProgress.value = { step: '', current: 0, total: 0 };
  }
};

const handleSubmit = async (payload) => {
  if (singleSubmitting.value) return false;
  submitError.value = '';
  const handleProgress = (step, current, total) => {
    submitProgress.value = { step, current, total };
  };

  const nextPayload = {
    ...payload,
    ...(activeSalesStoreId.value ? { storeId: activeSalesStoreId.value } : {}),
  };
  if (selectedProductId.value) {
    if (!boundProduct.value?.variantId) {
      addToast({ message: t('order.binding.variantRequired'), type: 'error' });
      return false;
    }
    nextPayload.productId = selectedProductId.value;
    nextPayload.variantId = boundProduct.value.variantId;
    if (boundAvailableQty.value !== null) {
      nextPayload.stockSnapshot = boundAvailableQty.value;
    }
  }

  singleSubmitting.value = true;
  try {
    const result = await executeOrderCreate(nextPayload, handleProgress);
    const isSuccess = result === true || result?.ok === true;

    submitProgress.value = { step: '', current: 0, total: 0 };

    if (isSuccess) {
      resetActiveIdempotencyKey();
      if (loadOrders) await loadOrders();
      const createdId = result?.data?.id;
      navigateSalesWithMotion(
        router,
        createdId ? `/sales/orders/${createdId}` : '/sales/orders',
        'forward'
      );
      return true;
    }

    submitError.value = result?.error || t('common.loadFailed');
    return false;
  } finally {
    singleSubmitting.value = false;
  }
};

const handleCancel = () => {
  if (typeof window !== 'undefined' && window.history.state?.back) {
    router.back();
  } else {
    navigateSalesWithMotion(router, '/sales', 'backward');
  }
};

// 切换下单归属门店时自动按新门店重拉实时库存
watch(activeSalesStoreId, (nextStore, prevStore) => {
  if (nextStore === prevStore || prevStore === undefined) return;
  if (isBagMode.value && bagItems.value.length > 0) {
    void refreshBagLiveStocks(bagDetailFetcher, { storeId: nextStore || null });
  } else if (selectedProductId.value) {
    void hydrateProductFromRouteQuery();
  }
});

watch(
  () => [route.query?.source, route.query?.productId, route.query?.variantId, route.query?.qty],
  () => {
    submitError.value = '';
    resetActiveIdempotencyKey();
    void hydrateProductFromRouteQuery();
  }
);

// 移动端 visualViewport 软键盘弹出感知：避免固定底栏压盖备注输入框；
// 同时感知横竖屏旋转 / 窗口宽度重排，防止旋转到横屏后高度变矮被误判为软键盘常开而隐藏提交栏
let baseViewportHeight = 0;
let lastViewportWidth = 0;

const resetViewportBaseline = () => {
  if (typeof window === 'undefined' || !window.visualViewport) return;
  baseViewportHeight = Math.max(window.innerHeight || 0, window.visualViewport.height || 0);
  lastViewportWidth = window.visualViewport.width || window.innerWidth || 0;
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.removeAttribute('data-sales-keyboard-open');
  }
};

const syncKeyboardVisibility = () => {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !window.visualViewport) {
    return;
  }
  const currentWidth = window.visualViewport.width || window.innerWidth || 0;
  const currentHeight = window.visualViewport.height;
  if (lastViewportWidth > 0 && Math.abs(currentWidth - lastViewportWidth) > 24) {
    lastViewportWidth = currentWidth;
    baseViewportHeight = Math.max(window.innerHeight || 0, currentHeight);
    document.documentElement.removeAttribute('data-sales-keyboard-open');
    return;
  }
  lastViewportWidth = currentWidth;
  if (currentHeight > baseViewportHeight) {
    baseViewportHeight = currentHeight;
  }
  const keyboardOpen = baseViewportHeight - currentHeight > 140;
  if (keyboardOpen) {
    document.documentElement.setAttribute('data-sales-keyboard-open', 'true');
  } else {
    document.documentElement.removeAttribute('data-sales-keyboard-open');
  }
};

onMounted(() => {
  void hydrateProductFromRouteQuery();
  if (typeof window !== 'undefined' && window.visualViewport) {
    resetViewportBaseline();
    window.visualViewport.addEventListener('resize', syncKeyboardVisibility);
    window.addEventListener('orientationchange', resetViewportBaseline);
  }
});

onUnmounted(() => {
  hydrateRequestId += 1;
  clearBagUndo();
  resetActiveIdempotencyKey();
  if (typeof window !== 'undefined' && window.visualViewport) {
    window.visualViewport.removeEventListener('resize', syncKeyboardVisibility);
    window.removeEventListener('orientationchange', resetViewportBaseline);
  }
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.removeAttribute('data-sales-keyboard-open');
  }
  if (setPrefillData) setPrefillData(null);
});
</script>
