/**
 * 后端 API 统一消息常量
 * 包含错误提示、成功反馈及权限文案
 */

export const MSG = {
  // 认证与权限
  AUTH: {
    REQUIRED: '请先登录以访问此资源',
    EXPIRED: '登录已过期，请重新登录',
    FORBIDDEN: '权限不足',
    INVALID_CREDENTIALS: '用户名或密码错误',
    ACCOUNT_LOCKED: '登录失败次数过多，账户已被临时锁定，请 {time} 后重试',
    VERIFY_FAILED: '人机验证失败',
    VERIFY_SKIPPED: '验证已跳过',
    VERIFY_SUCCESS: '验证通过',
    VERIFY_ERROR: '验证服务错误',
    MISSING_TOKEN: '缺少验证令牌',
    INVALID_TOKEN: '无效的验证令牌',
    UNCONFIGURED: '认证未配置',
    USERNAME_EXISTS: '用户名已存在',
    CANNOT_DELETE_SELF: '不能删除自己的账户',
    LOGIN_SUCCESS: '登录成功',
    API_KEY_REQUIRED: '需要提供 API Key',
    API_KEY_INVALID: '无效的 API Key',
    API_KEY_EXPIRED: 'API Key 已过期',
    API_KEY_DISABLED: 'API Key 已被禁用',
    JWT_REQUIRED: '需要提供 JWT 令牌',
    JWT_SECRET_MISSING: '未配置 JWT Secret',
    JWT_INVALID: '无效的令牌签名',
    JWT_EXPIRED: '令牌已过期',
    JWT_FAILED: '令牌验证失败',
  },

  // 资源状态
  FILE: {
    NOT_FOUND: '文件不存在',
    ALREADY_EXISTS: '文件已存在',
    RENAME_SUCCESS: '文件已重命名',
    DELETE_SUCCESS: '文件已删除',
    BATCH_DELETE_SUCCESS: '已删除 {count} 个文件',
    MOVE_SUCCESS: '已移动 {count} 个文件',
    UPDATE_SUCCESS: '文件已更新',
    NAME_REQUIRED: '文件名不能为空',
    NAME_TOO_LONG: '文件名过长',
    SELECT_FILE: '请选择要上传的文件',
    INVALID_TYPE: '不支持该文件类型',
    DANGEROUS_TYPE: '出于安全考虑，禁止上传此类文件',
    SIZE_LIMIT: '文件大小超出上传限制',
    UPLOAD_SUCCESS: '上传成功',
    INSTANT_UPLOAD: '秒传成功',
    HASH_MATCH: '文件已存在，已秒传',
    NAME_CONFLICT: '当前目录下已存在同名文件',
  },

  FOLDER: {
    NOT_FOUND: '文件夹不存在',
    EMPTY_INVALID: '文件夹不为空，请先删除其中的文件和子文件夹',
    PARENT_NOT_FOUND: '父文件夹不存在',
    CREATE_SUCCESS: '文件夹创建成功',
    DELETE_SUCCESS: '文件夹已删除',
    ROOT_CANNOT_DELETE: '不能删除根文件夹',
    MOVE_TO_SELF: '不能将文件夹移动到自身',
    UPDATE_SUCCESS: '文件夹已更新',
    NAME_REQUIRED: '文件夹名不能为空',
    NAME_TOO_LONG: '文件夹名过长',
    NAME_CONFLICT: '当前目录下已存在同名文件夹',
  },

  ALBUM: {
    NOT_FOUND: '相册不存在',
    CREATE_SUCCESS: '创建相册成功',
    UPDATE_SUCCESS: '相册已更新',
    DELETE_SUCCESS: '相册已删除',
    ADD_FILES_SUCCESS: '已添加 {count} 个文件到相册',
    REMOVE_FILES_SUCCESS: '已从相册移除 {count} 个文件',
  },

  SPACE: {
    NOT_FOUND: '共享空间不存在',
    CREATE_SUCCESS: '创建共享空间成功',
    UPDATE_SUCCESS: '共享空间已更新',
    DELETE_SUCCESS: '共享空间已删除',
    ADD_FILES_SUCCESS: '已添加 {count} 个文件到空间',
    REMOVE_FILES_SUCCESS: '已从空间移除 {count} 个文件',
    PUBLIC_REQUIRED: '该空间未公开',
    PRIVATE: '该空间未公开分享',
    PASSWORD_REQUIRED: '该空间需要密码',
    LINK_INVALID: '空间不存在或链接已失效',
    LINK_EXPIRED: '分享链接已过期',
    EXPIRED: '分享链接已过期',
    PASSWORD_ERROR: '密码错误',
    NO_PASSWORD_REQUIRED: '此空间无需密码',
  },

  USER: {
    NOT_FOUND: '用户不存在',
    CREATE_SUCCESS: '创建用户成功',
    UPDATE_SUCCESS: '更新用户成功',
    DELETE_SUCCESS: '用户已删除',
    NAME_REQUIRED: '用户名不能为空',
    PASSWORD_REQUIRED: '密码不能为空',
    INVALID_CHARS: '用户名只能包含字母、数字和下划线',
  },

  WEBHOOK: {
    NOT_FOUND: 'Webhook 不存在',
    CREATE_SUCCESS: '创建 Webhook 成功',
    UPDATE_SUCCESS: '更新 Webhook 成功',
    DELETE_SUCCESS: 'Webhook 已删除',
  },

  // 销售人员管理
  SALESPERSON: {
    NOT_FOUND: '销售人员不存在',
    CREATE_SUCCESS: '销售人员创建成功',
    UPDATE_SUCCESS: '销售人员信息已更新',
    DELETE_SUCCESS: '销售人员已删除',
    TOKEN_RESET: '访问链接已重置',
    DISABLED: '该账户已被禁用',
    ENABLED: '该账户已启用',
    INVALID_PASSWORD: '密码错误',
    PASSWORD_REQUIRED: '请输入密码',
    NAME_REQUIRED: '销售姓名不能为空',
    TOKEN_CONFLICT: '访问令牌冲突，请重试',
    HAS_ORDERS: '该销售人员有关联订单，无法删除',
  },

  // 客户管理
  CUSTOMER: {
    CANNOT_DELETE_HAS_ORDERS: '无法删除：该客户有关联订单',
  },

  // 订单管理
  ORDER: {
    NOT_FOUND: '订单不存在',
    CREATE_SUCCESS: '预订申请提交成功',
    UPDATE_SUCCESS: '订单已更新',
    DELETE_SUCCESS: '订单已删除',
    STATUS_CHANGED: '订单状态已更新',
    STATUS_UNCHANGED: '状态未变更',
    REASON_REQUIRED: '为了便于追溯，请填写修改理由',
    COMMENT_ADDED: '留言已添加',
    ALREADY_READ: '已标记为已读',
    INVALID_STATUS: '无效的订单状态',
    NO_PERMISSION: '无权访问此订单',
    NAME_REQUIRED: '商品名称不能为空',
    ONLY_PENDING_CAN_EDIT: '只能修改待确认、已驳回或已作废的订单',
    ONLY_PENDING_CAN_VOID: '只能作废待确认状态的订单',
    REASON_SALES_EDIT: '销售端发起的修改',
    REASON_SALES_VOID: '销售端发起的作废',
    REASON_RESUBMIT: '修改后重新提交',
    VOID_SUCCESS: '订单已作废',
    BATCH_LIMIT: '批量操作最多支持 100 条订单',
    BATCH_NO_VALID: '没有可以执行此操作的订单',
    BATCH_RESULT: '成功处理 {valid} 条订单',
    BATCH_SKIPPED: '，已跳过 {skipped} 条状态不符合的订单',
    ACTIONS: {
      confirm: '确认',
      reject: '驳回',
      void: '作废',
      BATCH_PREFIX: '批量',
    },
    IMAGES: '张图片',
    // 订单状态标签 (用于通知展示)
    STATUS: {
      pending: '待处理',
      confirmed: '已确认',
      production: '生产中',
      shipping: '在途',
      fulfilled: '履约完成',
      delivered: '履约完成',
      completed: '已完成',
      rejected: '已驳回',
      void: '已作废',
    },
    FULFILLMENT_STATUS: {
      unfulfilled: '未履约',
      partially_fulfilled: '部分履约',
      fulfilled: '履约完成',
    },
    DELIVERY_STATUS: {
      not_shipped: '未发运',
      in_transit: '运输中',
      delivered: '已签收',
      partially_returned: '部分退回',
      returned: '已退回',
    },
  },

  // 通用错误
  COMMON: {
    LOAD_FAILED: '获取数据失败',
    CREATE_FAILED: '创建失败',
    UPDATE_FAILED: '更新失败',
    DELETE_FAILED: '删除失败',
    OP_FAILED: '操作失败',
    NETWORK_ERROR: '网络错误',
    INVALID_PARAMS: '请求信息有误',
    NO_UPDATE_FIELDS: '未检测到信息变更',
    UPLOAD_FAILED: '上传失败',
    UPLOAD_NO_FILE: '未找到上传文件',
    CHECK_FAILED: '检查失败',
    REQUIRED: '必填项不能为空',
  },

  // AI 助手相关
  AI: {
    ASSISTANT: 'AI 助手',
    SUBTITLE: '全能数据统计助手',
    ERROR: 'AI 助手暂时无法响应',
    NETWORK_ERROR: '网络请求失败，请稍后再试',
    WELCOME:
      '您好！我是您的全能管理助手。我可以查询订单、客户、销售、共享空间和文件存储等各类统计数据。请问有什么可以帮您？',
    TOOLS: {
      RESULT_READY: '数据已获取',
    },
    MODEL_SWITCH: '当前模型额度已达上限，已自动切换至备用模型',
    ALL_MODELS_EXHAUSTED: '所有可用模型额度已耗尽，请稍后重试',
    CONFIG_MISSING: 'AI 配置缺失：请检查环境变量 AI_API_KEY, AI_API_URL 或 AI_MODELS',
  },

  // 导出相关标签
  EXPORT: {
    HEADERS: {
      ORDER_NO: '订单编号',
      PRODUCT_NAME: '商品名称',
      BRAND: '品牌',
      SERIES: '系列',
      SIZE: '规格尺寸',
      COLOR: '颜色',
      MATERIAL: '材质',
      STATUS: '状态',
      FULFILLMENT_STATUS: '履约状态',
      DELIVERY_STATUS: '物流状态',
      RETURNED_QUANTITY: '退回数量',
      SALESPERSON: '销售员',
      STORE: '门店',
      REMARK: '备注',
      CREATED_AT: '提交时间',
      UPDATED_AT: '更新时间',
    },
  },

  // 格式化相关
  FORMAT: {
    FOREVER: '永久有效',
  },
};
