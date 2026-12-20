<template>
  <div class="mx-auto w-full min-w-0 max-w-[1600px] space-y-5 sm:space-y-6">
    <!-- Dynamic Header with Transition -->
    <div class="relative flex min-h-[60px] flex-col gap-1.5 sm:min-h-[72px]">
      <Transition
        enter-active-class="transition-[transform,opacity] duration-200 ease-out-expo motion-reduce:transition-none"
        enter-from-class="opacity-0 translate-y-2 motion-reduce:translate-y-0"
        enter-to-class="opacity-100 translate-y-0"
        leave-active-class="absolute inset-x-0 top-0 transition-[transform,opacity] duration-150 ease-out-expo motion-reduce:transition-none"
        leave-from-class="opacity-100 translate-y-0"
        leave-to-class="opacity-0 -translate-y-2 motion-reduce:translate-y-0"
      >
        <div :key="title" class="w-full">
          <h1 class="text-2xl font-bold tracking-tight text-(--text-main) sm:text-3xl">{{ title }}</h1>
          <p class="mt-1.5 max-w-2xl text-sm text-(--text-secondary) sm:mt-2 sm:text-base">
            {{ description }}
          </p>
        </div>
      </Transition>
    </div>

    <!-- Main Content Grid -->
    <div class="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-12 lg:gap-8">
      <!-- Sidebar（移动端横向滚动标签栏，桌面端粘性侧栏） -->
      <aside class="min-w-0 lg:col-span-3 xl:col-span-2">
        <div class="lg:sticky lg:top-6">
          <slot name="sidebar" />
        </div>
      </aside>

      <!-- Content Area（AdminLayout 已提供唯一 <main> 地标，此处使用 <section> 杜绝嵌套 <main>） -->
      <section class="min-w-0 space-y-6 lg:col-span-9 xl:col-span-10">
        <slot />
      </section>
    </div>
  </div>
</template>

<script setup>
defineProps({
  title: {
    type: String,
    required: true,
  },
  description: {
    type: String,
    required: true,
  },
});
</script>
