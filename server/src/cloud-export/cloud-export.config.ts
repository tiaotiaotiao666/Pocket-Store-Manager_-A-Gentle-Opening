/**
 * 云端部署配置闸门（C2-P）。
 *
 * 目标不是「尽量启动」，而是**配置不完整/互相矛盾/使用不安全默认值时明确失败**，
 * 并给出稳定错误码，方便部署手册与健康页对齐。
 *
 * 分层：
 * - `inspectCloudRuntimeConfig()` 纯函数：只读数、只计算，不做 IO，便于单测；
 * - `validateCloudRuntimeConfig()` 追加目录可写性探测（会 mkdir，不写文件）；
 * - `assertCloudRuntimeConfig()` 启动期使用：失败时抛出带稳定 code 的错误，由入口以非 0 退出。
 *
 * 安全约束：
 * - 错误消息只描述「哪个变量不合法」，不回显变量值（DATABASE_URL 含密码，绝不能进日志）；
 * - 健康页只暴露错误码列表，不暴露绝对路径。
 */

import { accessSync, constants as fsConstants, existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { normalizeServerProfile, type ServerProfile } from '../common/config/server-profile';
import { resolveBuildInfo } from '../common/config/build-info';

export const CLOUD_CONFIG_ERROR = Object.freeze({
  PROFILE_REQUIRED: 'CLOUD_CONFIG_PROFILE_REQUIRED',
  PROFILE_CONFLICT: 'CLOUD_CONFIG_PROFILE_CONFLICT',
  DATABASE_URL_INVALID: 'CLOUD_CONFIG_DATABASE_URL_INVALID',
  DATABASE_PASSWORD_MISSING: 'CLOUD_CONFIG_DATABASE_PASSWORD_MISSING',
  ARTIFACT_ROOT_MISSING: 'CLOUD_CONFIG_ARTIFACT_ROOT_MISSING',
  ARTIFACT_ROOT_NOT_ABSOLUTE: 'CLOUD_CONFIG_ARTIFACT_ROOT_NOT_ABSOLUTE',
  ARTIFACT_ROOT_UNWRITABLE: 'CLOUD_CONFIG_ARTIFACT_ROOT_UNWRITABLE',
  WORK_ROOT_MISSING: 'CLOUD_CONFIG_WORK_ROOT_MISSING',
  WORK_ROOT_NOT_ABSOLUTE: 'CLOUD_CONFIG_WORK_ROOT_NOT_ABSOLUTE',
  WORK_ROOT_UNWRITABLE: 'CLOUD_CONFIG_WORK_ROOT_UNWRITABLE',
  BUILD_SHA_INVALID: 'CLOUD_CONFIG_BUILD_SHA_INVALID',
  PUBLIC_BASE_URL_MISSING: 'CLOUD_CONFIG_PUBLIC_BASE_URL_MISSING',
  PUBLIC_BASE_URL_INVALID: 'CLOUD_CONFIG_PUBLIC_BASE_URL_INVALID',
  PUBLIC_BASE_URL_INSECURE: 'CLOUD_CONFIG_PUBLIC_BASE_URL_INSECURE',
  DEMO_ACCESS_CODE_MISSING: 'CLOUD_CONFIG_DEMO_ACCESS_CODE_MISSING',
  DEMO_ACCESS_CODE_WEAK: 'CLOUD_CONFIG_DEMO_ACCESS_CODE_WEAK',
  DEMO_DIST_MISSING: 'CLOUD_CONFIG_DEMO_DIST_MISSING',
  ADMIN_DIST_MISSING: 'CLOUD_CONFIG_ADMIN_DIST_MISSING',
  TRUST_PROXY_INVALID: 'CLOUD_CONFIG_TRUST_PROXY_INVALID',
  LEGACY_ROUTES_ENABLED: 'CLOUD_CONFIG_LEGACY_ROUTES_ENABLED',
} as const);

export type CloudConfigErrorCode = (typeof CLOUD_CONFIG_ERROR)[keyof typeof CLOUD_CONFIG_ERROR];

export interface CloudConfigIssue {
  code: CloudConfigErrorCode;
  message: string;
}

export interface CloudRuntimeConfig {
  profile: ServerProfile;
  cloud: boolean;
  databaseUrl: string | null;
  artifactRoot: string | null;
  workRoot: string | null;
  demoDistDir: string | null;
  /** C5-A2：/admin 只读管理页的静态目录（可选；未配置则不挂载 /admin）。 */
  adminDistDir: string | null;
  publicBaseUrl: string | null;
  demoLoginEnabled: boolean;
  demoAccessCode: string | null;
  buildSha: string;
  buildShaSource: 'env' | 'file' | 'unknown';
  trustProxyHops: number;
  heartbeatStaleMs: number;
}

export interface CloudConfigInspection {
  ok: boolean;
  config: CloudRuntimeConfig;
  issues: CloudConfigIssue[];
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const WEAK_ACCESS_CODES = new Set(['change-me', 'changeme', 'demo', 'demo1234', 'password', '123456', '12345678', 'secret']);

function envText(env: NodeJS.ProcessEnv, key: string): string {
  const raw = env[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

function readNonNegativeInt(raw: string, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

/** 只判断数据库 URL 的结构与明显的空密码风险，不回显任何片段。 */
function inspectDatabaseUrl(raw: string): { ok: boolean; passwordMissing: boolean } {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'mysql:' && parsed.protocol !== 'mysqls:') return { ok: false, passwordMissing: false };
    if (!parsed.hostname) return { ok: false, passwordMissing: false };
    const password = parsed.password ?? '';
    const host = parsed.hostname.toLowerCase();
    const isLoopback = LOOPBACK_HOSTS.has(host);
    return { ok: true, passwordMissing: !password && !isLoopback };
  } catch {
    return { ok: false, passwordMissing: false };
  }
}

function inspectPublicBaseUrl(raw: string, allowInsecure: boolean): CloudConfigIssue | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { code: CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_INVALID, message: 'CLOUD_PUBLIC_BASE_URL 不是合法 URL。' };
  }
  if (parsed.protocol !== 'https:' && !allowInsecure) {
    return {
      code: CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_INSECURE,
      message: '云部署的 CLOUD_PUBLIC_BASE_URL 必须是 https://（本地联调可显式设置 CLOUD_ALLOW_INSECURE_PUBLIC_BASE_URL=true）。',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { code: CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_INVALID, message: 'CLOUD_PUBLIC_BASE_URL 只支持 http/https。' };
  }
  const host = parsed.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host) && !allowInsecure) {
    return {
      code: CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_INVALID,
      message: 'CLOUD_PUBLIC_BASE_URL 不能是回环地址：公网入口必须是受控的对外地址。',
    };
  }
  if (parsed.search || parsed.hash) {
    return { code: CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_INVALID, message: 'CLOUD_PUBLIC_BASE_URL 不能带查询串或锚点。' };
  }
  return null;
}

