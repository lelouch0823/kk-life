<template>
  <Modal
    :model-value="modelValue"
    placement="bottom-sheet"
    size="lg"
    body-class="!p-0 flex flex-col overflow-hidden"
    :title="t('product.filterDrawer.title')"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <!-- 顶部快速查找（支持中文与拼音首字母） -->
    <div class="shrink-0 border-b border-(--border-color)/70 bg-(--bg-card) px-4 py-2.5 sm:px-5">
      <SearchInput
        v-model="optionQuery"
        size="sm"
        :debounce="100"
        :live-composition="true"
        :placeholder="t('product.filterDrawer.quickSearchPlaceholder')"
        input-class="!h-9 !rounded-full !border-(--border-color) !bg-(--bg-muted)/50 !text-xs"
      />
    </div>

    <!-- 主体双栏结构（对齐销售端 SalesFilterDrawer：左维度轨 + 右选项面板） -->
    <div class="flex min-h-[340px] max-h-[60dvh] flex-1 overflow-hidden bg-(--bg-page)">
      <!-- 左侧维度导航栏（复用标准 WAI-ARIA AppTabs 垂直导航） -->
      <AppTabs
        v-if="!normalizedQuery"
        v-model="activeDimension"
        :tabs="dimensionTabs"
        orientation="vertical"
        size="sm"
        :aria-label="t('product.filterDrawer.title')"
        class="w-28 shrink-0 overflow-y-auto bg-(--bg-muted)/60 py-1.5 sm:w-32"
      />

      <!-- 右侧选项内容区 -->
      <div class="min-w-0 flex-1 space-y-5 overflow-y-auto p-4">
        <!-- 1. 商品品类（手风琴一级大类 -> 二级细类） -->
        <section v-if="showSection('category')" class="space-y-2.5">
          <h4 class="text-xs font-semibold text-(--text-main)">
            {{ t('product.form.category') }}
          </h4>

          <div v-if="filteredCategoryGroups.length > 0" class="space-y-2">
            <div
              v-for="group in filteredCategoryGroups"
              :key="group.id"
              class="overflow-hidden rounded-xl border border-(--border-color)/80 bg-(--bg-card)"
            >
              <div class="flex items-center justify-between gap-2 px-3 py-2">
                <AppButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  class="h-auto min-h-8 min-w-0 flex-1 justify-start gap-1.5 px-1 text-left text-xs font-semibold text-(--text-main)"
                  @click="toggleGroupExpand(group.id)"
                >
                  <AppIcon
                    v-if="group.children && group.children.length > 0"
                    name="chevron-right"
                    class="size-3.5 shrink-0 text-(--text-muted) transition-transform"
                    :class="isGroupExpanded(group.id) ? 'rotate-90' : ''"
                  />
                  <span class="truncate">{{ group.name }}</span>
                </AppButton>

                <FilterChip
                  size="xs"
                  :label="t('product.filterDrawer.allInCategory')"
                  :active="draft.category === group.name"
                  :count="group.product_count > 0 ? group.product_count : null"
                  @click="toggleDraftValue('category', group.name)"
                />
              </div>

              <div
                v-if="group.children && group.children.length > 0 && isGroupExpanded(group.id)"
                class="flex flex-wrap gap-1.5 border-t border-(--border-color)/50 bg-(--bg-page)/50 px-3 py-2.5"
              >
                <FilterChip
                  v-for="child in group.children"
                  :key="child.id"
                  size="xs"
                  :label="child.name"
                  :active="draft.category === child.name"
                  :count="child.product_count > 0 ? child.product_count : null"
                  @click="toggleDraftValue('category', child.name)"
                />
              </div>
            </div>
          </div>

          <!-- 兜底：无分类树时回退扁平分类选项 -->
          <div v-else-if="filteredFlatCategories.length > 0" class="flex flex-wrap gap-1.5">
            <FilterChip
              v-for="catName in filteredFlatCategories"
              :key="catName"
              size="sm"
              :label="catName"
              :active="draft.category === catName"
              @click="toggleDraftValue('category', catName)"
            />
          </div>

          <p v-else class="py-4 text-center text-xs text-(--text-muted)">
            {{ t('product.categoryTree.empty') }}
          </p>
        </section>

        <!-- 2. 商品状态 -->
        <section v-if="showSection('status')" class="space-y-2.5">
          <h4 class="text-xs font-semibold text-(--text-main)">
            {{ t('product.filters.status.short_label') }}
          </h4>
          <div class="flex flex-wrap gap-2">
            <FilterChip
              v-for="opt in statusOptions"
              :key="opt.value || 'all'"
              size="sm"
              :label="opt.label"
              :active="draft.status === opt.value"
              @click="draft.status = opt.value"
            />
          </div>
        </section>

        <!-- 3. 品牌 -->
        <section v-if="showSection('brand')" class="space-y-2.5">
          <h4 class="text-xs font-semibold text-(--text-main)">
            {{ t('order.form.brand', '品牌') }}
          </h4>
          <div v-if="filteredBrands.length > 0" class="flex flex-wrap gap-1.5">
            <FilterChip
              v-for="brandName in filteredBrands"
              :key="brandName"
              size="sm"
              :label="brandName"
              :active="draft.brand === brandName"
              @click="toggleDraftValue('brand', brandName)"
            />
          </div>
          <p v-else class="py-4 text-center text-xs text-(--text-muted)">
            {{ t('product.filterDrawer.noMatches') }}
          </p>
        </section>

        <!-- 4. 库存状态 -->
        <section v-if="showSection('stock')" class="space-y-2.5">
          <h4 class="text-xs font-semibold text-(--text-main)">
            {{ t('product.filters.stock') }}
          </h4>
          <div class="flex flex-wrap gap-2">
            <FilterChip
              v-for="opt in stockOptions"
              :key="opt.value || 'all'"
              size="sm"
              :label="opt.label"
              :active="draft.hasStock === opt.value"
              @click="draft.hasStock = opt.value"
            />
          </div>
        </section>
      </div>
    </div>

    <template #footer>
      <AppButton
        type="button"
        variant="secondary"
        size="sm"
        shape="pill"
        class="px-4"
        @click="handleReset"
      >
        {{ t('product.filterDrawer.reset') }}
      </AppButton>
      <AppButton
        type="button"
        variant="primary"
        size="sm"
        shape="pill"
        class="px-6"
        data-testid="product-filter-drawer-apply"
        @click="handleApply"
      >
        {{ t('product.filterDrawer.apply') }}
      </AppButton>
    </template>
  </Modal>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { matchTextWithPinyinReactive } from '@/composables/usePinyinMatcher';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppTabs from '@/components/ui/AppTabs.vue';
