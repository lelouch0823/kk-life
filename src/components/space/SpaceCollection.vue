<template>
  <div class="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
    <div class="mb-12 text-center">
      <div
        class="bg-primary/10 text-primary mx-auto mb-4 flex size-16 items-center justify-center rounded-2xl"
      >
        <AppIcon name="rectangle-group" class="size-8" />
      </div>
      <h1 class="text-2xl font-bold text-(--text-main)">{{ space.name }}</h1>
      <p class="mt-2 text-(--text-secondary)">{{ space.description || t('spacePublic.noDesc') }}</p>
    </div>

    <!-- Subspaces Grid -->
    <div class="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
      <component
        :is="item.tag"
        v-for="item in subspaceItems"
        :key="item.sub.id"
        v-bind="item.linkAttrs"
        class="group flex items-start gap-4 rounded-xl border border-(--border-subtle) bg-(--bg-card) p-6 transition-all"
        :class="item.disabled ? 'cursor-not-allowed opacity-60' : 'hover:shadow-lg'"
      >
        <div
          class="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-(--sales-photo-bg,var(--bg-muted)) transition-colors"
          :class="
            item.cover
              ? 'border border-(--border-subtle) p-1'
              : 'group-hover:bg-primary group-hover:text-(--text-inverse)'
          "
        >
          <AppImage
            v-if="item.cover"
            :src="item.cover"
            :alt="item.sub.name || t('space.collection.subspaceCover', '子空间封面')"
            class="size-full transition-transform group-hover:scale-105"
            fit="contain"
            rounded="none"
          />
          <AppIcon
            v-else
            name="folder"
            class="size-6 text-(--text-muted) group-hover:text-(--text-inverse)"
          />
        </div>
        <div class="min-w-0">
          <h3 class="group-hover:text-primary truncate font-semibold text-(--text-main)">
            {{ item.sub.name }}
          </h3>
          <p class="mt-1 text-xs text-(--text-secondary)">
            {{ t('spaceManager.fileCount', { count: item.sub.fileCount ?? 0 }) }}
          </p>
        </div>
        <div v-if="!item.disabled" class="ml-auto shrink-0">
          <AppIcon
            name="chevron-right"
            class="group-hover:text-primary size-5 text-(--text-muted) transition-colors"
          />
        </div>
      </component>
    </div>

    <!-- Empty State -->
    <div
      v-if="subspaceItems.length === 0"
      class="rounded-xl border border-dashed border-(--border-subtle) bg-(--bg-muted)/30 py-12 text-center text-(--text-secondary)"
    >
      <p>{{ t('spacePublic.noSubspaces') }}</p>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  space: { type: Object, required: true },
  getSubspaceHref: {
    type: Function,
    default: (subspace) =>
      subspace?.shareUrl || (subspace?.shareToken ? `/space/${subspace.shareToken}` : ''),
  },
});

const { t } = useI18n();

// 仅允许单斜杠开头的同源相对路径走 RouterLink，拦截 `//evil.com` 协议相对 URL
const isInternalHref = (href) =>
  typeof href === 'string' && href.startsWith('/') && !href.startsWith('//');

const isSafeExternalHref = (href) =>
  typeof href === 'string' && (href.startsWith('https://') || href.startsWith('http://'));

const subspaceItems = computed(() => {
  const list = Array.isArray(props.space?.subspaces) ? props.space.subspaces : [];
  return list.map((sub) => {
    const rawHref = String(props.getSubspaceHref(sub) || '').trim();
    const cover = sub?.coverImage || sub?.coverUrl || '';
    if (isInternalHref(rawHref)) {
      return { sub, cover, tag: RouterLink, linkAttrs: { to: rawHref }, disabled: false };
    }
    if (isSafeExternalHref(rawHref)) {
      return {
        sub,
        cover,
        tag: 'a',
        linkAttrs: { href: rawHref, rel: 'noopener noreferrer' },
        disabled: false,
      };
    }
    return { sub, cover, tag: 'div', linkAttrs: { 'aria-disabled': 'true' }, disabled: true };
  });
});
</script>
