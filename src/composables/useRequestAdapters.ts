import { request } from '@/utils/http-core';
import { useAuth } from '@/composables/useAuth';

export interface RequestAdapterOptions extends Omit<RequestInit, 'headers'> {
  headers?: HeadersInit;
  timeout?: number;
  token?: string;
}

export function useRequestAdapters() {
  const { authFetch } = useAuth();

  /**
   * 受保护管理端请求适配器：统一收敛至 useAuth().authFetch，
   * 共享 401 状态清空、全局会话清理、logout 联动中止与 Headers 实例安全合并。
   */
  const requestAuth = (url: string, options: RequestAdapterOptions = {}) => {
    const { token: _unusedToken, ...rest } = options;
    return authFetch(url, rest);
  };

  /**
   * 公开接口请求适配器：不注入认证凭据，享有 http-core 默认超时保护
   */
  const requestPublic = (url: string, options: RequestAdapterOptions = {}) => {
    const { token: _unusedToken, ...rest } = options;
    return request(url, rest);
  };

  /**
   * 销售端请求适配器：不耦合管理员 401 清理，使用 Headers 安全合并请求头
   */
  const requestSales = (url: string, options: RequestAdapterOptions = {}) => {
    const { token = '', headers: inputHeaders, ...rest } = options;
    const headers = new Headers(inputHeaders);
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    return request(url, {
      ...rest,
      headers,
    });
  };

  return {
    requestAuth,
    requestPublic,
    requestSales,
  };
}
