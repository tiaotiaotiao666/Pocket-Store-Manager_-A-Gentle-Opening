import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { PrismaClient } from '@prisma/client';
import { computeSpecDigest } from '../src/cloud-export/cloud-export.contract';
import {
  type C1App,
  type UserSession,
  SERVER_ROOT,
  createC1App,  createProject,
  createUserSession,
  createWorkerDeps,
  downloadArtifact,
  ensureC1TestDatabase,
  newCommandId,
  newStoreId,
  resetC1Tables,
} from './helpers/c1-cloud-export';

const DEMO_CODE = 'c2p-demo-code-0123456789';
const MIGRATION = resolve(SERVER_ROOT, 'prisma', 'migrations', '20261202000000_c2p_cloud_runtime', 'migration.sql');

let db: PrismaClient;
let app: C1App;
let c1User: UserSession;

async function applyC2pMigration(prisma: PrismaClient): Promise<void> {
  const sql = readFileSync(MIGRATION, 'utf8');
  for (const statement of sql.split(';').map((item) => item.trim()).filter(Boolean)) {
    await prisma.$executeRawUnsafe(statement);
  }
}

async function demoLogin(code = DEMO_CODE) {
  return app.http.post('/api/v1/cloud-export/demo/login').send({ accessCode: code });
}

async function demoToken(): Promise<string> {
  const response = await demoLogin();
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return String(response.body.token);
}

async function createDemoProject(token: string): Promise<string> {
  const meta = await app.http.get('/api/v1/cloud-export/meta');
  const response = await app.http
    .post('/api/v1/cloud-export/projects')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: '云演示项目', storeId: meta.body.demoSpec.store.storeId });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return String(response.body.projectId);
}

function demoRequest(metaBody: Record<string, any>, projectId: string, commandId: string): Record<string, unknown> {
  const request: Record<string, unknown> = {
    ...metaBody.demoSpec,
    requestId: `req-demo-${commandId}`,
    commandId,
    projectId,
  };
  request.specDigest = computeSpecDigest(request);
  return request;
}

beforeAll(async () => {
  Object.assign(process.env, {
    CLOUD_DEMO_LOGIN_ENABLED: 'true',
    CLOUD_DEMO_ACCESS_CODE: DEMO_CODE,
    CLOUD_PUBLIC_BASE_URL: 'https://demo.example.com',
    CLOUD_TRUST_PROXY_HOPS: '1',
  });
  await ensureC1TestDatabase();
  app = await createC1App();
  db = app.prisma;
  await applyC2pMigration(db);
}, 180000);

beforeEach(async () => {
  await resetC1Tables(db);
  await db.$executeRawUnsafe('DELETE FROM `cloud_export_quota_locks`');
  c1User = await createUserSession(db, 'C2P 对照用户');
}, 180000);

afterAll(async () => {
  await app.close();
});

describe('C2-P 云演示：公开元信息与登录', () => {
  it('meta 不泄露密钥/路径，并给出固定边界演示规格', async () => {
    const response = await app.http.get('/api/v1/cloud-export/meta');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      contractVersion: 'cloud-export.v1',
      profile: 'cloud',
      demoLoginEnabled: true,
      generationMode: 'synthetic-template',
    });
    expect(response.body.demoSpec.store.storeId).not.toBe('store-demo-001');
    expect(response.body.demoSpec.template.compositionPlanDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const text = JSON.stringify(response.body);
    expect(text).not.toContain('DATABASE_URL');
    expect(text).not.toContain('password');
    expect(text).not.toContain('artifactRoot');
    expect(text).not.toMatch(/[A-Z]:\\\\/);
  });

  it('未开启演示登录时返回 EXPORT_DEMO_LOGIN_DISABLED', async () => {
    process.env.CLOUD_DEMO_LOGIN_ENABLED = 'false';
    try {
      const response = await demoLogin();
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('EXPORT_DEMO_LOGIN_DISABLED');
    } finally {
      process.env.CLOUD_DEMO_LOGIN_ENABLED = 'true';
    }
  });

  it('错误访问码返回 401，正确访问码返回真实会话 token', async () => {
    const wrong = await demoLogin('wrong-code-0123456789');
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('EXPORT_DEMO_LOGIN_DENIED');

    const ok = await demoLogin();
    expect(ok.status).toBe(200);
    expect(ok.body.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(ok.body.user.id).toMatch(/^usr_/);
    expect(ok.body.note).toContain('不是生产身份');
  });
});

