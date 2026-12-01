/**
 * C1 云端导出测试装置。
 *
 * 三个刻意的设计：
 * 1. **真实 MySQL**：C1 的幂等、并发、状态机、attempt 围栏全靠数据库约束，用内存假库测等于没测。
 *    测试库结构 = 从本机基线库复制表 DDL + 应用同一份 C1 迁移 SQL（不依赖 prisma schema-engine）。
 * 2. **真实会话**：测试用户/会话直接落 `users`/`sessions` 行（与 SessionAuthGuard 完全同源），
 *    不用任何 header 冒充身份；云 profile 下的开发登录路由不存在，测试也顺带断言这一点。
 * 3. **真实 Composer**：整链路测试用真实 CompositionPlan 跑生产模式 compose，再独立复验 ZIP。
 */

import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { loadCjs } from '../../src/cloud-export/cjs-loader';
import { createId } from '../../src/common/ids';
import { computeSpecDigest, compositionPlanDigest, resolveRepoRoot } from '../../src/cloud-export/cloud-export.contract';

export const REPO_ROOT = resolveRepoRoot();
export const SERVER_ROOT = resolve(REPO_ROOT, 'server');
export const PLAN_FIXTURE_PATH = resolve(REPO_ROOT, 'docs', '交付', 'evidence', 'p5b-composition-plan.json');

/**
 * 读取 server/.env（不覆盖已存在的环境变量）。
 * 只用库里已有的连接串，测试文件里不落任何凭据。
 */
