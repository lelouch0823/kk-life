/**
 * API 文档自动生成路由
 * 基于现有 Zod Schema 生成 OpenAPI 3.0 规范（与 app.js 真实挂载路由对齐）
 */

import { Hono } from 'hono';
import { zodSchemaToOpenAPI } from '../../utils/zod-to-openapi.js';
import { isRemoteProtectedEnv } from '../../../../api/utils/secret-guard.js';

// 导入真实业务 Schema
import {
  CreateFileSchema,
  UpdateFileSchema,
  FileQuerySchema,
  BatchFileSchema,
  MoveFileSchema,
} from '../../schemas/file.js';
import {
  CreateFolderSchema,
  UpdateFolderSchema,
  FolderQuerySchema,
} from '../../schemas/folder.js';
import {
  CreateAdminOrderSchema,
  UpdateAdminOrderSchema,
  UpdateOrderStatusSchema,
  BatchCreateOrderSchema,
  AddOrderCommentSchema,
} from '../../schemas/order.js';
import {
  CreateProductSchema,
  UpdateProductSchema,
  UpdateProductStatusSchema,
} from '../../schemas/product.js';
import { LoginSchema, TokenSchema } from '../../schemas/user.js';
import { CreateMemberSchema, UpdateMemberSchema } from '../../schemas/member.js';
import { CreateCustomerSchema, UpdateCustomerSchema } from '../../schemas/customer.js';
import { CreateStoreSchema, UpdateStoreSchema } from '../../schemas/store.js';

const app = new Hono();

/**
 * 构建 OpenAPI 3.0 规范（导出以便契约测试验证路径与 app.js 挂载一致）
 */