import FilterChip from '@/components/ui/FilterChip.vue';
import SearchInput from '@/components/ui/SearchInput.vue';

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  categoryTree: { type: Array, default: () => [] },
  categoryOptions: { type: Array, default: () => [] },
  brandOptions: { type: Array, default: () => [] },
  filters: {
    type: Object,
    default: () => ({ status: '', brand: '', category: '', hasStock: '' }),
  },
});

const emit = defineEmits(['update:modelValue', 'apply']);
const { t } = useI18n();

const activeDimension = ref('category');
const optionQuery = ref('');
const expandedGroupIds = ref(new Set());

const draft = reactive({
  status: '',
  brand: '',
  category: '',
  hasStock: '',
});

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    optionQuery.value = '';
    draft.status = props.filters?.status || '';
    draft.brand = props.filters?.brand || '';
    draft.category = props.filters?.category || '';
    draft.hasStock = props.filters?.hasStock || '';

    // 若已选中某个子分类，自动展开对应一级大类
    const nextExpanded = new Set();
    for (const group of props.categoryTree || []) {
      const hasHit = (group.children || []).some((ch) => ch.name === draft.category);
      if (hasHit) nextExpanded.add(group.id);
    }
    if (nextExpanded.size === 0 && props.categoryTree?.length > 0) {
      nextExpanded.add(props.categoryTree[0].id);
    }
    expandedGroupIds.value = nextExpanded;
  }
);

const normalizedQuery = computed(() => String(optionQuery.value || '').trim());

const dimensionTabs = computed(() => [
  { value: 'category', label: t('product.form.category'), dot: Boolean(draft.category) },
  { value: 'status', label: t('product.filters.status.short_label'), dot: Boolean(draft.status) },
  { value: 'brand', label: t('order.form.brand', '品牌'), dot: Boolean(draft.brand) },
  { value: 'stock', label: t('product.filters.stock'), dot: Boolean(draft.hasStock) },
]);

const statusOptions = computed(() => [
  { label: t('product.filters.status.all'), value: '' },
  { label: t('product.filters.status.active'), value: 'active' },
  { label: t('product.filters.status.archived'), value: 'archived' },
]);

const stockOptions = computed(() => [
  { label: t('product.filters.status.all'), value: '' },
  { label: t('product.filters.inStock'), value: 'in_stock' },
  { label: t('product.stats.low_stock'), value: 'low_stock' },
  { label: t('product.filters.outOfStock'), value: 'out_of_stock' },
]);

const matchesOption = (text) => {
  if (!normalizedQuery.value) return true;
  return matchTextWithPinyinReactive(String(text || ''), normalizedQuery.value).matched;
};

const filteredCategoryGroups = computed(() => {
  const tree = props.categoryTree || [];
  if (!normalizedQuery.value) return tree;
  const matched = [];
  for (const group of tree) {
    const groupHit = matchesOption(group.name);
    const matchingChildren = (group.children || []).filter((ch) => matchesOption(ch.name));
    if (groupHit || matchingChildren.length > 0) {
      matched.push({
        ...group,
        children: groupHit ? group.children || [] : matchingChildren,
      });
    }
  }
  return matched;
});

const filteredFlatCategories = computed(() => {
  const list = (props.categoryOptions || [])
    .map((item) => (typeof item === 'string' ? item : item?.value || item?.label))
    .filter(Boolean);
  return list.filter((name) => matchesOption(name));
});

const filteredBrands = computed(() => {
  const list = (props.brandOptions || [])
    .map((item) => (typeof item === 'string' ? item : item?.value || item?.label))
    .filter(Boolean);
  return list.filter((name) => matchesOption(name));
});

const showSection = (key) => Boolean(normalizedQuery.value) || activeDimension.value === key;

const isGroupExpanded = (id) => Boolean(normalizedQuery.value) || expandedGroupIds.value.has(id);

const toggleGroupExpand = (id) => {
  const next = new Set(expandedGroupIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedGroupIds.value = next;
};

const toggleDraftValue = (field, value) => {
  draft[field] = draft[field] === value ? '' : value;
};

const handleReset = () => {
  draft.status = '';
  draft.brand = '';
  draft.category = '';
  draft.hasStock = '';
};

const handleApply = () => {
  emit('apply', {
    status: draft.status,
    brand: draft.brand,
    category: draft.category,
    hasStock: draft.hasStock,
  });
  emit('update:modelValue', false);
};
</script>
