// 自动生成的 商品管理 API 模块 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

import type { ApiClient, RequestOptions } from '../client.js';
import type { CreateProductRequest, UpdateProductRequest, UpdateStatuRequest } from '../types/index.js';

/** 商品管理 API */
export class ProductsApi {
  constructor(private client: ApiClient) {}

  /** 商品列表 */
  async listProducts(options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('GET', '/manage/products', options);
  }

  /** 创建商品 */
  async createProducts(body: CreateProductRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/manage/products', { ...options, body });
  }

  /** 更新商品 */
  async updateProducts(id: string, body: UpdateProductRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('PATCH', `/manage/products/${encodeURIComponent(id)}`, { ...options, body });
  }

  /** 更新商品状态 */
  async updateProductsStatus(id: string, body: UpdateStatuRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('PATCH', `/manage/products/${encodeURIComponent(id)}/status`, { ...options, body });
  }

}