export function buildOpenAPISpec() {
  return {
    openapi: '3.0.3',
    info: {
      title: 'kk-life 管理系统 API',
      description: '全栈 Cloudflare 原生业务管理平台 - 商品库存、采购订单、客户管理、门店运营与文件空间',
      version: '2.0.0',
      contact: { name: 'kk-life Team' },
    },
    servers: [{ url: '/api', description: '当前服务器' }],
    tags: [
      { name: '认证', description: '用户认证、会话刷新与退出' },
      { name: '成员管理', description: '统一成员、角色分配与门店作用域管理' },
      { name: '门店管理', description: '门店 CRUD 与门店库存管理' },
      { name: '客户管理', description: '客户主档、标签、沟通记录与导入导出' },
      { name: '文件管理', description: '文件上传、查询与批量管理' },
      { name: '文件夹管理', description: '文件夹 CRUD 与分享管理' },
      { name: '订单管理', description: '订单创建、更新、行级履约与状态流转' },
      { name: '商品管理', description: '商品与变体管理' },
    ],
    paths: {
      '/v1/auth/login': {
        post: {
          tags: ['认证'],
          summary: '统一登录',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(LoginSchema) } },
          },
          responses: {
            200: { description: '登录成功，下发 HttpOnly 会话 Cookie' },
            401: { description: '用户名或密码错误' },
          },
        },
      },
      '/v1/auth/refresh': {
        post: {
          tags: ['认证'],
          summary: '刷新访问令牌（支持短并发宽限窗）',
          responses: {
            200: { description: '刷新成功' },
            401: { description: '刷新令牌无效或已过期' },
            409: { description: '同源并发刷新冲突（可安全重试）' },
          },
        },
      },
      '/v1/auth/logout': {
        post: {
          tags: ['认证'],
          summary: '退出当前会话',
          responses: { 200: { description: '已退出' } },
        },
      },
      '/v1/auth/me': {
        get: {
          tags: ['认证'],
          summary: '获取当前登录用户信息与权限视图',
          responses: { 200: { description: '当前用户信息' } },
        },
      },
      '/v1/auth/token': {
        post: {
          tags: ['认证'],
          summary: '签发受管 API Token（纳入会话设备列表）',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(TokenSchema) } },
          },
          responses: {
            200: { description: 'Token 生成成功' },
            401: { description: '认证失败' },
          },
        },
      },
      '/manage/user': {
        get: {
          tags: ['认证'],
          summary: '获取当前管理端用户上下文',
          responses: { 200: { description: '当前管理端用户信息' } },
        },
      },
      '/manage/members': {
        get: {
          tags: ['成员管理'],
          summary: '成员列表（按数据作用域过滤）',
          responses: { 200: { description: '成员列表' } },
        },
        post: {
          tags: ['成员管理'],
          summary: '创建成员与角色分配',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(CreateMemberSchema) } },
          },
          responses: { 201: { description: '创建成功' } },
        },
      },
      '/manage/members/{id}': {
        get: {
          tags: ['成员管理'],
          summary: '成员详情',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '成员详情' } },
        },
        patch: {
          tags: ['成员管理'],
          summary: '更新成员信息与角色分配',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: { 'application/json': { schema: zodSchemaToOpenAPI(UpdateMemberSchema) } },
          },
          responses: { 200: { description: '更新成功' } },
        },
        delete: {
          tags: ['成员管理'],
          summary: '删除成员并原子吊销全端凭证',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '删除成功' } },
        },
      },
      '/manage/stores': {
        get: {
          tags: ['门店管理'],
          summary: '门店列表',
          responses: { 200: { description: '门店列表' } },
        },
        post: {
          tags: ['门店管理'],
          summary: '创建门店',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(CreateStoreSchema) } },
          },
          responses: { 201: { description: '创建成功' } },
        },
      },
      '/manage/stores/{id}': {
        get: {
          tags: ['门店管理'],
          summary: '门店详情',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '门店详情' } },
        },
        patch: {
          tags: ['门店管理'],
          summary: '更新门店',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: { 'application/json': { schema: zodSchemaToOpenAPI(UpdateStoreSchema) } },
          },
          responses: { 200: { description: '更新成功' } },
        },
        delete: {
          tags: ['门店管理'],
          summary: '删除门店',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '删除成功' } },
        },
      },
      '/manage/customers': {
        get: {
          tags: ['客户管理'],
          summary: '客户列表（含门店隔离 RFM 分段）',
          responses: { 200: { description: '客户列表' } },
        },
        post: {
          tags: ['客户管理'],
          summary: '创建客户',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(CreateCustomerSchema) } },
          },
          responses: { 200: { description: '创建成功' } },
        },
      },
      '/manage/customers/{id}': {
        get: {
          tags: ['客户管理'],
          summary: '客户详情',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '客户详情' } },
        },
        put: {
          tags: ['客户管理'],
          summary: '更新客户',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: { 'application/json': { schema: zodSchemaToOpenAPI(UpdateCustomerSchema) } },
          },
          responses: { 200: { description: '更新成功' } },
        },
        delete: {
          tags: ['客户管理'],
          summary: '删除客户',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '删除成功' } },
        },
      },
      '/manage/files': {
        get: {
          tags: ['文件管理'],
          summary: '文件列表',
          parameters: objectToQueryParams(FileQuerySchema),
          responses: { 200: { description: '文件列表' } },
        },
        post: {
          tags: ['文件管理'],
          summary: '创建文件记录',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(CreateFileSchema) } },
          },
          responses: { 201: { description: '创建成功' } },
        },
      },
      '/manage/files/batch/delete': {
        post: {
          tags: ['文件管理'],
          summary: '批量删除文件',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(BatchFileSchema) } },
          },
          responses: { 200: { description: '批量删除完成' } },
        },
      },
      '/manage/files/batch/move': {
        post: {
          tags: ['文件管理'],
          summary: '批量移动文件',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(MoveFileSchema) } },
          },
          responses: { 200: { description: '移动完成' } },
        },
      },
      '/manage/files/{id}': {
        get: {
          tags: ['文件管理'],
          summary: '文件详情',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '文件详情' } },
        },
        put: {
          tags: ['文件管理'],
          summary: '更新文件',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: { 'application/json': { schema: zodSchemaToOpenAPI(UpdateFileSchema) } },
          },
          responses: { 200: { description: '更新成功' } },
        },
        delete: {
          tags: ['文件管理'],
          summary: '删除文件',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '删除成功' } },
        },
      },
      '/manage/folders': {
        get: {
          tags: ['文件夹管理'],
          summary: '文件夹列表',
          parameters: objectToQueryParams(FolderQuerySchema),
          responses: { 200: { description: '文件夹列表' } },
        },
        post: {
          tags: ['文件夹管理'],
          summary: '创建文件夹',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(CreateFolderSchema) } },
          },
          responses: { 201: { description: '创建成功' } },
        },
      },
      '/manage/folders/{id}': {
        get: {
          tags: ['文件夹管理'],
          summary: '文件夹详情',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '文件夹详情' } },
        },
        put: {
          tags: ['文件夹管理'],
          summary: '更新文件夹',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: { 'application/json': { schema: zodSchemaToOpenAPI(UpdateFolderSchema) } },
          },
          responses: { 200: { description: '更新成功' } },
        },
        delete: {
          tags: ['文件夹管理'],
          summary: '删除文件夹',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '删除成功' } },
        },
      },
      '/manage/orders': {
        get: {
          tags: ['订单管理'],
          summary: '订单列表',
          responses: { 200: { description: '订单列表' } },
        },
        post: {
          tags: ['订单管理'],
          summary: '创建订单',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(CreateAdminOrderSchema) } },
          },
          responses: { 201: { description: '创建成功' } },
        },
      },
      '/manage/orders/{id}': {
        patch: {
          tags: ['订单管理'],
          summary: '更新订单',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: { 'application/json': { schema: zodSchemaToOpenAPI(UpdateAdminOrderSchema) } },
          },
          responses: { 200: { description: '更新成功' } },
        },
      },
      '/manage/orders/{id}/status': {
        patch: {
          tags: ['订单管理'],
          summary: '更新订单状态',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: zodSchemaToOpenAPI(UpdateOrderStatusSchema) },
            },
          },
          responses: { 200: { description: '状态更新成功' } },
        },
      },
      '/manage/orders/{id}/comment': {
        post: {
          tags: ['订单管理'],
          summary: '添加订单评论',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(AddOrderCommentSchema) } },
          },
          responses: { 200: { description: '评论添加成功' } },
        },
      },
      '/manage/orders/batch': {
        post: {
          tags: ['订单管理'],
          summary: '批量订单操作',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(BatchCreateOrderSchema) } },
          },
          responses: { 200: { description: '批量操作完成' } },
        },
      },
      '/manage/products': {
        get: {
          tags: ['商品管理'],
          summary: '商品列表',
          responses: { 200: { description: '商品列表' } },
        },
        post: {
          tags: ['商品管理'],
          summary: '创建商品',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: zodSchemaToOpenAPI(CreateProductSchema) } },
          },
          responses: { 201: { description: '创建成功' } },
        },
      },
      '/manage/products/{id}': {
        patch: {
          tags: ['商品管理'],
          summary: '更新商品',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: { 'application/json': { schema: zodSchemaToOpenAPI(UpdateProductSchema) } },
          },
          responses: { 200: { description: '更新成功' } },
        },
      },
      '/manage/products/{id}/status': {
        patch: {
          tags: ['商品管理'],
          summary: '更新商品状态',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: zodSchemaToOpenAPI(UpdateProductStatusSchema) },
            },
          },
          responses: { 200: { description: '状态更新成功' } },
        },
      },
    },
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
        ApiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
        },
      },
    },
    security: [{ BearerAuth: [] }, { ApiKeyAuth: [] }],
  };
}

