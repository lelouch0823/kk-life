/**
 * Zod Schema -> OpenAPI JSON Schema 转换器
 * 轻量级实现，覆盖项目中使用的常见 Zod 类型
 */

function getSchemaDef(schema) {
  if (!schema || typeof schema !== 'object') return null;
  return schema.def || schema._zod?.def || schema._def || null;
}

function getSchemaType(def) {
  if (!def) return '';
  return def.type || def.typeName || '';
}

function getObjectShape(schema, def) {
  if (schema?.shape && typeof schema.shape === 'object') {
    return schema.shape;
  }
  if (typeof def?.shape === 'function') {
    return def.shape();
  }
  if (def?.shape && typeof def.shape === 'object') {
    return def.shape;
  }
  return {};
}

/**
 * 将 Zod schema 转换为 OpenAPI JSON Schema 对象（兼容 Zod v4 与 v3）
 * @param {import('zod').ZodType} schema
 * @returns {object} OpenAPI JSON Schema
 */
export function zodSchemaToOpenAPI(schema) {
  const def = getSchemaDef(schema);
  if (!def) return {};

  const typeName = getSchemaType(def);

  switch (typeName) {
    case 'object':
    case 'ZodObject':
      return convertObject(schema, def);
    case 'string':
    case 'ZodString':
      return convertString(def);
    case 'number':
    case 'ZodNumber':
      return convertNumber(def);
    case 'boolean':
    case 'ZodBoolean':
      return { type: 'boolean' };
    case 'array':
    case 'ZodArray':
      return convertArray(def);
    case 'optional':
    case 'ZodOptional':
      return zodSchemaToOpenAPI(def.innerType);
    case 'nullable':
    case 'ZodNullable': {
      const inner = zodSchemaToOpenAPI(def.innerType);
      return { ...inner, nullable: true };
    }
    case 'default':
    case 'ZodDefault': {
      const inner = zodSchemaToOpenAPI(def.innerType);
      const defaultValue =
        typeof def.defaultValue === 'function' ? def.defaultValue() : def.defaultValue;
      return { ...inner, default: defaultValue };
    }
    case 'enum':
    case 'ZodEnum':
      return {
        type: 'string',
        enum: Array.isArray(def.values)
          ? def.values
          : def.entries
            ? Object.values(def.entries)
            : [],
      };
    case 'ZodNativeEnum':
      return { type: 'string', enum: Object.values(def.values || {}) };
    case 'union':
    case 'ZodUnion':
      return { oneOf: (def.options || []).map((opt) => zodSchemaToOpenAPI(opt)) };
    case 'record':
    case 'ZodRecord':
      return {
        type: 'object',
        additionalProperties: zodSchemaToOpenAPI(def.valueType),
      };
    case 'unknown':
    case 'any':
    case 'ZodUnknown':
    case 'ZodAny':
      return {};
    case 'lazy':
    case 'ZodLazy':
      return { type: 'object', description: 'lazy-ref' };
    default:
      return {};
  }
}

function convertObject(schema, def) {
  const shape = getObjectShape(schema, def);
  const properties = {};
  const required = [];

  for (const [key, value] of Object.entries(shape)) {
    properties[key] = zodSchemaToOpenAPI(value);
    if (!isOptional(value)) {
      required.push(key);
    }
  }

  const result = { type: 'object', properties };
  if (required.length > 0) result.required = required;
  return result;
}

function convertString(def) {
  const result = { type: 'string' };
  const checks = def.checks || [];
  for (const rawCheck of checks) {
    const check = rawCheck?.def || rawCheck?._zod?.def || rawCheck;
    if (!check) continue;
    if (check.kind === 'min') result.minLength = check.value;
    if (check.kind === 'max') result.maxLength = check.value;
    if (check.kind === 'email') result.format = 'email';
    if (check.kind === 'datetime') result.format = 'date-time';
    if (check.kind === 'regex' && check.regex) result.pattern = check.regex.source;

    if (check.check === 'min_length') result.minLength = check.minimum;
    if (check.check === 'max_length') result.maxLength = check.maximum;
    if (check.check === 'string_format') {
      if (check.format === 'email') result.format = 'email';
      else if (check.format === 'datetime') result.format = 'date-time';
      else if (check.format === 'regex' && check.pattern) result.pattern = check.pattern.source;
    }
  }
  return result;
}

function convertNumber(def) {
  const result = { type: 'number' };
  const checks = def.checks || [];
  for (const rawCheck of checks) {
    const check = rawCheck?.def || rawCheck?._zod?.def || rawCheck;
    if (!check) continue;
    if (check.kind === 'min') result.minimum = check.value;
    if (check.kind === 'max') result.maximum = check.value;
    if (check.kind === 'int') result.type = 'integer';
    if (check.kind === 'nonnegative') result.minimum = 0;
    if (check.kind === 'positive') result.minimum = 1;

    if (check.check === 'number_format' && check.format === 'safeint') {
      result.type = 'integer';
    }
    if (check.check === 'greater_than') {
      result.minimum = check.inclusive === false ? check.value + 1 : check.value;
    }
    if (check.check === 'less_than') {
      result.maximum = check.value;
    }
  }
  return result;
}

function convertArray(def) {
  const result = {
    type: 'array',
    items: zodSchemaToOpenAPI(def.element || def.type),
  };
  if (def.minLength) result.minItems = def.minLength.value;
  if (def.maxLength) result.maxItems = def.maxLength.value;
  for (const rawCheck of def.checks || []) {
    const check = rawCheck?.def || rawCheck?._zod?.def || rawCheck;
    if (!check) continue;
    if (check.check === 'min_length') result.minItems = check.minimum;
    if (check.check === 'max_length') result.maxItems = check.maximum;
  }
  return result;
}

function isOptional(schema) {
  const def = getSchemaDef(schema);
  const typeName = getSchemaType(def);
  return (
    typeName === 'optional' ||
    typeName === 'default' ||
    typeName === 'ZodOptional' ||
    typeName === 'ZodDefault'
  );
}
