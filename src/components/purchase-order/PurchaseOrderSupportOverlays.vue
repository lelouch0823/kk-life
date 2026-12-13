<template>
  <ProductDetailModal
    v-if="viewProductId"
    :show="!!viewProductId"
    :product-id="viewProductId"
    @close="$emit('close-product-detail')"
  />

  <OrderPickerModal
    :visible="showOrderPicker"
    :exclude-ids="excludeOrderIds"
    :submitting="pickerSubmitting"
    @close="$emit('close-order-picker')"
    @confirm="$emit('orders-selected', $event)"
  />
  <ProductPickerModal
    :visible="showProductPicker"
    :existing-brands="existingBrands"
    :initial-selected-variant-ids="selectedVariantIdsForPicker"
    :submitting="pickerSubmitting"
    @close="$emit('close-product-picker')"
    @confirm="$emit('products-selected', $event)"
  />
</template>

<script setup>
import OrderPickerModal from '@/components/purchase-order/OrderPickerModal.vue';
import ProductPickerModal from '@/components/purchase-order/ProductPickerModal.vue';
import ProductDetailModal from '@/components/product/ProductDetailModal.vue';

defineProps({
  viewProductId: { type: [String, Number], default: null },
  showOrderPicker: { type: Boolean, default: false },
  excludeOrderIds: { type: Array, default: () => [] },
  showProductPicker: { type: Boolean, default: false },
  existingBrands: { type: Array, default: () => [] },
  selectedVariantIdsForPicker: { type: Array, default: () => [] },
  pickerSubmitting: { type: Boolean, default: false },
});

defineEmits([
  'close-product-detail',
  'close-order-picker',
  'orders-selected',
  'close-product-picker',
  'products-selected',
]);
</script>
