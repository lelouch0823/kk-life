// 自动生成的 文件夹管理 API 模块 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

import type { ApiClient, RequestOptions } from '../client.js';
import type { CreateFolderRequest, ListFoldersQuery, UpdateFolderRequest } from '../types/index.js';

/** 文件夹管理 API */
export class FoldersApi {
  constructor(private client: ApiClient) {}

  /** 文件夹列表 */
  async listFolders(query?: ListFoldersQuery, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('GET', '/manage/folders', { ...options, query: query as Record<string, unknown> });
  }

  /** 创建文件夹 */
  async createFolders(body: CreateFolderRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/manage/folders', { ...options, body });
  }

  /** 更新文件夹 */
  async updateFolders(id: string, body: UpdateFolderRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('PATCH', `/manage/folders/${encodeURIComponent(id)}`, { ...options, body });
  }

}