/**
 * shared/utils 跨前后端纯 JS 工具模块的类型声明
 * 供 src/ 下的 TypeScript 包装层复用，确保 Vite 运行时与 vue-tsc 解析同一份真源。
 */

declare module '../../shared/utils/variant-meta.js' {
  export interface NormalizedVariantOptions {
    color: string;
    material: string;
    size: string;
  }

  export type VariantAvailabilityState =
    | 'disabled_archived'
    | 'disabled_out_of_stock'
    | 'low_stock'
    | 'available';

  export function normalizeVariantOptions(
    raw?: Record<string, unknown> | null
  ): NormalizedVariantOptions;

  export function buildVariantDisplayName(
    raw?: Record<string, unknown> | null,
    fallback?: string
  ): string;

  export function getVariantAvailabilityState(
    variant?: Record<string, unknown> | null
  ): VariantAvailabilityState;

  export function isVariantSelectable(variant?: Record<string, unknown> | null): boolean;
}

declare module '../../shared/utils/purchase-order-projection.js' {
  export type PurchaseOrderItemStatus = 'open' | 'partially_received' | 'received' | 'cancelled';
  export type PurchaseOrderDisplayStatus = 'open' | 'partially_received' | 'received' | 'cancelled';
  export type CompatibilityProcurementStatus = 'none' | 'ordered' | 'partially_arrived' | 'arrived';

  export function toNonNegativeInt(value: unknown, fallback?: number): number;
  export function getPurchaseOrderOrderedQty(record?: Record<string, unknown>): number;
  export function getPurchaseOrderCancelledQty(record?: Record<string, unknown>): number;
  export function getPurchaseOrderReceivedQty(record?: Record<string, unknown>): number;
  export function getPurchaseOrderOutstandingQty(record?: Record<string, unknown>): number;
  export function computePurchaseOrderRemainingReceivable(item?: Record<string, unknown>): number;
  export function projectPurchaseOrderItemStatus(
    item?: Record<string, unknown>
  ): PurchaseOrderItemStatus;
  export function projectPurchaseOrderDisplayStatus(
    progress?: Record<string, unknown>
  ): PurchaseOrderDisplayStatus;
  export function projectCompatibilityProcurementStatus(
    progress?: Record<string, unknown>
  ): CompatibilityProcurementStatus;
}
