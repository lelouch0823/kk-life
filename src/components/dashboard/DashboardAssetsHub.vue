<template>
  <!-- 场景 A：文件与分享双空且非主位 -> 坍缩为 1 行极简快捷条，零垂直空间浪费 -->
  <section
    v-if="!hasFiles && !hasShares && !elevated"
    class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-(--border-color) bg-(--bg-card) px-4 py-3.5 shadow-card sm:px-5"
  >
    <div class="flex min-w-0 items-center gap-3 text-xs">
      <div
        class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--bg-muted) text-(--text-muted)"
      >
        <AppIcon name="folder" class="size-4" />
      </div>
      <div class="min-w-0">
        <span class="font-semibold text-(--text-main)">
          {{ t('dashboard.assetsHubTitle', '文件资产与对外分享') }}
        </span>
        <span class="ml-2 text-(--text-muted)">
          {{ t('dashboard.noAssetsBrief', '暂无近期文件与活跃对外链接') }}
        </span>
      </div>
    </div>
    <div class="flex items-center gap-2">
      <AppButton
        v-if="canReadFiles"
        variant="secondary"
        size="sm"
        :text="t('dashboard.browseAllFiles', '浏览所有文件')"
        @click="$emit('navigate', '/admin/files')"
      />
      <AppButton
        v-if="canManageSpaces"
        variant="primary"
        size="sm"
        :text="t('dashboard.shareFile', '去分享文件')"
        @click="$emit('open-share')"
      />
    </div>
  </section>

  <!-- 场景 B：文件与分享均有数据 -> 全宽 7+5 等高双栏，左右底栏严格对齐 -->
  <SurfaceSection v-else-if="hasFiles && hasShares" body-class="p-0">
    <template #header>
      <div class="flex flex-wrap items-center gap-2">
        <AppIcon name="folder" class="size-4 shrink-0 text-primary" />
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{ t('dashboard.assetsHubTitle', '文件资产与对外分享') }}
        </h3>
        <StatusBadge variant="info">
          {{ t('dashboard.recentFilesCount', '{count} 个最近文件', { count: recentFiles.length }) }}
        </StatusBadge>
        <StatusBadge variant="primary">
          {{ t('dashboard.activeSharesBadge', '{count} 个活跃链接', { count: recentShares.length }) }}
        </StatusBadge>
      </div>
    </template>

    <template #actions>
      <AppButton
        v-if="canManageSpaces"
        variant="secondary"
        size="sm"
        :text="t('dashboard.shareFile', '去分享文件')"
        @click="$emit('open-share')"
      >
        <template #icon-left>
          <AppIcon name="share" class="size-3.5" />
        </template>
      </AppButton>
    </template>

    <div class="grid grid-cols-1 divide-y divide-(--border-color) lg:grid-cols-12 lg:divide-x lg:divide-y-0">
      <div class="flex flex-col justify-between lg:col-span-7">
        <ul class="divide-y divide-(--border-color)">
          <li
            v-for="file in displayedFiles"
            :key="file.id ?? file.url ?? file.name"
            class="flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-(--bg-hover)"
          >
            <div class="flex min-w-0 items-center gap-3">
              <div
                class="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-info/20 bg-(--color-info-bg) text-info"
              >
                <AppImage
                  v-if="isImage(file)"
                  :src="file.url"
                  :alt="file.name"
                  class="size-full"
                  fit="cover"
                />
                <AppIcon v-else name="document-text" class="size-4" />
              </div>
              <div class="min-w-0">
                <div class="truncate text-xs font-medium text-(--text-main)" :title="file.name">
                  {{ file.name }}
                </div>
                <div class="mt-0.5 truncate text-xs text-(--text-muted) tabular-nums">
                  {{ formatSize(file.size) }} · {{ formatDate(file.timestamp) }}
                </div>
              </div>
            </div>
            <AppButton
              v-if="canReadFiles"
              variant="ghost"
              size="sm"
              :text="t('dashboard.viewMore', '查看更多')"
              @click="$emit('navigate', '/admin/files')"
            />
          </li>
        </ul>

        <div
          v-if="canReadFiles"
          class="flex items-center justify-between border-t border-(--border-color) bg-(--bg-secondary)/45 px-4 py-2.5 text-xs"
        >
          <span class="text-(--text-muted)">{{ t('dashboard.recentFiles', '最近文件') }}</span>
          <AppButton
            variant="ghost"
            size="sm"
            :text="t('dashboard.browseAllFiles', '浏览所有文件')"
            @click="$emit('navigate', '/admin/files')"
          >
            <template #icon-right>
              <AppIcon name="arrow-right" class="size-3.5" />
            </template>
          </AppButton>
        </div>
      </div>

      <div class="flex flex-col justify-between bg-(--bg-secondary)/35 lg:col-span-5">
        <div class="divide-y divide-(--border-color)">
          <div
            v-for="item in displayedShares"
            :key="item.id"
            class="flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-(--bg-hover)"
          >
            <div class="min-w-0">
              <div class="flex items-center gap-1.5">
                <span class="truncate text-xs font-semibold text-(--text-main)">
                  {{ item.name }}
                </span>
                <StatusBadge v-if="item.hasPassword" variant="warning">
                  {{ t('dashboard.encryptedBadge', '加密') }}
                </StatusBadge>
              </div>
              <div class="mt-0.5 flex items-center gap-2 text-xs">
                <AppButton
                  v-if="item.shareToken"
                  variant="link"
                  size="sm"
                  class="!h-auto !p-0 font-mono text-xs"
                  :text="item.shareToken"
                  @click="$emit('copy-share', item)"
                />
                <span v-else class="font-mono text-(--text-muted)">—</span>
              </div>
            </div>
            <StatusBadge variant="neutral" outline>
              {{ formatExpiry(item.expiresAt, t) }}
            </StatusBadge>
          </div>

          <div v-if="displayedShares.length < 4 && canManageSpaces" class="p-3">
            <AppButton
              variant="outline"
              size="sm"
              block
              class="border-dashed"
              :text="t('dashboard.createShareAction', '创建新的外部共享空间')"
              @click="$emit('open-share')"
            >
              <template #icon-left>
                <AppIcon name="plus" class="size-3.5" />
              </template>
            </AppButton>
          </div>
        </div>

        <div
          v-if="canManageSpaces"
          class="flex items-center justify-between border-t border-(--border-color) px-4 py-2.5 text-xs"
        >
          <span class="text-(--text-muted)">{{ t('dashboard.clickToCopy', '点击复制') }}</span>
          <AppButton
            variant="ghost"
            size="sm"
            :text="t('dashboard.viewHistory', '查看分享历史')"
            @click="$emit('open-share')"
          >
            <template #icon-right>
              <AppIcon name="arrow-right" class="size-3.5" />
            </template>
          </AppButton>
        </div>
      </div>
    </div>
  </SurfaceSection>

  <!-- 场景 C：有近期文件、无活跃分享（用户截图痛点态） -> 分享坍缩为顶部引导条 + 下方 3 列对称网格补尾格 -->
  <SurfaceSection v-else-if="hasFiles && !hasShares" body-class="space-y-4 p-4 sm:p-5">
    <template #header>
      <div class="flex flex-wrap items-center gap-2">
        <AppIcon name="document-text" class="size-4 shrink-0 text-info" />
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{ t('dashboard.recentFilesCollabTitle', '最近文件与协作') }}
        </h3>
        <StatusBadge variant="info">
          {{ t('dashboard.recentFilesCount', '{count} 个最近文件', { count: recentFiles.length }) }}
        </StatusBadge>
      </div>
    </template>

    <template #actions>
      <AppButton
        v-if="canReadFiles"
        variant="ghost"
        size="sm"
        :text="t('dashboard.browseAllFiles', '浏览所有文件')"
        @click="$emit('navigate', '/admin/files')"
      >
        <template #icon-right>
          <AppIcon name="arrow-right" class="size-3.5" />
        </template>
      </AppButton>
    </template>

    <div
      class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-(--border-color) bg-(--bg-secondary) px-3.5 py-2.5"
    >
      <div class="flex min-w-0 items-center gap-2.5 text-xs">
        <div
          class="flex size-7 shrink-0 items-center justify-center rounded-lg border border-(--border-color) bg-(--bg-card) text-(--text-muted)"
        >
          <AppIcon name="share" class="size-3.5" />
        </div>
        <div class="min-w-0">
          <span class="font-medium text-(--text-main)">
            {{ t('dashboard.noActiveShares', '暂无活动分享') }}
          </span>
          <span class="ml-1.5 hidden text-(--text-muted) sm:inline">
            · {{ t('dashboard.noActiveSharesDesc', '当前没有活跃的分享链接') }}
          </span>
        </div>
      </div>
      <div v-if="canManageSpaces" class="flex shrink-0 items-center gap-2">
        <AppButton
          variant="ghost"
          size="sm"
          :text="t('dashboard.viewHistory', '查看分享历史')"
          @click="$emit('open-share')"
        />
        <AppButton
          variant="primary"
          size="sm"
          :text="t('dashboard.shareFile', '去分享文件')"
          @click="$emit('open-share')"
        />
      </div>
    </div>

    <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      <div
        v-for="file in recentFiles"
        :key="file.id ?? file.url ?? file.name"
        class="flex items-center justify-between gap-3 rounded-xl border border-(--border-color) bg-(--bg-card) p-3 transition-colors hover:bg-(--bg-hover)"
      >
        <div class="flex min-w-0 items-center gap-3">
          <div
            class="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-info/20 bg-(--color-info-bg) text-info"
          >
            <AppImage
              v-if="isImage(file)"
              :src="file.url"
              :alt="file.name"
              class="size-full"
              fit="cover"
            />
            <AppIcon v-else name="document-text" class="size-4.5" />
          </div>
          <div class="min-w-0">
            <div class="truncate text-xs font-medium text-(--text-main)" :title="file.name">
              {{ file.name }}
            </div>
            <div class="mt-0.5 truncate text-xs text-(--text-muted) tabular-nums">
              {{ formatSize(file.size) }} · {{ formatDate(file.timestamp) }}
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="needsGridFiller && canReadFiles"
        role="button"
        tabindex="0"
        class="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-(--border-hover) bg-(--bg-secondary)/55 p-3 text-xs font-medium text-(--text-secondary) transition-colors hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
        @click="$emit('navigate', '/admin/files')"
        @keydown.enter.prevent="$emit('navigate', '/admin/files')"
        @keydown.space.prevent="$emit('navigate', '/admin/files')"
      >
        <AppIcon name="cloud-arrow-up" class="size-4" />
        <span>{{ t('dashboard.uploadNewAsset', '上传新素材') }}</span>
      </div>
    </div>
  </SurfaceSection>

  <!-- 场景 D：仅有活跃分享、无近期文件 -->
  <SurfaceSection v-else body-class="p-0">
    <template #header>
      <div class="flex items-center gap-2">
        <AppIcon name="share" class="size-4 shrink-0 text-primary" />
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{ t('dashboard.recentShares', '已分享链接') }}
        </h3>
        <StatusBadge variant="primary">{{ recentShares.length }}</StatusBadge>
      </div>
    </template>

    <template #actions>
      <AppButton
        v-if="canReadFiles"
        variant="secondary"
        size="sm"
        :text="t('dashboard.uploadNewAsset', '上传新素材')"
        @click="$emit('navigate', '/admin/files')"
      />
    </template>

    <ul class="divide-y divide-(--border-color)">
      <li
        v-for="item in recentShares"
        :key="item.id"
        class="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-(--bg-hover)"
      >
        <div class="min-w-0">
          <div class="flex items-center gap-1.5">
            <span class="truncate text-sm font-medium text-(--text-main)">{{ item.name }}</span>
            <StatusBadge v-if="item.hasPassword" variant="warning">
              {{ t('dashboard.encryptedBadge', '加密') }}
            </StatusBadge>
          </div>
          <AppButton
            v-if="item.shareToken"
            variant="link"
            size="sm"
            class="mt-0.5 !h-auto !p-0 font-mono text-xs"
            :text="item.shareToken"
            @click="$emit('copy-share', item)"
          />
        </div>
        <StatusBadge variant="neutral" outline>
          {{ formatExpiry(item.expiresAt, t) }}
        </StatusBadge>
      </li>
    </ul>

    <div v-if="canManageSpaces" class="border-t border-(--border-color) p-3">
      <AppButton
        variant="ghost"
        size="sm"
        class="w-full justify-center"
        :text="t('dashboard.viewHistory', '查看分享历史')"
        @click="$emit('open-share')"
      >
        <template #icon-right>
          <AppIcon name="arrow-right" class="size-3.5" />
        </template>
      </AppButton>
    </div>
  </SurfaceSection>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppImage from '@/components/ui/AppImage.vue';
import { formatDate, formatExpiry, formatSize, isImage } from '@/utils/formatters';

const props = defineProps({
  recentFiles: { type: Array, default: () => [] },
  recentShares: { type: Array, default: () => [] },
  canReadFiles: { type: Boolean, default: true },
  canManageSpaces: { type: Boolean, default: true },
  elevated: { type: Boolean, default: false },
});

defineEmits(['navigate', 'open-share', 'copy-share']);

const { t } = useI18n();

const hasFiles = computed(() => props.recentFiles.length > 0);
const hasShares = computed(() => props.recentShares.length > 0);
const displayedFiles = computed(() => props.recentFiles.slice(0, 4));
const displayedShares = computed(() => props.recentShares.slice(0, 4));
const needsGridFiller = computed(() => props.recentFiles.length % 3 !== 0);
</script>
