import {
  normalizeVariantDimensionKeys,
  normalizeVariantExternalCodes,
} from '../_shared/variant-normalizers.js';
import { BadRequestError, ConflictError } from '../../lib/hono/errors.js';
import { mapDbConstraintError } from '../../lib/db/errors.js';
import { validateProductPayload } from '../_shared/product-schema.js';
import { cleanupCreatedCatalogRecords } from './maintenance.js';
import { syncCatalogVariantImages } from './variant-images.js';
import {
  assertNoConflictingUpstreamCodes,
  syncCatalogVariantUpstreamCodes,
} from './variant-upstream-codes.js';

export async function executeProductCatalogCreate({
  db,
  env,
  body,
  productRepo,
  variantRepo,
  dimensionRepo,
}) {
  if (!body.name) {
    throw new BadRequestError('Name is required');
  }

  body = validateProductPayload(body, { requireVariants: true });

  const normalizedSpu =
    body.spu !== undefined && body.spu !== null ? String(body.spu).trim() : '';
  if (normalizedSpu) {
    body.spu = normalizedSpu;
    const existing = await productRepo.findBySpu(normalizedSpu);
    if (existing) {
      throw new ConflictError('SPU already exists');
    }
  }

  await assertNoConflictingUpstreamCodes({
    db,
    variants: body.variants,
  });

  const created = {
    productId: null,
    dimensionIds: [],
    dimensionValueIds: [],
    variantIds: [],
  };

  let product = null;
  try {
    product = await productRepo.create(body);
    created.productId = product.id;

    const inputDimensions = Array.isArray(body.dimensions) ? body.dimensions : [];
    const createdDimensions = [];
    for (let index = 0; index < inputDimensions.length; index += 1) {
      const input = inputDimensions[index] || {};
      const dimension = await dimensionRepo.createDimension(product.id, {
        name: input.name,
        sort_order: Number.isInteger(input.sort_order) ? input.sort_order : index,
      });
      created.dimensionIds.push(dimension.id);
      createdDimensions.push(dimension);

      const values = Array.isArray(input.values) ? input.values : [];
      for (let valueIndex = 0; valueIndex < values.length; valueIndex += 1) {
        const rawValue = values[valueIndex];
        const value = typeof rawValue === 'string' ? rawValue : rawValue?.value;
        if (!String(value || '').trim()) continue;

        const payload = { value, sort_order: valueIndex };
        if (
          rawValue &&
          typeof rawValue === 'object' &&
          Object.prototype.hasOwnProperty.call(rawValue, 'meta')
        ) {
          payload.meta = rawValue.meta;
        }

        const createdValue = await dimensionRepo.addValue(product.id, dimension.id, payload);
        if (createdValue?.id) {
          created.dimensionValueIds.push(createdValue.id);
        }
      }
    }

    const normalizedVariants = normalizeVariantDimensionKeys(
      normalizeVariantExternalCodes(body.variants),
      createdDimensions
    );
    const createdVariants = await variantRepo.createBatch(product.id, normalizedVariants);
    created.variantIds.push(...createdVariants.map((variant) => variant.id).filter(Boolean));

    await syncCatalogVariantImages({
      db,
      env,
      productId: product.id,
      inputVariants: normalizedVariants,
      persistedVariants: createdVariants,
      variantRepo,
      archiveLogLabel: 'product create',
    });

    await syncCatalogVariantUpstreamCodes({
      db,
      productId: product.id,
      inputVariants: normalizedVariants,
      persistedVariants: createdVariants,
    });
  } catch (error) {
    await cleanupCreatedCatalogRecords({ db, created });
    const mapped = mapDbConstraintError(error, {
      uniqueByTarget: {
        'products.spu': 'SPU already exists',
        'products.slug': 'Product slug already exists',
        'product_variants.sku': 'SKU already exists',
        'product_variants.barcode': 'barcode must be unique',
        'product_variants.variant_signature': 'variant signature must be unique per product',
        'variant_upstream_codes.system_code_norm': '系统款号已被其他商品或规格绑定',
      },
    });
    if (mapped) {
      throw mapped;
    }
    throw error;
  }

  return product;
}
