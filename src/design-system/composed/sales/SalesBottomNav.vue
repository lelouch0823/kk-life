<template>
  <nav
    :aria-label="t('sales.nav.ariaLabel', '销售端主导航')"
    class="sales-bottom-nav-pinned fixed right-0 bottom-0 left-0 z-40 border-t border-(--border-color) backdrop-blur-md pb-[env(safe-area-inset-bottom)]"
    style="background-color: var(--sales-frosted-nav); box-shadow: var(--shadow-glass)"
  >
    <div class="mx-auto flex h-16 max-w-3xl items-center justify-around gap-1 px-2 sm:px-3">
      <router-link
        v-for="item in items"
        :key="item.key"
        :to="item.to"
        :aria-current="item.active ? 'page' : undefined"
        class="sales-spring-press relative flex min-h-11 min-w-14 max-w-24 flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:ring-offset-1 focus-visible:ring-offset-(--bg-page) focus:outline-none sm:px-4"
        :class="
          item.active
            ? 'bg-(--color-primary) text-(--text-inverse) shadow-sm'
            : 'text-(--text-secondary) hover:bg-(--bg-hover)/60 hover:text-(--text-main)'
        "
        @click="handleTabClick($event, item)"
      >
        <div class="relative flex items-center justify-center">
          <AppIcon
            :name="item.icon"
            class="size-5 motion-safe:transition-transform duration-200"
            :class="item.active ? 'scale-105' : 'scale-100'"
            :stroke-width="item.active ? '2' : '1.6'"
          />
          <span
            v-if="item.badge && Number(item.badge) > 0"
            :key="item.badge"
            class="sales-editorial-mono sales-num-pop absolute -top-1.5 -right-3 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-medium text-(--text-inverse)"
            style="background-color: var(--sales-gold-deep)"
          >
            {{ Number(item.badge) > 99 ? '99+' : item.badge }}
          </span>
        </div>
        <span class="truncate text-[11px] leading-none font-medium tracking-wide">
          {{ item.label }}
        </span>
      </router-link>
    </div>
  </nav>
</template>

<script setup>
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';

defineProps({
  items: {
    type: Array,
    default: () => [],
  },
});

const router = useRouter();
const route = useRoute();
const { t } = useI18n();

const handleTabClick = (event, item) => {
  if (!item?.to || item.active || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  if (route.path === item.to) return;
  event.preventDefault();
  navigateSalesWithMotion(router, item.to, 'tab');
};
</script>
