// 自动生成的 文件管理 API 模块 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

import type { ApiClient, RequestOptions } from '../client.js';
import type { CreateBatchRequest, CreateFileRequest, CreateMoveRequest, ListFilesQuery, UpdateFileRequest } from '../types/index.js';

/** 文件管理 API */
export class FilesApi {
  constructor(private client: ApiClient) {}

  /** 文件列表 */
  async listFiles(query?: ListFilesQuery, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('GET', '/manage/files', { ...options, query: query as Record<string, unknown> });
  }

  /** 创建文件记录 */
  async createFiles(body: CreateFileRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/manage/files', { ...options, body });
  }

  /** 批量文件操作 */
  async createFilesBatch(body: CreateBatchRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/manage/files/batch', { ...options, body });
  }

  /** 移动文件 */
  async createFilesMove(body: CreateMoveRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('POST', '/manage/files/move', { ...options, body });
  }

  /** 更新文件 */
  async updateFiles(id: string, body: UpdateFileRequest, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('PATCH', `/manage/files/${encodeURIComponent(id)}`, { ...options, body });
  }

  /** 删除文件 */
  async deleteFiles(id: string, options?: Pick<RequestOptions, 'headers' | 'idempotencyKey'>): Promise<unknown> {
    return this.client.request('DELETE', `/manage/files/${encodeURIComponent(id)}`, options);
  }

}