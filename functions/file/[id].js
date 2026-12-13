/**
 * @fileoverview 文件访问处理入口（委托 FileDeliveryService 单一真源）
 * @module file/[id]
 */

import { handleFileDeliveryRequest } from '../services/FileDeliveryService.js';

export async function onRequest(context) {
  return handleFileDeliveryRequest(context);
}
