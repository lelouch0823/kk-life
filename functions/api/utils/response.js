/**
 * @fileoverview 响应处理工具函数
 */

/**
 * 返回 JSON 响应
 * @param {any} data - 响应数据
 * @param {number} [status=200] - HTTP 状态码
 * @param {object} [headers={}] - 额外响应头
 * @returns {Response}
 */
export function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': 'private, no-store, max-age=0',
      ...headers,
    },
  });
}

/**
 * 成功响应封装
 * @param {any} data - 数据内容
 * @param {string} [message] - 可选消息
 * @returns {Response}
 */
export function success(data, message = 'Success', status = 200, headers = {}) {
  return jsonResponse(
    {
      success: true,
      message,
      data,
    },
    status,
    headers
  );
}

/**
 * 标准分页列表响应（纯 JSON 对象，供 Hono c.json() 使用）
 * @param {Array} data - 列表数据
 * @param {object} pagination - 分页信息 { page, limit, total, totalPages? }
 * @param {object} [extra={}] - 额外字段
 * @returns {object}
 */
export function paginatedList(data, pagination, extra = {}) {
  return {
    success: true,
    data,
    pagination: {
      page: pagination.page,
      limit: pagination.limit,
      total: pagination.total,
      totalPages: pagination.totalPages ?? Math.ceil(pagination.total / pagination.limit),
    },
    ...extra,
  };
}

/**
 * 无分页列表响应（纯 JSON 对象，供 Hono c.json() 使用）
 * @param {Array} data - 列表数据
 * @param {object} [extra={}] - 额外字段
 * @returns {object}
 */
export function list(data, extra = {}) {
  return { success: true, data, ...extra };
}

/**
 * 错误响应封装
 * @param {string} message - 错误信息
 * @param {number} [status=400] - 状态码
 * @returns {Response}
 */
export function error(message, status = 400) {
  return jsonResponse(
    {
      success: false,
      error: message,
    },
    status
  );
}