/**
 * 纯函数：读取并校验配置。`strictCloud` 默认按 profile 判断；
 * 显式传入 `strictCloud: true` 可让测试在 local profile 下也校验云规则。
 */
export function inspectCloudRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { strictCloud?: boolean } = {},
): CloudConfigInspection {
  const profile = normalizeServerProfile(env.SERVER_PROFILE, env.PLATFORM_PROFILE, null);
  const strictCloud = options.strictCloud ?? profile === 'cloud';
  const cloud = strictCloud || profile === 'cloud';
  const allowInsecure = env.CLOUD_ALLOW_INSECURE_PUBLIC_BASE_URL === 'true';
  const build = resolveBuildInfo(env);

  const config: CloudRuntimeConfig = {
    profile,
    cloud,
    databaseUrl: envText(env, 'DATABASE_URL') || null,
    artifactRoot: envText(env, 'CLOUD_EXPORT_ARTIFACT_ROOT') || null,
    workRoot: envText(env, 'CLOUD_EXPORT_WORK_ROOT') || null,
    demoDistDir: envText(env, 'CLOUD_DEMO_DIST_DIR') || null,
    adminDistDir: envText(env, 'CLOUD_ADMIN_DIST_DIR') || null,
    publicBaseUrl: envText(env, 'CLOUD_PUBLIC_BASE_URL') || null,
    demoLoginEnabled: envText(env, 'CLOUD_DEMO_LOGIN_ENABLED') === 'true',
    demoAccessCode: envText(env, 'CLOUD_DEMO_ACCESS_CODE') || null,
    buildSha: build.sha,
    buildShaSource: build.source,
    trustProxyHops: readNonNegativeInt(envText(env, 'CLOUD_TRUST_PROXY_HOPS'), 0),
    heartbeatStaleMs: readNonNegativeInt(envText(env, 'CLOUD_WORKER_HEARTBEAT_STALE_MS'), 30_000),
  };

  const issues: CloudConfigIssue[] = [];

  if (strictCloud && profile !== 'cloud') {
    issues.push({
      code: CLOUD_CONFIG_ERROR.PROFILE_REQUIRED,
      message: '云部署必须显式设置 SERVER_PROFILE=cloud；当前 profile 不是 cloud，云能力拒绝启动。',
    });
  }
  if (cloud && env.CLOUD_EXPORT_LOCAL_DEV === 'true') {
    issues.push({
      code: CLOUD_CONFIG_ERROR.PROFILE_CONFLICT,
      message: 'CLOUD_EXPORT_LOCAL_DEV=true 与云 profile 冲突：云部署不允许本地开发登录通道。',
    });
  }
  if (cloud && env.GENERATION_LEGACY_ROUTES_ENABLED === 'true') {
    issues.push({
      code: CLOUD_CONFIG_ERROR.LEGACY_ROUTES_ENABLED,
      message: '云部署禁止开启 GENERATION_LEGACY_ROUTES_ENABLED：C0 已下线旧生图计费路由。',
    });
  }
  if (cloud && envText(env, 'NODE_ENV') !== 'production' && envText(env, 'NODE_ENV') !== 'test') {
    issues.push({
      code: CLOUD_CONFIG_ERROR.PROFILE_CONFLICT,
      message: 'SERVER_PROFILE=cloud 只允许与 NODE_ENV=production（或测试）搭配，避免把开发态带上公网。',
    });
  }

  if (cloud) {
    if (!config.databaseUrl) {
      issues.push({ code: CLOUD_CONFIG_ERROR.DATABASE_URL_INVALID, message: '缺少 DATABASE_URL，云进程不会回落到内存数据库。' });
    } else {
      const db = inspectDatabaseUrl(config.databaseUrl);
      if (!db.ok) {
        issues.push({ code: CLOUD_CONFIG_ERROR.DATABASE_URL_INVALID, message: 'DATABASE_URL 必须是合法的 mysql:// 连接串。' });
      } else if (db.passwordMissing) {
        issues.push({
          code: CLOUD_CONFIG_ERROR.DATABASE_PASSWORD_MISSING,
          message: '非回环数据库的 DATABASE_URL 必须包含密码；空密码不允许用于云部署。',
        });
      }
    }

    if (!config.artifactRoot) {
      issues.push({ code: CLOUD_CONFIG_ERROR.ARTIFACT_ROOT_MISSING, message: '缺少 CLOUD_EXPORT_ARTIFACT_ROOT：ZIP 产物必须有明确的持久化目录。' });
    } else if (!isAbsolute(config.artifactRoot)) {
      issues.push({ code: CLOUD_CONFIG_ERROR.ARTIFACT_ROOT_NOT_ABSOLUTE, message: 'CLOUD_EXPORT_ARTIFACT_ROOT 必须是绝对路径。' });
    }
    if (!config.workRoot) {
      issues.push({ code: CLOUD_CONFIG_ERROR.WORK_ROOT_MISSING, message: '缺少 CLOUD_EXPORT_WORK_ROOT：Worker 需要明确的临时工作目录。' });
    } else if (!isAbsolute(config.workRoot)) {
      issues.push({ code: CLOUD_CONFIG_ERROR.WORK_ROOT_NOT_ABSOLUTE, message: 'CLOUD_EXPORT_WORK_ROOT 必须是绝对路径。' });
    }

    if (config.buildSha === 'unknown') {
      issues.push({
        code: CLOUD_CONFIG_ERROR.BUILD_SHA_INVALID,
        message: '缺少可核对的构建 commit：请设置 BUILD_COMMIT_SHA 或由部署脚本写入 server/build-info.json。',
      });
    }

    if (!config.publicBaseUrl) {
      issues.push({ code: CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_MISSING, message: '缺少 CLOUD_PUBLIC_BASE_URL：公网入口必须来自受控配置，不能由请求头推导。' });
    } else {
      const issue = inspectPublicBaseUrl(config.publicBaseUrl, allowInsecure);
      if (issue) issues.push(issue);
    }

    if (config.demoLoginEnabled) {
      if (!config.demoAccessCode) {
        issues.push({ code: CLOUD_CONFIG_ERROR.DEMO_ACCESS_CODE_MISSING, message: '开启 CLOUD_DEMO_LOGIN_ENABLED 时必须设置 CLOUD_DEMO_ACCESS_CODE。' });
      } else if (config.demoAccessCode.length < 16 || WEAK_ACCESS_CODES.has(config.demoAccessCode.toLowerCase())) {
        issues.push({
          code: CLOUD_CONFIG_ERROR.DEMO_ACCESS_CODE_WEAK,
          message: 'CLOUD_DEMO_ACCESS_CODE 至少 16 位，且不能使用 change-me/demo/123456 之类的示例值。',
        });
      }
    }

    if (config.demoDistDir && !existsSync(resolve(config.demoDistDir, 'index.html'))) {
      issues.push({ code: CLOUD_CONFIG_ERROR.DEMO_DIST_MISSING, message: 'CLOUD_DEMO_DIST_DIR 下缺少 index.html：请先执行云 Demo 生产构建。' });
    }

    if (config.adminDistDir && !existsSync(resolve(config.adminDistDir, 'index.html'))) {
      issues.push({ code: CLOUD_CONFIG_ERROR.ADMIN_DIST_MISSING, message: 'CLOUD_ADMIN_DIST_DIR 下缺少 index.html：请先准备 /admin 静态页面。' });
    }

    if (!Number.isInteger(config.trustProxyHops) || config.trustProxyHops < 0 || config.trustProxyHops > 2) {
      issues.push({ code: CLOUD_CONFIG_ERROR.TRUST_PROXY_INVALID, message: 'CLOUD_TRUST_PROXY_HOPS 只允许 0/1/2（0 表示完全不信任转发头）。' });
    }
  }

  return { ok: issues.length === 0, config, issues };
}

