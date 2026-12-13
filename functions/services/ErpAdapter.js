/**
 * ERP 适配器抽象层（INV-05 安全与协议加固）
 * 提供统一接口对接不同 ERP 系统（当前生产已实现 generic REST 适配器，未实现适配器/认证方式 fail-closed 501）
 *
 * @module services/ErpAdapter
 */
import { cancelResponseBodySafely, safeExternalFetch } from '../lib/net/safe-fetch.js';
import { AppError, BadRequestError } from '../lib/hono/errors.js';

const MAX_ERP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_SNIPPET_BYTES = 1024;

/**
 * UTF-8 安全的 Base64 编码（替代直接 btoa，防止中文/非 Latin1 Basic 凭据触发 InvalidCharacterError）
 */
export function encodeUtf8Base64(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * 校验并编码外部 ERP 实体 ID 路径段，杜绝 `../` 路径穿越或 `?` 查询注入
 */
function encodeErpIdSegment(erpId) {
  const normalized = String(erpId ?? '').trim();
  if (!normalized) {
    throw new BadRequestError('ERP 实体 ID 不能为空');
  }
  return encodeURIComponent(normalized);
}

/**
 * 提取并强制校验上游返回的非空 ERP 实体 ID，防止空串污染唯一映射表
 */
function extractRequiredErpId(data, fallbackErpId = null) {
  const candidate = data?.id ?? data?.erp_id ?? fallbackErpId ?? '';
  const resolved = String(candidate).trim();
  if (!resolved) {
    throw new AppError('ERP 上游响应缺少有效的实体 ID（id / erp_id）', 502, 'ERP_UPSTREAM_MISSING_ID');
  }
  return resolved;
}

/**
 * 仅读取上游错误响应的前 1KB 供内部日志诊断，并立即取消剩余流防止耗尽 Workers 连接池
 */
async function readBoundedErrorSnippet(response, maxBytes = MAX_ERROR_SNIPPET_BYTES) {
  try {
    if (response?.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          const remaining = maxBytes - total;
          chunks.push(value.byteLength > remaining ? value.slice(0, remaining) : value);
          total += Math.min(value.byteLength, remaining);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(merged);
    }
    const text = await response?.text?.().catch(() => '');
    return String(text || '').slice(0, maxBytes);
  } catch {
    return '';
  } finally {
    await cancelResponseBodySafely(response);
  }
}

/**
 * ERP 适配器基类
 */
export class BaseErpAdapter {
  constructor(connection) {
    this.connection = connection;
    this.baseUrl = connection.baseUrl;
    this.credentials = connection.credentials || {};
    this.config = connection.config || {};
  }

  get name() {
    return this.constructor.name;
  }

  async testConnection() {
    throw new AppError('testConnection() not implemented', 501, 'NOT_IMPLEMENTED');
  }

  async pushProduct(_product) {
    throw new AppError('pushProduct() not implemented', 501, 'NOT_IMPLEMENTED');
  }

  async pullProduct(_erpId) {
    throw new AppError('pullProduct() not implemented', 501, 'NOT_IMPLEMENTED');
  }

  async pushCustomer(_customer) {
    throw new AppError('pushCustomer() not implemented', 501, 'NOT_IMPLEMENTED');
  }

  async pullCustomer(_erpId) {
    throw new AppError('pullCustomer() not implemented', 501, 'NOT_IMPLEMENTED');
  }

  async pushOrder(_order) {
    throw new AppError('pushOrder() not implemented', 501, 'NOT_IMPLEMENTED');
  }

  async pullOrder(_erpId) {
    throw new AppError('pullOrder() not implemented', 501, 'NOT_IMPLEMENTED');
  }

  async listRemote(_entityType, _opts = {}) {
    throw new AppError('listRemote() not implemented', 501, 'NOT_IMPLEMENTED');
  }
}

/**
 * 通用 REST 适配器（适用于标准 RESTful API 的 ERP 系统）
 */
export class GenericRestAdapter extends BaseErpAdapter {
  async _request(method, path, body = null) {
    const base = String(this.baseUrl || '').replace(/\/+$/, '');
    const url = `${base}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      ...this._buildAuthHeaders(),
    };

    const resp = await safeExternalFetch(url, {
      method,
      headers,
      ...(body !== null && body !== undefined ? { body: JSON.stringify(body) } : {}),
      timeoutMs: Number(this.config.requestTimeoutMs) || 10000,
      maxResponseBytes: MAX_ERP_RESPONSE_BYTES,
      rejectRedirect: true,
    });

    if (!resp.ok) {
      const snippet = await readBoundedErrorSnippet(resp);
      console.error('[ErpAdapter] upstream non-2xx response:', {
        method,
        path,
        status: resp.status,
        snippet,
      });
      throw new AppError(`ERP 上游接口返回异常状态码 (${resp.status})`, 502, 'ERP_UPSTREAM_ERROR');
    }

    try {
      const data = await resp.json();
      return data ?? {};
    } catch {
      await cancelResponseBodySafely(resp);
      throw new AppError('ERP 上游返回了无效的 JSON 响应', 502, 'ERP_UPSTREAM_INVALID_JSON');
    }
  }

  _buildAuthHeaders() {
    const { authType = 'api_key', credentials = {} } = this.connection || {};
    if (authType === 'api_key') {
      return { Authorization: `Bearer ${credentials.apiKey || credentials.api_key || ''}` };
    }
    if (authType === 'basic') {
      const encoded = encodeUtf8Base64(`${credentials.username || ''}:${credentials.password || ''}`);
      return { Authorization: `Basic ${encoded}` };
    }
    if (authType === 'oauth2') {
      throw new AppError(
        'ERP OAuth2 认证方式尚未实现，请改用 api_key 或 basic',
        501,
        'ERP_AUTH_NOT_IMPLEMENTED'
      );
    }
    throw new BadRequestError(`不支持的 ERP 认证方式: ${authType}`);
  }

  _entityEndpoints(entityType) {
    const map = {
      product: {
        list: '/api/products',
        get: '/api/products',
        create: '/api/products',
        update: '/api/products',
      },
      customer: {
        list: '/api/customers',
        get: '/api/customers',
        create: '/api/customers',
        update: '/api/customers',
      },
      order: {
        list: '/api/orders',
        get: '/api/orders',
        create: '/api/orders',
        update: '/api/orders',
      },
    };
    return map[entityType] || map.product;
  }

  async testConnection() {
    try {
      const endpoints = this._entityEndpoints('product');
      await this._request('GET', `${endpoints.list}?limit=1`);
      return { success: true, message: '连接成功' };
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 501) {
        throw err;
      }
      const safeMessage =
        err instanceof AppError ? err.message : 'ERP 连接测试失败，请检查地址与网络连通性';
      return { success: false, message: safeMessage };
    }
  }

  async pushProduct(product, { erpId = null } = {}) {
    const endpoints = this._entityEndpoints('product');
    const payload = this._mapProductToErp(product);
    const data = erpId
      ? await this._request('PUT', `${endpoints.update}/${encodeErpIdSegment(erpId)}`, payload)
      : await this._request('POST', endpoints.create, payload);
    return {
      erpId: extractRequiredErpId(data, erpId),
      erpCode: data.code || data.erp_code,
      data,
    };
  }

  async pullProduct(erpId) {
    const endpoints = this._entityEndpoints('product');
    return this._request('GET', `${endpoints.get}/${encodeErpIdSegment(erpId)}`);
  }

  async pushCustomer(customer, { erpId = null } = {}) {
    const endpoints = this._entityEndpoints('customer');
    const payload = this._mapCustomerToErp(customer);
    const data = erpId
      ? await this._request('PUT', `${endpoints.update}/${encodeErpIdSegment(erpId)}`, payload)
      : await this._request('POST', endpoints.create, payload);
    return {
      erpId: extractRequiredErpId(data, erpId),
      erpCode: data.code || data.erp_code,
      data,
    };
  }

  async pullCustomer(erpId) {
    const endpoints = this._entityEndpoints('customer');
    return this._request('GET', `${endpoints.get}/${encodeErpIdSegment(erpId)}`);
  }

  async pushOrder(order, { erpId = null } = {}) {
    const endpoints = this._entityEndpoints('order');
    const payload = this._mapOrderToErp(order);
    const data = erpId
      ? await this._request('PUT', `${endpoints.update}/${encodeErpIdSegment(erpId)}`, payload)
      : await this._request('POST', endpoints.create, payload);
    return {
      erpId: extractRequiredErpId(data, erpId),
      erpCode: data.code || data.erp_code,
      data,
    };
  }

  async listRemote(entityType, { since, limit = 50, page = 1 } = {}) {
    const endpoints = this._entityEndpoints(entityType);
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    let query = `?limit=${safeLimit}&page=${safePage}`;
    if (since) query += `&updated_after=${encodeURIComponent(since)}`;
    const data = await this._request('GET', `${endpoints.list}${query}`);
    const items = Array.isArray(data) ? data : data.items || data.data || [];
    return { items, hasMore: items.length >= safeLimit };
  }

  _mapProductToErp(product) {
    return {
      name: product.name,
      code: product.id,
      price: product.price,
      category: product.category,
      status: product.status,
      description: product.description,
    };
  }

  _mapCustomerToErp(customer) {
    return {
      name: customer.name,
      code: customer.id,
      phone: customer.phone,
      email: customer.email,
      address: customer.address,
    };
  }

  _mapOrderToErp(order) {
    return {
      order_no: order.orderNo || order.id,
      customer_code: order.customerId,
      total_amount: order.totalAmount,
      status: order.status,
      items: order.items || [],
    };
  }
}

/**
 * 适配器工厂（INV-05：严格 fail-closed，未实现的适配器类型抛 501 而非静默降级）
 */
export class ErpAdapterFactory {
  static ADAPTERS = {
    generic: GenericRestAdapter,
  };

  static register(type, AdapterClass) {
    ErpAdapterFactory.ADAPTERS[type] = AdapterClass;
  }

  static create(connection) {
    const adapterType = String(connection?.adapterType || '').trim();
    const AdapterClass = ErpAdapterFactory.ADAPTERS[adapterType];
    if (!AdapterClass) {
      throw new AppError(
        `ERP 适配器 "${adapterType || 'unknown'}" 尚未实现，当前仅支持 generic`,
        501,
        'ERP_ADAPTER_NOT_IMPLEMENTED'
      );
    }
    return new AdapterClass(connection);
  }
}
