import { resolveVariantMatchTasks } from '../product-catalog/_shared/variant-matcher.js';

const hasImagePayload = (variant) => Array.isArray(variant?.images);

export const resolveVariantImageSyncPlan = ({ inputVariants = [], persistedVariants = [] }) =>
  resolveVariantMatchTasks({
    inputVariants,
    persistedVariants,
    hasPayload: hasImagePayload,
    buildTask: (variantId, inputVariant) => ({
      variantId,
      images: Array.isArray(inputVariant.images) ? inputVariant.images : [],
    }),
  });