/** 目录可写探测：mkdir -p 后检查 W_OK。不写测试文件，避免把健康检查变成写入风暴。 */
export function checkDirectoryWritable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export interface CloudRuntimeValidation extends CloudConfigInspection {
  writable: { artifactRoot: boolean | null; workRoot: boolean | null };
}

/** 纯校验 + 目录可写性。健康页只取 `ok` 与 `issues[].code`，不展示路径。 */
export function validateCloudRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { strictCloud?: boolean; probeDirectories?: boolean } = {},
): CloudRuntimeValidation {
  const inspection = inspectCloudRuntimeConfig(env, options);
  const probe = options.probeDirectories ?? true;
  const artifactRoot = inspection.config.artifactRoot;
  const workRoot = inspection.config.workRoot;
  const writable = {
    artifactRoot: probe && artifactRoot ? checkDirectoryWritable(artifactRoot) : null,
    workRoot: probe && workRoot ? checkDirectoryWritable(workRoot) : null,
  };
  const issues = [...inspection.issues];
  if (probe && artifactRoot && writable.artifactRoot === false) {
    issues.push({
      code: CLOUD_CONFIG_ERROR.ARTIFACT_ROOT_UNWRITABLE,
      message: 'CLOUD_EXPORT_ARTIFACT_ROOT 不可写：ZIP 产物目录必须可持久写入。',
    });
  }
  if (probe && workRoot && writable.workRoot === false) {
    issues.push({
      code: CLOUD_CONFIG_ERROR.WORK_ROOT_UNWRITABLE,
      message: 'CLOUD_EXPORT_WORK_ROOT 不可写：Worker 无法生成临时工程。',
    });
  }
  return { ...inspection, ok: issues.length === 0, issues, writable };
}

export class CloudConfigError extends Error {
  readonly code = CLOUD_CONFIG_ERROR.PROFILE_REQUIRED;
  readonly issues: CloudConfigIssue[];

  constructor(issues: CloudConfigIssue[]) {
    super(issues.map((issue) => issue.code).join(','));
    this.name = 'CloudConfigError';
    this.issues = issues;
  }
}

/** 启动期断言：失败即抛出，由入口打印稳定错误码并退出非 0。 */
export function assertCloudRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { strictCloud?: boolean } = {},
): CloudRuntimeConfig {
  const result = validateCloudRuntimeConfig(env, options);
  if (!result.ok) throw new CloudConfigError(result.issues);
  return result.config;
}
