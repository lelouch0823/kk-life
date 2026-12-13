<template>
  <nav
    :aria-label="t('sales.nav.ariaLabel', '销售端主导航')"
    class="sales-bottom-nav-pinned fixed right-0 bottom-0 left-0 z-40 border-t border-(--border-color) pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] backdrop-blur-md"
    style="background-color: var(--sales-frosted-nav); box-shadow: var(--shadow-bottom-bar)"
  >
    <div class="mx-auto flex h-16 max-w-3xl items-center px-2 sm:px-4">
      <div class="relative grid w-full items-center" :style="gridStyle">
        <!-- 弹性滑动高亮胶囊（支持 LTR/RTL 逻辑方向，移除常驻 will-change 节省低端机合成层） -->
        <span
          v-if="activeIndex >= 0"
          aria-hidden="true"
          class="kk-nav-pill pointer-events-none absolute inset-y-0 start-0 flex items-center justify-center px-1"
          :style="pillStyle"
        >
          <span class="h-11 w-full max-w-24 rounded-full bg-(--color-primary) shadow-sm" />
        </span>

        <router-link
          v-for="item in items"
          :key="item.key"
          :to="item.to"
          :aria-current="item.active ? 'page' : undefined"
          class="sales-spring-press relative z-10 mx-auto flex min-h-11 w-full max-w-24 min-w-0 flex-col items-center justify-center gap-0.5 rounded-full px-1.5 py-1.5 transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:ring-offset-1 focus-visible:ring-offset-(--bg-page) focus:outline-none sm:px-3"
          :class="
            item.active
              ? 'text-(--text-inverse)'
              : 'text-(--text-secondary) hover:text-(--text-main)'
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
            <InteractiveBadge
              v-if="item.badge && Number(item.badge) > 0"
              :count="item.badge"
              class="pointer-events-none absolute -top-1 -right-2.5"
            />
          </div>
          <span class="truncate text-[11px] leading-none font-medium tracking-wide">
            {{ item.label }}
          </span>
        </router-link>
      </div>
    </div>
  </nav>
</template>

<script setup>
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';

const props = defineProps({
  items: {
    type: Array,
    default: () => [],
  },
});

const router = useRouter();
const route = useRoute();
const { t } = useI18n();

const itemCount = computed(() => Math.max(1, props.items.length));
const activeIndex = computed(() => props.items.findIndex((item) => Boolean(item?.active)));

const gridStyle = computed(() => ({
  gridTemplateColumns: `repeat(${itemCount.value}, minmax(0, 1fr))`,
}));

const pillStyle = computed(() => ({
  width: `${100 / itemCount.value}%`,
  '--nav-active-idx': Math.max(0, activeIndex.value),
}));

const handleTabClick = (event, item) => {
  if (!item?.to || item.active || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  if (route.path === item.to) return;
  event.preventDefault();
  navigateSalesWithMotion(router, item.to, 'tab');
};
</script>

<style scoped>
.kk-nav-pill {
  transform: translateX(calc(var(--nav-active-idx, 0) * 100%));
  transition: transform 380ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1));
}

:dir(rtl) .kk-nav-pill {
  transform: translateX(calc(var(--nav-active-idx, 0) * -100%));
}

@media (prefers-reduced-motion: reduce) {
  .kk-nav-pill {
    transition: none !important;
  }
}
</style>
