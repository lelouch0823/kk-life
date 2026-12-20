// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isProductInNonSellableCategory } from '../SalesCatalogPolicy.js';

describe('SalesCatalogPolicy hardening', () => {
  it('propagates transient D1 runtime errors in isProductInNonSellableCategory instead of fail-open false', async () => {
    const db = {
      prepare(sql) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('sqlite_master')) {
                  return { name: 'categories' };
                }
                throw new Error('D1_ERROR: database is temporarily unavailable');
              },
            };
          },
        };
      },
    };

    await expect(isProductInNonSellableCategory(db, 'prod-vm-child', '自定义子类')).rejects.toThrow(
      /temporarily unavailable/
    );
  });

  it('still gracefully returns false when schema lacks optional tables in minimal test DBs', async () => {
    const db = {
      prepare(sql) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('sqlite_master')) {
                  return { name: 'categories' };
                }
                throw new Error('no such function: json_each');
              },
            };
          },
        };
      },
    };

    await expect(isProductInNonSellableCategory(db, 'prod-normal', '茶杯')).resolves.toBe(false);
  });
});
