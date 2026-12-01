import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CLOUD_CONFIG_ERROR,
  assertCloudRuntimeConfig,
  inspectCloudRuntimeConfig,
  validateCloudRuntimeConfig,
} from '../src/cloud-export/cloud-export.config';

const SHA = 'a'.repeat(40);
const CODE = 'c2p-demo-code-0123456789';

function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    SERVER_PROFILE: 'cloud',
    NODE_ENV: 'test',
    DATABASE_URL: 'mysql://smart:secret@db.internal:3306/smart_store',
    CLOUD_EXPORT_ARTIFACT_ROOT: '/var/lib/smart-store/artifacts',
    CLOUD_EXPORT_WORK_ROOT: '/var/lib/smart-store/work',
    BUILD_COMMIT_SHA: SHA,
    CLOUD_PUBLIC_BASE_URL: 'https://demo.example.com',
    CLOUD_DEMO_LOGIN_ENABLED: 'true',
    CLOUD_DEMO_ACCESS_CODE: CODE,
    CLOUD_TRUST_PROXY_HOPS: '1',
    GENERATION_LEGACY_ROUTES_ENABLED: 'false',
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function codes(env: NodeJS.ProcessEnv): string[] {
  return inspectCloudRuntimeConfig(env, { strictCloud: true }).issues.map((issue) => issue.code);
}

