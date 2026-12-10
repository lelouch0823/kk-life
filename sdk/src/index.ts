// 自动生成的 SDK 入口 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

export { HttpClient, ApiError } from './client.js';
export type { ClientConfig, ApiClient, RequestOptions } from './client.js';
export * from './types/index.js';

export { AuthApi } from './api/auth.js';
export { FilesApi } from './api/files.js';
export { FoldersApi } from './api/folders.js';
export { OrdersApi } from './api/orders.js';
export { ProductsApi } from './api/products.js';
export { UsersApi } from './api/users.js';

import { HttpClient } from './client.js';
import type { ClientConfig } from './client.js';
import { AuthApi } from './api/auth.js';
import { FilesApi } from './api/files.js';
import { FoldersApi } from './api/folders.js';
import { OrdersApi } from './api/orders.js';
import { ProductsApi } from './api/products.js';
import { UsersApi } from './api/users.js';

/** kk-life SDK 客户端 */
export class KKLifeClient {
  private client: HttpClient;

  /** auth API */
  readonly auth: AuthApi;

  /** files API */
  readonly files: FilesApi;

  /** folders API */
  readonly folders: FoldersApi;

  /** orders API */
  readonly orders: OrdersApi;

  /** products API */
  readonly products: ProductsApi;

  /** users API */
  readonly users: UsersApi;

  constructor(config: ClientConfig) {
    this.client = new HttpClient(config);

    this.auth = new AuthApi(this.client);
    this.files = new FilesApi(this.client);
    this.folders = new FoldersApi(this.client);
    this.orders = new OrdersApi(this.client);
    this.products = new ProductsApi(this.client);
    this.users = new UsersApi(this.client);
  }

  /** 更新认证 Token */
  setToken(token: string): void {
    this.client.setToken(token);
  }

  /** 更新 API Key */
  setApiKey(apiKey: string): void {
    this.client.setApiKey(apiKey);
  }
}
