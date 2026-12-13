/**
 * 微信 API 服务
 * 封装微信 jscode2session 调用，统一走 safeExternalFetch + 精确业务/上游错误映射（CORE-02 / CORE-17）
 */

import { safeExternalFetch, cancelResponseBodySafely } from '../lib/net/safe-fetch.js';
import { AppError, BadRequestError, UnauthorizedError } from '../lib/hono/errors.js';

const WECHAT_CLIENT_ERROR_CODES = new Set([
  40029, // invalid code
  40163, // code been used
  40013, // invalid appid
  40125, // invalid appsecret
]);

const WECHAT_FORBIDDEN_ERROR_CODES = new Set([
  40226, // high risk user
  45011, // api minute-quota reach limit
]);

/**
 * 通过微信 code 换取 openid
 * @param {{ WECHAT_APPID?: string, WECHAT_SECRET?: string }} env
 * @param {string} code - 微信登录 code
 * @returns {Promise<{ openid: string, session_key: string, unionid?: string }>}
 * @throws {AppError} 微信未配置、授权码无效或上游服务不可用
 */
export async function getWeChatOpenid(env, code) {
  if (!env?.WECHAT_APPID || !env?.WECHAT_SECRET) {
    throw new AppError('微信登录未配置', 503, 'WECHAT_NOT_CONFIGURED');
  }

  const normalizedCode = String(code || '').trim();
  if (!normalizedCode) {
    throw new BadRequestError('微信授权码不能为空');
  }

  const wxParams = new URLSearchParams({
    appid: env.WECHAT_APPID,
    secret: env.WECHAT_SECRET,
    js_code: normalizedCode,
    grant_type: 'authorization_code',
  });
  const wxUrl = `https://api.weixin.qq.com/sns/jscode2session?${wxParams}`;

  let wxRes;
  try {
    wxRes = await safeExternalFetch(wxUrl, {
      method: 'GET',
      allowHttp: false,
      rejectRedirect: true,
      timeoutMs: 10000,
    });
  } catch (err) {
    console.error('[WeChat] Network/upstream error:', err?.name || 'Error');
    throw new AppError('微信服务暂不可用，请稍后重试', 502, 'UPSTREAM_ERROR');
  }

  if (wxRes.ok === false) {
    await cancelResponseBodySafely(wxRes);
    console.error('[WeChat] Non-OK HTTP status:', wxRes.status);
    throw new AppError('微信服务暂不可用，请稍后重试', 502, 'UPSTREAM_ERROR');
  }

  let wxData;
  try {
    wxData = await wxRes.json();
  } catch {
    throw new AppError('微信服务响应异常，请稍后重试', 502, 'UPSTREAM_ERROR');
  }

  if (wxData?.errcode) {
    const errcode = Number(wxData.errcode);
    console.error('[WeChat] API error:', errcode, wxData.errmsg);
    if (errcode === 40029 || errcode === 40163) {
      throw new UnauthorizedError('微信授权码无效或已过期，请重新登录');
    }
    if (WECHAT_CLIENT_ERROR_CODES.has(errcode)) {
      throw new BadRequestError('微信登录参数校验失败，请重试');
    }
    if (WECHAT_FORBIDDEN_ERROR_CODES.has(errcode)) {
      throw new AppError('微信登录受限，请稍后再试', 429, 'WECHAT_RATE_LIMITED');
    }
    throw new AppError('微信登录失败，请稍后重试', 502, 'UPSTREAM_ERROR');
  }

  return wxData;
}
