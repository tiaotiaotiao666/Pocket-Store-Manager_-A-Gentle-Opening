import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HealthController } from '../src/health.controller';
import { ReadyController } from '../src/ready.controller';

const SHA = 'b'.repeat(40);
let manifestFile: string;
let envBackup: NodeJS.ProcessEnv;

interface FakeResponse {
  statusCode?: number;
  body?: Record<string, unknown>;
  status(code: number): FakeResponse;
  json(body: Record<string, unknown>): FakeResponse;
}

function response(): FakeResponse {
  return {
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      this.body = body;
      return this;
    },
  };
}

function fakePrisma(options: { databaseOk?: boolean; heartbeat?: Record<string, unknown> | null; migrations?: unknown[] } = {}) {
  return {
    $queryRaw: async () => {
      if (options.databaseOk === false) throw new Error('connect ECONNREFUSED');
      return [{ ok: 1 }];
    },
    $queryRawUnsafe: async (sql: string) => {
      if (sql.includes('cloud_worker_heartbeats')) {
        return options.heartbeat ? [options.heartbeat] : [];
      }
      if (sql.includes('_prisma_migrations')) return options.migrations ?? [];
      return [];
    },
  };
}

const cache = { getMode: () => 'memory' };

beforeAll(() => {
  envBackup = { ...process.env };
  const dir = mkdtempSync(join(tmpdir(), 'c2p-health-'));
  manifestFile = join(dir, 'expected.json');
  writeFileSync(manifestFile, JSON.stringify({ migrations: [] }));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    SERVER_PROFILE: 'cloud',
    DATABASE_URL: 'mysql://smart:secret@db.internal:3306/smart_store',
    CLOUD_EXPORT_ARTIFACT_ROOT: join(dir, 'artifacts'),
    CLOUD_EXPORT_WORK_ROOT: join(dir, 'work'),
    BUILD_COMMIT_SHA: SHA,
    CLOUD_PUBLIC_BASE_URL: 'https://demo.example.com',
    CLOUD_DEMO_LOGIN_ENABLED: 'false',
    CLOUD_TRUST_PROXY_HOPS: '1',
    CLOUD_EXPORT_MIGRATION_MANIFEST: manifestFile,
    CLOUD_WORKER_HEARTBEAT_STALE_MS: '30000',
  });
});

afterAll(() => {
  process.env = envBackup;
});

describe('C2-P 分层健康检查', () => {
  it('liveness 只报告进程信息，不查询数据库', () => {
    const body = new HealthController().check();
    expect(body).toMatchObject({
      status: 'ok',
      mode: 'liveness',
      service: 'smart-store-server',
      profile: 'cloud',
      buildSha: SHA,
    });
    expect(body).not.toHaveProperty('database');
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('云上全部满足时 readyz=200，并给出迁移/Worker/存储检查', async () => {
    const controller = new ReadyController(
      fakePrisma({
        heartbeat: {
          worker_id: 'worker-1',
          build_sha: SHA,
          status: 'running',
          last_seen_at: new Date(),
        },
      }) as never,
      cache as never,
    );
    const res = response();
    await controller.check(res as never);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      mode: 'readiness',
      database: 'ok',
      buildSha: SHA,
      checks: {
        process: { status: 'ok' },
        config: { status: 'ok', codes: [] },
        migrations: { status: 'ok' },
        artifactStorage: { status: 'ok', kind: 'local-dev-disk' },
        worker: { status: 'ok', buildMatches: true },
      },
    });
  });

  it('数据库不可用时 readyz=503 且 database=unavailable', async () => {
    const controller = new ReadyController(fakePrisma({ databaseOk: false }) as never, cache as never);
    const res = response();
    await controller.check(res as never);
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ status: 'not_ready', database: 'unavailable' });
  });

  it('Worker 没有心跳时云上不允许 ready', async () => {
    const controller = new ReadyController(fakePrisma({ heartbeat: null }) as never, cache as never);
    const res = response();
    await controller.check(res as never);
    expect(res.statusCode).toBe(503);
    expect((res.body?.checks as Record<string, Record<string, unknown>>).worker.status).toBe('never');
  });

  it('Worker 心跳过期时报告 stale 并拒绝 ready', async () => {
    const controller = new ReadyController(
      fakePrisma({
        heartbeat: {
          worker_id: 'worker-1',
          build_sha: SHA,
          status: 'running',
          last_seen_at: new Date(Date.now() - 120_000),
        },
      }) as never,
      cache as never,
    );
    const res = response();
    await controller.check(res as never);
    expect(res.statusCode).toBe(503);
    expect((res.body?.checks as Record<string, Record<string, unknown>>).worker.status).toBe('stale');
  });

  it('Worker 构建 SHA 与 API 不一致时报告 buildMatches=false 并拒绝 ready', async () => {
    const controller = new ReadyController(
      fakePrisma({
        heartbeat: {
          worker_id: 'worker-1',
          build_sha: 'c'.repeat(40),
          status: 'running',
          last_seen_at: new Date(),
        },
      }) as never,
      cache as never,
    );
    const res = response();
    await controller.check(res as never);
    expect(res.statusCode).toBe(503);
    expect((res.body?.checks as Record<string, Record<string, unknown>>).worker.buildMatches).toBe(false);
  });

  it('readyz 响应不包含密钥、绝对路径或堆栈', async () => {
    const controller = new ReadyController(
      fakePrisma({
        heartbeat: { worker_id: 'worker-1', build_sha: SHA, status: 'running', last_seen_at: new Date() },
      }) as never,
      cache as never,
    );
    const res = response();
    await controller.check(res as never);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('db.internal');
    expect(text).not.toMatch(/[A-Z]:\\\\|\/var\/lib\/smart-store/);
    expect(text).not.toContain('stack');
  });
});
