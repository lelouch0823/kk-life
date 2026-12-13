<template>
  <SurfaceSection body-class="p-6 sm:p-8">
    <div
      class="flex flex-col justify-between gap-4 border-b border-(--border-color) pb-6 lg:flex-row lg:items-center"
    >
      <div>
        <StatusBadge variant="primary" class="mb-2">
          {{ t('dashboard.onboardingReadyBadge', '全链路工作台就绪') }}
        </StatusBadge>
        <h2 class="text-base font-semibold text-(--text-main) sm:text-lg">
          {{ t('dashboard.onboardingTitle', '欢迎使用 B1OCK Index，完成以下引导即可激活经营指挥台') }}
        </h2>
        <p class="mt-1 text-xs text-(--text-secondary)">
          {{
            t(
              'dashboard.onboardingDesc',
              '在产生真实预订单、采购、库存或文件数据前，系统自动收起空白图表并提供快捷初始化入口。'
            )
          }}
        </p>
      </div>
    </div>

    <div class="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <div
        v-for="step in steps"
        :key="step.key"
        class="flex flex-col justify-between gap-3 rounded-xl border border-(--border-color) bg-(--bg-secondary) p-4"
      >
        <div>
          <span class="font-mono text-xs font-bold text-primary">STEP {{ step.code }}</span>
          <h3 class="mt-1 text-sm font-semibold text-(--text-main)">{{ step.title }}</h3>
          <p class="mt-1 text-xs leading-relaxed text-(--text-muted)">{{ step.desc }}</p>
        </div>
        <AppButton
          variant="secondary"
          size="sm"
          block
          :text="step.cta"
          @click="handleStepClick(step)"
        >
          <template #icon-right>
            <AppIcon name="arrow-right" class="size-3.5" />
          </template>
        </AppButton>
      </div>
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

const props = defineProps({
  canManageOrders: { type: Boolean, default: true },
  canManageProducts: { type: Boolean, default: true },
  canManageSpaces: { type: Boolean, default: true },
  canReadFiles: { type: Boolean, default: true },
});

const emit = defineEmits(['navigate', 'open-share']);

const { t } = useI18n();

const steps = computed(() => {
  const list = [
    {
      key: 'stores',
      code: '01',
      title: t('dashboard.stepStoresTitle', '配置门店与成员'),
      desc: t('dashboard.stepStoresDesc', '建立门店与销售员作用域与权限边界。'),
      cta: t('dashboard.stepStoresCta', '去配置'),
      to: '/admin/stores',
    },
  ];
  if (props.canManageProducts) {
    list.push({
      key: 'products',
      code: '02',
      title: t('dashboard.stepProductsTitle', '上架商品与预警阈值'),
      desc: t('dashboard.stepProductsDesc', '录入规格、成本价与低库存预警线。'),
      cta: t('dashboard.stepProductsCta', '添加商品'),
      to: '/admin/products',
    });
  }
  if (props.canManageOrders) {
    list.push({
      key: 'orders',
      code: '03',
      title: t('dashboard.stepOrdersTitle', '录入首笔预订单'),
      desc: t('dashboard.stepOrdersDesc', '激活预占库存、生产履约与应收追踪。'),
      cta: t('dashboard.stepOrdersCta', '新建预订单'),
      to: { name: 'Orders' },
    });
  }
  if (props.canManageProducts) {
    list.push({
      key: 'purchase',
      code: '04',
      title: t('dashboard.stepPurchaseTitle', '发起采购与入库'),
      desc: t('dashboard.stepPurchaseDesc', '将待采预订单转为供应商采购单。'),
      cta: t('dashboard.stepPurchaseCta', '采购管理'),
      to: '/admin/purchase-orders',
    });
  }
  if (props.canReadFiles || props.canManageSpaces) {
    list.push({
      key: 'files',
      code: '05',
      title: t('dashboard.stepFilesTitle', '上传并分享素材'),
      desc: t('dashboard.stepFilesDesc', '生成带口令/有效期的客户画册外链。'),
      cta: t('dashboard.stepFilesCta', '浏览文件'),
      to: '/admin/files',
    });
  }
  return list;
});

const handleStepClick = (step) => {
  if (step.action === 'open-share') {
    emit('open-share');
    return;
  }
  if (step.to) {
    emit('navigate', step.to);
  }
};
</script>