function loadServerEnv(): void {
  let raw = '';
  try {
    raw = readFileSync(resolve(SERVER_ROOT, '.env'), 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    const key = match[1];
    if (process.env[key] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadServerEnv();

/** 测试库：优先专用变量，其次沿用仓库既有 TEST_DATABASE_URL；库名必须含 test。 */
export function resolveTestDatabaseUrl(): string {
  const raw =
    process.env.CLOUD_EXPORT_TEST_DATABASE_URL ||
    process.env.TEST_DATABASE_URL ||
    process.env.DATABASE_URL ||
    '';
  if (!raw) {
    throw new Error('缺少 TEST_DATABASE_URL / DATABASE_URL，无法确定 C1 测试库');
  }
  const url = new URL(raw);
  const database = url.pathname.replace(/^\//, '');
  if (!/^[A-Za-z0-9_]+$/.test(database) || !database.includes('test')) {
    throw new Error('C1 测试拒绝在非测试库上运行：' + raw);
  }
  return url.toString();
}

/** 源库：只用于复制基线表结构（导入时立刻固定，避免被测试覆盖 DATABASE_URL 影响）。 */
const SOURCE_DATABASE_URL = process.env.C1_SOURCE_DATABASE_URL || process.env.DATABASE_URL || '';

export function resolveSourceDatabaseUrl(): string {
  return SOURCE_DATABASE_URL;
}

export interface C1EnvOptions {
  serverProfile?: string;
  localDev?: boolean;
  databaseUrl?: string;
  quota?: {
    dailyLimit?: number;
    maxActiveJobs?: number;
    submissionsPerMinute?: number;
  };
}

let cachedArtifactRoot: string | null = null;

export function prepareC1Environment(options: C1EnvOptions = {}): { databaseUrl: string; artifactRoot: string } {
  const databaseUrl = options.databaseUrl ?? resolveTestDatabaseUrl();
  if (!cachedArtifactRoot) {
    cachedArtifactRoot = mkdtempSync(join(tmpdir(), 'c1-artifacts-'));
  }
  const quota = options.quota ?? {};
  process.env.NODE_ENV = 'test';
  process.env.SERVER_PROFILE = options.serverProfile ?? 'cloud';
  if (options.localDev) process.env.CLOUD_EXPORT_LOCAL_DEV = 'true';
  else delete process.env.CLOUD_EXPORT_LOCAL_DEV;
  process.env.PLATFORM_PROFILE = process.env.SERVER_PROFILE;
  process.env.AGENT_REQUIRE_AUTH = 'true';
  process.env.GENERATION_LEGACY_ROUTES_ENABLED = 'false';
  process.env.CACHE_DRIVER = 'memory';
  process.env.DATABASE_URL = databaseUrl;
  process.env.CLOUD_EXPORT_ARTIFACT_ROOT = cachedArtifactRoot;
  process.env.CLOUD_EXPORT_WORK_ROOT = join(cachedArtifactRoot, 'work');
  // 配额默认放到很宽，各用例需要时再单独收紧。
  process.env.CLOUD_EXPORT_SUBMISSIONS_PER_MINUTE = String(quota.submissionsPerMinute ?? 1000);
  process.env.CLOUD_EXPORT_DAILY_LIMIT = String(quota.dailyLimit ?? 1000);
  process.env.CLOUD_EXPORT_MAX_ACTIVE_JOBS = String(quota.maxActiveJobs ?? 1000);
  return { databaseUrl, artifactRoot: cachedArtifactRoot };
}

/**
 * 准备测试库结构（全部幂等）：探测连通性 → 从源库补齐基线表结构 → 应用同一份 C1 迁移 SQL。
 * 不依赖 prisma schema-engine（它在本机 spawn 受限），也不自作主张建库：
 * 建库权限属于运维，缺失时明确报出来，而不是偷偷退回某个业务库。
 */
export async function ensureC1TestDatabase(): Promise<void> {
  const databaseUrl = resolveTestDatabaseUrl();
  const migrated = new PrismaClient({ datasourceUrl: databaseUrl });
  let source: PrismaClient | null = null;
  try {
    try {
      await migrated.$queryRawUnsafe('SELECT 1');
    } catch (error) {
      throw new Error(
        `C1 测试库不可用（${new URL(databaseUrl).pathname.slice(1)}）：${String((error as Error)?.message ?? error).split('\n')[0]}\n` +
          '请先创建该测试库并授予当前账号权限（例如 CREATE DATABASE smart_store_test）。',
      );
    }

    const sourceUrl = resolveSourceDatabaseUrl();
    if (sourceUrl) {
      source = new PrismaClient({ datasourceUrl: sourceUrl });
      const tableRows = (await source.$queryRawUnsafe('SHOW TABLES')) as Array<Record<string, unknown>>;
      const tables = tableRows
        .map((row) => String(Object.values(row)[0]))
        .filter((table) => !table.startsWith('cloud_'))
        .filter((table) => !table.startsWith('_prisma'));
      for (const table of tables) {
        const ddlRows = (await source.$queryRawUnsafe(`SHOW CREATE TABLE \`${table}\``)) as Array<Record<string, unknown>>;
        const ddl = String(
          Object.values(ddlRows[0]).find((value) => typeof value === 'string' && value.startsWith('CREATE TABLE')),
        );
        try {
          await migrated.$executeRawUnsafe(ddl);
        } catch (error) {
          if (!/already exists/i.test(String((error as Error)?.message ?? ''))) throw error;
        }
      }
    }
    const applier = loadCjs<{
      applyMigration(client: PrismaClient): Promise<{ missing: string[] }>;
    }>(resolve(SERVER_ROOT, 'scripts', 'apply-cloud-export-migration.cjs'));
    const result = await applier.applyMigration(migrated);
    if (result.missing.length > 0) {
      throw new Error('C1 迁移在测试库中不完整，缺少表：' + result.missing.join(', '));
    }
  } finally {
    if (source) await source.$disconnect().catch(() => undefined);
    await migrated.$disconnect().catch(() => undefined);
  }
}

export function createC1Prisma(): PrismaClient {
  return new PrismaClient({ datasourceUrl: resolveTestDatabaseUrl() });
}

/** 只清 C1 表与本次测试创建的用户/会话，不动基线业务表。 */
export async function resetC1Tables(prisma: PrismaClient): Promise<void> {
  for (const table of [
    'cloud_export_job_events',
    'cloud_export_artifacts',
    'cloud_export_jobs',
    'cloud_export_snapshots',
    'cloud_assets',
    'cloud_projects',
  ]) {
    await prisma.$executeRawUnsafe(`DELETE FROM \`${table}\``);
  }
  await prisma.$executeRawUnsafe("DELETE FROM `sessions` WHERE `user_id` IN (SELECT `id` FROM `users` WHERE `open_id` LIKE 'c1-test-%')");
  await prisma.$executeRawUnsafe("DELETE FROM `users` WHERE `open_id` LIKE 'c1-test-%'");
}

export interface UserSession {
  userId: string;
  token: string;
  displayName: string;
}

/** 造一个真实用户 + 会话（库里存 sha256，与 SessionAuthGuard 同源）。 */
export async function createUserSession(prisma: PrismaClient, displayName: string): Promise<UserSession> {
  const now = new Date();
  const userId = createId('usr');
  const sessionId = createId('ses');
  const token = randomBytes(24).toString('base64url');
  await prisma.user.create({
    data: {
      id: userId,
      openId: `c1-test-${userId}`,
      displayName: displayName.slice(0, 64),
      createdAt: now,
      updatedAt: now,
    },
  });
  await prisma.session.create({
    data: {
      id: sessionId,
      userId,
      tokenHash: createHash('sha256').update(token, 'utf8').digest('hex'),
      expiresAt: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      createdAt: now,
    },
  });
  return { userId, token, displayName };
}

export interface C1App {
  app: INestApplication;
  http: ReturnType<typeof request>;
  prisma: PrismaClient;
  close(): Promise<void>;
}

/**
 * 最小 Nest 应用：只装配 C1 需要的模块（Config + Prisma + CloudExport），
 * 避免无关模块的 env 约束把用例带偏。生产 profile 语义仍然通过 SERVER_PROFILE 生效。
 */
export async function createC1App(
  options: { serverProfile?: string; localDev?: boolean; quota?: C1EnvOptions['quota'] } = {},
): Promise<C1App> {
  prepareC1Environment({ serverProfile: options.serverProfile, localDev: options.localDev, quota: options.quota });
  const { PrismaModule } = await import('../../src/database/prisma.module');
  const { PrismaService } = await import('../../src/database/prisma.service');
  const { CloudExportModule } = await import('../../src/cloud-export/cloud-export.module');
  const { AllExceptionsFilter } = await import('../../src/common/http/all-exceptions.filter');
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      PrismaModule,
      CloudExportModule,
    ],
    providers: [{ provide: APP_FILTER, useClass: AllExceptionsFilter }],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  // main.ts 里的全局前缀在测试装置里不会自动生效，这里显式对齐，保证测的是真实路径。
  app.setGlobalPrefix('api/v1');
  await app.init();
  const prisma = moduleRef.get(PrismaService) as unknown as PrismaClient;
  const http = request(app.getHttpServer());
  return {
    app,
    http,
    prisma,
    close: async () => {
      await app.close();
    },
  };
}

export function loadCompositionPlan(): Record<string, unknown> {
  return JSON.parse(readFileSync(PLAN_FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
}

export interface ExportRequestOptions {
  projectId: string;
  commandId: string;
  storeId: string;
  plan?: Record<string, unknown>;
  projectRevision?: number;
  storeEnvironment?: 'preview' | 'production';
  apiBaseUrl?: string;
  requestId?: string;
  posterAssetId?: string;
  appidPostProcess?: 'project.json' | 'none';
  sourceKind?: 'local-project-json' | 'local-composer-plan';
}

/** 构造一份完全合规的 cloud-export.v1 请求（specDigest 由合同函数计算）。 */
export function buildExportRequest(options: ExportRequestOptions): Record<string, unknown> {
  const plan = options.plan ?? loadCompositionPlan();
  const storeEnvironment = options.storeEnvironment ?? 'production';
  const request: Record<string, unknown> = {
    contractVersion: 'cloud-export.v1',
    requestId: options.requestId ?? `req_${randomBytes(6).toString('hex')}`,
    commandId: options.commandId,
    projectId: options.projectId,
    projectRevision: options.projectRevision ?? 1,
    sourceKind: options.sourceKind ?? 'local-composer-plan',
    store: {
      storeId: options.storeId,
      storeConfigVersion: 3,
      catalogVersion: 7,
      environment: storeEnvironment,
    },
    template: {
      templateId: 'ordering-base',
      templateVersion: '1.0.0',
      recipeId: 'order-classic',
      recipeDigest: 'sha256:' + sha256('recipe:order-classic'),
      registryId: 'registry-default',
      registryDigest: 'sha256:' + sha256('registry:default'),
      compositionPlanDigest: compositionPlanDigest(plan),
      lockDigest: 'sha256:' + sha256('lock:' + options.commandId),
      compositionPlan: plan,
    },
    media: { posterAssetId: options.posterAssetId ?? 'none' },
    appid: { postProcess: options.appidPostProcess ?? 'none' },
    runtime: {
      apiBaseUrl: options.apiBaseUrl ?? 'https://api.c1-store.test/api/v1',
      environment: 'production',
      mode: 'production',
    },
  };
  request.specDigest = computeSpecDigest(request);
  return request;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function newCommandId(prefix = 'cmd'): string {
  return `${prefix}-${randomBytes(8).toString('hex')}`;
}

export function newStoreId(suffix = 'a'): string {
  return `store-c1-test-${suffix}`;
}

export async function createProject(
  http: ReturnType<typeof request>,
  token: string,
  body: { name: string; storeId: string },
): Promise<string> {
  const response = await http
    .post('/api/v1/cloud-export/projects')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
  if (response.status !== 201) {
    throw new Error(`创建项目失败：${response.status} ${JSON.stringify(response.body)}`);
  }
  return String(response.body.projectId);
}

/** 下载产物：ZIP 是二进制，必须自己接管解析，否则 supertest 会给出空对象。 */
export async function downloadArtifact(
  http: ReturnType<typeof request>,
  token: string,
  jobId: string,
): Promise<{ status: number; headers: Record<string, string>; buffer: Buffer }> {
  const response = await http
    .get(`/api/v1/cloud-export/jobs/${jobId}/artifact`)
    .set('Authorization', `Bearer ${token}`)
    .buffer(true)
    .parse((stream, callback) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  const body: unknown = response.body;
  const buffer = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
  return { status: response.status, headers: response.headers as Record<string, string>, buffer };
}

/** 组装 Worker 依赖（与生产 Worker 进程同一套实现，只是没有常驻循环）。 */
export async function createWorkerDeps(
  app: C1App,
  overrides: { leaseOwner?: string; leaseTtlMs?: number } = {},
): Promise<import('../../src/worker/job-runner').JobRunnerDeps> {
  const { CloudExportRepository } = await import('../../src/cloud-export/cloud-export.repository');
  const { createArtifactStorage } = await import('../../src/cloud-export/artifact-storage');
  const repository = app.app.get(CloudExportRepository);
  return {
    repository,
    storage: createArtifactStorage(process.env),
    workRoot: String(process.env.CLOUD_EXPORT_WORK_ROOT),
    leaseOwner: overrides.leaseOwner ?? 'c1-test-worker',
    leaseTtlMs: overrides.leaseTtlMs ?? 120000,
  };
}
