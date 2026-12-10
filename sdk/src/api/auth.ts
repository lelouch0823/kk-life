// 自动生成的 认证 API 模块 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

import type { ApiClient, RequestOptions } from '../client.js';
import type { CreateLoginRequest, CreateTokenRequest } from '../types/index.js';

/** 认证 API */
export class AuthApi {
  constructor(private client: ApiClient) {}

  /** 管理员登录 */
  async createAuthLogin(body: CreateLoginRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/v1/auth/login', { ...options, body });
  }

  /** 生成 API Token */
  async createAuthToken(body: CreateTokenRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/v1/auth/token', { ...options, body });
  }

}