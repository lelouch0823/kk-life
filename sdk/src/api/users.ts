// 自动生成的 用户管理 API 模块 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

import type { ApiClient, RequestOptions } from '../client.js';
import type { CreateUserRequest, UpdateUserRequest } from '../types/index.js';

/** 用户管理 API */
export class UsersApi {
  constructor(private client: ApiClient) {}

  /** 创建用户 */
  async createUser(body: CreateUserRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/manage/user', { ...options, body });
  }

  /** 更新用户 */
  async updateUser(id: string, body: UpdateUserRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('PATCH', `/manage/user/${encodeURIComponent(id)}`, { ...options, body });
  }

}