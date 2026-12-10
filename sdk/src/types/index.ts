// 自动生成的类型定义 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

/** POST /v1/auth/login 请求体 */
export interface CreateLoginRequest {
  username: string;
  password: string;
  turnstileToken?: string;
}

/** POST /v1/auth/token 请求体 */
export interface CreateTokenRequest {
  username: string;
  password: string;
  expiresIn?: number;
  turnstileToken?: string;
}

/** GET /manage/files 查询参数 */
export interface ListFilesQuery {
  page?: number;
  limit?: number;
  sort?: 'created_at' | 'name' | 'size' | 'updated_at';
  order?: 'asc' | 'desc';
  folderId?: string;
  search?: string;
  type?: 'image' | 'video' | 'document' | 'other' | 'all';
  isPublic?: boolean;
}

/** POST /manage/files 请求体 */
export interface CreateFileRequest {
  name: string;
  folderId: string;
  isPublic?: boolean;
  tags?: string[];
  description?: string;
}

/** POST /manage/files/batch 请求体 */
export interface CreateBatchRequest {
  ids: string[];
  action?: 'delete' | 'move' | 'copy' | 'updateVisibility';
}

/** POST /manage/files/move 请求体 */
export interface CreateMoveRequest {
  ids: string[];
  targetFolderId: string;
}

/** PATCH /manage/files/{id} 请求体 */
export interface UpdateFileRequest {
  name?: string;
  folderId: string;
  isPublic?: boolean;
  tags?: string[];
  description?: string;
}

/** GET /manage/folders 查询参数 */
export interface ListFoldersQuery {
  page?: number;
  limit?: number;
  parentId?: string;
  search?: string;
  includeFiles?: boolean;
  recursive?: boolean;
}

/** POST /manage/folders 请求体 */
export interface CreateFolderRequest {
  name: string;
  parentId: string;
  description?: string;
  isPublic?: boolean;
  password: string;
}

/** PATCH /manage/folders/{id} 请求体 */
export interface UpdateFolderRequest {
  name?: string;
  parentId: string;
  description?: string;
  isPublic?: boolean;
  password: string;
  shareExpiresAt: number;
  shareToken?: unknown;
}

/** POST /manage/orders 请求体 */
export interface CreateOrderRequest {
  salespersonId: string;
  name?: string;
  productName?: string;
  brand?: string;
  category?: string;
  series?: string;
  sku?: string;
  size?: string;
  color?: string;
  material?: string;
  remark?: string;
  deadline?: string;
  quantity?: number;
  productId?: string;
  variantId?: string;
  customerId?: string;
  status?: string;
  fileIds?: string[];
  lines?: {
    name?: string;
    productName?: string;
    brand?: string;
    category?: string;
    series?: string;
    sku?: string;
    size?: string;
    color?: string;
    material?: string;
    remark?: string;
    deadline?: string;
    quantity?: number;
    productId?: string;
    variantId?: string;
    unitPrice?: number;
  }[];
}

/** PATCH /manage/orders/{id} 请求体 */
export interface UpdateOrderRequest {
  updates?: Record<string, unknown>;
  reason?: string;
  fileIds?: string[];
  productId?: string;
  variantId?: string;
  unitPrice?: number;
  force?: boolean;
  expectedUpdatedAt?: number;
}

/** PATCH /manage/orders/{id}/status 请求体 */
export interface UpdateStatuRequest {
  status: string;
  note?: string;
  force?: boolean;
}

/** POST /manage/orders/{id}/comment 请求体 */
export interface CreateCommentRequest {
  comment: string;
}

/** POST /manage/products 请求体 */
export interface CreateProductRequest {
  name: string;
  spu?: unknown;
  slug?: string;
  category?: string;
  brand?: string;
  series?: string;
  currency?: string;
  description?: string;
  images?: string[];
  specifications?: Record<string, unknown>;
  options?: unknown[];
  variants: {
    id?: string;
    sku?: string;
    price: number;
    cost_price: number;
    stock_quantity?: number;
    alert_threshold?: number;
    status?: 'active' | 'archived';
    options_values?: Record<string, string>;
    image_id?: string;
    images?: {
      image_id: string;
      is_primary?: unknown;
    }[];
    barcode?: string;
    supplier_sku?: string;
    upstream_codes?: {
      id?: string;
      system_code: string;
      supplier_code?: string;
      supplier_name?: string;
      year?: unknown;
      currency?: string;
      purchase_price?: number;
      standard_price?: number;
      is_primary?: unknown;
      sort_order?: number;
      status?: 'active' | 'archived';
      remark?: string;
    }[];
  }[];
  dimensions?: {
    id?: string;
    name: string;
    status?: 'active' | 'archived';
    sort_order?: number;
    values?: unknown[];
  }[];
}

/** PATCH /manage/products/{id} 请求体 */
export interface UpdateProductRequest {
  name?: string;
  spu?: unknown;
  slug?: string;
  category?: string;
  brand?: string;
  series?: string;
  currency?: string;
  description?: string;
  images?: string[];
  specifications?: Record<string, unknown>;
  options?: unknown[];
  variants?: {
    id?: string;
    sku?: string;
    price: number;
    cost_price: number;
    stock_quantity?: number;
    alert_threshold?: number;
    status?: 'active' | 'archived';
    options_values?: Record<string, string>;
    image_id?: string;
    images?: {
      image_id: string;
      is_primary?: unknown;
    }[];
    barcode?: string;
    supplier_sku?: string;
    upstream_codes?: {
      id?: string;
      system_code: string;
      supplier_code?: string;
      supplier_name?: string;
      year?: unknown;
      currency?: string;
      purchase_price?: number;
      standard_price?: number;
      is_primary?: unknown;
      sort_order?: number;
      status?: 'active' | 'archived';
      remark?: string;
    }[];
  }[];
  dimensions?: {
    id?: string;
    name: string;
    status?: 'active' | 'archived';
    sort_order?: number;
    values?: unknown[];
  }[];
}

/** POST /manage/user 请求体 */
export interface CreateUserRequest {
  username: string;
  password: string;
  name: string;
  email?: string;
  role?: 'admin' | 'manager' | 'sales' | 'viewer' | 'auditor' | 'user';
  permissions?: string[];
}

/** PATCH /manage/user/{id} 请求体 */
export interface UpdateUserRequest {
  name?: string;
  email?: string;
  password?: string;
  role?: 'admin' | 'manager' | 'sales' | 'viewer' | 'auditor' | 'user';
  permissions?: string[];
}
