// 自动生成的 订单管理 API 模块 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

import type { ApiClient, RequestOptions } from '../client.js';
import type { CreateBatchRequest, CreateCommentRequest, CreateOrderRequest, UpdateOrderRequest, UpdateStatuRequest } from '../types/index.js';

/** 订单管理 API */
export class OrdersApi {
  constructor(private client: ApiClient) {}

  /** 订单列表 */
  async listOrders(options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('GET', '/manage/orders', options);
  }

  /** 创建订单 */
  async createOrders(body: CreateOrderRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/manage/orders', { ...options, body });
  }

  /** 更新订单 */
  async updateOrders(id: string, body: UpdateOrderRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('PATCH', `/manage/orders/${encodeURIComponent(id)}`, { ...options, body });
  }

  /** 更新订单状态 */
  async updateOrdersStatus(id: string, body: UpdateStatuRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('PATCH', `/manage/orders/${encodeURIComponent(id)}/status`, { ...options, body });
  }

  /** 添加订单评论 */
  async createOrdersComment(id: string, body: CreateCommentRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', `/manage/orders/${encodeURIComponent(id)}/comment`, { ...options, body });
  }

  /** 批量订单操作 */
  async createOrdersBatch(body: CreateBatchRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/manage/orders/batch', { ...options, body });
  }

}