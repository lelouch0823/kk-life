import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  ALL_REGISTERED_ENV_KEYS,
  ENV_SECRET_KEYS,
  findForbiddenSecretsInPublicVars,
  parseRuntimeEnv,
  validateProtectedEnvSecrets,
} from '../env-schema.js';

const ROOT = process.cwd();

function walkProductionJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkProductionJs(fullPath, out);
    } else if (/\.(?:js|mjs|cjs)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

function extractEnvKeysFromFunctions() {
  const keys = new Set();
  const isEnvKeyLike = (k) => /^[A-Z][A-Z0-9_]*$/.test(k) || /^TG_/.test(k);

  for (const filePath of walkProductionJs(path.join(ROOT, 'functions'))) {
    const source = fs.readFileSync(filePath, 'utf8');
    const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

    function visit(node) {
      if (ts.isPropertyAccessExpression(node)) {
        const obj = node.expression;
        const isEnv =
          (ts.isIdentifier(obj) && (obj.text === 'env' || obj.text === 'runtimeEnv')) ||
          (ts.isPropertyAccessExpression(obj) && obj.name.text === 'env');
        if (isEnv && isEnvKeyLike(node.name.text)) {
          keys.add(node.name.text);
        }
      }
      if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isStringLiteral(node.argumentExpression)
      ) {
        const obj = node.expression;
        const isEnv =
          (ts.isIdentifier(obj) && (obj.text === 'env' || obj.text === 'runtimeEnv')) ||
          (ts.isPropertyAccessExpression(obj) && obj.name.text === 'env');
        if (isEnv && isEnvKeyLike(node.argumentExpression.text)) {
          keys.add(node.argumentExpression.text);
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
        let init = node.initializer;
        if (ts.isBinaryExpression(init)) init = init.left;
        const isEnv =
          (ts.isIdentifier(init) && (init.text === 'env' || init.text === 'runtimeEnv')) ||
          (ts.isPropertyAccessExpression(init) && init.name.text === 'env');
        if (isEnv) {
          for (const el of node.name.elements) {
            const propName = el.propertyName
              ? el.propertyName.getText(sf).replace(/^['"]|['"]$/g, '')
              : el.name.getText(sf);
            if (isEnvKeyLike(propName)) keys.add(propName);
          }
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(sf);
  }

  return [...keys].sort();
}

function parseWranglerVarsSections(tomlSource) {
  const sections = {};
  let current = null;
  for (const rawLine of tomlSource.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const headerMatch = line.match(/^\[\[?([^\]]+)\]\]?$/);
    if (headerMatch) {
      current = headerMatch[1].trim();
      if ((current === 'vars' || current.endsWith('.vars')) && !sections[current]) {
        sections[current] = {};
      }
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (kvMatch && current && (current === 'vars' || current.endsWith('.vars'))) {
      sections[current][kvMatch[1]] = kvMatch[2].replace(/^"|"$/g, '');
    }
  }
  return sections;
}

function extractTopLevelBindingsBlock(tomlSource) {
  const markerIdx = tomlSource.indexOf('# 顶层绑定');
  return markerIdx >= 0 ? tomlSource.slice(markerIdx) : '';
}

describe('env-schema SSOT & wrangler.toml safety isolation', () => {
  it('registers 100% of env.* keys referenced across functions/ production code', () => {
    const usedKeys = extractEnvKeysFromFunctions();
    const unregistered = usedKeys.filter((key) => !ALL_REGISTERED_ENV_KEYS.has(key));
    expect(
      unregistered,
      `Unregistered env.* keys found in functions/: ${unregistered.join(', ')}`
    ).toEqual([]);
  });

  it('parses runtime env defaults and coerces string booleans/numbers safely', () => {
    const defaults = parseRuntimeEnv({});
    expect(defaults.ENVIRONMENT).toBe('development');
    expect(defaults.ALLOW_MISSING_IDEMPOTENCY_KEY).toBe(false);
    expect(defaults.VISUAL_SEARCH_ENABLED).toBe(false);
    expect(defaults.VISUAL_EMBEDDING_DIM).toBe(512);
    expect(defaults.AI_RETRY_ATTEMPTS).toBe(3);

    const parsed = parseRuntimeEnv({
      ENVIRONMENT: 'production',
      ALLOW_MISSING_IDEMPOTENCY_KEY: 'false',
      VISUAL_SEARCH_ENABLED: 'true',
      VISUAL_SEARCH_ONLINE_SHARE: '0.85',
      AI_MODEL_SWITCH_THRESHOLD: '8',
    });
    expect(parsed.ENVIRONMENT).toBe('production');
    expect(parsed.ALLOW_MISSING_IDEMPOTENCY_KEY).toBe(false);
    expect(parsed.VISUAL_SEARCH_ENABLED).toBe(true);
    expect(parsed.VISUAL_SEARCH_ONLINE_SHARE).toBe(0.85);
    expect(parsed.AI_MODEL_SWITCH_THRESHOLD).toBe(8);
  });

  it('fails closed on missing or weak secrets in production/preview while staying flexible in development', () => {
    expect(validateProtectedEnvSecrets({ ENVIRONMENT: 'development' }).valid).toBe(true);

    const missingProd = validateProtectedEnvSecrets({ ENVIRONMENT: 'production' });
    expect(missingProd.valid).toBe(false);
    expect(missingProd.missing).toEqual(
      expect.arrayContaining([
        'JWT_SECRET',
        'PASSWORD_PEPPER',
        'CRON_SECRET',
        'ACTION_SLOT_ENCRYPTION_KEY',
        'SETTINGS_ENCRYPTION_KEY',
        'ERP_ENCRYPTION_SECRET',
      ])
    );

    const weakPreview = validateProtectedEnvSecrets({
      ENVIRONMENT: 'preview',
      JWT_SECRET: 'dev-secret-key-1234567890123456',
      PASSWORD_PEPPER: 'short',
      CRON_SECRET: 'a'.repeat(32),
      ACTION_SLOT_ENCRYPTION_KEY: 'b'.repeat(32),
      SETTINGS_ENCRYPTION_KEY: 'c'.repeat(32),
      ERP_ENCRYPTION_SECRET: 'd'.repeat(32),
    });
    expect(weakPreview.valid).toBe(false);
    expect(weakPreview.weak).toEqual(['JWT_SECRET', 'PASSWORD_PEPPER']);

    const strongProd = validateProtectedEnvSecrets({
      ENVIRONMENT: 'production',
      JWT_SECRET: 'k9X#mP2vQ8rL5nW1zT4cB7yF0jH3sD6g',
      PASSWORD_PEPPER: 'p4M!qR7tW2xZ9cV6bN1kL8sF',
      CRON_SECRET: 'c8R@nT5vY1mK4pQ7xW2zB9dF6gH3jL0s',
      ACTION_SLOT_ENCRYPTION_KEY: 'e3A$kM9vP2rT5wX8zC1bN4fG',
      SETTINGS_ENCRYPTION_KEY: 's7E%nQ4wR1tY8uI3oP6aS9dF',
      ERP_ENCRYPTION_SECRET: 'r2P^mV6xZ9cB3nM7kL1jH5gF',
    });
    expect(strongProd.valid).toBe(true);
    expect(strongProd.missing).toEqual([]);
    expect(strongProd.weak).toEqual([]);
  });

  it('enforces zero secrets in wrangler.toml [vars] and isolates top-level local bindings from production IDs', () => {
    const wranglerToml = fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8');
    const varsSections = parseWranglerVarsSections(wranglerToml);

    for (const [sectionName, varsObj] of Object.entries(varsSections)) {
      expect(
        findForbiddenSecretsInPublicVars(varsObj),
        `Secret leaked into wrangler.toml [${sectionName}]`
      ).toEqual([]);
      const unknownKeys = Object.keys(varsObj).filter((k) => !ALL_REGISTERED_ENV_KEYS.has(k));
      expect(unknownKeys, `Unregistered var in wrangler.toml [${sectionName}]`).toEqual([]);
    }

    const topLevelBlock = extractTopLevelBindingsBlock(wranglerToml);
    expect(topLevelBlock.length).toBeGreaterThan(50);
    // 顶层本地开发绑定严禁引用生产真实 ID 或生产桶名（防误执行 --remote 命中生产）
    for (const prodIdentifier of [
      'bfd7eb68-12c5-4a4e-ad5b-baf03abfe296',
      '2286642261a149b29d8dd755529b7f4b',
      '1d3be3aed30149c0909912f8bcc45b0f',
      '"kk-life-storage"',
      '"kk-life-backup"',
      '"kk-life-db"',
    ]) {
      expect(
        topLevelBlock,
        `Top-level local bindings in wrangler.toml must NOT reference production resource ${prodIdentifier}`
      ).not.toContain(prodIdentifier);
    }
  });

  it('documents all secret keys in .dev.vars.example', () => {
    const devVarsExample = fs.readFileSync(path.join(ROOT, '.dev.vars.example'), 'utf8');
    const missingDocs = ENV_SECRET_KEYS.filter(
      (key) => !new RegExp(`^#?\\s*${key}\\s*=`, 'm').test(devVarsExample)
    );
    expect(missingDocs, `Secrets missing from .dev.vars.example: ${missingDocs.join(', ')}`).toEqual([]);
  });
});
