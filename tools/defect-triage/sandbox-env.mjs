/**
 * tools/defect-triage/sandbox-env.mjs
 *
 * 沙箱子进程环境白名单构建。
 * 安全契约：
 * - 绝不透传 TOKEN/SECRET/KEY/PASSWORD/CREDENTIAL/AUTH 或 NODE_OPTIONS（防 --require 注入）；
 * - 固定禁用 git 交互式凭据提示、系统/全局 gitconfig 与 git hooks（GIT_CONFIG_* 环境级配置，
 *   不写入主仓共享 config，也不依赖工作区 hooks 目录）；
 * - push 凭据不进 argv（由单次 push git 进程 env 配合 credential helper 瞬时读取，allowEnvKeys 严格限定）。
 */

const SAFE_ENV_KEYS = Object.freeze([
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'WINDIR',
  'PNPM_HOME',
  'npm_config_cache',
  'NPM_CONFIG_CACHE',
  'XDG_CACHE_HOME',
]);

const SENSITIVE_ENV_PATTERN = /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i;

export const NULL_GIT_HOOKS_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

export function buildSandboxChildEnv(sourceEnv = process.env) {
  const src = sourceEnv && typeof sourceEnv === 'object' ? sourceEnv : {};
  const out = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = src[key];
    if (value === undefined || value === null) continue;
    if (SENSITIVE_ENV_PATTERN.test(key) || key === 'NODE_OPTIONS') continue;
    out[key] = String(value);
  }
  out.CI = '1';
  out.GIT_TERMINAL_PROMPT = '0';
  out.GIT_ASKPASS = 'true';
  out.GIT_CONFIG_NOSYSTEM = '1';
  out.GIT_CONFIG_GLOBAL = NULL_GIT_HOOKS_DEVICE;
  out.GIT_CONFIG_PARAMETERS = `'core.hooksPath=${NULL_GIT_HOOKS_DEVICE}'`;
  return out;
}