/**
 * 将 ZodObject 的可选字段转为 query parameters
 */
function objectToQueryParams(schema) {
  const shape =
    schema?.shape && typeof schema.shape === 'object'
      ? schema.shape
      : typeof schema?._def?.shape === 'function'
        ? schema._def.shape()
        : null;
  if (!shape) return [];

  return Object.entries(shape).map(([key, value]) => {
    const def = value?.def || value?._zod?.def || value?._def;
    const typeName = def?.type || def?.typeName;
    const isOpt =
      typeName === 'optional' ||
      typeName === 'default' ||
      typeName === 'ZodOptional' ||
      typeName === 'ZodDefault';
    const inner = isOpt && def?.innerType ? def.innerType : value;
    const converted = zodSchemaToOpenAPI(inner);

    return {
      name: key,
      in: 'query',
      required: !isOpt,
      schema: converted,
    };
  });
}

const SWAGGER_UI_VERSION = '5.17.14';
const SWAGGER_UI_CSS_SRI =
  'sha384-wxLW6kwyHktdDGr6Pv1zgm/VGJh99lfUbzSn6HNHBENZlCN7W602k9VkGdxuFvPn';
const SWAGGER_UI_JS_SRI =
  'sha384-wmyclcVGX/WhUkdkATwhaK1X1JtiNrr2EoYJ+diV3vj4v6OC5yCeSu+yW13SYJep';

function isApiDocsDisabledInEnv(env = {}) {
  return (
    isRemoteProtectedEnv(env) &&
    String(env?.ENABLE_PUBLIC_API_DOCS || '')
      .trim()
      .toLowerCase() !== 'true'
  );
}

// 生产/预览环境默认关闭公开 API 文档（需显式配置 ENABLE_PUBLIC_API_DOCS="true" 开启）
app.use('*', async (c, next) => {
  if (isApiDocsDisabledInEnv(c.env)) {
    return c.json({ success: false, error: 'Not Found' }, 404);
  }
  await next();
});

// OpenAPI JSON 端点
app.get('/openapi.json', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(buildOpenAPISpec());
});

// Swagger UI 页面（锁定精确版本并启用 SRI 校验）
app.get('/', (c) => {
  c.header('Cache-Control', 'no-store');
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>kk-life API 文档</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@${SWAGGER_UI_VERSION}/swagger-ui.css" integrity="${SWAGGER_UI_CSS_SRI}" crossorigin="anonymous" referrerpolicy="no-referrer">
  <style>
    body { margin: 0; padding: 0; }
    .topbar { display: none; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@${SWAGGER_UI_VERSION}/swagger-ui-bundle.js" integrity="${SWAGGER_UI_JS_SRI}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
  <script>
    SwaggerUIBundle({
      url: '/api/v1/api-docs/openapi.json',
      dom_id: '#swagger-ui',
      presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
      layout: 'BaseLayout',
      deepLinking: true,
    });
  </script>
</body>
</html>`;

  return c.html(html);
});

export default app;