describe('C2-P 云演示：真实纵切与独立复验', () => {
  it('demo 登录 → 建项目 → 提交 → Worker 真产物 → 下载 → 服务端独立复验', async () => {
    const token = await demoToken();
    const projectId = await createDemoProject(token);
    const meta = await app.http.get('/api/v1/cloud-export/meta');
    const commandId = `cmd-demo-${Date.now()}`;
    const request = demoRequest(meta.body, projectId, commandId);

    const submit = await app.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send(request);
    expect(submit.status, JSON.stringify(submit.body)).toBe(201);
    const jobId = String(submit.body.jobId);
    expect(submit.body.state).toBe('queued');

    const deps = await createWorkerDeps(app);
    const { runJob } = await import('../src/worker/cloud-export.worker');
    const outcome = await runJob(deps, jobId);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ jobId, status: 'succeeded' });

    const job = await app.http
      .get(`/api/v1/cloud-export/jobs/${jobId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(job.status).toBe(200);
    expect(job.body).toMatchObject({
      state: 'succeeded',
      projectId,
      commandId,
      storageKind: 'local-dev-disk',
    });
    expect(job.body.artifactId).toMatch(/^art_/);
    expect(job.body.fileCount).toBeGreaterThan(10);
    expect(job.body.bytes).toBeGreaterThan(1000);
    expect(job.body.zipSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(job.body.treeSha256).toMatch(/^[0-9a-f]{64}$/);

    const download = await downloadArtifact(app.http, token, jobId);
    expect(download.status).toBe(200);
    expect(download.buffer.length).toBe(job.body.bytes);
    expect(download.headers['content-type']).toContain('zip');

    const verify = await app.http
      .get(`/api/v1/cloud-export/jobs/${jobId}/verify`)
      .set('Authorization', `Bearer ${token}`);
    expect(verify.status, JSON.stringify(verify.body)).toBe(200);
    expect(verify.body).toMatchObject({
      ok: true,
      zipSha256: job.body.zipSha256,
      treeSha256: job.body.treeSha256,
      fileCount: job.body.fileCount,
    });
    expect(Array.isArray(verify.body.checks)).toBe(true);
    expect(verify.body.checks.length).toBeGreaterThan(0);
    expect(JSON.stringify(verify.body)).not.toMatch(/[A-Z]:\\\\/);
  }, 180000);

  it('磁盘 ZIP 被篡改后独立复验失败（不信任记录摘要）', async () => {
    const token = await demoToken();
    const projectId = await createDemoProject(token);
    const meta = await app.http.get('/api/v1/cloud-export/meta');
    const request = demoRequest(meta.body, projectId, `cmd-tamper-${Date.now()}`);
    const submit = await app.http
      .post('/api/v1/cloud-export/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send(request);
    const jobId = String(submit.body.jobId);
    await (await import('../src/worker/cloud-export.worker')).runJob(await createWorkerDeps(app), jobId);

    const artifactRows = await db.$queryRawUnsafe<Array<{ storage_key: string }>>(
      'SELECT storage_key FROM cloud_export_artifacts WHERE job_id = ? LIMIT 1',
      jobId,
    );
    expect(artifactRows.length).toBe(1);
    const root = String(process.env.CLOUD_EXPORT_ARTIFACT_ROOT);
    const file = join(root, String(artifactRows[0].storage_key));
    const original = readFileSync(file);
    try {
      const tampered = Buffer.from(original);
      tampered[Math.min(120, tampered.length - 1)] ^= 0xff;
      const { writeFileSync } = await import('node:fs');
      writeFileSync(file, tampered);
      const verify = await app.http
        .get(`/api/v1/cloud-export/jobs/${jobId}/verify`)
        .set('Authorization', `Bearer ${token}`);
      expect(verify.status).toBe(200);
      expect(verify.body.ok).toBe(false);
      expect(verify.body.code).toBeTruthy();
    } finally {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(file, original);
    }
  }, 180000);

  it('跨用户隔离：demo 会话看不到其他用户的项目/任务', async () => {
    const otherStore = newStoreId('c2p-other');
    const otherProject = await createProject(app.http, c1User.token, { name: '他人项目', storeId: otherStore });
    const token = await demoToken();

    const project = await app.http
      .get(`/api/v1/cloud-export/projects/${otherProject}`)
      .set('Authorization', `Bearer ${token}`);
    expect([403, 404]).toContain(project.status);

    const job = await app.http
      .get('/api/v1/cloud-export/jobs/job_doesnotexist000000')
      .set('Authorization', `Bearer ${token}`);
    expect(job.status).toBe(404);
  });

  it('并发提交不同 commandId 时配额上限原子生效（不多放）', async () => {
    const meta = await app.http.get('/api/v1/cloud-export/meta');

    const quotaApp = await createC1App({ quota: { dailyLimit: 2, maxActiveJobs: 2, submissionsPerMinute: 100 } });
    try {
      await resetC1Tables(quotaApp.prisma);
      await quotaApp.prisma.$executeRawUnsafe('DELETE FROM `cloud_export_quota_locks`');
      const quotaToken = String((await quotaApp.http.post('/api/v1/cloud-export/demo/login').send({ accessCode: DEMO_CODE })).body.token);
      const quotaProject = String(
        (
          await quotaApp.http
            .post('/api/v1/cloud-export/projects')
            .set('Authorization', `Bearer ${quotaToken}`)
            .send({ name: '配额项目', storeId: meta.body.demoSpec.store.storeId })
        ).body.projectId,
      );
      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          quotaApp.http
            .post('/api/v1/cloud-export/jobs')
            .set('Authorization', `Bearer ${quotaToken}`)
            .send(demoRequest(meta.body, quotaProject, `cmd-quota-${index}-${Date.now()}`)),
        ),
      );
      const created = responses.filter((response) => response.status === 201);
      const denied = responses.filter((response) => response.status !== 201);
      expect(created).toHaveLength(2);
      expect(denied).toHaveLength(4);
      for (const response of denied) {
        expect(response.body.code, JSON.stringify(response.body)).toBe('EXPORT_QUOTA_EXCEEDED');
      }
      const countRows = await quotaApp.prisma.$queryRawUnsafe<Array<{ total: number | bigint }>>(
        'SELECT COUNT(*) AS total FROM cloud_export_jobs',
      );
      expect(Number(countRows[0].total)).toBe(2);
    } finally {
      await quotaApp.close();
    }
  }, 180000);
});