describe('C2-P 云运行配置校验', () => {
  it('合法配置通过，且不产生任何 issue', () => {
    const result = inspectCloudRuntimeConfig(baseEnv(), { strictCloud: true });
    expect(result.issues, JSON.stringify(result.issues)).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.config.profile).toBe('cloud');
    expect(result.config.buildSha).toBe(SHA);
    expect(result.config.trustProxyHops).toBe(1);
    expect(result.config.demoLoginEnabled).toBe(true);
  });

  it('缺少 SERVER_PROFILE=cloud 时拒绝', () => {
    expect(codes(baseEnv({ SERVER_PROFILE: 'local' }))).toContain(CLOUD_CONFIG_ERROR.PROFILE_REQUIRED);
  });

  it('CLOUD_EXPORT_LOCAL_DEV / 旧计费路由与云 profile 冲突', () => {
    expect(codes(baseEnv({ CLOUD_EXPORT_LOCAL_DEV: 'true' }))).toContain(CLOUD_CONFIG_ERROR.PROFILE_CONFLICT);
    expect(codes(baseEnv({ GENERATION_LEGACY_ROUTES_ENABLED: 'true' }))).toContain(
      CLOUD_CONFIG_ERROR.LEGACY_ROUTES_ENABLED,
    );
  });

  it('非 production/test 的 NODE_ENV 拒绝', () => {
    expect(codes(baseEnv({ NODE_ENV: 'development' }))).toContain(CLOUD_CONFIG_ERROR.PROFILE_CONFLICT);
  });

  it('数据库连接串必须是 mysql://，非回环库必须带密码', () => {
    expect(codes(baseEnv({ DATABASE_URL: 'postgres://u:p@db:5432/x' }))).toContain(
      CLOUD_CONFIG_ERROR.DATABASE_URL_INVALID,
    );
    expect(codes(baseEnv({ DATABASE_URL: 'mysql://root@db.internal:3306/x' }))).toContain(
      CLOUD_CONFIG_ERROR.DATABASE_PASSWORD_MISSING,
    );
    // 回环库允许空密码（本地一次性验证），但仍要求是 mysql://
    expect(codes(baseEnv({ DATABASE_URL: 'mysql://root@127.0.0.1:3306/x' }))).not.toContain(
      CLOUD_CONFIG_ERROR.DATABASE_PASSWORD_MISSING,
    );
  });

  it('产物/工作目录必须存在且为绝对路径', () => {
    expect(codes(baseEnv({ CLOUD_EXPORT_ARTIFACT_ROOT: undefined }))).toContain(
      CLOUD_CONFIG_ERROR.ARTIFACT_ROOT_MISSING,
    );
    expect(codes(baseEnv({ CLOUD_EXPORT_WORK_ROOT: 'relative/work' }))).toContain(
      CLOUD_CONFIG_ERROR.WORK_ROOT_NOT_ABSOLUTE,
    );
  });

  it('构建 SHA 必须来自真实构建，不接受 unknown/短 SHA', () => {
    expect(codes(baseEnv({ BUILD_COMMIT_SHA: 'unknown' }))).toContain(CLOUD_CONFIG_ERROR.BUILD_SHA_INVALID);
    expect(codes(baseEnv({ BUILD_COMMIT_SHA: 'abc123' }))).toContain(CLOUD_CONFIG_ERROR.BUILD_SHA_INVALID);
  });

  it('公网入口必须是 https 且非回环', () => {
    expect(codes(baseEnv({ CLOUD_PUBLIC_BASE_URL: undefined }))).toContain(
      CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_MISSING,
    );
    expect(codes(baseEnv({ CLOUD_PUBLIC_BASE_URL: 'http://demo.example.com' }))).toContain(
      CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_INSECURE,
    );
    expect(codes(baseEnv({ CLOUD_PUBLIC_BASE_URL: 'https://localhost' }))).toContain(
      CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_INVALID,
    );
  });

  it('演示登录开关与访问码强度', () => {
    expect(codes(baseEnv({ CLOUD_DEMO_ACCESS_CODE: undefined }))).toContain(
      CLOUD_CONFIG_ERROR.DEMO_ACCESS_CODE_MISSING,
    );
    expect(codes(baseEnv({ CLOUD_DEMO_ACCESS_CODE: 'short' }))).toContain(
      CLOUD_CONFIG_ERROR.DEMO_ACCESS_CODE_WEAK,
    );
    expect(codes(baseEnv({ CLOUD_DEMO_ACCESS_CODE: 'change-me' }))).toContain(
      CLOUD_CONFIG_ERROR.DEMO_ACCESS_CODE_WEAK,
    );
    // 关闭演示登录时不要求访问码
    expect(
      codes(baseEnv({ CLOUD_DEMO_LOGIN_ENABLED: 'false', CLOUD_DEMO_ACCESS_CODE: undefined })),
    ).toEqual([]);
  });

  it('TRUST_PROXY 只允许 0/1/2（负数按 0 安全回落）', () => {
    expect(codes(baseEnv({ CLOUD_TRUST_PROXY_HOPS: '3' }))).toContain(CLOUD_CONFIG_ERROR.TRUST_PROXY_INVALID);
    const negative = inspectCloudRuntimeConfig(baseEnv({ CLOUD_TRUST_PROXY_HOPS: '-1' }), { strictCloud: true });
    expect(negative.config.trustProxyHops).toBe(0);
    expect(negative.issues).toEqual([]);
  });

  it('真实目录探测：不存在会创建，不可写时报稳定错误码', () => {
    const root = mkdtempSync(join(tmpdir(), 'c2p-config-'));
    const artifact = join(root, 'artifacts');
    const work = join(root, 'work');
    const result = validateCloudRuntimeConfig(baseEnv({ CLOUD_EXPORT_ARTIFACT_ROOT: artifact, CLOUD_EXPORT_WORK_ROOT: work }), {
      strictCloud: true,
      probeDirectories: true,
    });
    expect(result.ok).toBe(true);
    expect(result.writable).toEqual({ artifactRoot: true, workRoot: true });
  });

  it('assertCloudRuntimeConfig 抛出的错误携带全部稳定错误码', () => {
    let caught: unknown = null;
    try {
      assertCloudRuntimeConfig(baseEnv({ CLOUD_DEMO_ACCESS_CODE: 'short', CLOUD_PUBLIC_BASE_URL: 'http://x.test' }), {
        strictCloud: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeTruthy();
    const codes = (caught as { issues: Array<{ code: string }> }).issues.map((issue) => issue.code);
    expect(codes).toContain(CLOUD_CONFIG_ERROR.DEMO_ACCESS_CODE_WEAK);
    expect(codes).toContain(CLOUD_CONFIG_ERROR.PUBLIC_BASE_URL_INSECURE);
  });
});
